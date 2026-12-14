import { useRef, type CSSProperties, type PointerEvent } from "react";

const cx = (...parts: ReadonlyArray<string | false | null | undefined>): string =>
  parts.filter(Boolean).join(" ");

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
  const pointer = useRef<{ id: number; bounds: DOMRect } | null>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const safeMax = max > min ? max : min + step;
  const span = safeMax - min;
  const clampedValue = clamp(value, min, safeMax);
  const ratio = (clampedValue - min) / span;

  // Keep the preview local to the slider so seeking never re-renders the
  // timeline on each pointer move. Volume still updates the audio engine live.
  const preview = (event: PointerEvent<HTMLDivElement>, commit = false) => {
    const slider = event.currentTarget;
    const bounds = pointer.current?.bounds ?? slider.getBoundingClientRect();
    if (!bounds.width) return;
    const fraction = clamp((event.clientX - bounds.left) / bounds.width, 0, 1);
    const raw = min + fraction * span;
    const percent = fraction * 100 + "%";
    if (tooltip.current && formatTooltip) {
      tooltip.current.textContent = formatTooltip(raw);
      tooltip.current.style.left = "clamp(2rem, " + percent + ", 100% - 2rem)";
      tooltip.current.hidden = false;
    }
    if (!pointer.current) return;
    slider.style.setProperty("--scrubbed", percent);
    if (commit || max <= 1) {
      const snapped = min + Math.round((raw - min) / step) * step;
      onChange(fraction === 1 ? safeMax : clamp(snapped, min, safeMax));
    }
  };
  const release = (event: PointerEvent<HTMLDivElement>) => {
    if (pointer.current?.id !== event.pointerId) return;
    pointer.current = null;
    event.currentTarget.style.removeProperty("--scrubbed");
    delete event.currentTarget.dataset.scrubbing;
    if (tooltip.current) tooltip.current.hidden = true;
  };

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-disabled={disabled}
      aria-valuemin={min}
      aria-valuemax={safeMax}
      aria-valuenow={clampedValue}
      aria-valuetext={valueText}
      className={cx("scrubber", className)}
      style={{ "--elapsed": ratio * 100 + "%" } as CSSProperties}
      onPointerDown={(event) => {
        if (disabled || !event.isPrimary || event.button !== 0 || pointer.current) return;
        const slider = event.currentTarget;
        pointer.current = { id: event.pointerId, bounds: slider.getBoundingClientRect() };
        slider.setPointerCapture(event.pointerId);
        slider.dataset.scrubbing = "";
        preview(event);
      }}
      onPointerMove={(event) => {
        if (disabled || !event.isPrimary) return;
        if (
          pointer.current ? pointer.current.id === event.pointerId : event.pointerType === "mouse"
        )
          preview(event);
      }}
      onPointerUp={(event) => {
        if (pointer.current?.id !== event.pointerId) return;
        if (!disabled) preview(event, true);
        release(event);
      }}
      onPointerCancel={release}
      onLostPointerCapture={release}
      onPointerLeave={() => {
        if (!pointer.current && tooltip.current) tooltip.current.hidden = true;
      }}
      onKeyDown={(event) => {
        if (disabled || event.nativeEvent.isComposing) return;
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
      <div className="scrubber-track" aria-hidden="true">
        {cached && <div className="absolute inset-0 bg-current opacity-10" />}
        <div className="scrubber-fill" />
      </div>
      {!disabled && (
        <span
          aria-hidden="true"
          className={cx("scrubber-thumb", alwaysShowThumb && "visible-thumb")}
        />
      )}
      {formatTooltip && !disabled && (
        <span
          ref={tooltip}
          hidden
          aria-hidden="true"
          className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 rounded-md border border-edge bg-elevated px-1.5 py-0.5 text-xs font-medium tabular-nums text-ink shadow-lg"
        />
      )}
    </div>
  );
}
