import { formatSampleRate } from "@grace/client-runtime";
import type { ReplayGainMode } from "@grace/mobile-audio-native";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { ArrowLeft, Gauge } from "lucide-react-native";
import { ScrollView, Text, View } from "react-native";

import { ListRow, ListSection } from "../components/ListSection.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { cn } from "../lib/cn.ts";
import { formatPlaybackRate } from "../lib/library.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type DspNav = NativeStackNavigationProp<GraceRootStackParamList, "EqualizerDsp">;

const REPLAY_GAIN_OPTIONS: ReadonlyArray<{
  readonly id: ReplayGainMode;
  readonly label: string;
}> = [
  { id: "album", label: "Album" },
  { id: "track", label: "Track" },
  { id: "off", label: "Off" },
];

export function EqualizerDspScreen() {
  const navigation = useNavigation<DspNav>();
  const { controller, state, tokens, insets, openSpeedSheet } = useGraceApp();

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

  return (
    <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
      <View className="h-14 shrink-0 flex-row items-center px-4">
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          haptic="light"
          onPress={() => navigation.goBack()}
          className="-ml-2 h-11 w-11 items-center justify-center rounded-full"
        >
          <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
        </RowPressable>
        <Text numberOfLines={1} className="ml-1 flex-1 font-grace-bold text-title text-ink">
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
        <ListSection
          title="ReplayGain loudness"
          footer="Balances volume across albums or individual tracks without dynamic range compression."
        >
          <View className="p-2">
            <View className="flex-row rounded-2xl bg-surface p-1" style={{ gap: 6 }}>
              {REPLAY_GAIN_OPTIONS.map((opt) => {
                const active = state.replayGainMode === opt.id;
                return (
                  <RowPressable
                    key={opt.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    haptic="selection"
                    onPress={() => controller.setReplayGainMode(opt.id)}
                    className={cn(
                      "h-12 flex-1 items-center justify-center rounded-xl",
                      active ? "bg-elevated" : "bg-transparent",
                    )}
                  >
                    <Text
                      className={cn(
                        "text-xs",
                        active
                          ? "font-grace-bold text-ink"
                          : "font-grace-medium text-ink-secondary",
                      )}
                    >
                      {opt.label}
                    </Text>
                  </RowPressable>
                );
              })}
            </View>
          </View>
        </ListSection>

        <ListSection
          title="Streaming quality"
          footer="Stream full lossless FLAC or bandwidth-saving Opus 320 kbps."
        >
          <View className="p-2">
            <View className="flex-row rounded-2xl bg-surface p-1" style={{ gap: 6 }}>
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
                    className={cn(
                      "h-12 flex-1 items-center justify-center rounded-xl",
                      active ? "bg-elevated" : "bg-transparent",
                    )}
                  >
                    <Text
                      className={cn(
                        "text-xs",
                        active
                          ? "font-grace-bold text-ink"
                          : "font-grace-medium text-ink-secondary",
                      )}
                    >
                      {opt.label}
                    </Text>
                  </RowPressable>
                );
              })}
            </View>
          </View>
        </ListSection>

        <ListSection title="Playback speed">
          <ListRow
            leading={<Gauge size={18} color={tokens.accent} strokeWidth={1.9} />}
            title="Speed dial"
            value={formatPlaybackRate(state.playbackRate)}
            showChevron
            tokens={tokens}
            onPress={openSpeedSheet}
          />
        </ListSection>

        <ListSection title="Active signal path">
          <ListRow title="Source codec" value={codecLabel} tokens={tokens} />
          <ListRow showDivider title="Sample rate" value={sampleRateLabel} tokens={tokens} />
          <ListRow showDivider title="Applied ReplayGain" value={rgLabel} tokens={tokens} />
          <ListRow showDivider title="Output pipeline" value="Media3 Direct" tokens={tokens} />
        </ListSection>
      </ScrollView>
    </View>
  );
}
