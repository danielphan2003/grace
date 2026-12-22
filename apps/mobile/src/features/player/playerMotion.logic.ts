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
  readonly immersiveExpandAlpha: number;
}

/**
 * Staged sheet morph curves: 1:1 travel with 22dp->0dp corner unrounding, early mini fade,
 * mid-travel chrome glide, and 16%->44% immersive bloom so raw art stays hidden under the dock.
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
  const imT = clampUnit((p - 0.16) / 0.28);
  const immersiveExpandAlpha = imT * imT * (3 - 2 * imT);
  return {
    sheetTop,
    sheetCornerRadius,
    sheetAlpha,
    miniAlpha,
    contentAlpha,
    contentSlideY,
    immersiveExpandAlpha,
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
  readonly easedProgress: number;
  readonly scale: number;
  readonly cornerRadius: number;
  readonly translateX: number;
  readonly translateY: number;
  readonly scrimAlpha: number;
}

/**
 * Material 3 predictive back deceleration curve: cubic-bezier(0.1, 0.1, 0, 1).
 * Evaluates Y for input X via Newton-Raphson refinement so JS previews match
 * Android's native `PathInterpolator(0.1f, 0.1f, 0f, 1f)`.
 */
export function easePredictiveBack(x: number): number {
  const clamped = clampUnit(x);
  if (clamped <= 0) return 0;
  if (clamped >= 1) return 1;
  // Cubic bezier with P0=(0,0), P1=(0.1, 0.1), P2=(0, 1), P3=(1, 1)
  const sampleX = (t: number) => {
    const u = 1 - t;
    return 3 * u * u * t * 0.1 + t * t * t;
  };
  const sampleDx = (t: number) => {
    const u = 1 - t;
    return 0.3 * u * u - 0.6 * u * t + 3 * t * t;
  };
  let t = clamped;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(t) - clamped;
    const dx = sampleDx(t);
    if (Math.abs(err) < 1e-5 || Math.abs(dx) < 1e-6) break;
    t = clampUnit(t - err / dx);
  }
  const u = 1 - t;
  return clampUnit(3 * u * u * t * 0.1 + 3 * u * t * t + t * t * t);
}

export function computePredictiveBackTransform(
  progress: number,
  swipeEdge: "left" | "right",
  touchOffsetY: number,
  winW: number,
  winH: number,
): PredictiveBackTransform {
  const clamped = clampUnit(progress);
  const eased = easePredictiveBack(clamped);
  const safeW = Number.isFinite(winW) && winW > 0 ? winW : 412;
  const safeH = Number.isFinite(winH) && winH > 0 ? winH : 892;
  const safeTouchY = Number.isFinite(touchOffsetY) ? touchOffsetY : 0;
  const scale = 1 - 0.1 * eased;
  const cornerRadius = Math.round(24 * eased);
  const shrinkX = safeW * (1 - scale);
  const maxShiftX = Math.max(0, shrinkX * 0.5 - 8 * eased);
  const translateX = (swipeEdge === "left" ? 1 : -1) * maxShiftX;
  const maxShiftY = Math.min(28, safeH * 0.05);
  const translateY = Math.max(-maxShiftY, Math.min(maxShiftY, safeTouchY * 0.12)) * eased;
  const scrimAlpha = 0.28 * (1 - eased * 0.72);
  return {
    progress: clamped,
    easedProgress: eased,
    scale,
    cornerRadius,
    translateX,
    translateY,
    scrimAlpha,
  };
}

export interface CarouselSlotTransform {
  readonly scale: number;
  readonly opacity: number;
  readonly translateY: number;
}

export interface CarouselSlotTransforms {
  readonly prev: CarouselSlotTransform;
  readonly current: CarouselSlotTransform;
  readonly next: CarouselSlotTransform;
}

export interface HeroArtworkRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly cornerRadius: number;
}

