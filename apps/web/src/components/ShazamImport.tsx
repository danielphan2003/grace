import type { GraceApiClient } from "@grace/client-runtime";
import type { ShazamImportReport } from "@grace/contracts";
import { FileUp } from "lucide-react";
import { useRef, useState } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import { pickLocalFiles } from "../lib/fileInput.ts";
import { readShazamExport } from "../lib/takeoutZip.ts";

export function ShazamImport({ api, serverName }: { api: GraceApiClient; serverName: string }) {
  const file = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<{ csv: string; report: ShazamImportReport }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function select(input: File) {
    setBusy(true);
    setPreview(undefined);
    setMessage("Reading Shazam history...");
    try {
      const csv = await readShazamExport(input);
      const report = await api.previewShazamImport({ csv });
      setPreview({ csv, report });
      setMessage(report.pending ? "" : "All listens are already in Memories.");
    } catch (cause) {
      setMessage(
        cause instanceof Error && cause.message
          ? cause.message
          : "Could not read this file. Use a Shazam ZIP or SyncedSongs.csv up to 5 MiB.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!preview) return;
    setBusy(true);
    setMessage("Importing...");
    try {
      const result = await api.commitShazamImport({ csv: preview.csv });
      setPreview(undefined);
      setMessage("Added " + result.imported.toLocaleString() + " to Memories.");
      await player.loadMemories();
    } catch (cause) {
      setMessage(
        cause instanceof Error && cause.message
          ? `${cause.message} You can safely retry.`
          : "Import failed. You can safely retry.",
      );
    } finally {
      setBusy(false);
    }
  }

  const report = preview?.report;
  return (
    <div className="settings-panel listen-import">
      <p>Choose a Shazam export. Song history goes to {serverName} for preview.</p>
      <input
        hidden
        type="file"
        accept=".csv,.zip"
        ref={file}
        onChange={(event) =>
          pickLocalFiles(event, (files) => {
            const input = files[0];
            if (input) void select(input);
          })
        }
      />
      <div className="listen-actions">
        <button
          type="button"
          className={"settings-button" + (report ? "" : " primary")}
          disabled={busy}
          onClick={() => file.current?.click()}
        >
          <FileUp />
          {report ? "Change file" : "Choose file"}
        </button>
        {!!report?.pending && (
          <button
            type="button"
            className="settings-button primary"
            disabled={busy}
            onClick={() => void commit()}
          >
            Import {report.pending.toLocaleString()}
          </button>
        )}
      </div>
      <div className="listen-status" aria-live="polite">
        {report && (
          <p>
            {report.matched.toLocaleString()} linked, {report.withLocation.toLocaleString()} with a
            location. {report.duplicates} repeats grouped, {report.existing} already saved
            {report.invalid ? ", " + report.invalid + " invalid rows skipped" : ""}.
          </p>
        )}
        {message && <p>{message}</p>}
      </div>
    </div>
  );
}
