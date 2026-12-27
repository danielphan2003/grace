// @effect-diagnostics globalTimers:off -- metadata request timeout and cover-upgrade polling use short UI timers.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CoverUpgradeStatus } from "@grace/contracts";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { gracePlatform } from "../../platform/native.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import { getGraceStore, useAppVisible, useGraceSelector } from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import type { MaterialIconName } from "../../ui/MaterialIcon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { type NativeMenuAction, triggerHaptic } from "../../ui/uikit.ts";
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

interface SettingsRowMenuSpec {
  readonly title: string;
  readonly items: ReadonlyArray<NativeMenuAction>;
  readonly onSelect: (actionId: string) => void;
}

interface SettingsRowSpec extends SettingsSearchEntry {
  readonly icon: MaterialIconName;
  readonly chevron?: boolean;
  readonly onPress?: () => void;
  readonly menu?: SettingsRowMenuSpec;
}

const NOOP_PRESS = () => {};

export function SettingsScreen(props: { readonly navigation: RootNavigationProp }) {
  const { navigation } = props;
  const store = getGraceStore();
  const theme = useTheme();
  const lyricsPrefs = useGraceSelector((state) => state.lyricsPrefs);
  const cellularLossless = useGraceSelector((state) => state.cellularLossless);
  const shuffleConfig = useGraceSelector((state) => state.shuffleConfig);
  const mlSettings = useGraceSelector((state) => state.mlSettings);
  const downloaded = useGraceSelector((state) => state.pinnedTrackIds.size);
  const environments = useGraceSelector((state) => state.environments);
  const canStreaming = useGraceSelector((state) => state.effectiveCapabilities.streaming);
  const { appearance, artworkStyle, seekbarStyle, speed } = useAppPrefs();
  const appVisible = useAppVisible();

  const [query, setQuery] = useState("");
  const [coverStatus, setCoverStatus] = useState<CoverUpgradeStatus | null>(null);
  const [internalAudioStatus, setInternalAudioStatus] = useState<InternalAudioCaptureStatus | null>(
    () => {
      try {
        return parseInternalAudioCaptureStatus(gracePlatform().getInternalAudioCaptureStatus());
      } catch {
        return null;
      }
    },
  );

  const refreshCoverStatus = useCallback(() => {
    if (!canStreaming) return;
    void store
      .getCoverUpgradeStatus()
      .then((next) => {
        if (next) setCoverStatus(next);
      })
      .catch(() => {
        // Keep last known status when offline or non-admin.
      });
  }, [canStreaming, store]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- refreshes cover art upgrade count when Settings is active
  useEffect(() => {
    if (!appVisible || !canStreaming) return;
    refreshCoverStatus();
  }, [appVisible, canStreaming, refreshCoverStatus]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- polls cover upgrade status until the running sweep finishes
  useEffect(() => {
    if (!appVisible || !canStreaming || !coverStatus?.running) return;
    const timer = setInterval(refreshCoverStatus, 2_000);
    return () => clearInterval(timer);
  }, [appVisible, canStreaming, coverStatus?.running, refreshCoverStatus]);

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
        id: "cover-art",
        section: "library",
        icon: "album",
        chevron: false,
        title: "Cover art",
        detail: coverStatus?.running
          ? "Upgrading..."
          : coverStatus
            ? coverStatus.lowResCount > 0
              ? `${coverStatus.lowResCount} low-res`
              : "Up to date"
            : "High-res check",
        keywords: "cover art artwork low-res upgrade high-res quality",
        menu: {
          title: "Cover art",
          items: [
            {
              id: "upgrade",
              title: coverStatus?.running ? "Upgrading now..." : "Upgrade low-res covers",
              subtitle:
                coverStatus && coverStatus.lowResCount > 0
                  ? `${coverStatus.lowResCount} low-res cover${coverStatus.lowResCount === 1 ? "" : "s"} found`
                  : "Check for sharper official artwork",
              icon: "auto_awesome",
              disabled: Boolean(coverStatus?.running),
            },
            {
              id: "refresh",
              title: "Refresh status",
              icon: "refresh",
            },
          ],
          onSelect: (actionId) => {
            if (actionId === "upgrade") {
              triggerHaptic("selection");
              setCoverStatus((prev) => (prev ? { ...prev, running: true } : prev));
              void store
                .triggerCoverUpgrade()
                .then((next) => {
                  if (next) setCoverStatus(next);
                  triggerHaptic("confirm");
                })
                .catch(() => {
                  triggerHaptic("reject");
                  refreshCoverStatus();
                });
            } else if (actionId === "refresh") {
              triggerHaptic("selection");
              refreshCoverStatus();
            }
          },
        },
      });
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
    coverStatus,
    refreshCoverStatus,
    store,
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

  const renderRow = (row: SettingsRowSpec) => {
    const groupedRow = (
      <GroupedRow
        key={row.id}
        icon={row.icon}
        title={row.title}
        detail={row.detail}
        chevron={row.chevron ?? true}
        onPress={row.onPress ?? (row.menu ? NOOP_PRESS : undefined)}
      />
    );
    if (!row.menu) return groupedRow;
    return (
      <ContextMenu
        key={row.id}
        opensOnTap
        menuGravity="end"
        title={row.menu.title}
        items={row.menu.items}
        onSelect={row.menu.onSelect}
      >
        {groupedRow}
      </ContextMenu>
    );
  };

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