export interface HeroArtworkFrame {
  readonly translateX: number;
  readonly translateY: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly imageScaleX: number;
  readonly imageScaleY: number;
  readonly cornerRadius: number;
  readonly visible: boolean;
}

/**
 * Computes GPU-compositor transforms (relative to a view laid out at `toRect`) that fly a single
 * shared-element artwork smoothly between `fromRect` (`progress = 0`) and `toRect` (`progress = 1`),
 * compensating `cornerRadius` for scale and counter-scaling a centered `max(toW, toH)` square inner
 * image so the artwork keeps an exact 1:1 aspect ratio at every frame even when `toRect` is portrait.
 */
export function computeHeroArtworkFrame(
  progress: number,
  fromRect: HeroArtworkRect,
  toRect: HeroArtworkRect,
): HeroArtworkFrame {
  const p = clampUnit(progress);
  const safeToW = Math.max(1, toRect.width);
  const safeToH = Math.max(1, toRect.height);
  const safeFromW = Math.max(1, fromRect.width);
  const safeFromH = Math.max(1, fromRect.height);

  const curW = safeFromW + (safeToW - safeFromW) * p;
  const curH = safeFromH + (safeToH - safeFromH) * p;
  const fromCenterX = fromRect.x + safeFromW * 0.5;
  const fromCenterY = fromRect.y + safeFromH * 0.5;
  const toCenterX = toRect.x + safeToW * 0.5;
  const toCenterY = toRect.y + safeToH * 0.5;
  const curCenterX = fromCenterX + (toCenterX - fromCenterX) * p;
  const curCenterY = fromCenterY + (toCenterY - fromCenterY) * p;

  const scaleX = curW / safeToW;
  const scaleY = curH / safeToH;
  const squareSize = Math.max(safeToW, safeToH);
  const coverDim = Math.max(curW, curH);
  const imageScaleX = coverDim / Math.max(1e-4, squareSize * scaleX);
  const imageScaleY = coverDim / Math.max(1e-4, squareSize * scaleY);
  const minScale = Math.max(0.05, Math.min(scaleX, scaleY));
  const visualRadius =
    Math.max(0, fromRect.cornerRadius) +
    (Math.max(0, toRect.cornerRadius) - Math.max(0, fromRect.cornerRadius)) * p;
  const maxPreScaleRadius = Math.min(safeToW, safeToH) * 0.5;
  const cornerRadius = Math.min(maxPreScaleRadius, visualRadius / minScale);

  return {
    translateX: curCenterX - toCenterX,
    translateY: curCenterY - toCenterY,
    scaleX,
    scaleY,
    imageScaleX,
    imageScaleY,
    cornerRadius,
    visible: p > 0.002 && p < 0.998,
  };
}

export interface ImmersiveFadeStop {
  readonly location: number;
  readonly alpha: number;
}

/**
 * Generates an eased cubic S-curve alpha schedule spanning the full viewport height (`0..1`)
 * that reaches 100% opacity cleanly before `immersiveHeight / winH`, eliminating any visible
 * color cliff or hard cutoff where the immersive artwork meets the lower backdrop.
 */
export function computeImmersiveFadeStops(
  immersiveHeight: number,
  winH: number,
): ReadonlyArray<ImmersiveFadeStop> {
  const safeWinH = Math.max(1, Number.isFinite(winH) ? winH : 892);
  const edgeFrac = clampUnit((Number.isFinite(immersiveHeight) ? immersiveHeight : 540) / safeWinH);
  const startFrac = Math.max(0.18, edgeFrac * 0.34);
  const solidFrac = Math.max(startFrac + 0.16, Math.min(0.96, edgeFrac * 0.92));
  const span = solidFrac - startFrac;
  const steps = 8;
  const out: ImmersiveFadeStop[] = [
    { location: 0, alpha: 0 },
    { location: Number(startFrac.toFixed(4)), alpha: 0 },
  ];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    // Smoothstep + subtle cubic blend (0 slope at both ends avoids gradient Mach bands)
    const smooth = t * t * (3 - 2 * t);
    const alpha = Math.round(smooth * 1000) / 1000;
    const loc = Number((startFrac + span * t).toFixed(4));
    out.push({ location: loc, alpha });
  }
  if (solidFrac < 1) {
    out.push({ location: 1, alpha: 1 });
  }
  return out;
}

