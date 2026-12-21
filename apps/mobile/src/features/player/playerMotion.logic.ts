import type { Track } from "@grace/contracts";

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function formatClock(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function computeProgressFraction(positionMs: number, durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (!Number.isFinite(positionMs) || positionMs <= 0) return 0;
  return Math.max(0, Math.min(1, positionMs / durationMs));
}

/**
 * OG Grace exponential rubber-band curve (`Listen.tsx`).
 */
export function rubberBand(distance: number, maxTravel: number): number {
  if (!Number.isFinite(distance) || distance === 0 || maxTravel <= 0) return 0;
  const sign = distance >= 0 ? 1 : -1;
  return sign * maxTravel * (1 - Math.exp(-Math.abs(distance) / (maxTravel * 1.15)));
}

export type HorizontalTrackAction = "none" | "next" | "previous";
export type MiniSwipeAction = "none" | "next" | "previous" | "expand";
export type MiniPanAxis = "vertical" | "horizontal";

/**
 * Resolves mini-player drag axis with upward one-hand thumb bias: natural
 * one-hand thumb flicks from the bottom edge arc slightly sideways, so upward
 * drags lock vertically unless the movement is clearly horizontal.
 */
export function resolveMiniPanAxis(dx: number, dy: number): MiniPanAxis {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (dy < 0 && absY >= absX * 0.72) {
    return "vertical";
  }
  return absY >= absX ? "vertical" : "horizontal";
}

/**
 * Maps mini-player upward drag distance into `[0, 1]` morph progress with 1:1
 * vertical finger travel from the mini player's resting top to the top of the screen.
 */
export function computeMiniExpandProgress(dy: number, miniTop: number): number {
  const travel = Math.max(1, miniTop);
  return clampUnit(-dy / travel);
}

export function resolveMiniSwipeAction(
  dx: number,
  dy: number,
  vx: number,
  vy: number,
): MiniSwipeAction {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absY > absX && (dy < -36 || vy < -450)) {
    return "expand";
  }
  if (absX >= absY) {
    if (dx < -44 || vx < -600) return "next";
    if (dx > 44 || vx > 600) return "previous";
  }
  return "none";
}

export function resolveMiniHorizontalOffset(
  dx: number,
  canNext: boolean,
  canPrevious: boolean,
): number {
  const blocked = dx < 0 ? !canNext : !canPrevious;
  return rubberBand(dx, blocked ? 18 : 52);
}

export function resolveMiniHorizontalCommit(
  dx: number,
  vx: number,
  canNext: boolean,
  canPrevious: boolean,
): HorizontalTrackAction {
  if (dx === 0) return "none";
  const allowed = dx < 0 ? canNext : canPrevious;
  if (!allowed) return "none";
  const distance = Math.abs(dx);
  const flick = distance > 24 && Math.abs(vx) > 600 && vx * dx > 0;
  if (flick || distance >= 44) {
    return dx < 0 ? "next" : "previous";
  }
  return "none";
}

export interface CoverSwipeOffsetState {
  readonly offset: number;
  readonly stride: number;
  readonly reveal: number;
  readonly dir: "prev" | "next" | "none";
}

export function resolveCoverHorizontalOffset(
  dx: number,
  coverSize: number,
  canNext: boolean,
  canPrevious: boolean,
): CoverSwipeOffsetState {
  const stride = Math.max(1, coverSize + 20);
  const blocked = dx < 0 ? !canNext : !canPrevious;
  const offset = blocked ? rubberBand(dx, 42) : Math.max(-stride, Math.min(stride, dx));
  const reveal = Math.min(1, Math.abs(offset) / stride);
  const dir: "prev" | "next" | "none" = offset > 1 ? "prev" : offset < -1 ? "next" : "none";
  return { offset, stride, reveal, dir };
}

export function resolveCoverHorizontalCommit(
  dx: number,
  vx: number,
  coverSize: number,
  canNext: boolean,
  canPrevious: boolean,
): { readonly action: HorizontalTrackAction; readonly settleStart: number } {
  if (dx === 0) return { action: "none", settleStart: 0 };
  const { offset, stride } = resolveCoverHorizontalOffset(dx, coverSize, canNext, canPrevious);
  const allowed = dx < 0 ? canNext : canPrevious;
  if (!allowed) return { action: "none", settleStart: 0 };
  const distance = Math.abs(dx);
  const threshold = Math.min(96, coverSize * 0.24);
  const flick = distance > 24 && Math.abs(vx) > 750 && vx * dx > 0;
  if (flick || distance >= threshold) {
    const settleStart = dx < 0 ? offset + stride : offset - stride;
    return { action: dx < 0 ? "next" : "previous", settleStart };
  }
  return { action: "none", settleStart: 0 };
}

