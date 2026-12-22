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

export function clampBlockedHorizontalOffset(dx: number, maxResistance = 18): number {
  if (!Number.isFinite(dx) || dx === 0 || maxResistance <= 0) return 0;
  const sign = dx >= 0 ? 1 : -1;
  return sign * Math.min(maxResistance, Math.abs(dx) * 0.22);
}

export function resolveMiniHorizontalOffset(
  dx: number,
  canNext: boolean,
  canPrevious: boolean,
): number {
  const blocked = dx < 0 ? !canNext : !canPrevious;
  return blocked ? clampBlockedHorizontalOffset(dx, 18) : rubberBand(dx, 156);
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

export interface CoverCommitResult {
  readonly action: HorizontalTrackAction;
  readonly targetOffset: number;
  readonly releaseVelocity: number;
}

export function resolveCoverHorizontalOffset(
  dx: number,
  coverSize: number,
  canNext: boolean,
  canPrevious: boolean,
  gap = 20,
): CoverSwipeOffsetState {
  const stride = Math.max(1, coverSize + gap);
  const blocked = dx < 0 ? !canNext : !canPrevious;
  const maxTravel = Math.min(stride * 0.48, 184);
  const offset = blocked ? clampBlockedHorizontalOffset(dx, 18) : rubberBand(dx, maxTravel);
  const reveal = Math.min(1, Math.abs(offset) / Math.max(1, maxTravel));
  const dir: "prev" | "next" | "none" = offset > 1 ? "prev" : offset < -1 ? "next" : "none";
  return { offset, stride, reveal, dir };
}

export function resolveCoverHorizontalCommit(
  dx: number,
  vx: number,
  coverSize: number,
  canNext: boolean,
  canPrevious: boolean,
  gap = 20,
): CoverCommitResult {
  const safeVx = Number.isFinite(vx) ? vx : 0;
  const cancelVelocity = Math.max(-900, Math.min(900, safeVx * 0.45));
  if (dx === 0) return { action: "none", targetOffset: 0, releaseVelocity: 0 };
  const { stride } = resolveCoverHorizontalOffset(dx, coverSize, canNext, canPrevious, gap);
  const allowed = dx < 0 ? canNext : canPrevious;
  if (!allowed) return { action: "none", targetOffset: 0, releaseVelocity: cancelVelocity };
  const distance = Math.abs(dx);
  const threshold = Math.min(72, coverSize * 0.2);
  const flick = distance > 20 && Math.abs(safeVx) > 650 && safeVx * dx > 0;
  if (flick || distance >= threshold) {
    const action: HorizontalTrackAction = dx < 0 ? "next" : "previous";
    const targetOffset = action === "next" ? -stride : stride;
    const directedVx = safeVx * targetOffset > 0 ? safeVx * 0.55 : 0;
    const releaseVelocity = Math.max(-1400, Math.min(1400, directedVx));
    return { action, targetOffset, releaseVelocity };
  }
  return { action: "none", targetOffset: 0, releaseVelocity: cancelVelocity };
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
  _travel = 700,
): { readonly open: boolean; readonly openQueue: boolean } {
  const p = clampUnit(progress);
  let open: boolean;
  if (wasExpanded) {
    const flickCollapse = (vy >= 420 && dy > 16) || vy >= 560;
    const progressCollapse = p <= 0.72 && vy > -240;
    open = !(flickCollapse || progressCollapse);
  } else {
    const flickExpand = (-vy >= 420 && dy < -16) || -vy >= 560;
    const progressExpand = p >= 0.28 && vy < 240;
    open = flickExpand || progressExpand;
  }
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
  const sheetAlpha = clampUnit(p * 4);
  const miniAlpha = clampUnit(1 - p * 2.5);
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

export function resolveAdjacentMiniTracks(
  queue: ReadonlyArray<Track>,
  queueIndex: number,
  repeatMode: "off" | "all" | "one",
): { readonly prev: Track | null; readonly next: Track | null } {
  const adjacent = resolveAdjacentQueueTracks(queue, queueIndex, repeatMode);
  return {
    prev: adjacent.prevTrack,
    next: adjacent.nextTrack,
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
  return rubberBand(dx, 156);
}

export function computeCoverSize(windowWidth: number, windowHeight: number): number {
  const safeWidth = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 412;
  const safeHeight = Number.isFinite(windowHeight) && windowHeight > 0 ? windowHeight : 892;
  const maxByWidth = Math.floor(safeWidth - 32);
  const reserve = safeHeight < 700 ? 336 : 368;
  const maxByHeight = Math.floor(safeHeight - reserve);
  return Math.max(168, Math.min(440, maxByWidth, maxByHeight));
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
 * Resolves the active Now Playing artwork mode. In `auto` mode, computes a
 * zero-salt deterministic FNV-1a hash of the album (falling back to artist or
 * title) so tracks on the same album keep a stable layout across restarts and
 * upgrades, and falls back to `normal` when no artwork is available.
 */
export function resolveEffectiveArtworkStyle(
  pref: "normal" | "immersive" | "auto",
  track: {
    readonly album: string;
    readonly artist: string;
    readonly title: string;
    readonly hasArtwork: boolean;
  },
): EffectiveArtworkStyle {
  if (pref === "normal" || pref === "immersive") return pref;
  if (!track.hasArtwork) return "normal";
  const key =
    track.album.trim().toLowerCase() ||
    track.artist.trim().toLowerCase() ||
    track.title.trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash & 1) === 1 ? "immersive" : "normal";
}

export interface PredictiveBackTransform {
  readonly progress: number;
  readonly scale: number;
  readonly cornerRadius: number;
  readonly translateX: number;
  readonly translateY: number;
  readonly scrimAlpha: number;
}

export function computePredictiveBackTransform(
  progress: number,
  swipeEdge: "left" | "right",
  touchOffsetY: number,
  winW: number,
  winH: number,
): PredictiveBackTransform {
  const clamped = clampUnit(progress);
  const safeW = Number.isFinite(winW) && winW > 0 ? winW : 412;
  const safeH = Number.isFinite(winH) && winH > 0 ? winH : 892;
  const safeTouchY = Number.isFinite(touchOffsetY) ? touchOffsetY : 0;
  const scale = 1 - 0.1 * clamped;
  const cornerRadius = Math.round(28 * clamped);
  const maxShiftX = Math.min(28, safeW * 0.065);
  const translateX = (swipeEdge === "left" ? 1 : -1) * maxShiftX * clamped;
  const maxShiftY = Math.min(28, safeH * 0.05);
  const translateY = Math.max(-maxShiftY, Math.min(maxShiftY, safeTouchY * 0.12)) * clamped;
  const scrimAlpha = 0.35 * (1 - clamped);
  return {
    progress: clamped,
    scale,
    cornerRadius,
    translateX,
    translateY,
    scrimAlpha,
  };
}

export function computeLyricSettingsTargetHeight(subBodyHeight: number): number {
  const safe = Number.isFinite(subBodyHeight) && subBodyHeight > 0 ? subBodyHeight : 480;
  return Math.max(240, Math.min(420, Math.round(safe * 0.5)));
}

export interface DeferredArtworkStyleDecision {
  readonly nextDisplayedStyle: EffectiveArtworkStyle;
  readonly shouldMorph: boolean;
  readonly targetBlend: 0 | 1;
}

export function resolveDeferredArtworkStyle(
  currentDisplayedStyle: EffectiveArtworkStyle,
  targetStyle: EffectiveArtworkStyle,
  swipeInFlight: boolean,
): DeferredArtworkStyleDecision {
  if (swipeInFlight) {
    return {
      nextDisplayedStyle: currentDisplayedStyle,
      shouldMorph: false,
      targetBlend: currentDisplayedStyle === "immersive" ? 1 : 0,
    };
  }
  return {
    nextDisplayedStyle: targetStyle,
    shouldMorph: targetStyle !== currentDisplayedStyle,
    targetBlend: targetStyle === "immersive" ? 1 : 0,
  };
}

export interface ArtworkMorphFrame {
  readonly normalOpacity: number;
  readonly normalScale: number;
  readonly immersiveOpacity: number;
  readonly immersiveScale: number;
  readonly blurOpacity: number;
}

export function computeArtworkMorphFrame(
  blend: number,
  baseBlurOpacity: number,
): ArtworkMorphFrame {
  const t = clampUnit(blend);
  return {
    normalOpacity: 1 - t,
    normalScale: 1 + 0.06 * t,
    immersiveOpacity: t,
    immersiveScale: 0.94 + 0.06 * t,
    blurOpacity: Math.max(0, baseBlurOpacity) * (1 - t),
  };
}