/**
 * Clean, physical choreography for the 3-slot Now Playing artwork carousel.
 * `unitOffset` is `offset / stride`: `0` = centered on current, `-1` = settled on next, `+1` = settled on prev.
 * Keeps adjacent covers tactile without heavy shrink/drop/fade-to-destroy artifacts.
 */
export function computeCarouselSlotTransforms(
  unitOffset: number,
  isImmersive: boolean,
): CarouselSlotTransforms {
  const safeUnit = Number.isFinite(unitOffset) ? Math.max(-1.25, Math.min(1.25, unitOffset)) : 0;

  const slotTransform = (slotIndex: -1 | 0 | 1): CarouselSlotTransform => {
    const d = clampUnit(Math.abs(slotIndex + safeUnit));
    const smooth = d * (1.2 - 0.2 * d);
    if (isImmersive) {
      return { scale: 1, opacity: 1, translateY: 0 };
    }
    const scale = 1 - 0.06 * smooth;
    const opacity = 1 - 0.14 * smooth;
    return { scale, opacity, translateY: 0 };
  };

  return {
    prev: slotTransform(-1),
    current: slotTransform(0),
    next: slotTransform(1),
  };
}

export interface SubSurfaceTransitionFrame {
  readonly subOpacity: number;
  readonly subTranslateY: number;
  readonly subScale: number;
  readonly coverOpacity: number;
  readonly coverScale: number;
  readonly immersiveMaskOpacity: number;
}

/**
 * Sequential Cover <-> Queue / Lyrics choreography so Cover controls fade out cleanly before
 * Queue/Lyrics fades in while the Immersive backdrop smoothly dissolves into the blurred glass
 * background (and Normal mode's hero card bridges the two surfaces without overlap).
 */
