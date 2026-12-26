// @effect-diagnostics globalDate:off -- reads local timezone offset for daily listening streak alignment.
import { useMemo, useSyncExternalStore } from "react";
import type { ListeningStatsRange, ListeningStatsResponse } from "@grace/contracts";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, shallowEqualRecord, useGraceSelector } from "../../state/graceStore.ts";
import { CopyableText } from "../../ui/CopyableText.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import {
  buildTopTrackLookup,
  selectListeningStatsState,
  summarizeLibraryStats,
} from "./settings.logic.ts";
import { createSnapshotStore } from "./snapshotStore.ts";

const RANGES: ReadonlyArray<{ readonly id: ListeningStatsRange; readonly label: string }> = [
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "90d", label: "90d" },
  { id: "all", label: "All" },
];

interface ListeningStatsSnapshot {
  readonly range: ListeningStatsRange;
  readonly stats: ListeningStatsResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
}

const statsStore = createSnapshotStore<ListeningStatsSnapshot>({
  range: "30d",
  stats: null,
  loading: false,
  error: null,
});
let statsReqSeq = 0;

export function loadListeningStats(
  range: ListeningStatsRange = statsStore.getSnapshot().range,
): void {
  const seq = ++statsReqSeq;
  statsStore.emit({
    range,
    stats: statsStore.getSnapshot().stats,
    loading: true,
    error: null,
  });
  const tzOffsetMin = -new Date().getTimezoneOffset();
  void getGraceStore()
    .loadListeningStats(range, tzOffsetMin)
    .then((data) => {
      if (seq !== statsReqSeq) return;
      if (!data) {
        statsStore.emit({
          range,
          stats: statsStore.getSnapshot().stats,
          loading: false,
          error: "Listening stats are unavailable offline or on local-only libraries.",
        });
        return;
      }
      statsStore.emit({ range, stats: data, loading: false, error: null });
    })
    .catch((err: unknown) => {
      if (seq !== statsReqSeq) return;
      statsStore.emit({
        range,
        stats: statsStore.getSnapshot().stats,
        loading: false,
        error: err instanceof Error ? err.message : "Could not load stats",
      });
    });
}

