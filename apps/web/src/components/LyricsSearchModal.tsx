import { buildInitialLyricsQuery, formatDuration } from "@grace/client-runtime";
import type {
  LyricsCandidate,
  LyricsCandidateSource,
  LyricsDocument,
  LyricsSyncLevel,
  Track,
} from "@grace/contracts";
import { Loader2, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import { Menu, type MenuAnchor } from "./Menu.tsx";

function describeCurrentLyrics(
  lyrics: LyricsDocument | null | undefined,
  track: Track,
): { readonly label: string; readonly aligned: boolean } {
  if (lyrics) {
    const hasWords = lyrics.lines.some((line) => line.words.length > 0);
    const syncLabel =
      lyrics.format === "plain" ? "Plain text" : hasWords ? "Word-synced" : "Line-synced";
    const formatLabel = lyrics.format.toUpperCase();
    const aligned = lyrics.timingSource === "aligned";
    const timingLabel = aligned ? "Aligned by Grace" : "Provider timing";
    return {
      label:
        lyrics.format === "plain"
          ? `Current: ${syncLabel}`
          : `Current: ${syncLabel} (${formatLabel}) · ${timingLabel}`,
      aligned,
    };
  }
  if (track.hasLyrics) {
    const fmt = track.lyricsFormat ? ` (${track.lyricsFormat.toUpperCase()})` : "";
    return { label: `Current: Saved lyrics${fmt}`, aligned: false };
  }
  return { label: "Current: No lyrics", aligned: false };
}

function formatSyncLabel(level: LyricsSyncLevel): string {
  switch (level) {
    case "word":
      return "Word-synced";
    case "line":
      return "Synced";
    case "plain":
      return "Plain";
  }
}

function formatSourceLabel(source: LyricsCandidateSource): string {
  switch (source) {
    case "amll":
      return "AMLL";
    case "lrclib":
      return "LRCLIB";
    case "netease":
      return "NetEase";
    case "qq":
      return "QQ";
    case "unison":
      return "Unison";
    case "betterlyrics":
      return "Better Lyrics";
  }
}

export function LyricsSearchModal({
  track,
  anchor,
  currentLyrics,
  close,
}: {
  readonly track: Track;
  readonly anchor: MenuAnchor;
  readonly currentLyrics?: LyricsDocument | null;
  readonly close: () => void;
}) {
  const currentLyricsInfo = describeCurrentLyrics(currentLyrics, track);
  const [query, setQuery] = useState(() => buildInitialLyricsQuery(track));
  const [candidates, setCandidates] = useState<ReadonlyArray<LyricsCandidate>>([]);
  const [loading, setLoading] = useState(true);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const runSearch = async (customQuery?: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const trimmed = customQuery?.trim();
      const res = await player.fetchTrackLyricsCandidates(
        track.id,
        {
          ...(trimmed ? { query: trimmed } : {}),
          title: track.title,
          artist: track.artist,
          album: track.album,
          durationMs: track.durationMs,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setCandidates(res.candidates);
      if (!trimmed && res.query) setQuery(res.query);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Could not search lyrics.");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads initial lyrics candidates when modal opens
  useEffect(() => {
    void runSearch();
    return () => {
      abortRef.current?.abort();
    };
  }, [track.id]);

  const applyCandidate = async (candidate: LyricsCandidate) => {
    if (applyingId !== null) return;
    setApplyingId(candidate.id);
    setError(null);
    try {
      await player.applyTrackLyrics(track.id, {
        candidateId: candidate.id,
        title: track.title,
        artist: track.artist,
      });
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not apply lyrics.");
      setApplyingId(null);
    }
  };

  return (
    <Menu center title="Search lyrics" anchor={anchor} close={close}>
      <div className="metadata-modal">
        <div className="lyrics-modal-head">
          <h2 className="lyrics-modal-title">Search lyrics</h2>
          <span
            className={
              currentLyricsInfo.aligned ? "metadata-badge cover-high" : "metadata-badge source"
            }
          >
            {currentLyricsInfo.label}
          </span>
        </div>

        <form
          className="metadata-search"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(query);
          }}
        >
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Song or artist"
            aria-label="Search lyrics"
            disabled={applyingId !== null}
          />
          <button
            type="submit"
            className="metadata-btn"
            disabled={loading || applyingId !== null || query.trim().length === 0}
          >
            <Search size={15} />
            Search
          </button>
        </form>

        {error && (
          <p className="metadata-error" role="alert">
            {error}
          </p>
        )}

        <div className="metadata-candidates" role="list" aria-label="Lyrics matches">
          {loading ? (
            <p className="metadata-empty">
              <Loader2 size={16} className="spin" />
              Searching...
            </p>
          ) : candidates.length === 0 ? (
            <p className="metadata-empty">No matches found.</p>
          ) : (
            candidates.map((candidate) => {
              const isApplying = applyingId === candidate.id;
              const meta = [
                candidate.artist,
                candidate.durationMs ? formatDuration(candidate.durationMs) : null,
                formatSyncLabel(candidate.syncLevel),
                formatSourceLabel(candidate.source),
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <button
                  key={candidate.id}
                  type="button"
                  role="listitem"
                  className="metadata-candidate"
                  disabled={applyingId !== null}
                  onClick={() => void applyCandidate(candidate)}
                >
                  <span className="metadata-candidate-body">
                    <strong className="truncate">{candidate.title}</strong>
                    <small className="truncate">{meta}</small>
                    {candidate.previewLines[0] && (
                      <small className="truncate">{candidate.previewLines[0]}</small>
                    )}
                  </span>
                  {isApplying && (
                    <span className="metadata-candidate-action" aria-hidden="true">
                      <Loader2 size={16} className="spin" />
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </Menu>
  );
}
