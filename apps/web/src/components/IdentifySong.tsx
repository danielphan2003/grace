// @effect-diagnostics globalDate:off globalTimers:off -- Timestamp and stop a browser MediaRecorder clip.
import type { IdentifySongResponse } from "@grace/contracts";
import { Mic, Play, Search, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";

type Target = NonNullable<ReturnType<typeof player.getRecognitionTarget>>;
type Match = IdentifySongResponse & { heardAtMs: number };

function encode(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result).split(",")[1] ?? ""));
    reader.addEventListener("error", () => reject(reader.error));
    reader.readAsDataURL(blob);
  });
}

async function record(signal: AbortSignal, ready: (stop: () => void) => void) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  try {
    signal.throwIfAborted();
    const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find((type) =>
      MediaRecorder.isTypeSupported(type),
    );
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : {});
    const parts: Blob[] = [];
    return await new Promise<Blob>((resolve, reject) => {
      const stop = () => {
        if (recorder.state === "recording") recorder.stop();
      };
      recorder.addEventListener("dataavailable", (event) => parts.push(event.data));
      recorder.start();
      const timer = window.setTimeout(stop, 9000);
      const cleanup = () => {
        window.clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      };
      recorder.addEventListener("error", () => {
        cleanup();
        reject(new Error("Recording failed"));
      });
      recorder.addEventListener("stop", () => {
        cleanup();
        resolve(new Blob(parts, { type: recorder.mimeType || parts[0]?.type || "" }));
      });
      signal.addEventListener("abort", stop, { once: true });
      ready(stop);
    });
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}

export function IdentifySong({
  target,
  onSearch,
}: {
  target: Target;
  onSearch: ((query: string) => void) | undefined;
}) {
  const [phase, setPhase] = useState<
    "idle" | "permission" | "listening" | "identifying" | "saving" | "saved"
  >("idle");
  const [match, setMatch] = useState<Match>();
  const [message, setMessage] = useState("");
  const active = useRef<AbortController | null>(null);
  const stop = useRef<() => void>(() => {});

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- Release the microphone when leaving Memories or switching servers.
  useEffect(() => () => active.current?.abort(), []);

  function cancel() {
    active.current?.abort();
    setPhase("idle");
    setMessage("");
  }

  async function identify() {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setPhase("permission");
    setMatch(undefined);
    setMessage("Waiting for microphone...");
    let captured = false;
    try {
      const clip = await record(signal, (finish) => {
        stop.current = finish;
        setPhase("listening");
        setMessage("Listening for 9s...");
      });
      if (signal.aborted) return;
      if (!clip.size || clip.size > 5 * 1024 * 1024) throw new Error("Invalid recording");
      captured = true;
      const heardAtMs = Date.now();
      setPhase("identifying");
      setMessage("Identifying...");
      const audioBase64 = await encode(clip);
      if (signal.aborted) return;
      const result = await target.api.identifySong({ audioBase64, mimeType: clip.type });
      if (signal.aborted) return;
      if (result.song) setMatch({ ...result, heardAtMs });
      setMessage(result.song ? "" : "No match. Try closer to the music.");
    } catch {
      if (!signal.aborted)
        setMessage(
          captured
            ? "Could not identify the clip. Try again."
            : "Check microphone access and try again.",
        );
    } finally {
      if (!signal.aborted) setPhase("idle");
    }
  }

  async function save() {
    if (!match?.song) return;
    setPhase("saving");
    try {
      await target.api.createMemory({
        recognizedTitle: match.song.title,
        recognizedArtist: match.song.artist,
        heardAtMs: match.heardAtMs,
        source: "listen",
        ...(match.track && { trackId: match.track.id }),
      });
      setPhase("saved");
      setMessage("Saved to Memories.");
      await player.loadMemories();
    } catch {
      setPhase("idle");
      setMessage("Could not save. Try again.");
    }
  }

  const recording = phase === "permission" || phase === "listening";
  const song = match?.song;
  const track = match?.track;
  return (
    <div className="listen-prompt">
      <div className="settings-panel listen-prompt-card">
        <div className="listen-actions">
          {recording ? (
            <>
              {phase === "listening" && (
                <button
                  type="button"
                  className="settings-button primary"
                  onClick={() => stop.current()}
                >
                  <Square />
                  Stop and identify
                </button>
              )}
              <button type="button" className="settings-button" onClick={cancel}>
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              className="settings-button primary"
              onClick={() => void identify()}
              disabled={phase === "identifying" || phase === "saving"}
            >
              <Mic />
              Identify song
            </button>
          )}
          <span className="listen-status-text" role="status">
            {message}
          </span>
        </div>
        {song && (
          <div className="listen-result">
            <div aria-live="polite">
              <strong>{song.title}</strong> · {song.artist}
            </div>
            <div className="listen-actions">
              {phase !== "saved" && (
                <button
                  type="button"
                  className="settings-button primary"
                  disabled={phase === "saving"}
                  onClick={() => void save()}
                >
                  Save to Memories
                </button>
              )}
              {track ? (
                <button
                  type="button"
                  className="settings-button"
                  onClick={() =>
                    void player.playFromList([target.scopeTrack(track)], 0, "Memories")
                  }
                >
                  <Play />
                  Play
                </button>
              ) : (
                onSearch && (
                  <button
                    type="button"
                    className="settings-button"
                    onClick={() => onSearch(song.title + " " + song.artist)}
                  >
                    <Search />
                    Search On Demand
                  </button>
                )
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
