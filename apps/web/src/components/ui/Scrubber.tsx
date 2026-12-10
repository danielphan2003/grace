import { useRef, useState } from "react";

import { cn } from "../../lib/cn.ts";

export interface ScrubberProps {
  readonly value: number;
  readonly min?: number;
  readonly max: number;
  readonly step?: number;
  readonly disabled?: boolean;
  readonly cached?: boolean;
  readonly alwaysShowThumb?: boolean;
  readonly label: string;
  readonly valueText?: string;
  readonly formatTooltip?: (value: number) => string;
  readonly onChange: (nextValue: number) => void;
  readonly className?: string;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export function Scrubber({
  value,
  min = 0,
  max,
  step = 1,
  disabled = false,
  cached = false,
  alwaysShowThumb = false,
  label,
  valueText,
  formatTooltip,
  onChange,
  className,
}: ScrubberProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);

  const safeMax = Math.max(min + step, max);
  const span = safeMax - min;
  const clampedValue = clamp(value, min, safeMax);
  const ratio = span > 0 ? (clampedValue - min) / span : 0;

  const fractionFromClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (rect === undefined || rect.width <= 0) return 0;
    return clamp((clientX - rect.left) / rect.width, 0, 1);
  };

  const commitFromClientX = (clientX: number) => {
    if (disabled) return;
    const fraction = fractionFromClientX(clientX);
    const raw = min + fraction * span;
    const snapped = Math.round(raw / step) * step;
    onChange(clamp(snapped, min, safeMax));
  };

  const tooltipValue = hoverFraction !== null ? min + hoverFraction * span : null;

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-disabled={disabled}
      aria-valuemin={min}
      aria-valuemax={safeMax}
      aria-valuenow={Math.round(clampedValue)}
      aria-valuetext={valueText}
      className={cn(
        "group relative flex h-11 w-full touch-none select-none items-center",
        disabled ? "cursor-default opacity-45" : "cursor-pointer",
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
        if (!dragging) {
          setHoverFraction(null);
        }
      }}
      onKeyDown={(event) => {
        if (disabled) return;
        const coarseStep = Math.max(step, span / 20);
        const fineStep = Math.max(step, span / 100);
        let next: number | null = null;
        if (event.key === "ArrowRight" || event.key === "ArrowUp") {
          next = clampedValue + fineStep;
        } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
          next = clampedValue - fineStep;
        } else if (event.key === "PageUp") {
          next = clampedValue + coarseStep;
        } else if (event.key === "PageDown") {
          next = clampedValue - coarseStep;
        } else if (event.key === "Home") {
          next = min;
        } else if (event.key === "End") {
          next = safeMax;
        }
        if (next !== null) {
          event.preventDefault();
          onChange(clamp(next, min, safeMax));
        }
      }}
    >
      {formatTooltip !== undefined &&
      hoverFraction !== null &&
      tooltipValue !== null &&
      !disabled ? (
        <span
          className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 rounded-md border border-white/14 bg-elevated px-1.5 py-0.5 text-2xs font-medium tabular-nums text-ink shadow-lg"
          style={{ left: `${hoverFraction * 100}%` }}
        >
          {formatTooltip(tooltipValue)}
        </span>
      ) : null}

      <div
        className={cn(
          "relative w-full overflow-hidden rounded-full bg-white/[0.13] transition-[height] duration-150",
          dragging ? "h-1.5" : "h-1 group-hover:h-1.5",
        )}
      >
        {cached ? (
          <div className="absolute inset-0 bg-amber-accent/[0.16]" aria-hidden="true" />
        ) : null}
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-amber-accent shadow-[0_0_12px_rgba(236,169,68,0.45)]"
          style={{ width: `${ratio * 100}%` }}
        />
      </div>

      {!disabled ? (
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink shadow-[0_0_0_2px_rgba(236,169,68,0.92),0_2px_10px_rgba(0,0,0,0.65)] transition-[width,height,transform] duration-150",
            dragging
              ? "h-4 w-4 scale-100"
              : alwaysShowThumb
                ? "h-3 w-3 scale-100"
                : "h-2.5 w-2.5 scale-100 group-hover:h-3.5 group-hover:w-3.5 group-focus-visible:h-3.5 group-focus-visible:w-3.5",
          )}
          style={{ left: `${ratio * 100}%` }}
        />
      ) : null}
    </div>
  );
}
