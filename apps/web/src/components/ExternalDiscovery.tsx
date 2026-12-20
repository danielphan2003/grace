// @effect-diagnostics globalFetch:off globalTimers:off -- debounced UI integration with the same-origin Grace On Demand catalog API
import { Globe, Music2 } from "lucide-react";
import { useEffect, useState } from "react";
import { gracePlayerStore as player, type OnDemandCatalogSong } from "../audio/GracePlayerStore.ts";
import { formatDuration } from "../lib/format.ts";

interface Props {
  readonly query: string;
}

export function ExternalDiscovery({ query }: Props) {
  const [songs, setSongs] = useState<ReadonlyArray<OnDemandCatalogSong>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- Debounce and cancel the remote catalog search while this query is active.
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSongs([]);
      setLoading(false);
      setError(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    const timer = setTimeout(() => {
      void fetch(`/api/discovery/catalog/search?q=${encodeURIComponent(trimmed)}`)
        .then(async (response) => {
          if (!response.ok) throw new Error("On Demand search unavailable");
          return (await response.json()) as { results?: ReadonlyArray<OnDemandCatalogSong> };
        })
        .then((payload) => {
          if (active) setSongs(payload.results ?? []);
        })
        .catch(() => {
          if (active) {
            setSongs([]);
            setError("On Demand search is unavailable right now.");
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

  if (query.trim().length < 2) return null;
  return (
    <section className="external-discovery" aria-label="On Demand songs">
      <h2>
        <Globe size={16} /> On Demand
      </h2>
      {loading && <p className="external-hint">Searching…</p>}
      {error && (
        <p className="external-hint" role="status">
          {error}
        </p>
      )}
      {!loading && !error && songs.length === 0 && (
        <p className="external-hint">No On Demand matches yet.</p>
      )}
      {songs.map((song) => {
        const thumbUrl = song.artworkThumbUrl ?? song.artworkUrl;
        return (
          <article className="external-result" key={song.id}>
            <div className="row external-row">
              <button
                className="entry"
                aria-label={`Play ${song.title} by ${song.artist} On Demand`}
                onClick={() => void player.playOnDemand(song)}
              >
                <span className="external-thumb" aria-hidden="true">
                  {thumbUrl ? (
                    <img
                      src={`/api/discovery/cover?url=${encodeURIComponent(thumbUrl)}`}
                      alt=""
                      loading="lazy"
                    />
                  ) : (
                    <Music2 size={18} />
                  )}
                </span>
                <span className="meta">
                  <strong>{song.title}</strong>
                  <small>
                    {song.artist}
                    {song.album ? ` · ${song.album}` : ""}
                  </small>
                </span>
                <span className="end">
                  <span className="duration">
                    <time>{song.durationMs ? formatDuration(song.durationMs) : "--:--"}</time>
                  </span>
                </span>
              </button>
            </div>
          </article>
        );
      })}
    </section>
  );
}
