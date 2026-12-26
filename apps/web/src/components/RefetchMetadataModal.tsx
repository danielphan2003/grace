import type { EnvironmentId } from "@grace/client-runtime";
import type {
  MetadataCandidate,
  MetadataCandidateSource,
  MetadataReleaseType,
  Track,
  TrackMetadataCandidatesResponse,
} from "@grace/contracts";
import { Check, Loader2, Music2, Search, Sparkles } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import { resolveDiscoveryCoverSrc, subscribeCoverUrls } from "../audio/webHost.ts";
import { CoverArt } from "./CoverArt.tsx";

function CandidateThumb({
  artworkUrl,
  envId,
}: {
  readonly artworkUrl: string | undefined;
  readonly envId: EnvironmentId | undefined;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = useSyncExternalStore(subscribeCoverUrls, () =>
    resolveDiscoveryCoverSrc(artworkUrl, envId),
  );
  if (!src || failedSrc === src) {
    return <Music2 size={18} />;
  }
  return <img src={src} alt="" loading="lazy" onError={() => setFailedSrc(src)} />;
}

function formatReleaseType(type: MetadataReleaseType): string {
  switch (type) {
    case "album":
      return "Album";
    case "ep":
      return "EP";
    case "single":
      return "Single";
    case "soundtrack":
      return "Soundtrack";
    case "compilation":
      return "Compilation";
  }
}

function formatSourceLabel(source: MetadataCandidateSource): string {
  switch (source) {
    case "itunes":
      return "iTunes";
    case "deezer":
      return "Deezer";
    case "musicbrainz":
      return "MusicBrainz";
    case "youtube":
      return "YouTube";
  }
}

function artworkSizeFromUrl(url: string): number | null {
  const match = /(?:^|[^\d])(\d{2,5})x(\d{2,5})(?:[^\d]|$)/iu.exec(url);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width <= 0 || height <= 0) {
    return null;
  }
  return Math.min(width, height);
}

function describeCoverArt(candidate: MetadataCandidate): {
  readonly label: string;
  readonly tone: "high" | "warn";
} {
  if (!candidate.artworkUrl) {
    return { label: "No cover art", tone: "warn" };
  }
  if (candidate.source === "youtube") {
    return { label: "YouTube thumbnail", tone: "high" };
  }
  const pixels =
    artworkSizeFromUrl(candidate.artworkUrl) ??
    (candidate.source === "itunes" ? 1200 : candidate.source === "deezer" ? 1000 : null);
  if (pixels === null) {
    return { label: "Cover art included", tone: "high" };
  }
  if (pixels >= 1000) {
    return { label: `High-res cover (${pixels}px)`, tone: "high" };
  }
  if (pixels >= 500) {
    return { label: `Standard cover (${pixels}px)`, tone: "high" };
  }
  return { label: `Low-res cover (${pixels}px)`, tone: "warn" };
}

