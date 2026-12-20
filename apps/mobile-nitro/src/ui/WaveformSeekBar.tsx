import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  TapGestureRecognizer,
  Text,
  View,
} from "nitro-ui-renderer";
import { MaterialIcon } from "./MaterialIcon.tsx";
import { Pressable } from "./Pressable.tsx";
import type { GracePalette } from "./theme.ts";

const BAR_COUNT = 64;
const MAX_UP_DP = 17.5;
const MAX_DOWN_DP = 6.8;
const MIN_BAR_DP = 1.5;

/**
 * Exact 1:1 port of Compose Listen.kt `generateWaveformBars(seed, count)`.
 */
function waveformBars(seed: string, count: number = BAR_COUNT): ReadonlyArray<number> {
  if (count <= 0) return [];
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
  }
  let state = h === 0 ? 0x9e3779b9 | 0 : h;
  const nextFloat = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 1) & 0x7fffffff) / 0x7fffffff;
  };
  const phase1 = nextFloat() * 6.2831855;
  const phase2 = nextFloat() * 6.2831855;
  const phase3 = nextFloat() * 6.2831855;
  const peakCenter = 0.56 + nextFloat() * 0.18;
  const raw: number[] = [];
  for (let i = 0; i < count; i++) raw.push(nextFloat());
  const smooth: number[] = [];
  for (let i = 0; i < count; i++) {
    const a = raw[Math.max(0, i - 1)]!;
    const b = raw[i]!;
    const c = raw[Math.min(count - 1, i + 1)]!;
    smooth.push(a * 0.25 + b * 0.5 + c * 0.25);
  }
  const smoothstep = (edge0: number, edge1: number, x: number): number => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const t = count === 1 ? 0.5 : i / (count - 1);
    const intro = 0.34 + 0.66 * smoothstep(0, 0.09, t);
    const outro = 0.3 + 0.7 * smoothstep(1, 0.89, t);
    const phrase =
      0.54 +
      0.2 * Math.sin(t * 13.2 + phase1) +
      0.13 * Math.sin(t * 27.6 + phase2) +
      0.07 * Math.cos(t * 43.0 + phase3);
    const d = (t - peakCenter) / 0.22;
    const climax = 0.15 * Math.exp(-d * d);
    const detail = (smooth[i]! - 0.5) * 0.42;
    out.push(Math.max(0.16, Math.min(1, (phrase + climax + detail) * intro * outro)));
  }
  return out;
}

