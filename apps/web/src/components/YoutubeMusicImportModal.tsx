// @effect-diagnostics globalDate:off -- browser UI month/year display and client Takeout bundle timestamp.
import type { GraceApiClient } from "@grace/client-runtime";
import {
  parseYoutubeMusicExport,
  parseYoutubeWatchHistoryJson,
  type YoutubeMusicCommit,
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
        const zipFile = picked.find((file) => /\.zip$/iu.test(file.name));
        if (zipFile) {
          if (picked.length > 1) {
            throw new Error("Select a single Google Takeout .zip archive at a time.");
          }
          setStatusNote("Scanning Takeout archive locally...");
          const extracted = await extractYoutubeTakeoutZip(zipFile);
          payload = extracted.bundle;
          setStatusNote(
            `Found ${extracted.csvCount} CSV files and ${extracted.playHistoryCount.toLocaleString()} YouTube Music plays. Matching against library...`,
          );
        } else {
          const csvFiles: Array<YoutubeMusicTakeoutFile> = [];
          const playHistory: Array<YoutubeMusicPlayEvent> = [];
          for (const file of picked) {
            if (/\.csv$/iu.test(file.name)) {
              csvFiles.push({ filename: file.name, content: await file.text() });
            } else if (/\.json$/iu.test(file.name)) {
              setStatusNote(`Filtering YouTube Music plays from ${file.name}...`);
              for (const play of parseYoutubeWatchHistoryJson(await file.text())) {
                playHistory.push(play);
              }
            } else {
              throw new Error(
                "Choose a Google Takeout .zip archive, playlist/library .csv files, or watch-history .json.",
              );
            }
          }
          if (playHistory.length > 0) {
            payload = {
              schemaVersion: 1,
              source: "ytmusic-takeout-bundle",
              exportedAt: new Date().toISOString(),
              files: csvFiles,
              playHistory,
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
      setPreview({ payload, report });
      setLiked(report.likedTracks.matched > 0);
      setImportHistory(Boolean(report.playHistory));
      setSelected(report.playlists.filter((p) => p.matched > 0).map((p) => p.id));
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
    setBusy(true);
    setError("");
    setStatusNote("Importing selected items and listening history...");
    try {
      const summary = await api.commitYoutubeMusicImport({
        payload: preview.payload,
        importLiked: liked,
        ...(preview.report.playHistory ? { importHistory } : {}),
        selectedPlaylists: selected,
        playlistCollisionMode: mode,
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

  return (
    <div className="yt-import settings-subview" aria-busy={busy}>
      <p>
        Destination <strong>{serverName}</strong>
      </p>
      {!report && (
        <>
          <div className="yt-tabs" role="group" aria-label="Export method">
            <button
              disabled={busy}
              aria-pressed={!takeout}
              onClick={() => {
                setTakeout(false);
                setError("");
              }}
            >
              Browser Snippet<small>Fast playlists</small>
            </button>
            <button
              disabled={busy}
              aria-pressed={takeout}
              onClick={() => {
                setTakeout(true);
                setError("");
              }}
            >
              Google Takeout<small>ZIP, CSV, history</small>
            </button>
          </div>
          {takeout ? (
            <p>
              Drop your Google Takeout <strong>.zip</strong> directly (videos and non-music files
              are skipped locally in your browser), or choose playlist CSVs, library songs CSV, and{" "}
              <code>watch-history.json</code> / <code>nhật ký xem.json</code> together.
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
            {takeout ? "Choose or drop Takeout .zip, .csv, or .json" : "Choose or drop a JSON file"}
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
              {result.playHistory
                ? ` ${result.playHistory.inserted.toLocaleString()} listening history plays added.`
                : ""}{" "}
              {result.unmatchedTracks.length} missing tracks skipped.
            </p>
          ) : (
            <p>Select what to import. Only matched library tracks and playlists are linked.</p>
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
          {[
            { ...report.likedTracks, name: "Liked Music", id: null, collision: false },
            ...report.playlists,
          ].map(({ name, id, collision: exists, matched, unmatched }) => (
            <label className="yt-row" key={id === null ? "likes" : "list:" + id}>
              {id === null ? <Heart /> : <ListMusic />}
              <span>
                {name}
                {exists && !result && " (already exists)"}
                <small>
                  {matched} matched · {unmatched} missing
                </small>
              </span>
              {!result && (
                <input
                  type="checkbox"
                  disabled={busy || !matched}
                  checked={id === null ? liked : selected.includes(id)}
                  onChange={(e) => {
                    if (id === null) setLiked(e.target.checked);
                    else
                      setSelected(
                        e.target.checked ? [...selected, id] : selected.filter((v) => v !== id),
                      );
                  }}
                />
              )}
            </label>
          ))}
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
                {report.unmatchedTracks.map((track, i) => (
                  <li key={i}>{[track.title, ...track.artists].join(" · ")}</li>
                ))}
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
