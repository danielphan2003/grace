import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import {
  getGraceStore,
  OFFLINE_POLICIES,
  setSleepTimer,
  useGraceState,
  useSleepTimer,
} from "../../state/graceStore.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { M3Switch } from "../../ui/M3Switch.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { loadListeningStats } from "./ListeningStatsSheet.tsx";
import { requestPairingCode } from "./PairDeviceSheet.tsx";
import {
  APPEARANCE_OPTIONS,
  ARTWORK_STYLE_OPTIONS,
  formatSleepSummary,
  formatSpeedLabel,
  REPLAYGAIN_OPTIONS,
  SEEKBAR_STYLE_OPTIONS,
  SLEEP_OPTIONS,
  stepPlaybackSpeed,
} from "./settings.logic.ts";

export function PlaybackSheet(props: { readonly navigation: RootNavigationProp }) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const sleepMinutes = useSleepTimer();
  const [cacheCleared, setCacheCleared] = useState(false);
  const {
    appearance,
    offlinePolicy,
    speed,
    ignoreAudioFocus,
    artworkStyle,
    seekbarStyle,
    tapArtworkSideToSeek,
    setAppearance,
    setSpeed,
    setIgnoreAudioFocus,
    setArtworkStyle,
    setSeekbarStyle,
    setTapArtworkSideToSeek,
  } = useAppPrefs();

  const replayGainIdx = Math.max(
    0,
    REPLAYGAIN_OPTIONS.findIndex((opt) => opt.mode === state.replayGainMode),
  );
  const sleepIdx = Math.max(
    0,
    SLEEP_OPTIONS.findIndex((opt) => opt.minutes === sleepMinutes),
  );
  const appearanceIdx = Math.max(
    0,
    APPEARANCE_OPTIONS.findIndex((opt) => opt.pref === appearance),
  );
  const artworkIdx = Math.max(
    0,
    ARTWORK_STYLE_OPTIONS.findIndex((opt) => opt.style === artworkStyle),
  );
  const seekbarIdx = Math.max(
    0,
    SEEKBAR_STYLE_OPTIONS.findIndex((opt) => opt.style === seekbarStyle),
  );
  const activePolicyLabel = OFFLINE_POLICIES.find((p) => p.id === offlinePolicy)?.label ?? "Custom";

  return (
    <ScrollPage
      sheet
      gap={14}
      paddingTop={4}
      paddingBottom={20}
      header={<SheetHeader title="Settings" onClose={() => props.navigation.goBack()} />}
    >
      <GroupedSection title="Playback">
        <View layout={{ padding: 16, gap: 14 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                Playback speed
              </Text>
              <Text fontSize={13} color={theme.muted} numberOfLines={2}>
                {speed === 1 ? "Audio offload preferred at 1x" : "Pitch-preserved tempo"}
              </Text>
            </View>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <M3Button
                variant="iconTonal"
                icon="remove"
                enabled={speed > 0.75}
                contentDescription="Decrease playback speed"
                onPress={() => {
                  triggerHaptic("selection");
                  setSpeed(stepPlaybackSpeed(speed, -1));
                }}
              />
              <Text
                fontSize={15}
                fontWeight="bold"
                color={theme.foreground}
                textAlign="center"
                layout={{ minWidth: 44 }}
              >
                {formatSpeedLabel(speed)}
              </Text>
              <M3Button
                variant="iconTonal"
                icon="add"
                enabled={speed < 2}
                contentDescription="Increase playback speed"
                onPress={() => {
                  triggerHaptic("selection");
                  setSpeed(stepPlaybackSpeed(speed, 1));
                }}
              />
            </View>
          </View>

          <View layout={{ gap: 8 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              ReplayGain
            </Text>
            <M3ButtonGroup
              items={REPLAYGAIN_OPTIONS.map((o) => ({
                label: o.label,
                contentDescription: `ReplayGain: ${o.label}`,
              }))}
              selectedIndex={replayGainIdx}
              scrollable
              onSelect={(idx) => {
                const picked = REPLAYGAIN_OPTIONS[idx];
                if (picked) {
                  triggerHaptic("selection");
                  store.setReplayGainMode(picked.mode);
                }
              }}
            />
          </View>

          <View layout={{ gap: 8 }}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                Sleep timer
              </Text>
              <Text fontSize={13} color={theme.muted}>
                {formatSleepSummary(sleepMinutes)}
              </Text>
            </View>
            <M3ButtonGroup
              items={SLEEP_OPTIONS.map((o) => ({
                label: o.label,
                contentDescription: `Sleep timer: ${o.label === "End" ? "End of song" : o.label}`,
              }))}
              selectedIndex={sleepIdx}
              scrollable
              onSelect={(idx) => {
                const picked = SLEEP_OPTIONS[idx];
                if (picked) {
                  triggerHaptic("selection");
                  setSleepTimer(picked.minutes);
                }
              }}
            />
          </View>
        </View>

        <GroupedRow
          icon="signal_cellular_alt"
          title="Lossless over cellular"
          subtitle="Stream full FLAC on mobile data, otherwise 128k Opus"
          onPress={() => {
            triggerHaptic("selection");
            store.setCellularLossless(!state.cellularLossless);
          }}
          accessory={
            <M3Switch
              checked={state.cellularLossless}
              contentDescription="Lossless over cellular"
              onCheckedChange={(checked) => {
                triggerHaptic("selection");
                store.setCellularLossless(checked);
              }}
            />
          }
        />

        <GroupedRow
          icon="headphones"
          title="Ignore audio focus"
          subtitle="Keep playing when other apps play audio"
          onPress={() => {
            triggerHaptic("selection");
            setIgnoreAudioFocus(!ignoreAudioFocus);
          }}
          accessory={
            <M3Switch
              checked={ignoreAudioFocus}
              contentDescription="Ignore audio focus"
              onCheckedChange={(checked) => {
                triggerHaptic("selection");
                setIgnoreAudioFocus(checked);
              }}
            />
          }
        />
      </GroupedSection>

      <GroupedSection title="Now Playing">
        <View layout={{ padding: 16, gap: 14 }}>
          <View layout={{ gap: 8 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              Artwork
            </Text>
            <M3ButtonGroup
              items={ARTWORK_STYLE_OPTIONS.map((o) => ({
                label: o.label,
                contentDescription: `Artwork style: ${o.label}`,
              }))}
              selectedIndex={artworkIdx}
              onSelect={(idx) => {
                const picked = ARTWORK_STYLE_OPTIONS[idx];
                if (picked) {
                  triggerHaptic("selection");
                  setArtworkStyle(picked.style);
                }
              }}
            />
          </View>

          <View layout={{ gap: 8 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              Seekbar style
            </Text>
            <M3ButtonGroup
              items={SEEKBAR_STYLE_OPTIONS.map((o) => ({
                label: o.label,
                contentDescription: `Seekbar style: ${o.label}`,
              }))}
              selectedIndex={seekbarIdx}
              scrollable
              onSelect={(idx) => {
                const picked = SEEKBAR_STYLE_OPTIONS[idx];
                if (picked) {
                  triggerHaptic("selection");
                  setSeekbarStyle(picked.style);
                }
              }}
            />
          </View>
        </View>

        <GroupedRow
          icon="tune"
          title="Tap artwork sides to seek"
          subtitle="Tap left or right side of cover art to seek 10s"
          onPress={() => {
            triggerHaptic("selection");
            setTapArtworkSideToSeek(!tapArtworkSideToSeek);
          }}
          accessory={
            <M3Switch
              checked={tapArtworkSideToSeek}
              contentDescription="Tap artwork sides to seek"
              onCheckedChange={(checked) => {
                triggerHaptic("selection");
                setTapArtworkSideToSeek(checked);
              }}
            />
          }
        />
      </GroupedSection>

      <GroupedSection title="Lyrics">
        <View layout={{ padding: 16, gap: 14 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                Timing offset
              </Text>
              <Text fontSize={13} color={theme.muted} numberOfLines={2}>
                Shift synced lyrics earlier or later
              </Text>
            </View>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <M3Button
                variant="iconTonal"
                icon="remove"
                enabled={state.lyricsOffsetMs > -10_000}
                contentDescription="Shift lyrics 100 ms earlier"
                onPress={() => {
                  triggerHaptic("selection");
                  store.setLyricsOffsetMs(state.lyricsOffsetMs - 100);
                }}
              />
              <Pressable
                disabled={state.lyricsOffsetMs === 0}
                onPress={() => {
                  triggerHaptic("selection");
                  store.setLyricsOffsetMs(0);
                }}
                layout={{
                  minWidth: 64,
                  minHeight: 36,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                style={{ cornerRadius: 10 }}
              >
                <Text fontSize={14} fontWeight="bold" color={theme.foreground} textAlign="center">
                  {state.lyricsOffsetMs > 0
                    ? `+${state.lyricsOffsetMs} ms`
                    : `${state.lyricsOffsetMs} ms`}
                </Text>
              </Pressable>
              <M3Button
                variant="iconTonal"
                icon="add"
                enabled={state.lyricsOffsetMs < 10_000}
                contentDescription="Shift lyrics 100 ms later"
                onPress={() => {
                  triggerHaptic("selection");
                  store.setLyricsOffsetMs(state.lyricsOffsetMs + 100);
                }}
              />
            </View>
          </View>

          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                Text size
              </Text>
              <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                Default 24 px
              </Text>
            </View>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <M3Button
                variant="iconTonal"
                icon="remove"
                enabled={state.lyricsPrefs.fontSizePx > 16}
                contentDescription="Decrease lyrics text size"
                onPress={() => {
                  triggerHaptic("selection");
                  store.updateLyricsPrefs({
                    fontSizePx: Math.max(16, state.lyricsPrefs.fontSizePx - 2),
                  });
                }}
              />
              <Text
                fontSize={14}
                fontWeight="bold"
                color={theme.foreground}
                textAlign="center"
                layout={{ minWidth: 52 }}
              >
                {`${state.lyricsPrefs.fontSizePx} px`}
              </Text>
              <M3Button
                variant="iconTonal"
                icon="add"
                enabled={state.lyricsPrefs.fontSizePx < 34}
                contentDescription="Increase lyrics text size"
                onPress={() => {
                  triggerHaptic("selection");
                  store.updateLyricsPrefs({
                    fontSizePx: Math.min(34, state.lyricsPrefs.fontSizePx + 2),
                  });
                }}
              />
            </View>
          </View>
        </View>

        <GroupedRow
          icon="lyrics"
          title="Center lyrics text"
          subtitle="Center lead lines while keeping duets right-aligned"
          onPress={() => {
            triggerHaptic("selection");
            store.updateLyricsPrefs({ centerText: !state.lyricsPrefs.centerText });
          }}
          accessory={
            <M3Switch
              checked={state.lyricsPrefs.centerText}
              contentDescription="Center lyrics text"
              onCheckedChange={(checked) => {
                triggerHaptic("selection");
                store.updateLyricsPrefs({ centerText: checked });
              }}
            />
          }
        />
      </GroupedSection>

      <GroupedSection title="Appearance">
        <View layout={{ padding: 16 }}>
          <M3ButtonGroup
            items={APPEARANCE_OPTIONS.map((o) => ({
              label: o.label,
              contentDescription: `Appearance: ${o.label}`,
            }))}
            selectedIndex={appearanceIdx}
            onSelect={(idx) => {
              const picked = APPEARANCE_OPTIONS[idx];
              if (picked) {
                triggerHaptic("selection");
                setAppearance(picked.pref);
              }
            }}
          />
        </View>
      </GroupedSection>

      <GroupedSection title="Library & Device">
        <GroupedRow
          icon="offline_pin"
          title="Offline downloads"
          detail={activePolicyLabel}
          chevron
          onPress={() => props.navigation.navigate("OfflinePolicy")}
        />
        <GroupedRow
          icon="bar_chart"
          title="Listening stats"
          detail={`${state.tracks.length} ${state.tracks.length === 1 ? "song" : "songs"}`}
          chevron
          onPress={() => {
            loadListeningStats();
            props.navigation.navigate("ListeningStats");
          }}
        />
        <GroupedRow
          icon="qr_code_2"
          title="Pair another device"
          chevron
          onPress={() => {
            requestPairingCode();
            props.navigation.navigate("PairDevice");
          }}
        />
        <GroupedRow
          icon="sync"
          title="Sync library now"
          detail={state.syncStatus === "syncing" ? "Syncing..." : undefined}
          onPress={() => {
            triggerHaptic("selection");
            void store.syncAll();
          }}
        />
        <GroupedRow
          icon="cleaning_services"
          title="Clear streaming cache"
          subtitle="Remove buffered audio chunks"
          detail={cacheCleared ? "Cleared" : "Up to 256 MB"}
          onPress={() => {
            triggerHaptic("selection");
            void store.clearStreamCache().then(() => setCacheCleared(true));
          }}
        />
        {state.queue.length > 0 ? (
          <GroupedRow
            icon="clear_all"
            title="Clear playback queue"
            detail={`${state.queue.length} ${state.queue.length === 1 ? "song" : "songs"}`}
            onPress={() => {
              triggerHaptic("selection");
              store.clearQueue();
            }}
          />
        ) : null}
      </GroupedSection>

      <GroupedSection>
        <GroupedRow
          icon="logout"
          title="Disconnect server"
          subtitle={state.serverUrl || undefined}
          tint={theme.danger}
          onPress={() => {
            showNativeMenu(
              "Disconnect server?",
              [
                {
                  id: "disconnect",
                  title: "Disconnect",
                  subtitle: "You will need to pair again to reconnect",
                  icon: "logout",
                  destructive: true,
                },
              ],
              (actionId) => {
                if (actionId === "disconnect") {
                  triggerHaptic("impact");
                  props.navigation.goBack();
                  store.disconnect();
                }
              },
            );
          }}
        />
      </GroupedSection>
    </ScrollPage>
  );
}
