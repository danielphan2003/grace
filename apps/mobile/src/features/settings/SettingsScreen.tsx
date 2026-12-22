import { useState, useSyncExternalStore } from "react";
import type { GraceClientSnapshot } from "@grace/client-runtime";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import { getGraceStore } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MaterialIcon, type MaterialIconName } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { loadListeningStats } from "./ListeningStatsSheet.tsx";
import { requestPairingCode } from "./PairDeviceSheet.tsx";
import {
  summarizeAppearance,
  summarizeLyricsPrefs,
  summarizePlaybackSettings,
} from "./settings.logic.ts";

function useSettingsValue<T>(select: (state: GraceClientSnapshot) => T): T {
  const store = getGraceStore();
  return useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()));
}

function SettingsRow(props: {
  readonly icon: MaterialIconName;
  readonly title: string;
  readonly subtitle?: string;
  readonly detail?: string;
  readonly chevron?: boolean;
  readonly destructive?: boolean;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const layout = {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 60,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  } as const;
  const content = (
    <>
      <View
        layout={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
        style={{
          background: props.destructive ? theme.errorContainer : theme.secondaryContainer,
          cornerRadius: 12,
        }}
      >
        <MaterialIcon
          name={props.icon}
          size={20}
          color={props.destructive ? theme.onErrorContainer : theme.onSecondaryContainer}
        />
      </View>
      <View layout={{ flex: 1, gap: 3 }}>
        <Text
          fontSize={15}
          fontWeight="medium"
          color={props.destructive ? theme.danger : theme.foreground}
          numberOfLines={2}
        >
          {props.title}
        </Text>
        {props.subtitle ? (
          <Text fontSize={13} color={theme.muted} numberOfLines={0}>
            {props.subtitle}
          </Text>
        ) : null}
      </View>
      {props.detail ? (
        <Text
          fontSize={13}
          color={theme.muted}
          textAlign="end"
          numberOfLines={2}
          layout={{ maxWidth: "40%" }}
        >
          {props.detail}
        </Text>
      ) : null}
      {props.chevron ? <MaterialIcon name="chevron_right" size={20} color={theme.muted} /> : null}
    </>
  );
  return props.onPress ? (
    <Pressable layout={layout} onPress={props.onPress}>
      {content}
    </Pressable>
  ) : (
    <View layout={layout}>{content}</View>
  );
}

export function SettingsScreen(props: { readonly navigation: RootNavigationProp }) {
  const { navigation } = props;
  const store = getGraceStore();
  const lyricsPrefs = useSettingsValue((state) => state.lyricsPrefs);
  const cellularLossless = useSettingsValue((state) => state.cellularLossless);
  const shuffleMode = useSettingsValue((state) => state.shuffleConfig.mode);
  const downloaded = useSettingsValue((state) => state.pinnedTrackIds.size);
  const queued = useSettingsValue((state) => state.queue.length);
  const serverUrl = useSettingsValue((state) => state.serverUrl);
  const syncing = useSettingsValue((state) => state.syncStatus === "syncing");
  const { appearance, artworkStyle } = useAppPrefs();
  const [cacheStatus, setCacheStatus] = useState("Up to 256 MB");

  return (
    <ScrollPage gap={24}>
      <GroupedSection title="Playback & Display">
        <SettingsRow
          icon="headphones"
          title="Playback & Now Playing"
          subtitle={summarizePlaybackSettings(cellularLossless, shuffleMode, artworkStyle)}
          chevron
          onPress={() => navigation.navigate("SettingsPlayback")}
        />
        <SettingsRow
          icon="lyrics"
          title="Lyrics"
          subtitle={summarizeLyricsPrefs(lyricsPrefs)}
          chevron
          onPress={() => navigation.navigate("SettingsLyrics")}
        />
        <SettingsRow
          icon="contrast"
          title="Appearance"
          subtitle="Dynamic album colors"
          detail={summarizeAppearance(appearance)}
          chevron
          onPress={() => navigation.navigate("SettingsAppearance")}
        />
      </GroupedSection>
      <GroupedSection title="Library & Devices">
        <SettingsRow
          icon="offline_pin"
          title="Offline downloads"
          detail={`${downloaded} ${downloaded === 1 ? "song" : "songs"}`}
          chevron
          onPress={() => navigation.navigate("OfflinePolicy")}
        />
        <SettingsRow
          icon="bar_chart"
          title="Listening stats"
          detail="Top tracks & artists"
          chevron
          onPress={() => {
            loadListeningStats();
            navigation.navigate("ListeningStats");
          }}
        />
        <SettingsRow
          icon="qr_code_2"
          title="Pair another device"
          subtitle="Generate a short-lived pairing code"
          chevron
          onPress={() => {
            requestPairingCode();
            navigation.navigate("PairDevice");
          }}
        />
      </GroupedSection>
      <GroupedSection title="Server & Storage">
        <SettingsRow icon="dns" title="Server" subtitle={serverUrl} />
        <SettingsRow
          icon="refresh"
          title="Refresh library"
          detail={syncing ? "Syncing..." : undefined}
          onPress={() => {
            if (syncing) return;
            triggerHaptic("selection");
            void store.syncAll();
          }}
        />
        <SettingsRow
          icon="cleaning_services"
          title="Clear cache"
          subtitle="Remove buffered audio"
          detail={cacheStatus}
          onPress={() => {
            triggerHaptic("selection");
            void store.clearStreamCache().then(
              () => setCacheStatus("Cleared"),
              () => setCacheStatus("Could not clear"),
            );
          }}
        />
        {queued > 0 ? (
          <SettingsRow
            icon="clear_all"
            title="Clear queue"
            detail={`${queued} ${queued === 1 ? "song" : "songs"}`}
            onPress={() => {
              triggerHaptic("selection");
              store.clearQueue();
            }}
          />
        ) : null}
        <SettingsRow
          icon="logout"
          title="Disconnect"
          destructive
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
