import type { Track } from "@grace/contracts";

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

export type MiniSwipeAction = "none" | "next" | "previous" | "expand";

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
    if (dx < -54 || vx < -500) return "next";
    if (dx > 54 || vx > 500) return "previous";
  }
  return "none";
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
  const maxOffset = 48;
  return Math.max(-maxOffset, Math.min(maxOffset, dx * 0.45));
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
