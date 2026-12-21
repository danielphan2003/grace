// @effect-diagnostics globalFetch:off globalTimers:off -- debounced UI integration with the same-origin Grace On Demand catalog API
import type { Track, TrackId } from "@grace/contracts";
import { Ellipsis, Globe, Heart, Music2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  gracePlayerStore as player,
  type GracePlayerState,
  type OnDemandCatalogSong,
} from "../audio/GracePlayerStore.ts";
import { formatDuration } from "../lib/format.ts";
import { createLongPressHandlers } from "../lib/longPress.ts";
import type { MenuAnchor } from "./Menu.tsx";

interface Props {
  readonly query: string;
  readonly state: GracePlayerState;
  readonly onSong: (track: Track, trigger: MenuAnchor) => void;
}

export function ExternalDiscovery({ query, state, onSong }: Props) {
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
        const trackId = `od_${song.id}` as TrackId;
        const upgradedId = state.onDemand[trackId]?.upgradedTrack?.id;
        const favorite =
          state.favoriteIds.has(trackId) ||
          (upgradedId !== undefined && state.favoriteIds.has(upgradedId));
        const openMenu = (trigger: MenuAnchor) => {
          const track = state.onDemand[trackId]?.upgradedTrack ?? player.ensureOnDemandEntry(song);
          onSong(track, trigger);
        };
        const longPress = createLongPressHandlers(openMenu);
        return (
          <article className="external-result" key={song.id}>
            <div className="row external-row">
              <button
                className="entry"
                aria-label={`Play ${song.title} by ${song.artist} On Demand`}
                {...longPress}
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
              <button
                className="icon row-heart"
                aria-label={
                  favorite
                    ? "Remove " + song.title + " from favorites"
                    : "Add " + song.title + " to favorites"
                }
                aria-pressed={favorite}
                onClick={() => void player.toggleOnDemandFavorite(song)}
              >
                <Heart fill={favorite ? "currentColor" : "none"} />
              </button>
              <button
                className="icon"
                aria-label={"More actions for " + song.title + " by " + song.artist}
                aria-haspopup="dialog"
                onClick={(e) => openMenu(e.currentTarget)}
              >
                <Ellipsis />
              </button>
            </div>
          </article>
        );
      })}
    </section>
  );
}