export interface GestureVelocitySample {
  readonly x: number;
  readonly y: number;
  readonly timeMs: number;
}

export interface GestureVelocityTracker {
  reset(x: number, y: number, timeMs: number): void;
  push(x: number, y: number, timeMs: number): void;
  velocity(nowMs?: number): { readonly vx: number; readonly vy: number };
}

/**
 * Computes screen-space pointer velocity directly from raw-coordinate pan
 * translations (`dp/s`), avoiding Android VelocityTracker distortion when
 * the gesture host view translates along with the finger.
 */
export function createGestureVelocityTracker(windowMs = 90): GestureVelocityTracker {
  const samples: GestureVelocitySample[] = [];
  return {
    reset(x: number, y: number, timeMs: number) {
      samples.length = 0;
      samples.push({ x, y, timeMs });
    },
    push(x: number, y: number, timeMs: number) {
      const last = samples[samples.length - 1];
      if (last && timeMs <= last.timeMs) {
        samples[samples.length - 1] = { x, y, timeMs };
      } else {
        samples.push({ x, y, timeMs });
      }
      const cutoff = timeMs - windowMs;
      while (samples.length > 2 && samples[1]!.timeMs < cutoff) {
        samples.shift();
      }
    },
    velocity(nowMs?: number) {
      if (samples.length < 2) return { vx: 0, vy: 0 };
      const newest = samples[samples.length - 1]!;
      if (nowMs !== undefined && nowMs - newest.timeMs > 120) {
        return { vx: 0, vy: 0 };
      }
      const oldest = samples[0]!;
      const dtSec = (newest.timeMs - oldest.timeMs) / 1000;
      if (dtSec <= 0.004) return { vx: 0, vy: 0 };
      return {
        vx: (newest.x - oldest.x) / dtSec,
        vy: (newest.y - oldest.y) / dtSec,
      };
    },
  };
}

export function resolveExpansionSettle(
  progress: number,
  vy: number,
  wasExpanded: boolean,
  dy: number,
  travel = 700,
): { readonly open: boolean; readonly openQueue: boolean } {
  const p = clampUnit(progress);
  const safeTravel = Math.max(1, travel);
  const progressVelocity = -vy / safeTravel;
  const projected = p + progressVelocity * 0.18;
  const open = projected >= 0.5;
  const openQueue = wasExpanded && open && (dy < -66 || (dy < -24 && vy < -600));
  return { open, openQueue };
}

export interface SheetMorphFrame {
  readonly sheetTop: number;
  readonly sheetCornerRadius: number;
  readonly sheetAlpha: number;
  readonly miniAlpha: number;
  readonly contentAlpha: number;
  readonly contentSlideY: number;
}

/**
 * Staged morph curves matching mpvRx's InAppMusicPlayer:
 * - Sheet translates 1:1 with finger travel and unrounds from 22dp to 0dp
 * - Mini player fades out over the first half of expansion (`1 - p * 2`)
 * - Expanded chrome fades in between 20% and 80% with a subtle 24dp upward glide
 */
export function computeSheetMorphFrame(progress: number, miniTop: number): SheetMorphFrame {
  const p = clampUnit(progress);
  const q = 1 - p;
  const sheetTop = miniTop * q;
  const sheetCornerRadius = 22 * q;
  const sheetAlpha = clampUnit(p * 6);
  const miniAlpha = clampUnit(1 - p * 2);
  const contentAlpha = clampUnit((p - 0.2) / 0.6);
  const contentSlideY = 24 * (1 - contentAlpha);
  return {
    sheetTop,
    sheetCornerRadius,
    sheetAlpha,
    miniAlpha,
    contentAlpha,
    contentSlideY,
  };
}

export interface HeroSlotRect {
  readonly left: number;
  readonly top: number;
  readonly size: number;
}

export interface HeroTransform {
  readonly translateX: number;
  readonly translateY: number;
  readonly scale: number;
  readonly cornerRadius: number;
}

