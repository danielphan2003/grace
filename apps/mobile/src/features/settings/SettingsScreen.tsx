import { useMemo, useState, useSyncExternalStore } from "react";
import type { GraceClientSnapshot } from "@grace/client-runtime";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import { getGraceStore, setLocalModeDismissed } from "../../state/graceStore.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import type { MaterialIconName } from "../../ui/MaterialIcon.tsx";
import { NavigationBar, type NavBarMenuItem } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { loadListeningStats } from "./ListeningStatsSheet.tsx";
import { requestPairingCode } from "./PairDeviceSheet.tsx";
import {
  filterSettingsEntries,
  formatEnvironmentsSummary,
  type SettingsSearchEntry,
  type SettingsSectionId,
  summarizeAppearance,
  summarizeLyricsBrief,
  summarizePlaybackBrief,
} from "./settings.logic.ts";

function useSettingsValue<T>(select: (state: GraceClientSnapshot) => T): T {
  const store = getGraceStore();
  return useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()));
}

interface SettingsRowSpec extends SettingsSearchEntry {
  readonly icon: MaterialIconName;
  readonly chevron?: boolean;
  readonly destructive?: boolean;
  readonly onPress?: () => void;
}

const SECTION_FILTERS: ReadonlyArray<{
  readonly id: SettingsSectionId;
  readonly title: string;
}> = [
  { id: "all", title: "All sections" },
  { id: "experience", title: "Playback & Display" },
  { id: "library", title: "Library & Devices" },
  { id: "server", title: "Environments" },
];

