import { generateWaveformBars, type SeekbarStylePref } from "@grace/client-runtime";
import { memo, useEffect, useRef, type CSSProperties, type PointerEvent } from "react";
import { LruCache } from "../../lib/lruCache.ts";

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
  readonly waveformSeed?: string;
  readonly seekbarStyle?: SeekbarStylePref;
  readonly playing?: boolean;
  readonly label: string;
  readonly valueText?: string;
  readonly formatTooltip?: (value: number) => string;
  readonly onChange: (nextValue: number) => void;
  readonly className?: string;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

function buildWaveBarsUncached(waveformSeed: string) {
  const count = 64;
  const bars = generateWaveformBars(waveformSeed, count);
  const width = 320;
  const barW = 2.8;
  const step = (width - barW) / (count - 1);
  const baseline = 23;
  const maxUp = 18;
  const maxDown = 7;
  const gap = 0.8;
  return bars.map((amp, i) => {
    const x = +(i * step).toFixed(2);
    const upH = +Math.max(3, amp * maxUp).toFixed(2);
    const downH = +Math.max(1.8, amp * maxDown).toFixed(2);
    return {
      x,
      barW,
      upY: +(baseline - upH).toFixed(2),
      upH: +(upH - gap / 2).toFixed(2),
      downY: +(baseline + gap / 2).toFixed(2),
      downH,
    };
  });
}

type WaveBar = ReturnType<typeof buildWaveBarsUncached>[number];

const waveBarsCache = new LruCache<string, ReadonlyArray<WaveBar>>(64);

export function buildWaveBars(waveformSeed: string): ReadonlyArray<WaveBar> {
  const cached = waveBarsCache.get(waveformSeed);
  if (cached !== undefined) return cached;
  const bars = buildWaveBarsUncached(waveformSeed);
  waveBarsCache.set(waveformSeed, bars);
  return bars;
}

const WaveBarsSvg = memo(function WaveBarsSvg({
  className,
  waveBars,
}: {
  className: string;
  waveBars: ReadonlyArray<WaveBar>;
}) {
  return (
    <svg className={className} viewBox="0 0 320 34" preserveAspectRatio="none" aria-hidden="true">
      <g className="wave-upper">
        {waveBars.map((b, i) => (
          <rect key={i} x={b.x} y={b.upY} width={b.barW} height={b.upH} rx={1.4} />
        ))}
      </g>
      <g className="wave-reflection">
        {waveBars.map((b, i) => (
          <rect key={i} x={b.x} y={b.downY} width={b.barW} height={b.downH} rx={1.4} />
        ))}
      </g>
    </svg>
  );
});

function buildWavyPath(width = 320, midY = 17, amplitude = 4.2, wavelength = 24): string {
  const parts: Array<string> = [];
  const startX = -wavelength;
  const totalWidth = width + wavelength;
  const steps = 72;
  for (let i = 0; i <= steps; i += 1) {
    const x = startX + (i / steps) * totalWidth;
    const y = midY + Math.sin((x / wavelength) * Math.PI * 2) * amplitude;
    parts.push(`${i === 0 ? "M" : "L"}${x.toFixed(2)},${y.toFixed(2)}`);
  }
  return parts.join(" ");
}

const WAVY_PATH = buildWavyPath();

