// @effect-diagnostics globalDate:off -- ListeningStats delegates API transport to shared GraceApiClient and reads local browser timezone offset for day streaks.
import type { ListeningStatsRange, ListeningStatsResponse, Track, TrackId } from "@grace/contracts";
import { ArrowLeft, Download } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";
import { fetchWithEnvAuth } from "../audio/webHost.ts";
import { createExternalStore } from "../lib/externalStore.ts";
import { CoverArt } from "./CoverArt.tsx";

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

const statsStore = createExternalStore<ListeningStatsSnapshot>({
  range: "30d",
  stats: null,
  loading: false,
  error: null,
});
let statsController: AbortController | null = null;

export function loadListeningStats(
  range: ListeningStatsRange = statsStore.getSnapshot().range,
): void {
  statsController?.abort();
  const controller = new AbortController();
  statsController = controller;
  statsStore.set({
    range,
    stats: statsStore.getSnapshot().stats,
    loading: true,
    error: null,
  });
  const tzOffsetMin = -new Date().getTimezoneOffset();
  void player
    .getApiForCapability("streaming")
    .getListeningStats(range, tzOffsetMin, controller.signal)
    .then((data) => {
      if (controller.signal.aborted) return;
      statsStore.set({ range, stats: data, loading: false, error: null });
    })
    .catch((err: unknown) => {
      if (controller.signal.aborted) return;
      statsStore.set({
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

const tracksByIdCache = new WeakMap<ReadonlyArray<Track>, ReadonlyMap<TrackId, Track>>();
export function tracksByIdFor(tracks: ReadonlyArray<Track>): ReadonlyMap<TrackId, Track> {
  let map = tracksByIdCache.get(tracks);
  if (map === undefined) {
    map = new Map(tracks.map((track) => [track.id, track]));
    tracksByIdCache.set(tracks, map);
  }
  return map;
}

export function ListeningStats({
  state,
  close,
  onBack,
}: {
  state: GracePlayerState;
  close: () => void;
  onBack?: () => void;
}) {
  const { range, stats, loading, error } = useSyncExternalStore(
    statsStore.subscribe,
    statsStore.getSnapshot,
  );
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const tracksById =
    stats !== null && stats.topTracks.length > 0 ? tracksByIdFor(state.tracks) : null;
  const skipReport = player.getSkipFrequencyReport();
  const activePlatforms = skipReport ? skipReport.byPlatform.filter((p) => p.plays > 0) : [];
  const topDayparts = skipReport
    ? [...skipReport.byDaypart]
        .filter((d) => d.plays > 0)
        .sort((a, b) => b.skipRate - a.skipRate || b.plays - a.plays)
        .slice(0, 3)
    : [];
  const topSources = skipReport ? skipReport.bySkipSource.slice(0, 3) : [];
  const topFlow = skipReport?.byAudioFlow[0] ?? null;

  return (
    <div className="stats-panel">
      {onBack && (
        <div className="stats-head">
          <button
            type="button"
            className="menu-item stats-back"
            aria-label="Back to Playback settings"
            onClick={onBack}
          >
            <ArrowLeft />
            Playback settings
          </button>
        </div>
      )}
      <div className="choices stats-ranges" role="group" aria-label="Time range">
        {RANGES.map((item) => (
          <button
            key={item.id}
            aria-pressed={range === item.id}
            onClick={() => loadListeningStats(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {loading && !stats ? (
        <p className="stats-note">Loading stats…</p>
      ) : error ? (
        <p className="stats-note">{error}</p>
      ) : stats ? (
        <>
          <div className="stats-grid">
            <div className="stats-card">
              <strong>{stats.totalPlays}</strong>
              <small>Plays</small>
            </div>
            <div className="stats-card">
              <strong>{formatListenDuration(stats.totalDurationMs)}</strong>
              <small>Listened</small>
            </div>
            <div className="stats-card">
              <strong>{stats.uniqueArtists}</strong>
              <small>Artists</small>
            </div>
            <div className="stats-card">
              <strong>{stats.streakDays}d</strong>
              <small>Streak</small>
            </div>
          </div>

          <button
            type="button"
            className="menu-item stats-export"
            disabled={exporting}
            onClick={() => {
              setExporting(true);
              setExportError(null);
              const envId = player.getEnvIdForCapability("streaming") ?? undefined;
              void fetchWithEnvAuth(envId, "/api/history/export")
                .then(async (res) => {
                  if (!res.ok) throw new Error(`Could not export listens (${res.status}).`);
                  const blob = await res.blob();
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement("a");
                  link.href = url;
                  link.download = `grace-listens-${range}.json`;
                  document.body.append(link);
                  link.click();
                  link.remove();
                  window.setTimeout(() => URL.revokeObjectURL(url), 0);
                })
                .catch((err: unknown) => {
                  setExportError(err instanceof Error ? err.message : "Could not export listens.");
                })
                .finally(() => setExporting(false));
            }}
          >
            <Download />
            Export ListenBrainz JSON
          </button>
          {exportError && (
            <p className="stats-note" role="alert">
              {exportError}
            </p>
          )}

          {stats.topTracks.length > 0 && (
            <div className="stats-section">
              <h2>Top songs</h2>
              {stats.topTracks.slice(0, 5).map((item, idx) => {
                const track = item.trackId ? tracksById?.get(item.trackId) : undefined;
                return (
                  <button
                    key={`${item.trackId ?? item.title}-${idx}`}
                    className="menu-item stats-row"
                    disabled={!track}
                    onClick={() => {
                      if (!track) return;
                      void player.playFromList([track], 0, "Listening stats");
                      close();
                    }}
                  >
                    {track && <CoverArt track={track} size={40} />}
                    <span className="meta">
                      <strong className="truncate">{item.title || "Untitled"}</strong>
                      <small className="truncate">{item.artist}</small>
                    </span>
                    <span className="value">{item.playCount}×</span>
                  </button>
                );
              })}
            </div>
          )}

          {stats.topArtists.length > 0 && (
            <div className="stats-section">
              <h2>Top artists</h2>
              {stats.topArtists.slice(0, 5).map((item) => (
                <div key={item.artist} className="stats-artist-row">
                  <span className="truncate">{item.artist}</span>
                  <small>
                    {item.playCount} {item.playCount === 1 ? "play" : "plays"} ·{" "}
                    {formatListenDuration(item.durationMs)}
                  </small>
                </div>
              ))}
            </div>
          )}

          {stats.totalPlays === 0 && (
            <p className="stats-note">No plays recorded in this window yet.</p>
          )}
        </>
      ) : null}

      {skipReport && (
        <div className="stats-section">
          <h2>Playback intelligence (on-device ML)</h2>
          <p className="stats-note">
            {(() => {
              const mlStatus = player.getMlStatus();
              return mlStatus.privacyMode === "local_only"
                ? `100% offline local training (${mlStatus.localEventCount} samples) · raw logs stay on-device`
                : `100% offline training · Federated ${mlStatus.privacyMode === "dp_strict" ? "DP Strict" : "DP Balanced"} (round ${mlStatus.federatedRound}) · raw logs never leave this device`;
            })()}
          </p>
          {skipReport.totalEvents === 0 ? (
            <p className="stats-note">
              Play or skip a few songs to train the local skip, shuffle, and suggestion models on
              this device.
            </p>
          ) : (
            <>
              <div className="stats-grid">
                <div className="stats-card">
                  <strong>{formatPercent(skipReport.overallSkipRate)}</strong>
                  <small>Skip rate ({skipReport.expectedSkipsPerTen.toFixed(1)}/10)</small>
                </div>
                <div className="stats-card">
                  <strong>{skipReport.expectedSkipPercent}%</strong>
                  <small>
                    {formatLabel(skipReport.expectedSkipZone)} zone
                    {topFlow ? ` · ${formatLabel(topFlow.flow)}` : ""}
                  </small>
                </div>
                <div className="stats-card">
                  <strong>{formatPercent(skipReport.currentContextSkipRate)}</strong>
                  <small>Predicted right now</small>
                </div>
                <div className="stats-card">
                  <strong>
                    {skipReport.modelAccuracy !== null
                      ? formatPercent(skipReport.modelAccuracy)
                      : `${skipReport.totalEvents}`}
                  </strong>
                  <small>
                    {skipReport.modelAccuracy !== null
                      ? `Skip acc${skipReport.suggestionModelAccuracy !== null ? ` · Sug ${formatPercent(skipReport.suggestionModelAccuracy)}` : ""}`
                      : "Local samples"}
                  </small>
                </div>
              </div>

              {activePlatforms.length > 0 && (
                <div className="stats-artist-row">
                  <span>By platform</span>
                  <small>
                    {activePlatforms
                      .map(
                        (p) =>
                          `${formatLabel(p.key)} ${formatPercent(p.skipRate)} (${p.skips}/${p.plays})`,
                      )
                      .join(" · ")}
                  </small>
                </div>
              )}

              {topDayparts.length > 0 && (
                <div className="stats-artist-row">
                  <span>Peak skip times</span>
                  <small>
                    {topDayparts
                      .map((d) => `${formatLabel(d.key)} ${formatPercent(d.skipRate)}`)
                      .join(" · ")}
                  </small>
                </div>
              )}

              {topSources.length > 0 && (
                <div className="stats-artist-row">
                  <span>Skip sources</span>
                  <small>
                    {topSources
                      .map((s) => `${formatLabel(s.source)} ${formatPercent(s.share)}`)
                      .join(" · ")}
                  </small>
                </div>
              )}

              <div className="stats-artist-row">
                <span>Manual vs auto</span>
                <small>
                  Manual {formatPercent(skipReport.manualVsAuto.manualSkipRate)} (
                  {skipReport.manualVsAuto.manualPlays}) · Auto{" "}
                  {formatPercent(skipReport.manualVsAuto.autoSkipRate)} (
                  {skipReport.manualVsAuto.autoPlays})
                </small>
              </div>

              {skipReport.volumeProfile.sampleCount > 0 && (
                <div className="stats-artist-row">
                  <span>Volume reaction</span>
                  <small>
                    Avg delta {skipReport.volumeProfile.meanDelta >= 0 ? "+" : ""}
                    {Math.round(skipReport.volumeProfile.meanDelta * 100)}%
                    {skipReport.volumeProfile.filteredArtifacts > 0
                      ? ` · ${skipReport.volumeProfile.filteredArtifacts} key-hold filtered`
                      : ""}
                  </small>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