export function SettingsScreen(props: { readonly navigation: RootNavigationProp }) {
  const { navigation } = props;
  const theme = useTheme();
  const store = getGraceStore();
  const lyricsPrefs = useSettingsValue((state) => state.lyricsPrefs);
  const cellularLossless = useSettingsValue((state) => state.cellularLossless);
  const downloaded = useSettingsValue((state) => state.pinnedTrackIds.size);
  const queued = useSettingsValue((state) => state.queue.length);
  const connected = useSettingsValue((state) => state.connected);
  const environments = useSettingsValue((state) => state.environments);
  const canStreaming = useSettingsValue((state) => state.effectiveCapabilities.streaming);
  const syncing = useSettingsValue((state) => state.syncStatus === "syncing");
  const { appearance, artworkStyle } = useAppPrefs();

  const [cacheStatus, setCacheStatus] = useState("256 MB max");
  const [query, setQuery] = useState("");
  const [sectionFilter, setSectionFilter] = useState<SettingsSectionId>("all");

  const handleRefresh = () => {
    if (syncing) return;
    triggerHaptic("selection");
    void store.syncAll();
  };

  const handleClearCache = () => {
    triggerHaptic("selection");
    void store.clearStreamCache().then(
      () => setCacheStatus("Cleared"),
      () => setCacheStatus("Failed"),
    );
  };

  const handleClearQueue = () => {
    triggerHaptic("selection");
    store.clearQueue();
  };

  const handleDisconnect = () => {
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
          setLocalModeDismissed(false);
          store.disconnect();
        }
      },
    );
  };

  const envSummary = useMemo(() => formatEnvironmentsSummary(environments), [environments]);
  const envKeywords = useMemo(
    () =>
      environments
        .map((env) => `${env.name} ${env.serverUrl ?? ""}`)
        .join(" ")
        .trim(),
    [environments],
  );

  const entries = useMemo((): ReadonlyArray<SettingsRowSpec> => {
    const rows: SettingsRowSpec[] = [
      {
        id: "playback",
        section: "experience",
        icon: "headphones",
        title: "Playback & Now Playing",
        detail: summarizePlaybackBrief(cellularLossless, artworkStyle),
        keywords: "quality lossless shuffle artwork seekbar waveform immersive",
        chevron: true,
        onPress: () => navigation.navigate("SettingsPlayback"),
      },
      {
        id: "lyrics",
        section: "experience",
        icon: "lyrics",
        title: "Lyrics",
        detail: summarizeLyricsBrief(lyricsPrefs),
        keywords: "syllable sync font size alignment center left timing offset delay",
        chevron: true,
        onPress: () => navigation.navigate("SettingsLyrics"),
      },
      {
        id: "appearance",
        section: "experience",
        icon: "contrast",
        title: "Appearance",
        detail: summarizeAppearance(appearance),
        keywords: "theme dark light system material colors dynamic",
        chevron: true,
        onPress: () => navigation.navigate("SettingsAppearance"),
      },
    ];

    if (canStreaming || downloaded > 0) {
      rows.push({
        id: "offline",
        section: "library",
        icon: "offline_pin",
        title: "Offline downloads",
        detail: `${downloaded} ${downloaded === 1 ? "song" : "songs"}`,
        keywords: "downloads pinned offline policy storage",
        chevron: true,
        onPress: () => navigation.navigate("OfflinePolicy"),
      });
    }

    if (canStreaming) {
      rows.push(
        {
          id: "stats",
          section: "library",
          icon: "bar_chart",
          title: "Listening stats",
          keywords: "history top tracks artists plays",
          chevron: true,
          onPress: () => {
            loadListeningStats();
            navigation.navigate("ListeningStats");
          },
        },
        {
          id: "pair",
          section: "library",
          icon: "qr_code_2",
          title: "Pair another device",
          keywords: "qr code link phone tablet connect",
          chevron: true,
          onPress: () => {
            requestPairingCode();
            navigation.navigate("PairDevice");
          },
        },
      );
    }

    rows.push({
      id: "environments",
      section: "server",
      icon: "dns",
      title: "Environments",
      detail: envSummary,
      keywords: `server host local folders multi environment ${envKeywords}`,
      chevron: true,
      onPress: () => navigation.navigate("SettingsEnvironments"),
    });

    if (canStreaming && connected) {
      rows.push({
        id: "refresh",
        section: "server",
        icon: "refresh",
        title: "Refresh library",
        detail: syncing ? "Syncing..." : undefined,
        keywords: "sync reload tracks scan",
        onPress: handleRefresh,
      });
    }

    rows.push({
      id: "cache",
      section: "server",
      icon: "cleaning_services",
      title: "Clear cache",
      detail: cacheStatus,
      keywords: "audio stream buffer storage clear",
      onPress: handleClearCache,
    });

    if (queued > 0) {
      rows.push({
        id: "clear-queue",
        section: "server",
        icon: "clear_all",
        title: "Clear queue",
        detail: `${queued} ${queued === 1 ? "song" : "songs"}`,
        keywords: "up next playback queue reset",
        onPress: handleClearQueue,
      });
    }

    if (connected) {
      rows.push({
        id: "disconnect",
        section: "server",
        icon: "logout",
        title: "Disconnect",
        keywords: "sign out logout unpair server",
        destructive: true,
        onPress: handleDisconnect,
      });
    }

    return rows;
  }, [
    cellularLossless,
    artworkStyle,
    lyricsPrefs,
    appearance,
    canStreaming,
    downloaded,
    connected,
    envSummary,
    envKeywords,
    syncing,
    cacheStatus,
    queued,
    navigation,
  ]);

  const filtered = useMemo(
    () => filterSettingsEntries(entries, query, sectionFilter),
    [entries, query, sectionFilter],
  );

  const experienceRows = filtered.filter((row) => row.section === "experience");
  const libraryRows = filtered.filter((row) => row.section === "library");
  const serverRows = filtered.filter((row) => row.section === "server" && !row.destructive);
  const destructiveRows = filtered.filter((row) => row.destructive);

  const navFilters = useMemo(
    () =>
      SECTION_FILTERS.map((item) => ({
        id: item.id,
        title: item.title,
        group: "section",
        on: sectionFilter === item.id,
      })),
    [sectionFilter],
  );

  const quickMenuItems = useMemo((): ReadonlyArray<NavBarMenuItem> => {
    const items: NavBarMenuItem[] = [];
    if (canStreaming && connected) {
      items.push({
        id: "refresh",
        title: syncing ? "Syncing library..." : "Refresh library",
        icon: "refresh",
        disabled: syncing,
        onPress: handleRefresh,
      });
    }
    items.push({
      id: "clear-cache",
      title: "Clear audio cache",
      icon: "cleaning_services",
      onPress: handleClearCache,
    });
    if (queued > 0) {
      items.push({
        id: "clear-queue",
        title: "Clear queue",
        icon: "clear_all",
        disabled: false,
        onPress: handleClearQueue,
      });
    }
    return items;
  }, [canStreaming, connected, syncing, queued]);

  const renderRow = (row: SettingsRowSpec) => (
    <GroupedRow
      key={row.id}
      icon={row.icon}
      title={row.title}
      detail={row.detail}
      chevron={row.chevron}
      tint={row.destructive ? theme.danger : undefined}
      onPress={row.onPress}
    />
  );

  return (
    <ScrollPage gap={22} paddingTop={16}>
      <NavigationBar
        title="Settings"
        search={{
          placeholder: "Search settings",
          onChange: setQuery,
        }}
        filters={{
          title: "Filter settings",
          items: navFilters,
          onSelect: (id) => {
            const next = SECTION_FILTERS.find((item) => item.id === id)?.id;
            if (next) {
              triggerHaptic("selection");
              setSectionFilter(next);
            }
          },
        }}
        menu={{
          title: "Actions",
          items: quickMenuItems,
        }}
      />

      {experienceRows.length > 0 ? (
        <GroupedSection>{experienceRows.map(renderRow)}</GroupedSection>
      ) : null}

      {libraryRows.length > 0 ? (
        <GroupedSection>{libraryRows.map(renderRow)}</GroupedSection>
      ) : null}

      {serverRows.length > 0 ? (
        <GroupedSection title="Environments">{serverRows.map(renderRow)}</GroupedSection>
      ) : null}

      {destructiveRows.length > 0 ? (
        <GroupedSection>{destructiveRows.map(renderRow)}</GroupedSection>
      ) : null}

      {filtered.length === 0 ? (
        <View layout={{ paddingHorizontal: 24, paddingVertical: 48, alignItems: "center", gap: 6 }}>
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
            No matching settings
          </Text>
          <Text fontSize={13} color={theme.muted} textAlign="center">
            Try a different search term or section filter.
          </Text>
        </View>
      ) : null}
    </ScrollPage>
  );
}
