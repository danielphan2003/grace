import type { GraceApiClient } from "@grace/client-runtime";
import type { ShazamImportReport } from "@grace/contracts";
import { FileUp } from "lucide-react";
import { useRef, useState } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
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
    } catch {
      setMessage(
        "Could not preview this file. Choose a Shazam ZIP or SyncedSongs.csv up to 5 MiB.",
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
    } catch {
      setMessage("Import failed. You can safely retry.");
    } finally {
      setBusy(false);
    }
  }

  const report = preview?.report;
  return (
    <div className="listen-import">
      <p>
        Choose data.zip or SyncedSongs.csv. Only the song history, including any coordinates, goes
        to {serverName} for preview.
      </p>
      <input
        hidden
        type="file"
        accept=".csv,.zip"
        ref={file}
        onChange={(event) => {
          const input = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (input) void select(input);
        }}
      />
      <div className="listen-actions">
        <button disabled={busy} onClick={() => file.current?.click()}>
          <FileUp />
          {report ? "Change file" : "Choose file"}
        </button>
        {!!report?.pending && (
          <button disabled={busy} onClick={() => void commit()}>
            Import {report.pending.toLocaleString()}
          </button>
        )}
      </div>
      <div aria-live="polite">
        {report && (
          <p>
            {report.matched.toLocaleString()} linked to your library,{" "}
            {report.withLocation.toLocaleString()} with a location. {report.duplicates} repeats
            grouped, {report.existing} already saved
            {report.invalid ? ", " + report.invalid + " invalid rows skipped" : ""}.
          </p>
        )}
        {message && <p>{message}</p>}
      </div>
    </div>
  );
}
