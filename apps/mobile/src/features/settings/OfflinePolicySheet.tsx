import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import {
  getGraceStore,
  OFFLINE_POLICIES,
  useGraceState,
  useOfflineReconcileProgress,
} from "../../state/graceStore.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3WavyProgress } from "../../ui/M3WavyProgress.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";

export function OfflinePolicySheet() {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const progress = useOfflineReconcileProgress();
  const { offlinePolicy, setOfflinePolicy } = useAppPrefs();
  const [cacheStatus, setCacheStatus] = useState("256 MB max");

  const canDownload = state.effectiveCapabilities.streaming || state.pinnedTrackIds.size > 0;

  return (
    <ScrollPage gap={20}>
      {canDownload ? (
        <GroupedSection
          title="Auto-download policy"
          footer={`${state.pinnedTrackIds.size} ${state.pinnedTrackIds.size === 1 ? "song" : "songs"} currently saved offline on this device.`}
        >
          {OFFLINE_POLICIES.map((option) => {
            const selected = option.id === offlinePolicy;
            return (
              <GroupedRow
                key={option.id}
                title={option.label}
                subtitle={option.summary}
                selected={selected}
                accessory={
                  selected ? (
                    <MaterialIcon name="check" size={20} color={theme.onSecondaryContainer} />
                  ) : undefined
                }
                onPress={() => {
                  triggerHaptic("selection");
                  setOfflinePolicy(option.id);
                }}
              />
            );
          })}
        </GroupedSection>
      ) : null}

      {progress.active && progress.total > 0 ? (
        <GroupedSection title="Download progress">
          <View layout={{ padding: 16, gap: 10 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
              {`Saving ${progress.completed}/${progress.total}${progress.currentTitle ? ` · ${progress.currentTitle}` : ""}`}
            </Text>
            <M3WavyProgress progress={progress.completed / Math.max(1, progress.total)} wavy />
          </View>
        </GroupedSection>
      ) : null}

      <GroupedSection title="Storage">
        <GroupedRow
          icon="cleaning_services"
          title="Clear audio cache"
          detail={cacheStatus}
          onPress={() => {
            triggerHaptic("selection");
            void store.clearStreamCache().then(
              () => setCacheStatus("Cleared"),
              () => setCacheStatus("Failed"),
            );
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

      {canDownload ? (
        <M3Button
          variant="outlined"
          label="Clear all offline downloads"
          icon="cleaning_services"
          enabled={state.pinnedTrackIds.size > 0}
          onPress={() => {
            showNativeMenu(
              "Clear all offline downloads?",
              [
                {
                  id: "clear",
                  title: "Remove all downloaded songs",
                  subtitle: "Songs remain available when online",
                  icon: "cleaning_services",
                  destructive: true,
                },
              ],
              (actionId) => {
                if (actionId === "clear") {
                  triggerHaptic("impact");
                  setOfflinePolicy("custom");
                  void store.clearOfflinePins();
                }
              },
            );
          }}
        />
      ) : null}
    </ScrollPage>
  );
}