export function RefetchMetadataModal({ track, close }: { track: Track; close: () => void }) {
  const [query, setQuery] = useState(() => `${track.artist} ${track.title}`.trim());
  const [response, setResponse] = useState<TrackMetadataCandidatesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const loadCandidates = async (customQuery?: string) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const trimmed = customQuery?.trim();
      const res = await player.fetchTrackMetadataCandidates(
        track.id,
        trimmed ? { query: trimmed } : undefined,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setResponse(res);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Could not fetch song info.");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- fetch ranked canonical release candidates when modal opens
  useEffect(() => {
    void loadCandidates();
    return () => {
      controllerRef.current?.abort();
    };
  }, [track.id]);

  const applyCandidate = async (candidate: MetadataCandidate) => {
    if (applyingId !== null) return;
    setApplyingId(candidate.id);
    setError(null);
    try {
      await player.applyTrackMetadata(track.id, {
        title: candidate.title,
        artist: candidate.artist,
        album: candidate.album,
        albumArtist: candidate.albumArtist,
        ...(candidate.releaseYear !== undefined ? { releaseYear: candidate.releaseYear } : {}),
        ...(candidate.trackNumber !== undefined ? { trackNumber: candidate.trackNumber } : {}),
        ...(candidate.discNumber !== undefined ? { discNumber: candidate.discNumber } : {}),
        ...(candidate.artworkUrl ? { artworkUrl: candidate.artworkUrl } : {}),
        source: `manual:${candidate.source}`,
      });
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update song info.");
      setApplyingId(null);
    }
  };

  const candidates = response?.candidates ?? [];
  const bestCandidate = candidates[0] ?? null;
  const currentHasCover = response ? Boolean(response.current.coverHash) : Boolean(track.coverHash);
  const currentCoverWidth = response?.current.coverWidth;
  const currentCoverHeight = response?.current.coverHeight;
  const currentCoverMinPx =
    currentCoverWidth !== undefined && currentCoverHeight !== undefined
      ? Math.min(currentCoverWidth, currentCoverHeight)
      : null;
  const currentCoverLowRes = currentCoverMinPx !== null && currentCoverMinPx < 600;
  const currentCoverLabel = !currentHasCover
    ? "No cover art (generated placeholder)"
    : currentCoverWidth !== undefined && currentCoverHeight !== undefined
      ? currentCoverLowRes
        ? `Low-res cover (${currentCoverWidth}x${currentCoverHeight})`
        : `Cover art (${currentCoverWidth}x${currentCoverHeight})`
      : "Cover art on file";

  return (
    <div className="metadata-modal">
      <div className="device metadata-current">
        <CoverArt track={track} />
        <span className="meta">
          <strong>{track.title}</strong>
          <small>{track.artist}</small>
          <small className="metadata-current-album">
            <span>{track.album}</span>
            {response?.current.isCompilation && (
              <span className="metadata-badge compilation">Compilation</span>
            )}
            <span
              className={`metadata-badge ${currentHasCover && !currentCoverLowRes ? "cover-high" : "cover-warn"}`}
            >
              {currentCoverLabel}
            </span>
          </small>
        </span>
      </div>

      <form
        className="metadata-search"
        onSubmit={(e) => {
          e.preventDefault();
          void loadCandidates(query);
        }}
      >
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Artist and song title..."
          aria-label="Search query for song info"
          disabled={applyingId !== null}
        />
        <button type="submit" className="metadata-btn" disabled={loading || applyingId !== null}>
          <Search size={15} />
          Search
        </button>
      </form>

      {bestCandidate && (
        <div className="metadata-quick-actions">
          <button
            type="button"
            className="metadata-btn primary"
            disabled={loading || applyingId !== null}
            onClick={() => void applyCandidate(bestCandidate)}
          >
            {applyingId === bestCandidate.id ? (
              <Loader2 size={15} className="spin" />
            ) : (
              <Sparkles size={15} />
            )}
            {applyingId === bestCandidate.id ? "Applying..." : "Auto-pick best"}
          </button>
        </div>
      )}

      {error && (
        <p className="metadata-error" role="alert">
          {error}
        </p>
      )}

      <div className="metadata-candidates" role="list" aria-label="Canonical release candidates">
        {loading ? (
          <p className="metadata-empty">
            <Loader2 size={16} className="spin" />
            Searching official releases...
          </p>
        ) : candidates.length === 0 ? (
          <p className="metadata-empty">
            No matching releases found. Try refining the search query above.
          </p>
        ) : (
          candidates.map((candidate) => {
            const envId = player.getTrackEnvironmentId(track.id);
            const isApplying = applyingId === candidate.id;
            const subtitle = [
              candidate.artist,
              candidate.releaseYear !== undefined ? String(candidate.releaseYear) : "",
            ]
              .filter(Boolean)
              .join(" · ");
            const coverInfo = describeCoverArt(candidate);
            return (
              <button
                key={candidate.id}
                type="button"
                role="listitem"
                className="metadata-candidate"
                disabled={applyingId !== null}
                onClick={() => void applyCandidate(candidate)}
              >
                <span className="metadata-thumb" aria-hidden="true">
                  <CandidateThumb
                    artworkUrl={candidate.artworkThumbUrl ?? candidate.artworkUrl}
                    envId={envId}
                  />
                </span>
                <span className="metadata-candidate-body">
                  <strong className="truncate">{candidate.album}</strong>
                  <small className="truncate">{subtitle}</small>
                  <span className="metadata-badges">
                    <span className="metadata-badge">
                      {formatReleaseType(candidate.releaseType)}
                    </span>
                    <span className="metadata-badge source">
                      {formatSourceLabel(candidate.source)}
                    </span>
                    <span className={`metadata-badge cover-${coverInfo.tone}`}>
                      {coverInfo.label}
                    </span>
                    {candidate.title.toLowerCase() !== track.title.toLowerCase() && (
                      <span className="metadata-title-diff truncate">{candidate.title}</span>
                    )}
                  </span>
                </span>
                <span className="metadata-candidate-action" aria-hidden="true">
                  {isApplying ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
