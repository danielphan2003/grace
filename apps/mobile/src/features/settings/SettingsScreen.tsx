import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { GraceClientSnapshot } from "@grace/client-runtime";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { gracePlatform } from "../../platform/native.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import { getGraceStore, useAppVisible } from "../../state/graceStore.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import type { MaterialIconName } from "../../ui/MaterialIcon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { loadListeningStats } from "./ListeningStatsSheet.tsx";
import {
  filterSettingsEntries,
  formatEnvironmentsSummary,
  type InternalAudioCaptureStatus,
  parseInternalAudioCaptureStatus,
  type SettingsSearchEntry,
  summarizeAppearance,
  summarizeIntelligenceBrief,
  summarizeLyricsBrief,
  summarizeNowPlayingBrief,
  summarizePlaybackBrief,
  summarizeRecognitionBrief,
} from "./settings.logic.ts";

function useSettingsValue<T>(select: (state: GraceClientSnapshot) => T): T {
  const store = getGraceStore();
  return useSyncExternalStore(store.subscribe, () => select(store.getSnapshot()));
}

interface SettingsRowSpec extends SettingsSearchEntry {
  readonly icon: MaterialIconName;
  readonly onPress: () => void;
}

export function SettingsScreen(props: { readonly navigation: RootNavigationProp }) {
  const { navigation } = props;
  const theme = useTheme();
  const lyricsPrefs = useSettingsValue((state) => state.lyricsPrefs);
  const cellularLossless = useSettingsValue((state) => state.cellularLossless);
  const shuffleConfig = useSettingsValue((state) => state.shuffleConfig);
  const mlSettings = useSettingsValue((state) => state.mlSettings);
  const downloaded = useSettingsValue((state) => state.pinnedTrackIds.size);
  const environments = useSettingsValue((state) => state.environments);
  const canStreaming = useSettingsValue((state) => state.effectiveCapabilities.streaming);
  const { appearance, artworkStyle, seekbarStyle, speed } = useAppPrefs();
  const appVisible = useAppVisible();

  const [query, setQuery] = useState("");
  const [internalAudioStatus, setInternalAudioStatus] = useState<InternalAudioCaptureStatus | null>(
    () => {
      try {
        return parseInternalAudioCaptureStatus(gracePlatform().getInternalAudioCaptureStatus());
      } catch {
        return null;
      }
    },
  );

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- refreshes native PROJECT_MEDIA AppOp status whenever Grace returns to the foreground
  useEffect(() => {
    if (!appVisible) return;
    try {
      setInternalAudioStatus(
        parseInternalAudioCaptureStatus(gracePlatform().getInternalAudioCaptureStatus()),
      );
    } catch {
      // Keep last known status if native bridge is unavailable.
    }
  }, [appVisible]);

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
        section: "listening",
        icon: "headphones",
        title: "Playback",
        detail: summarizePlaybackBrief(cellularLossless, speed),
        keywords:
          "quality lossless normalization replaygain speed sleep timer offload dsp aac battery audio focus volume skip",
        onPress: () => navigation.navigate("SettingsPlayback"),
      },
      {
        id: "now-playing",
        section: "listening",
        icon: "album",
        title: "Now Playing",
        detail: summarizeNowPlayingBrief(artworkStyle, seekbarStyle),
        keywords: "artwork immersive normal auto seekbar waveform wavy slim liquid tap seek",
        onPress: () => navigation.navigate("SettingsNowPlaying"),
      },
      {
        id: "lyrics",
        section: "listening",
        icon: "lyrics",
        title: "Lyrics",
        detail: summarizeLyricsBrief(lyricsPrefs),
        keywords: "syllable sync font size alignment center left timing offset delay translation",
        onPress: () => navigation.navigate("SettingsLyrics"),
      },
      {
        id: "intelligence",
        section: "listening",
        icon: "auto_awesome",
        title: "Intelligence",
        detail: summarizeIntelligenceBrief(shuffleConfig, mlSettings),
        keywords:
          "shuffle smart recent favorites random ml machine learning suggestions auto skip federated privacy",
        onPress: () => navigation.navigate("SettingsIntelligence"),
      },
      {
        id: "storage",
        section: "library",
        icon: "offline_pin",
        title: "Downloads & Storage",
        detail:
          downloaded > 0
            ? `${downloaded} ${downloaded === 1 ? "song" : "songs"}`
            : "Cache & offline",
        keywords: "downloads pinned offline policy storage cache clear queue buffer",
        onPress: () => navigation.navigate("OfflinePolicy"),
      },
      {
        id: "appearance",
        section: "system",
        icon: "contrast",
        title: "Appearance",
        detail: summarizeAppearance(appearance),
        keywords: "theme dark light system material colors dynamic",
        onPress: () => navigation.navigate("SettingsAppearance"),
      },
    ];

    if (canStreaming) {
      rows.push({
        id: "stats",
        section: "library",
        icon: "bar_chart",
        title: "Listening stats",
        detail: "History & top tracks",
        keywords: "history top tracks artists plays stats listening",
        onPress: () => {
          loadListeningStats();
          navigation.navigate("ListeningStats");
        },
      });
    }

    rows.push({
      id: "environments",
      section: "connections",
      icon: "dns",
      title: "Environments",
      detail: envSummary,
      keywords: `server host local folders multi environment pair qr refresh sync disconnect logout ${envKeywords}`,
      onPress: () => navigation.navigate("SettingsEnvironments"),
    });

    rows.push({
      id: "providers",
      section: "connections",
      icon: "hearing",
      title: "Song recognition",
      detail: summarizeRecognitionBrief(internalAudioStatus),
      keywords:
        "song recognition providers shizuku adb appops project_media internal audio phone audio media projection songrec environment variables acrcloud audd acoustid shazam api key credentials humming",
      onPress: () => navigation.navigate("SettingsProviders"),
    });

    return rows;
  }, [
    cellularLossless,
    speed,
    artworkStyle,
    seekbarStyle,
    lyricsPrefs,
    shuffleConfig,
    mlSettings,
    appearance,
    downloaded,
    canStreaming,
    envSummary,
    envKeywords,
    internalAudioStatus,
    navigation,
  ]);

  const filtered = useMemo(() => filterSettingsEntries(entries, query), [entries, query]);

  const listeningRows = filtered.filter((row) => row.section === "listening");
  const libraryRows = filtered.filter((row) => row.section === "library");
  const connectionRows = filtered.filter((row) => row.section === "connections");
  const systemRows = filtered.filter((row) => row.section === "system");

  const renderRow = (row: SettingsRowSpec) => (
    <GroupedRow
      key={row.id}
      icon={row.icon}
      title={row.title}
      detail={row.detail}
      chevron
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
      />

      {listeningRows.length > 0 ? (
        <GroupedSection title="Listening">{listeningRows.map(renderRow)}</GroupedSection>
      ) : null}

      {libraryRows.length > 0 ? (
        <GroupedSection title="Library">{libraryRows.map(renderRow)}</GroupedSection>
      ) : null}

      {connectionRows.length > 0 ? (
        <GroupedSection title="Connections">{connectionRows.map(renderRow)}</GroupedSection>
      ) : null}

      {systemRows.length > 0 ? (
        <GroupedSection title="System">{systemRows.map(renderRow)}</GroupedSection>
      ) : null}

      {filtered.length === 0 ? (
        <View layout={{ paddingHorizontal: 24, paddingVertical: 48, alignItems: "center", gap: 6 }}>
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
            No matching settings
          </Text>
          <Text fontSize={13} color={theme.muted} textAlign="center">
            Try a different search term.
          </Text>
        </View>
      ) : null}
    </ScrollPage>
  );
}
