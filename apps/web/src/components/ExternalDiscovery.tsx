// @effect-diagnostics globalFetch:off globalTimers:off -- debounced UI integration with the same-origin Grace discovery API
import { TrackId, type Track, type TrackId as TrackIdType } from "@grace/contracts";
import { ArrowDownToLine, Globe, Play, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { formatDuration } from "../lib/format.ts";

interface YoutubeResult {
  readonly id: string;
  readonly title: string;
  readonly channel: string;
  readonly durationMs: number;
  readonly thumbnailUrl?: string;
}

interface SoulseekResult {
  readonly username?: string;
  readonly filename?: string;
  readonly size?: number;
  readonly bitrate?: number;
  readonly length?: number;
}

interface SearchState {
  readonly id?: string;
  readonly results?: ReadonlyArray<SoulseekResult>;
  readonly transferId?: string;
  readonly transferFilename?: string;
  readonly transferPeer?: string;
  readonly transferStatus?: string;
  readonly imported?: boolean;
  readonly queueReplaced?: boolean;
  readonly busy?: boolean;
  readonly error?: string;
}

const withoutError = (state: SearchState | undefined): SearchState => {
  const next = { ...state };
  delete next.error;
  return next;
};

interface Props {
  readonly query: string;
  readonly onPlay: (track: Track) => void;
  readonly onUpgrade: (youtubeTrackId: TrackIdType, track: Track) => Promise<boolean>;
}

const youtubeTrack = (result: YoutubeResult): Track => ({
  id: TrackId.make(`yt_${result.id}`),
  title: result.title,
  artist: result.channel,
  artists: [result.channel],
  album: "YouTube",
  durationMs: result.durationMs,
  sizeBytes: 0,
  sampleRateHz: 48_000,
  bitrateKbps: 160,
  codec: "opus",
  hasLyrics: false,
  updatedAtMs: 0,
});

const isFlac = (result: SoulseekResult): boolean =>
  typeof result.filename === "string" && result.filename.toLowerCase().endsWith(".flac");
const transferCompleted = (status: string | undefined): boolean =>
  status?.toLowerCase() === "completed" || status?.toLowerCase() === "complete";

export function ExternalDiscovery({ query, onPlay, onUpgrade }: Props) {
  const [youtube, setYoutube] = useState<ReadonlyArray<YoutubeResult>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searches, setSearches] = useState<Readonly<Record<string, SearchState>>>({});

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- Debounce and cancel the remote YouTube search while this query is active.
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setYoutube([]);
      setLoading(false);
      setError(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    const timer = setTimeout(() => {
      void fetch(`/api/discovery/youtube/search?q=${encodeURIComponent(trimmed)}`)
        .then(async (response) => {
          if (!response.ok) throw new Error("YouTube search unavailable");
          return (await response.json()) as { results?: ReadonlyArray<YoutubeResult> };
        })
        .then((payload) => {
          if (active) setYoutube(payload.results ?? []);
        })
        .catch(() => {
          if (active) {
            setYoutube([]);
            setError("YouTube search is unavailable right now.");
          }
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);

  const readSoulseekResults = async (videoId: string, searchId: string) => {
    const response = await fetch(
      `/api/discovery/soulseek/searches/${encodeURIComponent(searchId)}`,
    );
    if (!response.ok) throw new Error("Soulseek search unavailable");
    const payload = (await response.json()) as {
      results?: ReadonlyArray<SoulseekResult>;
      isComplete?: boolean;
      status?: string;
    };
    setSearches((current) => ({
      ...current,
      [videoId]: {
        ...current[videoId],
        id: searchId,
        results: payload.results ?? [],
        busy: payload.status === "active" || payload.isComplete === false,
      },
    }));
  };

  const searchForUpgrade = async (result: YoutubeResult) => {
    setSearches((current) => ({ ...current, [result.id]: { busy: true } }));
    try {
      const response = await fetch("/api/discovery/soulseek/searches", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `${result.channel} ${result.title}` }),
      });
      if (!response.ok) throw new Error("Soulseek search unavailable");
      const payload = (await response.json()) as { id?: string };
      if (!payload.id) throw new Error("Soulseek did not start a search");
      await readSoulseekResults(result.id, payload.id);
    } catch {
      setSearches((current) => ({
        ...current,
        [result.id]: { busy: false, error: "Could not start a Soulseek search." },
      }));
    }
  };

  const downloadUpgrade = async (videoId: string, result: SoulseekResult) => {
    if (!result.filename || !result.username) return;
    setSearches((current) => ({
      ...current,
      [videoId]: { ...withoutError(current[videoId]), busy: true },
    }));
    try {
      const response = await fetch("/api/discovery/soulseek/transfers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ peerUsername: result.username, filename: result.filename }),
      });
      if (!response.ok) throw new Error("Soulseek transfer unavailable");
      const payload = (await response.json()) as { id?: string; status?: string };
      if (!payload.id) throw new Error("Soulseek did not start a transfer");
      const transferId = payload.id;
      setSearches((current) => ({
        ...current,
        [videoId]: {
          ...current[videoId],
          transferId,
          ...(result.filename === undefined ? {} : { transferFilename: result.filename }),
          ...(result.username === undefined ? {} : { transferPeer: result.username }),
          transferStatus: payload.status ?? "active",
          busy: false,
        },
      }));
    } catch {
      setSearches((current) => ({
        ...current,
        [videoId]: {
          ...current[videoId],
          busy: false,
          error: "Could not queue the Soulseek download.",
        },
      }));
    }
  };

  const importUpgrade = async (videoId: string, result: YoutubeResult, state: SearchState) => {
    if (!state.transferFilename || !state.transferPeer) return;
    setSearches((current) => ({
      ...current,
      [videoId]: { ...withoutError(current[videoId]), busy: true },
    }));
    try {
      const response = await fetch("/api/discovery/soulseek/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerUsername: state.transferPeer,
          filename: state.transferFilename,
          title: result.title,
          artist: result.channel,
        }),
      });
      if (!response.ok) throw new Error("Import unavailable");
      const payload = (await response.json()) as { upgradedTrack?: Track };
      if (payload.upgradedTrack === undefined) throw new Error("Imported track was not indexed");
      const queueReplaced = await onUpgrade(TrackId.make(`yt_${videoId}`), payload.upgradedTrack);
      setSearches((current) => ({
        ...current,
        [videoId]: { ...current[videoId], busy: false, imported: true, queueReplaced },
      }));
    } catch {
      setSearches((current) => ({
        ...current,
        [videoId]: {
          ...current[videoId],
          busy: false,
          error: "Could not import this FLAC into Grace.",
        },
      }));
    }
  };

  const refreshTransfer = async (videoId: string, transferId: string) => {
    try {
      const response = await fetch(
        `/api/discovery/soulseek/transfers/${encodeURIComponent(transferId)}`,
      );
      if (!response.ok) throw new Error("Transfer status unavailable");
      const payload = (await response.json()) as { status?: string };
      setSearches((current) => ({
        ...current,
        [videoId]: { ...current[videoId], transferStatus: payload.status ?? "active" },
      }));
    } catch {
      setSearches((current) => ({
        ...current,
        [videoId]: { ...current[videoId], error: "Could not read download status." },
      }));
    }
  };

  if (query.trim().length < 2) return null;
  return (
    <section className="external-discovery" aria-label="Search online sources">
      <h2>
        <Globe size={16} /> Search YouTube
      </h2>
      {loading && <p className="external-hint">Searching…</p>}
      {error && (
        <p className="external-hint" role="status">
          {error}
        </p>
      )}
      {!loading && !error && youtube.length === 0 && (
        <p className="external-hint">No YouTube matches yet.</p>
      )}
      {youtube.map((result) => {
        const state = searches[result.id];
        const flacResults = (state?.results ?? []).filter(isFlac).slice(0, 4);
        const startPlay = () => {
          onPlay(youtubeTrack(result));
          void searchForUpgrade(result);
        };
        return (
          <article className="external-result" key={result.id}>
            <div className="row external-row">
              <button
                className="entry"
                aria-label={`Play ${result.title} from YouTube`}
                onClick={startPlay}
              >
                <span className="external-thumb" aria-hidden="true">
                  {result.thumbnailUrl ? (
                    <img
                      src={result.thumbnailUrl}
                      alt=""
                      loading="lazy"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <Play size={18} />
                  )}
                </span>
                <span className="meta">
                  <strong>{result.title}</strong>
                  <small>{result.channel}</small>
                </span>
                <span className="end">
                  <span className="duration">
                    <time>{result.durationMs ? formatDuration(result.durationMs) : "--:--"}</time>
                  </span>
                </span>
              </button>
              <button
                className="icon"
                aria-label={`Find a lossless version of ${result.title}`}
                disabled={state?.busy === true}
                onClick={() => void searchForUpgrade(result)}
              >
                <Search size={18} />
              </button>
            </div>
            {state?.busy && <p className="external-hint external-detail">Searching Soulseek…</p>}
            {state?.id && !state.busy && (
              <div className="external-upgrades external-detail">
                {flacResults.length === 0 ? (
                  <span className="external-hint">No FLAC matches yet.</span>
                ) : (
                  flacResults.map((file) => (
                    <button
                      className="external-upgrade"
                      key={`${file.username}/${file.filename}`}
                      disabled={state.transferId !== undefined}
                      onClick={() => void downloadUpgrade(result.id, file)}
                    >
                      <ArrowDownToLine size={14} />
                      <span>{file.filename?.split("/").at(-1)}</span>
                      <small>
                        {file.bitrate ? `${file.bitrate} kbps` : "FLAC"}
                        {file.size ? ` · ${(file.size / 1_000_000).toFixed(1)} MB` : ""}
                      </small>
                    </button>
                  ))
                )}
                <button
                  className="external-refresh"
                  onClick={() => void readSoulseekResults(result.id, state.id!)}
                >
                  Refresh matches
                </button>
              </div>
            )}
            {state?.transferId && (
              <div className="external-transfer external-detail">
                <span>Lossless download · {state.transferStatus}</span>
                {state.transferStatus === "active" && (
                  <button onClick={() => void refreshTransfer(result.id, state.transferId!)}>
                    Refresh status
                  </button>
                )}
                {transferCompleted(state.transferStatus) &&
                  (state.imported ? (
                    <small>
                      {state.queueReplaced
                        ? "FLAC replaced the YouTube track in your queue."
                        : "Lossless version imported into Grace."}
                    </small>
                  ) : (
                    <button
                      disabled={state.busy}
                      onClick={() => void importUpgrade(result.id, result, state)}
                    >
                      Import FLAC into Grace
                    </button>
                  ))}
                {state.busy && <small>Importing…</small>}
              </div>
            )}
            {state?.error && (
              <p className="external-hint external-detail" role="status">
                {state.error}
              </p>
            )}
          </article>
        );
      })}
    </section>
  );
}
