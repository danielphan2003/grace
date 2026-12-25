// @effect-diagnostics globalDate:off -- browser UI month/year display and client Takeout bundle timestamp.
import type { GraceApiClient } from "@grace/client-runtime";
import {
  parseYoutubeMusicExport,
  parseYoutubeWatchHistoryJson,
  type YoutubeMusicCommit,
  type YoutubeMusicExport,
  type YoutubeMusicInput,
  type YoutubeMusicPlayEvent,
  type YoutubeMusicReport,
  type YoutubeMusicTakeoutFile,
} from "@grace/contracts";
import { youtubeMusicSnippet } from "@grace/domain";
import { Check, Copy, FileUp, Heart, History, ListMusic } from "lucide-react";
import { useState } from "react";
import { extractYoutubeTakeoutZip } from "../lib/takeoutZip.ts";

type Mode = YoutubeMusicCommit["playlistCollisionMode"];

function formatMonthYear(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: "short", year: "numeric" });
}

function tryParseSnippetExport(rawText: string): YoutubeMusicExport | undefined {
  try {
    const parsed = JSON.parse(rawText.trim()) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as { source?: unknown }).source === "ytmusic-snippet"
    ) {
      return parseYoutubeMusicExport(parsed);
    }
  } catch {
    // Fall through to watch-history parser
  }
  return undefined;
}