export function computeHeroTransform(
  progress: number,
  miniSlot: HeroSlotRect,
  largeSlot: HeroSlotRect,
): HeroTransform {
  const p = clampUnit(progress);
  const q = 1 - p;
  const largeSize = Math.max(1, largeSlot.size);
  const miniScale = Math.max(0.05, miniSlot.size / largeSize);
  const scale = miniScale + (1 - miniScale) * p;
  const smallCenterX = miniSlot.left + miniSlot.size / 2;
  const smallCenterY = miniSlot.top + miniSlot.size / 2;
  const largeCenterX = largeSlot.left + largeSize / 2;
  const largeCenterY = largeSlot.top + largeSize / 2;
  const translateX = (smallCenterX - largeCenterX) * q || 0;
  const translateY = (smallCenterY - largeCenterY) * q || 0;
  const cornerRadius = (13 / miniScale) * q + 22 * p;
  return { translateX, translateY, scale, cornerRadius };
}

export function resolveAdjacentQueueTracks(
  queue: ReadonlyArray<Track>,
  queueIndex: number,
  repeatMode: "off" | "all" | "one",
): {
  readonly prevTrack: Track | null;
  readonly prevIndex: number | null;
  readonly nextTrack: Track | null;
  readonly nextIndex: number | null;
} {
  if (queue.length === 0 || queueIndex < 0 || queueIndex >= queue.length) {
    return { prevTrack: null, prevIndex: null, nextTrack: null, nextIndex: null };
  }
  let prevIndex: number | null = null;
  if (queueIndex > 0) {
    prevIndex = queueIndex - 1;
  } else if (repeatMode === "all" && queue.length > 1) {
    prevIndex = queue.length - 1;
  }
  let nextIndex: number | null = null;
  if (queueIndex + 1 < queue.length) {
    nextIndex = queueIndex + 1;
  } else if (repeatMode === "all" && queue.length > 1) {
    nextIndex = 0;
  }
  return {
    prevTrack: prevIndex !== null ? (queue[prevIndex] ?? null) : null,
    prevIndex,
    nextTrack: nextIndex !== null ? (queue[nextIndex] ?? null) : null,
    nextIndex,
  };
}

export function formatCodecBadge(track: Track): string {
  const parts: string[] = [];
  if (track.codec) {
    parts.push(track.codec.toUpperCase());
  }
  if (track.bitDepth && track.bitDepth > 0) {
    parts.push(`${track.bitDepth}-bit`);
  }
  if (track.sampleRateHz && track.sampleRateHz > 0) {
    const khz = track.sampleRateHz / 1000;
    const formatted = Number.isInteger(khz) ? String(khz) : khz.toFixed(1);
    parts.push(`${formatted} kHz`);
  }
  return parts.join(" · ");
}

export function clampMiniSwipeOffset(dx: number): number {
  return rubberBand(dx, 52);
}

export function computeCoverSize(windowWidth: number, windowHeight: number): number {
  const safeWidth = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 412;
  const safeHeight = Number.isFinite(windowHeight) && windowHeight > 0 ? windowHeight : 892;
  const maxByWidth = Math.floor(safeWidth - 28);
  const reserve = safeHeight < 700 ? 412 : 452;
  const maxByHeight = Math.floor(safeHeight - reserve);
  return Math.max(168, Math.min(420, maxByWidth, maxByHeight));
}

export function resolveLyricScrollIndex(
  lines: ReadonlyArray<{ readonly startMs?: number }>,
  activeLineIndex: number,
  positionMs: number,
): number {
  if (activeLineIndex >= 0 && activeLineIndex < lines.length) {
    return activeLineIndex;
  }
  let lastStarted = -1;
  for (let i = 0; i < lines.length; i++) {
    const startMs = lines[i]?.startMs;
    if (startMs !== undefined && startMs <= positionMs) {
      lastStarted = i;
    }
  }
  return lastStarted;
}

export function describeRepeatMode(mode: "off" | "all" | "one"): string {
  if (mode === "one") return "Repeat one";
  if (mode === "all") return "Repeat all";
  return "Repeat off";
}

export type EffectiveArtworkStyle = "normal" | "immersive";

/**
 * Resolves the active Now Playing artwork mode. In `random` mode, picks
 * deterministically per `(trackId, sessionSalt)` so each track holds a stable
 * layout while playing and varies across tracks and sessions.
 */
export function resolveEffectiveArtworkStyle(
  pref: "normal" | "immersive" | "random",
  trackId: string,
  sessionSalt: number,
): EffectiveArtworkStyle {
  if (pref === "normal" || pref === "immersive") return pref;
  let hash = (sessionSalt ^ 0x811c9dc5) >>> 0;
  for (let i = 0; i < trackId.length; i++) {
    hash ^= trackId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash & 1) === 1 ? "immersive" : "normal";
}
