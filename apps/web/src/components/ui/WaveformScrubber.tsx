import { useRef, useState } from "react";

import { cn } from "../../lib/cn.ts";

export interface WaveformScrubberProps {
  readonly seed: string;
  readonly value: number;
  readonly max: number;
  readonly disabled?: boolean;
  readonly label: string;
  readonly valueText?: string;
  readonly formatTooltip?: (value: number) => string;
  readonly onChange: (nextValue: number) => void;
  readonly className?: string;
}

const BAR_COUNT = 54;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const generateWaveformHeights = (seed: string): ReadonlyArray<number> => {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bars: Array<number> = [];
  let state = (hash | 1) >>> 0;
  for (let i = 0; i < BAR_COUNT; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const raw = (state >>> 16) / 65_535;
    // Gentle song-like intro/outro taper with organic phrase phrasing.
    const edgeTaper = Math.sin((i / (BAR_COUNT - 1)) * Math.PI);
    const phrase = 0.65 + 0.35 * Math.sin(i * 0.42 + (hash % 7));
    const height = clamp(0.2 + raw * 0.72 * phrase * (0.35 + 0.65 * edgeTaper), 0.16, 1);
    bars.push(height);
  }
  return bars;
};

export function WaveformScrubber({
  seed,
  value,
  max,
  disabled = false,
  label,
  valueText,
  formatTooltip,
  onChange,
  className,
}: WaveformScrubberProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);

  const safeMax = Math.max(1, max);
  const clampedValue = clamp(value, 0, safeMax);
  const ratio = clampedValue / safeMax;
  const bars = generateWaveformHeights(seed);

  const fractionFromClientX = (clientX: number): number => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (rect === undefined || rect.width <= 0) return 0;
    return clamp((clientX - rect.left) / rect.width, 0, 1);
  };

  const commitFromClientX = (clientX: number) => {
    if (disabled) return;
    const fraction = fractionFromClientX(clientX);
    onChange(Math.round(fraction * safeMax));
  };

  const tooltipValue = hoverFraction !== null ? hoverFraction * safeMax : null;

  return (
    <div
      ref={containerRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-disabled={disabled}
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={Math.round(clampedValue)}
      aria-valuetext={valueText}
      className={cn(
        "relative flex h-12 w-full touch-none select-none items-center gap-[2.5px]",
        disabled ? "cursor-default opacity-35" : "cursor-pointer",
        className,
      )}
      onPointerDown={(event) => {
        if (disabled) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
        setHoverFraction(fractionFromClientX(event.clientX));
        commitFromClientX(event.clientX);
      }}
      onPointerMove={(event) => {
        if (disabled) return;
        const fraction = fractionFromClientX(event.clientX);
        setHoverFraction(fraction);
        if (dragging) {
          commitFromClientX(event.clientX);
        }
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        setDragging(false);
      }}
      onPointerCancel={() => {
        setDragging(false);
        setHoverFraction(null);
      }}
      onPointerLeave={() => {
        if (!dragging) setHoverFraction(null);
      }}
      onKeyDown={(event) => {
        if (disabled) return;
        const step = Math.max(1_000, Math.round(safeMax / 40));
        let next: number | null = null;
        if (event.key === "ArrowRight" || event.key === "ArrowUp") next = clampedValue + step;
        else if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = clampedValue - step;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = safeMax;
        if (next !== null) {
          event.preventDefault();
          onChange(clamp(next, 0, safeMax));
        }
      }}
    >
      {formatTooltip !== undefined &&
      hoverFraction !== null &&
      tooltipValue !== null &&
      !disabled ? (
        <span
          className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 rounded-md border border-white/15 bg-elevated px-1.5 py-0.5 text-2xs font-medium tabular-nums text-white shadow-lg"
          style={{ left: `${hoverFraction * 100}%` }}
        >
          {formatTooltip(tooltipValue)}
        </span>
      ) : null}

      {bars.map((height, idx) => {
        const barPosition = (idx + 0.5) / bars.length;
        const isPlayed = barPosition <= ratio;
        return (
          <span
            key={idx}
            aria-hidden="true"
            className="flex-1 rounded-full transition-colors duration-100"
            style={{
              height: `${Math.round(height * 34)}px`,
              backgroundColor: isPlayed
                ? "rgb(var(--grace-accent-rgb))"
                : "rgba(255, 255, 255, 0.22)",
            }}
          />
        );
      })}

      {/* Crisp playhead cursor so scrubbing affordance is unmistakable */}
      {!disabled ? (
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_0_8px_rgba(255,255,255,0.65)] transition-transform duration-100",
            dragging ? "h-10 w-[3.5px] scale-y-105" : "h-8 w-[3px]",
          )}
          style={{ left: `${ratio * 100}%` }}
        />
      ) : null}
    </div>
  );
}
