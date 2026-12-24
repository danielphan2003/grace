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
  const [takeout, setTakeout] = useState(false);
  const [paste, setPaste] = useState("");
  const [copied, setCopied] = useState(false);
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
      setError("Clipboard unavailable. Open Review snippet and copy the code manually.");
    }
  }

  async function load(files?: FileList) {
    if (busy) return;
    setBusy(true);
    setError("");
    setStatusNote("");
    try {
      let payload: YoutubeMusicInput;
      if (takeout) {
        const picked = Array.from(files ?? []);
        if (picked.length === 0) {
          throw new Error("Choose a Google Takeout .zip archive or CSV/JSON files.");
        }
        const zipFiles = picked.filter((file) => /\.zip$/iu.test(file.name));
        if (zipFiles.length > 1) {
          throw new Error("Select a single Google Takeout .zip archive at a time.");
        }
        const zipFile = zipFiles[0];
        if (zipFile) {
          const otherFiles = picked.filter((file) => file !== zipFile);
          let snippetExport: YoutubeMusicExport | undefined;
          for (const extra of otherFiles) {
            if (!/\.json$/iu.test(extra.name)) {
              throw new Error(
                "Drop a Takeout .zip alone, or alongside a Grace Browser Snippet .json file.",
              );
            }
            const parsedSnippet = tryParseSnippetExport(await extra.text());
            if (!parsedSnippet) {
              throw new Error(
                `${extra.name} is not a Grace Browser Snippet JSON export. Drop the Takeout .zip alone or with your snippet JSON.`,
              );
            }
            snippetExport = parsedSnippet;
          }
          setStatusNote("Scanning Takeout archive locally...");
          const extracted = await extractYoutubeTakeoutZip(zipFile);
          payload = snippetExport ? { ...extracted.bundle, snippetExport } : extracted.bundle;
          setStatusNote(
            `Found ${extracted.csvCount} CSV files and ${extracted.playHistoryCount.toLocaleString()} YouTube Music plays${snippetExport ? " + Browser Snippet metadata" : ""}. Matching against library...`,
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
              throw new Error(
                "Choose a Google Takeout .zip archive, playlist/library .csv files, or watch-history / snippet .json.",
              );
            }
          }
          if (playHistory.length > 0 || snippetExport) {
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
              throw new Error("Choose Takeout .zip, .csv, or watch-history .json files.");
            }
            payload = [first, ...rest];
          }
        }
      } else {
        try {
          const raw = files ? await files[0]?.text() : paste;
          payload = parseYoutubeMusicExport(JSON.parse(raw?.trim() ?? ""));
        } catch {
          throw new Error("Choose or paste the JSON file downloaded by Grace Export.");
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
      setPaste("");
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
      <p>
        Destination <strong>{serverName}</strong>
      </p>
      {!report && (
        <>
          <div className="yt-tabs" role="group" aria-label="Export method">
            <button
              type="button"
              disabled={busy}
              aria-pressed={!takeout}
              onClick={() => {
                setTakeout(false);
                setError("");
              }}
            >
              Browser Snippet
            </button>
            <button
              type="button"
              disabled={busy}
              aria-pressed={takeout}
              onClick={() => {
                setTakeout(true);
                setError("");
              }}
            >
              Google Takeout
            </button>
          </div>
          {takeout ? (
            <p>
              Drop your Google Takeout <strong>.zip</strong> directly (videos are skipped locally in
              your browser). Drop your <strong>Browser Snippet .json</strong> alongside it to fill
              in playlist titles and artists.
            </p>
          ) : (
            <>
              <ol>
                <li>
                  Sign in at{" "}
                  <a href="https://music.youtube.com" target="_blank" rel="noreferrer">
                    music.youtube.com
                  </a>
                  .
                </li>
                <li>
                  Review and copy the snippet. Run it in that tab’s developer console. Your cookies
                  stay on YouTube Music.
                </li>
                <li>Wait for the download, then open the JSON file here.</li>
              </ol>
              <button disabled={busy} className="yt-action" onClick={() => void copy()}>
                {copied ? <Check /> : <Copy />}
                {copied ? "Copied" : "Copy Snippet"}
              </button>
              <details>
                <summary>Review snippet</summary>
                <textarea
                  aria-label="Export code"
                  readOnly
                  value={youtubeMusicSnippet}
                  rows={8}
                  onFocus={(event) => event.target.select()}
                />
              </details>
            </>
          )}
          <label
            className="yt-file"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (e.dataTransfer.files.length) void load(e.dataTransfer.files);
            }}
          >
            <FileUp />
            {takeout ? "Choose or drop .zip, .json, or .csv" : "Choose or drop a JSON file"}
            <input
              key={String(takeout)}
              type="file"
              multiple={takeout}
              accept={takeout ? ".zip,.csv,.json" : ".json"}
              disabled={busy}
              onChange={(e) => {
                if (e.target.files?.length) void load(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
          {!takeout && (
            <details>
              <summary>Paste JSON instead</summary>
              <textarea
                aria-label="Export JSON"
                rows={4}
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
              />
              <button
                className="yt-action"
                disabled={busy || !paste.trim()}
                onClick={() => void load()}
              >
                Preview import
              </button>
            </details>
          )}
        </>
      )}
      {report && (
        <>
          {result ? (
            <p role="status">
              <strong>Import complete</strong>
              <br />
              {result.likedTracks.matched} liked tracks and{" "}
              {result.playlists.filter((p) => p.matched).length} playlists imported.
              {result.createdTracks
                ? ` ${result.createdTracks.toLocaleString()} missing tracks added via YouTube Music (auto-upgrading to lossless in background).`
                : ""}
              {result.playHistory
                ? ` ${result.playHistory.inserted.toLocaleString()} listening history plays added.`
                : ""}{" "}
              {result.unmatchedTracks.length > 0
                ? `${result.unmatchedTracks.length} missing tracks skipped.`
                : ""}
            </p>
          ) : (
            <p>
              {canAddMissing && totalImportableMissing > 0
                ? "Select what to import. Missing tracks in your selection stream via YouTube Music and upgrade to lossless in the background."
                : "Select what to import. Only matched library tracks and playlists are linked."}
            </p>
          )}
          {hasMetadataGap && (
            <p>
              Some Takeout playlist tracks only list video IDs without titles. Drop your Browser
              Snippet JSON alongside the Takeout ZIP (or import the Snippet JSON first) to include
              them.
            </p>
          )}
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
            <>
              <label className="yt-row">
                Existing playlists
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
              {mode === "replace" && collision && (
                <p role="alert">
                  Replace removes the current contents of matching playlists and keeps only the
                  matched tracks in this export.
                </p>
              )}
            </>
          )}
          {report.unmatchedTracks.length > 0 && (
            <details>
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
          {!result && (
            <button
              className="yt-action"
              disabled={busy || (!liked && !selected.length && !hasHistoryToImport)}
              onClick={() => void commit()}
            >
              Commit import
            </button>
          )}
          <button
            disabled={busy}
            onClick={() => {
              setPreview(undefined);
              setResult(undefined);
              setError("");
            }}
          >
            {result ? "Import another file" : "Choose another file"}
          </button>
        </>
      )}
      {busy && <p role="status">{statusNote || (preview ? "Importing…" : "Reading library…")}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
