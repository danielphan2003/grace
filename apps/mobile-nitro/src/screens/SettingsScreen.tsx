import { useState } from "react";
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

  const [scanning, setScanning] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  const rgModes: ReadonlyArray<{ readonly id: ReplayGainMode; readonly label: string }> = [
    { id: "track", label: "Track" },
    { id: "album", label: "Album" },
    { id: "off", label: "Off" },
  ];

  const handleSync = async () => {
    setLocalError(null);
    setLocalNotice(null);
    try {
      await store.syncAll();
      setLocalNotice(`Library synced (${store.getSnapshot().tracks.length} tracks).`);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Could not sync library.");
    }
  };

  const handleRescan = async () => {
    if (scanning) return;
    setScanning(true);
    setLocalError(null);
    setLocalNotice(null);
    try {
      const summary = await store.api.triggerScan();
      await store.syncAll();
      setLocalNotice(
        `Server rescan complete (${store.getSnapshot().tracks.length} tracks, ${summary.indexedTracks} updated).`,
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Could not trigger library scan.");
    } finally {
      setScanning(false);
    }
  };

  const bannerMessage = localError ?? localNotice ?? state.statusMessage;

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

          {bannerMessage ? (
            <View
              layout={{
                paddingHorizontal: 14,
                paddingVertical: 10,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                borderWidth: 1,
              }}
              style={{
                background: p.surfaceElevated,
                cornerRadius: 12,
                borderColor: localError ? p.danger : p.border,
              }}
            >
              <Text fontSize={13} color={localError ? p.danger : p.inkMuted} layout={{ flex: 1 }}>
                {bannerMessage}
              </Text>
              <Pressable
                onPress={() => {
                  setLocalError(null);
                  setLocalNotice(null);
                  store.clearStatusMessage();
                }}
                layout={{ paddingHorizontal: 8, paddingVertical: 4 }}
              >
                <Text fontSize={12} fontWeight="semibold" color={p.inkMuted}>
                  Dismiss
                </Text>
              </Pressable>
            </View>
          ) : null}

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
                onPress={() => void handleSync()}
                layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
                style={{ background: p.accent, cornerRadius: 10 }}
              >
                <Text fontSize={13} fontWeight="semibold" color={p.onAccent}>
                  {state.syncStatus === "syncing" ? "Syncing..." : "Sync Library"}
                </Text>
              </Pressable>
              <Pressable
                disabled={scanning}
                onPress={() => void handleRescan()}
                layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
                style={{ background: p.surface, cornerRadius: 10, opacity: scanning ? 0.6 : 1 }}
              >
                <Text fontSize={13} fontWeight="semibold" color={p.ink}>
                  {scanning ? "Scanning..." : "Rescan Server"}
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
              {(
                [
                  {
                    key: "showBackgroundVoices",
                    label: "Background",
                    active: state.lyricsPrefs.showBackgroundVoices,
                  },
                  {
                    key: "syllableSync",
                    label: "Syllables",
                    active: state.lyricsPrefs.syllableSync,
                  },
                  {
                    key: "showRomanization",
                    label: "Romanize",
                    active: state.lyricsPrefs.showRomanization,
                  },
                  {
                    key: "showTranslation",
                    label: "Translation",
                    active: state.lyricsPrefs.showTranslation,
                  },
                ] as const
              ).map((item) => (
                <Pressable
                  key={item.key}
                  onPress={() => store.updateLyricsPrefs({ [item.key]: !item.active })}
                  layout={{ paddingHorizontal: 14, paddingVertical: 9, borderWidth: 1 }}
                  style={{
                    background: item.active ? p.accent : undefined,
                    borderColor: item.active ? p.accent : p.border,
                    cornerRadius: 16,
                  }}
                >
                  <Text
                    fontSize={13}
                    fontWeight="semibold"
                    color={item.active ? p.onAccent : p.inkMuted}
                  >
                    {`${item.active ? "✓ " : ""}${item.label}`}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>

          <Pressable
            onPress={() => store.disconnect()}
            layout={{ paddingVertical: 14, alignItems: "center", borderWidth: 1 }}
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
