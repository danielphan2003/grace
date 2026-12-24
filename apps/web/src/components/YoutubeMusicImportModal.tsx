import type { GraceApiClient } from "@grace/client-runtime";
import type { YoutubeMusicCommit, YoutubeMusicInput, YoutubeMusicReport } from "@grace/contracts";
import { youtubeMusicSnippet } from "@grace/domain";
import { Check, Copy, FileUp, Heart, ListMusic } from "lucide-react";
import { useState } from "react";

type Mode = YoutubeMusicCommit["playlistCollisionMode"];

export function YoutubeMusicImportModal({
  api,
  serverName,
  onComplete,
}: {
  api: GraceApiClient;
  serverName: string;
  onComplete: () => Promise<void>;
}) {
  const [csv, setCsv] = useState(false);
  const [paste, setPaste] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{
    payload: YoutubeMusicInput;
    report: YoutubeMusicReport;
  }>();
  const [result, setResult] = useState<YoutubeMusicReport>();
  const [liked, setLiked] = useState(true);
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
    try {
      let payload: YoutubeMusicInput;
      if (csv) {
        const uploads = await Promise.all(
          Array.from(files ?? [], async (file) => ({
            filename: file.name,
            content: await file.text(),
          })),
        );
        const [first, ...rest] = uploads;
        if (!first || uploads.some((file) => !/\.csv$/iu.test(file.filename)))
          throw new Error("Choose Takeout CSV files.");
        payload = [first, ...rest];
      } else {
        const { parseYoutubeMusicExport } = await import("@grace/contracts");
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
      setSelected(report.playlists.filter((p) => p.matched > 0).map((p) => p.id));
      setMode("merge");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not preview the export.");
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!preview || busy) return;
    setBusy(true);
    setError("");
    try {
      const summary = await api.commitYoutubeMusicImport({
        payload: preview.payload,
        importLiked: liked,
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
    }
  }

  const report = result ?? preview?.report;
  const collision = report?.playlists.some((p) => p.collision && selected.includes(p.id));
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
              aria-pressed={!csv}
              onClick={() => {
                setCsv(false);
                setError("");
              }}
            >
              Browser Snippet<small>Recommended</small>
            </button>
            <button
              disabled={busy}
              aria-pressed={csv}
              onClick={() => {
                setCsv(true);
                setError("");
              }}
            >
              Google Takeout CSV
            </button>
          </div>
          {csv ? (
            <p>
              Choose playlist and library songs CSVs together. Takeout can omit titles, artists and
              dates. The browser snippet keeps richer details and the original order. Without a
              Liked Music playlist, Grace uses library songs as the favorites selection.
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
            {csv ? "Choose or drop CSV files" : "Choose or drop a JSON file"}
            <input
              key={String(csv)}
              type="file"
              multiple={csv}
              accept={csv ? ".csv" : ".json"}
              disabled={busy}
              onChange={(e) => {
                if (e.target.files?.length) void load(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
          {!csv && (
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
              {result.playlists.filter((p) => p.matched).length} playlists imported.{" "}
              {result.unmatchedTracks.length} missing tracks skipped.
            </p>
          ) : (
            <p>Select what to import. Only matched tracks will be added.</p>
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
              disabled={busy || (!liked && !selected.length)}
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
      {busy && <p role="status">{preview ? "Importing…" : "Reading library…"}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