export function YoutubeMusicImportModal({
  api,
  serverName,
  onComplete,
}: {
  api: GraceApiClient;
  serverName: string;
  onComplete: () => Promise<void>;
}) {
  const [copied, setCopied] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState("");
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{
    payload: YoutubeMusicInput;
    report: YoutubeMusicReport;
  }>();
  const [result, setResult] = useState<YoutubeMusicReport>();
  const [liked, setLiked] = useState(true);
  const [importHistory, setImportHistory] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState<Mode>("merge");

  async function copy() {
    try {
      await navigator.clipboard.writeText(youtubeMusicSnippet);
      setCopied(true);
      setError("");
    } catch {
      setError("Clipboard unavailable. Select and copy the snippet below.");
    }
  }

  async function load(files: FileList) {
    if (busy) return;
    setBusy(true);
    setError("");
    setStatusNote("");
    try {
      const picked = Array.from(files);
      if (picked.length === 0) {
        throw new Error("Choose a Takeout .zip, browser snippet .json, or .csv files.");
      }
      let payload: YoutubeMusicInput;
      const zipFiles = picked.filter((file) => /\.zip$/iu.test(file.name));
      if (zipFiles.length > 1) {
        throw new Error("Drop a single Google Takeout .zip archive at a time.");
      }
      const zipFile = zipFiles[0];
      if (zipFile) {
        const otherFiles = picked.filter((file) => file !== zipFile);
        let snippetExport: YoutubeMusicExport | undefined;
        for (const extra of otherFiles) {
          if (!/\.json$/iu.test(extra.name)) {
            throw new Error(
              "Drop a Takeout .zip alone, or alongside a browser snippet .json file.",
            );
          }
          const parsedSnippet = tryParseSnippetExport(await extra.text());
          if (!parsedSnippet) {
            throw new Error(
              `${extra.name} is not a Grace browser snippet export. Drop the Takeout .zip alone or with your snippet .json.`,
            );
          }
          snippetExport = parsedSnippet;
        }
        setStatusNote("Scanning Takeout archive locally...");
        const extracted = await extractYoutubeTakeoutZip(zipFile);
        payload = snippetExport ? { ...extracted.bundle, snippetExport } : extracted.bundle;
        setStatusNote(
          `Found ${extracted.csvCount} CSV files and ${extracted.playHistoryCount.toLocaleString()} YouTube Music plays${snippetExport ? " + browser snippet metadata" : ""}. Matching against library...`,
        );
      } else {
        const csvFiles: Array<YoutubeMusicTakeoutFile> = [];
        const playHistory: Array<YoutubeMusicPlayEvent> = [];
        let snippetExport: YoutubeMusicExport | undefined;
        for (const file of picked) {
          if (/\.csv$/iu.test(file.name)) {
            csvFiles.push({ filename: file.name, content: await file.text() });
          } else if (/\.json$/iu.test(file.name)) {
            const rawText = await file.text();
            const parsedSnippet = tryParseSnippetExport(rawText);
            if (parsedSnippet) {
              snippetExport = parsedSnippet;
            } else {
              setStatusNote(`Filtering YouTube Music plays from ${file.name}...`);
              for (const play of parseYoutubeWatchHistoryJson(rawText)) {
                playHistory.push(play);
              }
            }
          } else {
            throw new Error("Unsupported file. Drop .zip, .json, or .csv files.");
          }
        }
        if (snippetExport && csvFiles.length === 0 && playHistory.length === 0) {
          payload = snippetExport;
        } else if (playHistory.length > 0 || snippetExport) {
          payload = {
            schemaVersion: 1,
            source: "ytmusic-takeout-bundle",
            exportedAt: new Date().toISOString(),
            files: csvFiles,
            ...(playHistory.length > 0 ? { playHistory } : {}),
            ...(snippetExport ? { snippetExport } : {}),
          };
        } else {
          const [first, ...rest] = csvFiles;
          if (!first) {
            throw new Error("No YouTube Music export data found in the selected files.");
          }
          payload = [first, ...rest];
        }
      }
      const report = await api.previewYoutubeMusicImport(payload);
      const canAddMissing = report.acquisitionAvailable === true;
      setPreview({ payload, report });
      setLiked(
        report.likedTracks.matched > 0 ||
          (canAddMissing && (report.likedTracks.importableMissing ?? 0) > 0),
      );
      setImportHistory(Boolean(report.playHistory));
      setSelected(
        report.playlists
          .filter((p) => p.matched > 0 || (canAddMissing && (p.importableMissing ?? 0) > 0))
          .map((p) => p.id),
      );
      setMode("merge");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not preview the export.");
    } finally {
      setBusy(false);
      setStatusNote("");
    }
  }

  async function commit() {
    if (!preview || busy) return;
    const autoAddMissing = preview.report.acquisitionAvailable === true;
    setBusy(true);
    setError("");
    setStatusNote("Importing selected items...");
    try {
      const summary = await api.commitYoutubeMusicImport({
        payload: preview.payload,
        importLiked: liked,
        ...(preview.report.playHistory ? { importHistory } : {}),
        selectedPlaylists: selected,
        playlistCollisionMode: mode,
        ...(autoAddMissing ? { queueMissingForAcquisition: true } : {}),
      });
      setResult(summary);
      setPreview(undefined);
      await onComplete();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not import the selection.");
    } finally {
      setBusy(false);
      setStatusNote("");
    }
  }

  const report = result ?? preview?.report;
  const collision = report?.playlists.some((p) => p.collision && selected.includes(p.id));
  const hasHistoryToImport = Boolean(report?.playHistory) && importHistory;
  const historyRange =
    report?.playHistory?.earliestAtMs !== undefined && report?.playHistory?.latestAtMs !== undefined
      ? ` · ${formatMonthYear(report.playHistory.earliestAtMs)} to ${formatMonthYear(report.playHistory.latestAtMs)}`
      : "";
  const canAddMissing = report?.acquisitionAvailable === true;
  const totalImportableMissing = report
    ? (report.likedTracks.importableMissing ?? 0) +
      report.playlists.reduce((sum, p) => sum + (p.importableMissing ?? 0), 0)
    : 0;
  const totalUnmatchedRows = report
    ? report.likedTracks.unmatched + report.playlists.reduce((sum, p) => sum + p.unmatched, 0)
    : 0;
  const selectablePlaylists = report
    ? report.playlists.filter(
        (p) => p.matched > 0 || (canAddMissing && (p.importableMissing ?? 0) > 0),
      )
    : [];
  const allPlaylistsSelected =
    selectablePlaylists.length > 0 && selectablePlaylists.every((p) => selected.includes(p.id));
  const hasMetadataGap = !result && totalUnmatchedRows > totalImportableMissing;

  return (
    <div className="yt-import settings-subview" aria-busy={busy}>
      <p className="yt-destination">
        Destination <strong>{serverName}</strong>
      </p>
      {!report && (
        <>
          <p className="settings-note">
            Drop a Google Takeout <strong>.zip</strong>, a browser snippet <strong>.json</strong>,
            or both. Videos are skipped in your browser.
          </p>
          <details className="yt-snippet">
            <summary>Browser snippet (optional)</summary>
            <p>
              Run this in the console at{" "}
              <a href="https://music.youtube.com" target="_blank" rel="noreferrer">
                music.youtube.com
              </a>
              , then drop the downloaded JSON. Cookies stay on YouTube Music.
            </p>
            <button
              type="button"
              disabled={busy}
              className="settings-button"
              onClick={() => void copy()}
            >
              {copied ? <Check /> : <Copy />}
              {copied ? "Copied" : "Copy snippet"}
            </button>
            <textarea
              aria-label="Export code"
              readOnly
              value={youtubeMusicSnippet}
              rows={6}
              onFocus={(event) => event.target.select()}
            />
          </details>
          <label
            className="yt-file"
            data-dragging={dragging ? "true" : undefined}
            onDragEnter={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!dragging) setDragging(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragging(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              if (e.dataTransfer.files.length) void load(e.dataTransfer.files);
            }}
          >
            <FileUp />
            <span>
              <strong>Choose or drop files</strong>
              <small>.zip, .json, or .csv</small>
            </span>
            <input
              type="file"
              multiple
              accept=".zip,.csv,.json"
              disabled={busy}
              onChange={(e) => {
                if (e.target.files?.length) void load(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
        </>
      )}
      {report && (
        <>
          {result ? (
            <p className="yt-summary" role="status">
              <strong>Import complete</strong>
              <br />
              {result.likedTracks.matched} liked tracks and{" "}
              {result.playlists.filter((p) => p.matched).length} playlists imported.
              {result.createdTracks
                ? ` ${result.createdTracks.toLocaleString()} missing tracks added via YouTube Music.`
                : ""}
              {result.playHistory
                ? ` ${result.playHistory.inserted.toLocaleString()} history plays added.`
                : ""}
              {result.unmatchedTracks.length > 0
                ? ` ${result.unmatchedTracks.length} missing tracks skipped.`
                : ""}
            </p>
          ) : (
            <p className="settings-note">
              {canAddMissing && totalImportableMissing > 0
                ? "Missing tracks stream from YouTube Music and upgrade to lossless."
                : "Only matched tracks and playlists are linked."}
            </p>
          )}
          {hasMetadataGap && (
            <p className="settings-note">
              Some playlist tracks have no titles. Drop your Browser Snippet JSON with the Takeout
              ZIP to include them.
            </p>
          )}
          <div className="settings-card yt-rows">
            {report.playHistory && (
              <label className="yt-row" key="play-history">
                <History />
                <span>
                  YouTube Music Listening History
                  <small>
                    {report.playHistory.matched.toLocaleString()} matched ·{" "}
                    {report.playHistory.unmatched.toLocaleString()} unmatched{historyRange}
                    {result ? ` · ${report.playHistory.inserted.toLocaleString()} added` : ""}
                  </small>
                </span>
                {!result && (
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={importHistory}
                    onChange={(e) => setImportHistory(e.target.checked)}
                  />
                )}
              </label>
            )}
            <label className="yt-row" key="likes">
              <Heart />
              <span>
                Liked Music
                <small>
                  {!result && canAddMissing && (report.likedTracks.importableMissing ?? 0) > 0
                    ? `${report.likedTracks.matched} in library · ${report.likedTracks.importableMissing} via YouTube Music${
                        report.likedTracks.unmatched > (report.likedTracks.importableMissing ?? 0)
                          ? ` · ${report.likedTracks.unmatched - (report.likedTracks.importableMissing ?? 0)} unavailable`
                          : ""
                      }`
                    : `${report.likedTracks.matched} matched · ${report.likedTracks.unmatched} missing`}
                </small>
              </span>
              {!result && (
                <input
                  type="checkbox"
                  disabled={
                    busy ||
                    !(
                      report.likedTracks.matched > 0 ||
                      (canAddMissing && (report.likedTracks.importableMissing ?? 0) > 0)
                    )
                  }
                  checked={liked}
                  onChange={(e) => setLiked(e.target.checked)}
                />
              )}
            </label>
            {!result && selectablePlaylists.length > 1 && (
              <div className="yt-section-header">
                <span>
                  Playlists ({selected.length}/{selectablePlaylists.length})
                </span>
                <button
                  type="button"
                  className="yt-link-btn"
                  disabled={busy}
                  onClick={() =>
                    setSelected(allPlaylistsSelected ? [] : selectablePlaylists.map((p) => p.id))
                  }
                >
                  {allPlaylistsSelected ? "Clear all" : "Select all"}
                </button>
              </div>
            )}
            {report.playlists.map(
              ({ name, id, collision: exists, matched, unmatched, importableMissing }) => {
                const importable = importableMissing ?? 0;
                const unavailable = Math.max(0, unmatched - importable);
                const canSelect = matched > 0 || (canAddMissing && importable > 0);
                const summaryText =
                  !result && canAddMissing && importable > 0
                    ? `${matched} in library · ${importable} via YouTube Music${unavailable > 0 ? ` · ${unavailable} unavailable` : ""}`
                    : `${matched} matched · ${unmatched} missing`;
                return (
                  <label className="yt-row" key={"list:" + id}>
                    <ListMusic />
                    <span>
                      {name}
                      {exists && !result && " (already exists)"}
                      <small>{summaryText}</small>
                    </span>
                    {!result && (
                      <input
                        type="checkbox"
                        disabled={busy || !canSelect}
                        checked={selected.includes(id)}
                        onChange={(e) => {
                          setSelected(
                            e.target.checked ? [...selected, id] : selected.filter((v) => v !== id),
                          );
                        }}
                      />
                    )}
                  </label>
                );
              },
            )}
            {!result && selected.length > 0 && (
              <label className="yt-row yt-mode-row">
                <span>Existing playlists</span>
                <select
                  disabled={busy}
                  value={mode}
                  onChange={(e) => setMode(e.target.value as Mode)}
                >
                  <option value="merge">Merge</option>
                  <option value="create_new">Create new</option>
                  <option value="replace">Replace</option>
                </select>
              </label>
            )}
          </div>
          {!result && selected.length > 0 && mode === "replace" && collision && (
            <p className="settings-note danger" role="alert">
              Replace removes the current contents of matching playlists and keeps only the matched
              tracks in this export.
            </p>
          )}
          {report.unmatchedTracks.length > 0 && (
            <details className="yt-unmatched">
              <summary>{report.unmatchedTracks.length} missing tracks</summary>
              <ul>
                {report.unmatchedTracks.slice(0, 200).map((track, i) => (
                  <li key={i}>{[track.title, ...track.artists].join(" · ")}</li>
                ))}
                {report.unmatchedTracks.length > 200 && (
                  <li>…and {report.unmatchedTracks.length - 200} more</li>
                )}
              </ul>
            </details>
          )}
          <div className="yt-actions">
            {!result && (
              <button
                type="button"
                className="settings-button primary"
                disabled={busy || (!liked && !selected.length && !hasHistoryToImport)}
                onClick={() => void commit()}
              >
                Commit import
              </button>
            )}
            <button
              type="button"
              className="settings-button"
              disabled={busy}
              onClick={() => {
                setPreview(undefined);
                setResult(undefined);
                setError("");
              }}
            >
              {result ? "Import another file" : "Choose another file"}
            </button>
          </div>
        </>
      )}
      {busy && (
        <p className="settings-note" role="status">
          {statusNote || (preview ? "Importing…" : "Reading library…")}
        </p>
      )}
      {error && (
        <p className="settings-note danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
