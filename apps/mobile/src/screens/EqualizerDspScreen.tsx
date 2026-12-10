import { formatSampleRate, type GraceThemeTokens } from "@grace/client-runtime";
import type { ReplayGainMode } from "@grace/mobile-audio-native";
import { ArrowLeft, ChevronRight, Gauge } from "lucide-react-native";
import { ScrollView, Text, View } from "react-native";

import { IconPressable } from "../components/IconPressable.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { formatPlaybackRate } from "../lib/library.ts";
import { GRACE_SHAPE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";

const REPLAY_GAIN_OPTIONS: ReadonlyArray<{
  readonly id: ReplayGainMode;
  readonly label: string;
}> = [
  { id: "album", label: "Album" },
  { id: "track", label: "Track" },
  { id: "off", label: "Off" },
];

export interface EqualizerDspScreenProps {
  readonly onClose: () => void;
  readonly panelTokens?: GraceThemeTokens;
}

export function EqualizerDspScreen({ onClose, panelTokens }: EqualizerDspScreenProps) {
  const { controller, state, tokens: appTokens, insets, openSpeedSheet } = useGraceApp();
  const tokens = panelTokens ?? appTokens;

  const track = state.currentTrack;
  const sampleRateLabel = formatSampleRate(track?.sampleRateHz) ?? "Native";
  const codecLabel = track !== null ? track.codec.toUpperCase() : "Idle";
  const rgValue =
    state.replayGainMode === "album"
      ? track?.replayGainAlbumDb
      : state.replayGainMode === "track"
        ? track?.replayGainTrackDb
        : undefined;
  const rgLabel =
    rgValue !== undefined ? `${rgValue >= 0 ? "+" : ""}${rgValue.toFixed(2)} dB` : "None";

  const signalRows = [
    { label: "Source codec", value: codecLabel },
    { label: "Sample rate", value: sampleRateLabel },
    { label: "Applied ReplayGain", value: rgLabel },
    { label: "Output pipeline", value: "Media3 Direct" },
  ];

  return (
    <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: tokens.canvas }}>
      <View className="h-14 shrink-0 flex-row items-center px-4">
        <IconPressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          haptic="light"
          onPress={onClose}
          className="-ml-2 h-11 w-11 items-center justify-center"
        >
          <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
        </IconPressable>
        <Text
          numberOfLines={1}
          style={{ color: tokens.ink }}
          className="ml-1 flex-1 font-grace-bold text-title"
        >
          Audio & DSP
        </Text>
      </View>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, 24) + 16,
          gap: 20,
        }}
      >
        {/* ReplayGain */}
        <View className="gap-2">
          <Text style={{ color: tokens.inkMuted }} className="px-4 font-grace-medium text-sm">
            ReplayGain loudness
          </Text>
          <View
            style={{ borderRadius: GRACE_SHAPE.group, backgroundColor: tokens.card }}
            className="overflow-hidden p-2"
          >
            <View
              style={{ backgroundColor: tokens.surface, gap: 6 }}
              className="flex-row rounded-2xl p-1"
            >
              {REPLAY_GAIN_OPTIONS.map((opt) => {
                const active = state.replayGainMode === opt.id;
                return (
                  <RowPressable
                    key={opt.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    haptic="selection"
                    onPress={() => controller.setReplayGainMode(opt.id)}
                    style={{ backgroundColor: active ? tokens.elevated : "transparent" }}
                    className="h-12 flex-1 items-center justify-center rounded-xl"
                  >
                    <Text
                      style={{ color: active ? tokens.ink : tokens.inkSecondary }}
                      className={active ? "font-grace-bold text-xs" : "font-grace-medium text-xs"}
                    >
                      {opt.label}
                    </Text>
                  </RowPressable>
                );
              })}
            </View>
          </View>
          <Text
            style={{ color: tokens.inkMuted }}
            className="px-4 font-grace text-xs leading-[17px]"
          >
            Balances volume across albums or individual tracks without dynamic range compression.
          </Text>
        </View>

        {/* Streaming quality */}
        <View className="gap-2">
          <Text style={{ color: tokens.inkMuted }} className="px-4 font-grace-medium text-sm">
            Streaming quality
          </Text>
          <View
            style={{ borderRadius: GRACE_SHAPE.group, backgroundColor: tokens.card }}
            className="overflow-hidden p-2"
          >
            <View
              style={{ backgroundColor: tokens.surface, gap: 6 }}
              className="flex-row rounded-2xl p-1"
            >
              {(
                [
                  { id: "lan-wifi", label: "Lossless FLAC" },
                  { id: "cellular", label: "Opus 320 kbps" },
                ] as const
              ).map((opt) => {
                const active = state.network === opt.id;
                return (
                  <RowPressable
                    key={opt.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    haptic="selection"
                    onPress={() => controller.setNetworkProfile(opt.id)}
                    style={{ backgroundColor: active ? tokens.elevated : "transparent" }}
                    className="h-12 flex-1 items-center justify-center rounded-xl"
                  >
                    <Text
                      style={{ color: active ? tokens.ink : tokens.inkSecondary }}
                      className={active ? "font-grace-bold text-xs" : "font-grace-medium text-xs"}
                    >
                      {opt.label}
                    </Text>
                  </RowPressable>
                );
              })}
            </View>
          </View>
          <Text
            style={{ color: tokens.inkMuted }}
            className="px-4 font-grace text-xs leading-[17px]"
          >
            Stream full lossless FLAC or bandwidth-saving Opus 320 kbps.
          </Text>
        </View>

        {/* Speed dial */}
        <View className="gap-2">
          <Text style={{ color: tokens.inkMuted }} className="px-4 font-grace-medium text-sm">
            Playback speed
          </Text>
          <View
            style={{ borderRadius: GRACE_SHAPE.group, backgroundColor: tokens.card }}
            className="overflow-hidden"
          >
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Speed dial"
              haptic="light"
              onPress={openSpeedSheet}
            >
              <View className="min-h-[56px] flex-row items-center px-4 py-3" style={{ gap: 14 }}>
                <View className="w-6 shrink-0 items-center justify-center">
                  <Gauge size={18} color={tokens.accent} strokeWidth={1.9} />
                </View>
                <Text
                  numberOfLines={1}
                  style={{ color: tokens.ink }}
                  className="min-w-0 flex-1 font-grace-medium text-[15px]"
                >
                  Speed dial
                </Text>
                <Text
                  numberOfLines={1}
                  style={{ color: tokens.inkSecondary }}
                  className="font-grace text-sm"
                >
                  {formatPlaybackRate(state.playbackRate)}
                </Text>
                <ChevronRight size={18} color={tokens.inkMuted} strokeWidth={1.9} />
              </View>
            </RowPressable>
          </View>
        </View>

        {/* Active signal path */}
        <View className="gap-2">
          <Text style={{ color: tokens.inkMuted }} className="px-4 font-grace-medium text-sm">
            Active signal path
          </Text>
          <View
            style={{ borderRadius: GRACE_SHAPE.group, backgroundColor: tokens.card }}
            className="overflow-hidden"
          >
            {signalRows.map((row, idx) => (
              <View key={row.label}>
                {idx > 0 ? (
                  <View style={{ backgroundColor: tokens.border }} className="ml-4 h-[0.5px]" />
                ) : null}
                <View className="min-h-[54px] flex-row items-center justify-between px-4 py-3">
                  <Text style={{ color: tokens.ink }} className="font-grace-medium text-[15px]">
                    {row.label}
                  </Text>
                  <Text style={{ color: tokens.inkSecondary }} className="font-grace text-sm">
                    {row.value}
                  </Text>
                </View>
              </View>
            ))}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}
