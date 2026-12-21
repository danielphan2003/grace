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
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import {
  APPEARANCE_OPTIONS,
  formatSleepSummary,
  formatSpeedLabel,
  REPLAYGAIN_OPTIONS,
  SLEEP_OPTIONS,
  stepPlaybackSpeed,
} from "./settings.logic.ts";

export function PlaybackSheet(props: { readonly navigation: RootNavigationProp }) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const sleepMinutes = useSleepTimer();
  const {
    appearance,
    offlinePolicy,
    speed,
    cellularLossless,
    setAppearance,
    setSpeed,
    setCellularLossless,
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
  const activePolicyLabel = OFFLINE_POLICIES.find((p) => p.id === offlinePolicy)?.label ?? "Custom";

  return (
    <ScrollPage gap={18} paddingTop={6} paddingBottom={28}>
      <GroupedSection title="Playback">
        <View layout={{ padding: 16, gap: 14 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <View layout={{ gap: 2 }}>
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                Playback speed
              </Text>
              <Text fontSize={13} color={theme.muted}>
                {speed === 1 ? "Hardware offload active at 1x" : "Pitch-preserved tempo"}
              </Text>
            </View>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <M3Button
                variant="iconTonal"
                icon="remove"
                enabled={speed > 0.75}
                contentDescription="Decrease speed"
                onPress={() => {
                  triggerHaptic("selection");
                  setSpeed(stepPlaybackSpeed(speed, -1));
                }}
                layout={{ width: 40, height: 40 }}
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
                contentDescription="Increase speed"
                onPress={() => {
                  triggerHaptic("selection");
                  setSpeed(stepPlaybackSpeed(speed, 1));
                }}
                layout={{ width: 40, height: 40 }}
              />
            </View>
          </View>

          <View layout={{ gap: 8 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              ReplayGain
            </Text>
            <M3ButtonGroup
              items={REPLAYGAIN_OPTIONS.map((o) => ({ label: o.label }))}
              selectedIndex={replayGainIdx}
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
              items={SLEEP_OPTIONS.map((o) => ({ label: o.label }))}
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
          subtitle="Stream full FLAC on mobile data"
          accessory={
            <M3Switch
              checked={cellularLossless}
              onCheckedChange={(checked) => {
                triggerHaptic("selection");
                setCellularLossless(checked);
              }}
            />
          }
        />
      </GroupedSection>

      <GroupedSection title="Appearance">
        <View layout={{ padding: 16 }}>
          <M3ButtonGroup
            items={APPEARANCE_OPTIONS.map((o) => ({ label: o.label }))}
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
          detail={`${state.tracks.length} songs`}
          chevron
          onPress={() => props.navigation.navigate("ListeningStats")}
        />
        <GroupedRow
          icon="qr_code_2"
          title="Pair another device"
          chevron
          onPress={() => props.navigation.navigate("PairDevice")}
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
      </GroupedSection>

      <GroupedSection>
        <GroupedRow
          icon="logout"
          title="Disconnect server"
          subtitle={state.serverUrl || undefined}
          tint={theme.danger}
          onPress={() => {
            triggerHaptic("impact");
            props.navigation.goBack();
            store.disconnect();
          }}
        />
      </GroupedSection>
    </ScrollPage>
  );
}