export function formatClock(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export interface OnDemandBadgeInfo {
  readonly codecLabel: string;
  readonly upgradeStatus?: string;
}

/**
 * Exact Compose `GraceSeekBar` from Listen.kt:
 * 64 mirrored-reflection waveform bars (tall top bar + shorter faded reflection below),
 * tap-and-drag scrubbing, left current time, centered FLAC/codec badge, right total duration.
 */
export function WaveformSeekBar({
  songId,
  positionMs,
  durationMs,
  width,
  codecBadge,
  isUpgradeable = false,
  palette,
  onSeek,
  onOpenSource,
}: {
  readonly songId: string;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly width: number;
  readonly codecBadge: string;
  readonly isUpgradeable?: boolean;
  readonly palette: GracePalette;
  readonly onSeek: (ms: number) => void;
  readonly onOpenSource?: () => void;
}) {
  const bars = useMemo(() => waveformBars(songId, BAR_COUNT), [songId]);
  const [scrubFraction, setScrubFraction] = useState<number | null>(null);
  const dragOriginFractionRef = useRef<number>(0);

  const safeDuration = Math.max(0, durationMs);
  const liveFraction = safeDuration > 0 ? Math.max(0, Math.min(1, positionMs / safeDuration)) : 0;
  const shownFraction = scrubFraction ?? liveFraction;
  const shownMs = Math.round(shownFraction * safeDuration);

  const callbacksRef = useRef({
    width,
    safeDuration,
    liveFraction,
    onSeek,
  });
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps pan recognizer callbacks aligned with latest width and duration
  useLayoutEffect(() => {
    callbacksRef.current = { width, safeDuration, liveFraction, onSeek };
  });

  const panGesture = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.onPan = (recognizer, view) => {
      const {
        width: barW,
        safeDuration: dur,
        liveFraction: live,
        onSeek: seek,
      } = callbacksRef.current;
      if (dur <= 0 || barW <= 0) return;
      const delta = recognizer.translation(view).x;
      if (recognizer.state === GestureRecognizerState.Began) {
        dragOriginFractionRef.current = live;
      }
      const nextFraction = Math.max(0, Math.min(1, dragOriginFractionRef.current + delta / barW));
      if (
        recognizer.state === GestureRecognizerState.Began ||
        recognizer.state === GestureRecognizerState.Changed
      ) {
        setScrubFraction(nextFraction);
      } else if (recognizer.state === GestureRecognizerState.Ended) {
        setScrubFraction(null);
        seek(Math.round(nextFraction * dur));
      } else {
        setScrubFraction(null);
      }
    };
    return [pan];
  }, []);

  const barTaps = useMemo(
    () =>
      Array.from({ length: BAR_COUNT }, (_, idx) => {
        const tap = new TapGestureRecognizer();
        tap.onTap = () => {
          const { safeDuration: dur, onSeek: seek } = callbacksRef.current;
          if (dur > 0) {
            seek(Math.round((idx / (BAR_COUNT - 1)) * dur));
          }
        };
        return [tap];
      }),
    [],
  );

  const playedColor = palette.accent;
  const unplayedColor = `${palette.quiet.slice(0, 7)}66`;
  const playedReflect = `${palette.accent.slice(0, 7)}57`;
  const unplayedReflect = `${palette.quiet.slice(0, 7)}26`;
  const slotWidth = width / BAR_COUNT;
  const barWidth = Math.max(1.8, Math.min(2.6, slotWidth * 0.56));
  const playedIndex = shownFraction * (BAR_COUNT - 1);

  return (
    <View layout={{ width: "100%", gap: 4 }}>
      {/* Interactive mirrored-reflection waveform track */}
      <View
        gestureRecognizers={panGesture}
        layout={{
          width: "100%",
          height: 46,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        {bars.map((amp, idx) => {
          const isPlayed = idx <= playedIndex;
          const upH = Math.max(MIN_BAR_DP, amp * MAX_UP_DP);
          const downH = Math.max(MIN_BAR_DP, amp * MAX_DOWN_DP);
          return (
            <View
              key={idx}
              gestureRecognizers={barTaps[idx]}
              layout={{
                width: slotWidth,
                height: 46,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {/* Upper wave bar aligned to mirror baseline */}
              <View
                layout={{
                  height: MAX_UP_DP + 4,
                  justifyContent: "flex-end",
                  alignItems: "center",
                }}
              >
                <View
                  layout={{ width: barWidth, height: upH }}
                  style={{
                    background: isPlayed ? playedColor : unplayedColor,
                    cornerRadius: barWidth / 2,
                  }}
                />
              </View>
              {/* Mirror gap */}
              <View layout={{ height: 1 }} />
              {/* Reflected lower wave bar */}
              <View
                layout={{
                  height: MAX_DOWN_DP + 4,
                  justifyContent: "flex-start",
                  alignItems: "center",
                }}
              >
                <View
                  layout={{ width: barWidth, height: downH }}
                  style={{
                    background: isPlayed ? playedReflect : unplayedReflect,
                    cornerRadius: barWidth / 2,
                  }}
                />
              </View>
            </View>
          );
        })}
      </View>

      {/* Current time | FLAC / source badge | Total duration */}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingTop: 2,
        }}
      >
        <Text fontSize={12} fontWeight="medium" color={palette.quiet}>
          {formatClock(shownMs)}
        </Text>

        {codecBadge.length > 0 ? (
          onOpenSource ? (
            <Pressable
              onPress={onOpenSource}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 10,
                paddingVertical: 3,
              }}
              style={{
                background: isUpgradeable ? palette.primarySoft : palette.panelSoft,
                cornerRadius: 8,
                cornerCurve: "continuous",
              }}
            >
              {isUpgradeable ? (
                <MaterialIcon name="auto_awesome" size={12} color={palette.accent} />
              ) : null}
              <Text
                fontSize={11}
                fontWeight="semibold"
                color={isUpgradeable ? palette.accent : palette.quiet}
              >
                {codecBadge}
              </Text>
            </Pressable>
          ) : (
            <View
              layout={{
                paddingHorizontal: 10,
                paddingVertical: 3,
              }}
              style={{
                background: palette.panelSoft,
                cornerRadius: 8,
                cornerCurve: "continuous",
              }}
            >
              <Text fontSize={11} fontWeight="semibold" color={palette.quiet}>
                {codecBadge}
              </Text>
            </View>
          )
        ) : (
          <View />
        )}

        <Text fontSize={12} fontWeight="medium" color={palette.quiet}>
          {formatClock(safeDuration)}
        </Text>
      </View>
    </View>
  );
}