export function computeSubSurfaceTransitionFrame(progress: number): SubSurfaceTransitionFrame {
  const p = clampUnit(progress);
  const subOpacity = clampUnit((p - 0.24) / 0.76);
  const subTranslateY = 26 * (1 - p);
  const subScale = 0.985 + 0.015 * p;
  const coverOpacity = clampUnit(1 - p * 2.6);
  const coverScale = 1 - 0.02 * p;
  const imT = clampUnit(p / 0.68);
  const immersiveMaskOpacity = 1 - imT * imT * (3 - 2 * imT);
  return {
    subOpacity,
    subTranslateY,
    subScale,
    coverOpacity,
    coverScale,
    immersiveMaskOpacity,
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

export interface CrossStyleSlideFrame {
  /** Effective `0` (normal) to `1` (immersive) morph blend for the incoming artwork. */
  readonly blend: number;
  /** Remaining horizontal slide fraction (`1` at start, `0` centered) for the incoming hero. */
  readonly incomingSlideFraction: number;
  /** Smooth exit fade for the outgoing track slot as it clears the screen edge. */
  readonly outgoingOpacity: number;
}

/**
 * Unified single-spring choreography for `auto` mode track switches where the incoming track
 * changes between Normal and Immersive artwork. Combines the horizontal slide and the single-artwork
 * FLIP shape morph into one continuous motion so there is zero pause between sliding and morphing.
 */
export function computeCrossStyleSlideFrame(
  progress: number,
  fromStyle: EffectiveArtworkStyle,
  toStyle: EffectiveArtworkStyle,
): CrossStyleSlideFrame {
  const p = clampUnit(progress);
  const morphPhase = clampUnit((p - 0.14) / 0.86);
  const fromBlend = fromStyle === "immersive" ? 1 : 0;
  const toBlend = toStyle === "immersive" ? 1 : 0;
  const blend = fromBlend + (toBlend - fromBlend) * morphPhase;
  const outgoingOpacity = 1 - clampUnit((p - 0.52) / 0.34);
  return {
    blend,
    incomingSlideFraction: 1 - p,
    outgoingOpacity,
  };
}

export interface ArtworkMorphFrame {
  readonly morphHeroVisible: boolean;
  readonly boxTranslateX: number;
  readonly boxTranslateY: number;
  readonly boxScaleX: number;
  readonly boxScaleY: number;
  readonly imageScaleX: number;
  readonly imageScaleY: number;
  readonly cornerRadius: number;
  readonly normalOpacity: number;
  readonly normalScale: number;
  readonly immersiveOpacity: number;
  readonly immersiveScale: number;
  readonly veilOpacity: number;
  readonly blurOpacity: number;
}

/**
 * Single-artwork FLIP container morph between Normal (`blend = 0`) and Immersive (`blend = 1`).
 * During `0 < blend < 1`, both resting artwork layers stay hidden while a single clipping container
 * behind the player chrome expands or contracts between `normalRect` and `immersiveRect` with an
 * inner counter-scaled square image that keeps an exact 1:1 aspect ratio at every frame.
 */
export function computeArtworkMorphFrame(
  blend: number,
  baseBlurOpacity: number,
  normalRect: HeroArtworkRect = { x: 24, y: 54, width: 364, height: 364, cornerRadius: 22 },
  immersiveRect: HeroArtworkRect = { x: 0, y: 0, width: 412, height: 586, cornerRadius: 0 },
): ArtworkMorphFrame {
  const t = clampUnit(blend);
  const smooth = t * t * (3 - 2 * t);
  const morphHeroVisible = t > 0.001 && t < 0.999;

  const safeImW = Math.max(1, immersiveRect.width);
  const safeImH = Math.max(1, immersiveRect.height);
  const safeNormW = Math.max(1, normalRect.width);
  const safeNormH = Math.max(1, normalRect.height);

  const curW = safeNormW + (safeImW - safeNormW) * t;
  const curH = safeNormH + (safeImH - safeNormH) * t;
  const normCx = normalRect.x + safeNormW * 0.5;
  const normCy = normalRect.y + safeNormH * 0.5;
  const imCx = immersiveRect.x + safeImW * 0.5;
  const imCy = immersiveRect.y + safeImH * 0.5;
  const curCx = normCx + (imCx - normCx) * t;
  const curCy = normCy + (imCy - normCy) * t;

  const boxScaleX = curW / safeImW;
  const boxScaleY = curH / safeImH;
  const morphSquareSize = Math.max(safeImW, safeImH);
  const coverDim = Math.max(curW, curH);
  const imageScaleX = coverDim / Math.max(1e-4, morphSquareSize * boxScaleX);
  const imageScaleY = coverDim / Math.max(1e-4, morphSquareSize * boxScaleY);

  const geomScale = Math.sqrt(Math.max(0.01, boxScaleX * boxScaleY));
  const visualRadius =
    Math.max(0, normalRect.cornerRadius) +
    (Math.max(0, immersiveRect.cornerRadius) - Math.max(0, normalRect.cornerRadius)) * t;
  const maxPreScaleRadius = Math.min(safeImW, safeImH) * 0.5;
  const cornerRadius = Math.min(maxPreScaleRadius, visualRadius / geomScale);

  return {
    morphHeroVisible,
    boxTranslateX: curCx - imCx,
    boxTranslateY: curCy - imCy,
    boxScaleX,
    boxScaleY,
    imageScaleX,
    imageScaleY,
    cornerRadius,
    normalOpacity: t <= 0.001 ? 1 : 0,
    normalScale: 1,
    immersiveOpacity: t >= 0.999 ? 1 : 0,
    immersiveScale: 1,
    veilOpacity: smooth,
    blurOpacity: Math.max(0, baseBlurOpacity) * (1 - smooth),
  };
}