export function Scrubber({
  value,
  min = 0,
  max,
  step = 1,
  disabled = false,
  cached = false,
  alwaysShowThumb = false,
  waveformSeed,
  seekbarStyle,
  playing = false,
  label,
  valueText,
  formatTooltip,
  onChange,
  className,
}: ScrubberProps) {
  const pointer = useRef<{
    id: number;
    bounds: DOMRect;
    touch: boolean;
    anchorX: number;
    outputX: number;
    moving: boolean;
    lastMoveMs: number;
  } | null>(null);
  const pending = useRef<{
    slider: HTMLDivElement;
    targetRatio: number;
    seed: string | undefined;
    timer: number;
  } | null>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const resolvedStyle: SeekbarStylePref | null =
    waveformSeed !== undefined ? (seekbarStyle ?? "waveform") : null;
  const waveBars =
    resolvedStyle === "waveform" && waveformSeed ? buildWaveBars(waveformSeed) : null;
  const isWavy = resolvedStyle === "wavy";
  const safeMax = max > min ? max : min + step;
  const span = safeMax - min;
  const clampedValue = clamp(value, min, safeMax);
  const ratio = (clampedValue - min) / span;

  const clearPending = () => {
    const active = pending.current;
    if (!active) return;
    clearTimeout(active.timer);
    active.slider.style.removeProperty("--scrubbed");
    pending.current = null;
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clears imperative --scrubbed DOM style and fallback timer once ratio catches up or track changes
  useEffect(() => {
    const active = pending.current;
    if (active && (active.seed !== waveformSeed || Math.abs(ratio - active.targetRatio) <= 0.02)) {
      clearPending();
    }
  }, [ratio, waveformSeed]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- cancels pending seek fallback timer on unmount
  useEffect(() => () => clearPending(), []);

  // Keep the preview local to the slider so seeking never re-renders the
  // timeline on each pointer move. Volume still updates the audio engine live.
  const preview = (event: PointerEvent<HTMLDivElement>, commit = false) => {
    const slider = event.currentTarget;
    const active = pointer.current;
    const bounds = active?.bounds ?? slider.getBoundingClientRect();
    if (!bounds.width) return;
    let clientX = event.clientX;
    if (active && active.touch) {
      if (commit) {
        clientX = active.outputX;
      } else {
        const slop = 4;
        const now = event.timeStamp;
        if (!active.moving) {
          if (Math.abs(clientX - active.anchorX) < slop) {
            clientX = active.outputX;
          } else {
            active.moving = true;
            active.outputX = clientX;
            active.anchorX = clientX;
            active.lastMoveMs = now;
          }
        } else {
          const delta = Math.abs(clientX - active.outputX);
          if (delta >= slop * 0.35) {
            active.outputX += (clientX - active.outputX) * 0.72;
            active.anchorX = active.outputX;
            active.lastMoveMs = now;
          } else if (now - active.lastMoveMs >= 75) {
            active.moving = false;
            active.anchorX = active.outputX;
          }
          clientX = active.outputX;
        }
      }
    }
    const fraction = clamp((clientX - bounds.left) / bounds.width, 0, 1);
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
      const committedValue = fraction === 1 ? safeMax : clamp(snapped, min, safeMax);
      if (commit && max > 1) {
        clearPending();
        const targetRatio = (committedValue - min) / span;
        slider.style.setProperty("--scrubbed", targetRatio * 100 + "%");
        pending.current = {
          slider,
          targetRatio,
          seed: waveformSeed,
          timer: window.setTimeout(clearPending, 1200),
        };
      }
      onChange(committedValue);
    }
  };
  const release = (event: PointerEvent<HTMLDivElement>, keepPending = false) => {
    if (pointer.current?.id !== event.pointerId) return;
    pointer.current = null;
    if (!keepPending) {
      clearPending();
      event.currentTarget.style.removeProperty("--scrubbed");
    }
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
      className={cx(
        "scrubber",
        waveBars && "scrubber-waveform",
        isWavy && "scrubber-wavy",
        isWavy && playing && !disabled && "scrubber-wavy-playing",
        resolvedStyle && !waveBars && !isWavy && `scrubber-${resolvedStyle}`,
        className,
      )}
      style={{ "--elapsed": ratio * 100 + "%" } as CSSProperties}
      onPointerDown={(event) => {
        if (disabled || !event.isPrimary || event.button !== 0 || pointer.current) return;
        clearPending();
        const slider = event.currentTarget;
        pointer.current = {
          id: event.pointerId,
          bounds: slider.getBoundingClientRect(),
          touch: event.pointerType === "touch",
          anchorX: event.clientX,
          outputX: event.clientX,
          moving: false,
          lastMoveMs: event.timeStamp,
        };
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
        release(event, !disabled && max > 1);
      }}
      onPointerCancel={(event) => release(event)}
      onLostPointerCapture={(event) => release(event)}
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
      {waveBars ? (
        <>
          <WaveBarsSvg className="scrubber-wave unplayed" waveBars={waveBars} />
          <WaveBarsSvg className="scrubber-wave played" waveBars={waveBars} />
        </>
      ) : isWavy ? (
        <>
          <div className="scrubber-track scrubber-wavy-track" aria-hidden="true" />
          <svg
            className="scrubber-wave played scrubber-wavy-played"
            viewBox="0 0 320 34"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path className="wavy-stroke" d={WAVY_PATH} />
          </svg>
        </>
      ) : (
        <div className="scrubber-track" aria-hidden="true">
          {cached && <div className="absolute inset-0 bg-current opacity-10" />}
          <div className="scrubber-fill" />
        </div>
      )}
      {!disabled && (
        <span
          aria-hidden="true"
          className={cx(
            "scrubber-thumb",
            (waveBars || isWavy) && "wave-thumb",
            resolvedStyle === "standard" && "standard-thumb",
            resolvedStyle === "slim" && "slim-thumb",
            resolvedStyle === "liquid" && "liquid-thumb",
            alwaysShowThumb && !waveBars && !isWavy && "visible-thumb",
          )}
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