function formatListenDuration(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function formatPercent(ratio: number): string {
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

function formatLabel(value: string): string {
  return value
    .split("_")
    .map((part) => (part.length > 0 ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(" ");
}

export function ListeningStatsSheet(props: { readonly navigation: RootNavigationProp }) {
  const store = getGraceStore();
  const state = useGraceSelector(selectListeningStatsState, shallowEqualRecord);
  const theme = useTheme();
  const { range, stats, loading, error } = useSyncExternalStore(
    statsStore.subscribe,
    statsStore.getSnapshot,
  );

  const skipReport = useMemo(
    () => store.getSkipFrequencyReport(),
    [store, state.telemetryRevision, state.favoriteCount, state.queueLength],
  );
  const mlStatus = useMemo(() => store.getMlStatus(), [store, state.telemetryRevision]);
  const activePlatforms = useMemo(
    () => skipReport.byPlatform.filter((p) => p.plays > 0),
    [skipReport],
  );
  const topDayparts = useMemo(
    () =>
      [...skipReport.byDaypart]
        .filter((d) => d.plays > 0)
        .sort((a, b) => b.skipRate - a.skipRate || b.plays - a.plays)
        .slice(0, 3),
    [skipReport],
  );
  const topSources = useMemo(() => skipReport.bySkipSource.slice(0, 3), [skipReport]);
  const topFlow = skipReport.byAudioFlow[0] ?? null;

  const rangeIdx = Math.max(
    0,
    RANGES.findIndex((item) => item.id === range),
  );
  const tracksById = useMemo(
    () => buildTopTrackLookup(state.tracks, stats?.topTracks ?? [], 5),
    [state.tracks, stats],
  );
  const streamingApi = store.getApiForCapability("streaming") ?? store.api;
  const fallbackAuthHeader = streamingApi.getAuthHeader();

  const { totalSongs, totalAlbums, totalArtists, totalHours } = useMemo(
    () => summarizeLibraryStats(state.tracks, state.libraryStats),
    [state.tracks, state.libraryStats],
  );

  const summaryCards = stats
    ? [
        { label: "Plays", value: String(stats.totalPlays) },
        { label: "Listened", value: formatListenDuration(stats.totalDurationMs) },
        { label: "Artists", value: String(stats.uniqueArtists) },
        { label: "Streak", value: `${stats.streakDays}d` },
      ]
    : null;

  return (
    <ScrollPage gap={20}>
      <M3ButtonGroup
        items={RANGES.map((item) => ({
          label: item.label,
          contentDescription: `Time range: ${item.label}`,
        }))}
        selectedIndex={rangeIdx}
        onSelect={(idx) => {
          const picked = RANGES[idx];
          if (picked) {
            triggerHaptic("selection");
            loadListeningStats(picked.id);
          }
        }}
      />

      {loading && !stats ? (
        <View layout={{ alignItems: "center", paddingVertical: 20, gap: 10 }}>
          <M3LoadingIndicator size={32} contentDescription="Loading listening stats" />
          <Text fontSize={13} color={theme.muted}>
            Loading listening history...
          </Text>
        </View>
      ) : error && !stats ? (
        <View
          layout={{ padding: 16, gap: 10, alignItems: "center" }}
          style={{ background: theme.surfaceContainer, cornerRadius: 24 }}
        >
          <Text fontSize={14} color={theme.muted} textAlign="center">
            {error}
          </Text>
          <M3Button
            variant="tonal"
            icon="refresh"
            label="Retry"
            onPress={() => {
              triggerHaptic("selection");
              loadListeningStats(range);
            }}
          />
        </View>
      ) : summaryCards && stats ? (
        <>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
            {summaryCards.map((card) => (
              <View
                key={card.label}
                layout={{ width: "48%", padding: 16, gap: 4 }}
                style={{ background: theme.surfaceContainer, cornerRadius: 24 }}
              >
                <Text fontSize={26} fontWeight="bold" color={theme.primary}>
                  {card.value}
                </Text>
                <Text fontSize={13} color={theme.muted}>
                  {card.label}
                </Text>
              </View>
            ))}
          </View>

          {stats.topTracks.length > 0 ? (
            <GroupedSection title="Top songs">
              {stats.topTracks.slice(0, 5).map((item, idx) => {
                const track = item.trackId ? tracksById.get(item.trackId) : undefined;
                const coverUrl = track
                  ? store.getCoverUrlForTrack(track, 128)
                  : streamingApi.coverUrl(item.coverHash, 128);
                const itemAuthHeader = track
                  ? store.getAuthHeaderForTrack(track)
                  : fallbackAuthHeader;
                const playTrack = () => {
                  if (!track) return;
                  triggerHaptic("selection");
                  store.playQueue([track], 0, "Listening stats", true);
                  props.navigation.goBack();
                };
                return (
                  <View
                    key={`${item.trackId ?? item.title}-${idx}`}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      minHeight: 60,
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      gap: 12,
                    }}
                  >
                    <Pressable
                      disabled={!track}
                      onPress={playTrack}
                      layout={{ width: 40, height: 40 }}
                      style={{ cornerRadius: 10 }}
                    >
                      <RemoteImage
                        url={coverUrl}
                        authHeader={itemAuthHeader}
                        album={item.album}
                        artist={item.artist}
                        title={item.title}
                        size={40}
                        cornerRadius={10}
                      />
                    </Pressable>
                    <View layout={{ flex: 1, gap: 2 }}>
                      <CopyableText
                        fontSize={15}
                        fontWeight="medium"
                        color={theme.foreground}
                        numberOfLines={1}
                        copyValue={item.title}
                        onPress={playTrack}
                      >
                        {item.title || "Untitled"}
                      </CopyableText>
                      <CopyableText
                        fontSize={13}
                        color={theme.muted}
                        numberOfLines={1}
                        onPress={playTrack}
                      >
                        {item.artist}
                      </CopyableText>
                    </View>
                    <Text fontSize={13} fontWeight="semibold" color={theme.primary}>
                      {`${item.playCount}x`}
                    </Text>
                  </View>
                );
              })}
            </GroupedSection>
          ) : (
            <View
              layout={{ padding: 16 }}
              style={{ background: theme.surfaceContainer, cornerRadius: 24 }}
            >
              <Text fontSize={14} color={theme.muted} textAlign="center">
                No plays recorded in this window yet.
              </Text>
            </View>
          )}

          {stats.topArtists.length > 0 ? (
            <GroupedSection title="Top artists">
              {stats.topArtists.slice(0, 5).map((item) => (
                <GroupedRow
                  key={item.artist}
                  icon="person"
                  title={item.artist}
                  copyValue={item.artist}
                  subtitle={`${item.playCount} ${item.playCount === 1 ? "play" : "plays"}`}
                  detail={formatListenDuration(item.durationMs)}
                />
              ))}
            </GroupedSection>
          ) : null}
        </>
      ) : null}

      <GroupedSection title="Playback intelligence (on-device ML)">
        <GroupedRow
          icon="lock"
          title="Private offline training"
          subtitle={
            mlStatus.privacyMode === "local_only"
              ? `Local only · ${mlStatus.localEventCount} on-device samples · zero network ML traffic`
              : `Federated ${mlStatus.privacyMode === "dp_strict" ? "DP Strict" : "DP Balanced"} · round ${mlStatus.federatedRound} · raw logs stay on-device`
          }
          detail={mlStatus.privacyMode === "local_only" ? "Offline" : `R${mlStatus.federatedRound}`}
        />
        {skipReport.totalEvents === 0 ? (
          <View layout={{ padding: 16 }}>
            <Text fontSize={13} color={theme.muted}>
              Play or skip a few songs to train the local skip, shuffle, and suggestion models
              offline on this device.
            </Text>
          </View>
        ) : (
          <>
            <GroupedRow
              icon="skip_next"
              title="Skip frequency"
              subtitle={`${skipReport.totalSkips} skips in ${skipReport.totalEvents} plays · ~${skipReport.expectedSkipsPerTen.toFixed(1)} per 10 songs`}
              detail={formatPercent(skipReport.overallSkipRate)}
            />
            <GroupedRow
              icon="speed"
              title="Typical skip point"
              subtitle={
                topFlow
                  ? `${formatLabel(skipReport.expectedSkipZone)} zone · ${formatLabel(topFlow.flow)} flow (${formatPercent(topFlow.share)})`
                  : `${formatLabel(skipReport.expectedSkipZone)} zone`
              }
              detail={`${skipReport.expectedSkipPercent}% in`}
            />
            <GroupedRow
              icon="auto_awesome"
              title="Active models"
              subtitle={
                skipReport.modelAccuracy !== null
                  ? `Skip ${formatPercent(skipReport.modelAccuracy)}${skipReport.suggestionModelAccuracy !== null ? ` · Suggest ${formatPercent(skipReport.suggestionModelAccuracy)}` : ""}${skipReport.shuffleModelMae !== null ? ` · Shuffle err ${Math.round(skipReport.shuffleModelMae * 100)}%` : ""}`
                  : `Warming up skip, shuffle, and suggestion models (${skipReport.totalEvents} samples)`
              }
              detail={`Now ${formatPercent(skipReport.currentContextSkipRate)}`}
            />
            {activePlatforms.length > 0 ? (
              <GroupedRow
                icon="smartphone"
                title="By platform"
                subtitle={activePlatforms
                  .map(
                    (p) =>
                      `${formatLabel(p.key)} ${formatPercent(p.skipRate)} (${p.skips}/${p.plays})`,
                  )
                  .join(" · ")}
              />
            ) : null}
            {topDayparts.length > 0 ? (
              <GroupedRow
                icon="bedtime"
                title="Peak skip times"
                subtitle={topDayparts
                  .map((d) => `${formatLabel(d.key)} ${formatPercent(d.skipRate)}`)
                  .join(" · ")}
              />
            ) : null}
            {topSources.length > 0 ? (
              <GroupedRow
                icon="tune"
                title="Skip sources"
                subtitle={topSources
                  .map((s) => `${formatLabel(s.source)} ${formatPercent(s.share)}`)
                  .join(" · ")}
              />
            ) : null}
            <GroupedRow
              icon="playlist_play"
              title="Manual vs auto plays"
              subtitle={`Manual ${formatPercent(skipReport.manualVsAuto.manualSkipRate)} (${skipReport.manualVsAuto.manualPlays}) · Auto ${formatPercent(skipReport.manualVsAuto.autoSkipRate)} (${skipReport.manualVsAuto.autoPlays})`}
            />
            {skipReport.volumeProfile.sampleCount > 0 ? (
              <GroupedRow
                icon="graphic_eq"
                title="Volume reaction"
                subtitle={`Avg delta ${skipReport.volumeProfile.meanDelta >= 0 ? "+" : ""}${Math.round(skipReport.volumeProfile.meanDelta * 100)}%${skipReport.volumeProfile.filteredArtifacts > 0 ? ` · ${skipReport.volumeProfile.filteredArtifacts} key-hold artifacts filtered` : ""}`}
              />
            ) : null}
          </>
        )}
      </GroupedSection>

      <GroupedSection title="Library & Storage">
        <GroupedRow
          icon="music_note"
          title="Library"
          subtitle={`${totalAlbums} albums · ${totalArtists} artists`}
          detail={`${totalSongs} ${totalSongs === 1 ? "song" : "songs"}`}
        />
        <GroupedRow icon="favorite" title="Favorites" detail={String(state.favoriteCount)} />
        <GroupedRow
          icon="headphones"
          title="Library duration"
          detail={
            totalHours > 0 ? `${totalHours} ${totalHours === 1 ? "hour" : "hours"}` : "Under 1 hour"
          }
        />
        <GroupedRow
          icon="offline_pin"
          title="Saved offline"
          detail={`${state.pinnedCount} ${state.pinnedCount === 1 ? "song" : "songs"}`}
        />
        <GroupedRow
          icon="location_on"
          title="Listening memories"
          detail={String(state.memoryCount)}
        />
      </GroupedSection>
    </ScrollPage>
  );
}
