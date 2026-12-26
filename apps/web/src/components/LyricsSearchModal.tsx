import { buildInitialLyricsQuery, formatDuration } from "@grace/client-runtime";
import type {
  LyricsCandidate,
  LyricsCandidateSource,
  LyricsDocument,
  LyricsSyncLevel,
  Track,
} from "@grace/contracts";
import { Loader2, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";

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
  currentLyrics,
  close,
}: {
  readonly track: Track;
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
    <div
      className="sheet-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Search lyrics">
        <div className="sheet-head">
          <h3>Search lyrics</h3>
          <button type="button" className="icon-btn" aria-label="Close" onClick={close}>
            <X size={18} />
          </button>
        </div>

        <div className="metadata-modal">
          <p className="metadata-current">
            <span className="meta">
              <small
                className={
                  currentLyricsInfo.aligned
                    ? "metadata-cover-tag metadata-cover-tag-high"
                    : "metadata-cover-tag"
                }
              >
                {currentLyricsInfo.label}
              </small>
            </span>
          </p>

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
                    <span className="meta">
                      <strong>{candidate.title}</strong>
                      <small>{meta}</small>
                      {candidate.previewLines[0] && <small>{candidate.previewLines[0]}</small>}
                    </span>
                    {isApplying && <Loader2 size={15} className="spin" />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
