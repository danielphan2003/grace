import type { ReplayGainMode } from "@grace/client-runtime";
import { ScrollView, ScrollViewContent, Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceState } from "../state/graceStore.ts";
import { Pressable } from "../ui/Pressable.tsx";
import type { GracePalette } from "../ui/theme.ts";

export function SettingsScreen(props: { readonly palette: GracePalette }) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();
  const p = props.palette;

  const rgModes: ReadonlyArray<{ readonly id: ReplayGainMode; readonly label: string }> = [
    { id: "track", label: "Track" },
    { id: "album", label: "Album" },
    { id: "off", label: "Off" },
  ];

  return (
    <View
      layout={{ flex: 1 }}
      style={{
        background: {
          type: "linear-gradient",
          colors: [p.bgGradientTop, p.bgGradientBottom],
        },
      }}
    >
      <ScrollView layout={{ flex: 1 }}>
        <ScrollViewContent
          layout={{
            paddingTop: insets.top + 14,
            paddingBottom: insets.bottom + 36,
            paddingHorizontal: 18,
            gap: 18,
          }}
        >
          <Text fontSize={26} fontWeight="bold" color={p.ink}>
            Settings
          </Text>

          <View
            layout={{ padding: 16, gap: 8 }}
            style={{ background: p.surfaceElevated, cornerRadius: 16, borderColor: p.border }}
          >
            <Text fontSize={13} fontWeight="bold" color={p.inkMuted}>
              SERVER CONNECTION
            </Text>
            <Text fontSize={15} fontWeight="medium" color={p.ink}>
              {state.serverUrl}
            </Text>
            <Text fontSize={13} color={p.inkMuted}>
              {`Status: ${state.syncStatus} · ${state.tracks.length} tracks · ${state.pinnedTrackIds.size} offline`}
            </Text>
            <View layout={{ flexDirection: "row", gap: 10, marginTop: 6 }}>
              <Pressable
                onPress={() => void store.syncAll()}
                layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
                style={{ background: p.accent, cornerRadius: 10 }}
              >
                <Text fontSize={13} fontWeight="semibold" color={p.onAccent}>
                  Sync Library
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void store.api.triggerScan().then(() => store.syncAll())}
                layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
                style={{ background: p.surface, cornerRadius: 10 }}
              >
                <Text fontSize={13} fontWeight="semibold" color={p.ink}>
                  Rescan Server
                </Text>
              </Pressable>
            </View>
          </View>

          <View
            layout={{ padding: 16, gap: 10 }}
            style={{ background: p.surfaceElevated, cornerRadius: 16, borderColor: p.border }}
          >
            <Text fontSize={13} fontWeight="bold" color={p.inkMuted}>
              REPLAYGAIN NORMALIZATION
            </Text>
            <View layout={{ flexDirection: "row", gap: 8 }}>
              {rgModes.map((mode) => {
                const active = state.replayGainMode === mode.id;
                return (
                  <Pressable
                    key={mode.id}
                    onPress={() => store.setReplayGainMode(mode.id)}
                    layout={{ flex: 1, paddingVertical: 10, alignItems: "center" }}
                    style={{
                      background: active ? p.accent : p.surface,
                      cornerRadius: 10,
                    }}
                  >
                    <Text
                      fontSize={13}
                      fontWeight="semibold"
                      color={active ? p.onAccent : p.inkMuted}
                    >
                      {mode.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View
            layout={{ padding: 16, gap: 10 }}
            style={{ background: p.surfaceElevated, cornerRadius: 16, borderColor: p.border }}
          >
            <Text fontSize={13} fontWeight="bold" color={p.inkMuted}>
              LYRICS DEFAULTS
            </Text>
            <View layout={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <Pressable
                onPress={() =>
                  store.updateLyricsPrefs({ showRomanization: !state.lyricsPrefs.showRomanization })
                }
                layout={{ paddingHorizontal: 14, paddingVertical: 9, borderWidth: 1 }}
                style={{
                  background: state.lyricsPrefs.showRomanization ? p.accent : undefined,
                  borderColor: state.lyricsPrefs.showRomanization ? p.accent : p.border,
                  cornerRadius: 16,
                }}
              >
                <Text
                  fontSize={13}
                  fontWeight="semibold"
                  color={state.lyricsPrefs.showRomanization ? p.onAccent : p.inkMuted}
                >
                  {`${state.lyricsPrefs.showRomanization ? "✓ " : ""}Romanize`}
                </Text>
              </Pressable>

              <Pressable
                onPress={() =>
                  store.updateLyricsPrefs({ showTranslation: !state.lyricsPrefs.showTranslation })
                }
                layout={{ paddingHorizontal: 14, paddingVertical: 9, borderWidth: 1 }}
                style={{
                  background: state.lyricsPrefs.showTranslation ? p.accent : undefined,
                  borderColor: state.lyricsPrefs.showTranslation ? p.accent : p.border,
                  cornerRadius: 16,
                }}
              >
                <Text
                  fontSize={13}
                  fontWeight="semibold"
                  color={state.lyricsPrefs.showTranslation ? p.onAccent : p.inkMuted}
                >
                  {`${state.lyricsPrefs.showTranslation ? "✓ " : ""}Translation`}
                </Text>
              </Pressable>

              <Pressable
                onPress={() =>
                  store.updateLyricsPrefs({ syllableSync: !state.lyricsPrefs.syllableSync })
                }
                layout={{ paddingHorizontal: 14, paddingVertical: 9, borderWidth: 1 }}
                style={{
                  background: state.lyricsPrefs.syllableSync ? p.accent : undefined,
                  borderColor: state.lyricsPrefs.syllableSync ? p.accent : p.border,
                  cornerRadius: 16,
                }}
              >
                <Text
                  fontSize={13}
                  fontWeight="semibold"
                  color={state.lyricsPrefs.syllableSync ? p.onAccent : p.inkMuted}
                >
                  {`${state.lyricsPrefs.syllableSync ? "✓ " : ""}Syllables`}
                </Text>
              </Pressable>
            </View>
          </View>

          <Pressable
            onPress={() => store.disconnect()}
            layout={{ paddingVertical: 14, alignItems: "center" }}
            style={{ background: p.surfaceElevated, cornerRadius: 14, borderColor: p.danger }}
          >
            <Text fontSize={15} fontWeight="semibold" color={p.danger}>
              Sign Out & Unpair Device
            </Text>
          </Pressable>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
