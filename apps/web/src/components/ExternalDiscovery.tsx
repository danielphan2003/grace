// @effect-diagnostics globalTimers:off -- debounced UI integration with the shared GraceApiClient On Demand catalog endpoint
import type { Track, TrackId } from "@grace/contracts";
import { Ellipsis, Globe, Heart, Music2 } from "lucide-react";
import { useSyncExternalStore } from "react";
import {
  gracePlayerStore as player,
  type GracePlayerState,
  type OnDemandCatalogSong,
} from "../audio/GracePlayerStore.ts";
import { resolveEnvApiUrl, resolveRemoteApiUrl } from "../audio/webAuth.ts";
import { formatDuration } from "../lib/format.ts";
import { createLongPressHandlers } from "../lib/longPress.ts";
import type { MenuAnchor } from "./Menu.tsx";

interface Props {
  readonly query: string;
  readonly state: GracePlayerState;
  readonly onSong: (track: Track, trigger: MenuAnchor) => void;
}

interface OnDemandSearchSnapshot {
  readonly query: string;
  readonly songs: ReadonlyArray<OnDemandCatalogSong>;
  readonly loading: boolean;
  readonly error: string | null;
}

const IDLE_SEARCH_SNAPSHOT: OnDemandSearchSnapshot = {
  query: "",
  songs: [],
  loading: false,
  error: null,
};

let searchSnapshot: OnDemandSearchSnapshot = IDLE_SEARCH_SNAPSHOT;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchController: AbortController | null = null;
let searchSeq = 0;
const searchListeners = new Set<() => void>();

function emitSearch(next: OnDemandSearchSnapshot): void {
  searchSnapshot = next;
  for (const listener of searchListeners) {
    listener();
  }
}

function subscribeOnDemandSearch(listener: () => void): () => void {
  searchListeners.add(listener);
  return () => {
    searchListeners.delete(listener);
  };
}

function getOnDemandSearchSnapshot(): OnDemandSearchSnapshot {
  return searchSnapshot;
}

export function scheduleOnDemandSearch(query: string): void {
  const trimmed = query.trim();
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  searchController?.abort();
  searchController = null;
  const seq = ++searchSeq;
  if (trimmed.length < 2) {
    if (searchSnapshot !== IDLE_SEARCH_SNAPSHOT) {
      emitSearch(IDLE_SEARCH_SNAPSHOT);
    }
    return;
  }
  emitSearch({
    query: trimmed,
    songs: searchSnapshot.query === trimmed ? searchSnapshot.songs : [],
    loading: true,
    error: null,
  });
  searchTimer = setTimeout(() => {
    searchTimer = null;
    const controller = new AbortController();
    searchController = controller;
    void player
      .searchOnDemand(trimmed, controller.signal)
      .then((results) => {
        if (seq !== searchSeq || controller.signal.aborted) return;
        emitSearch({
          query: trimmed,
          songs: results,
          loading: false,
          error: null,
        });
      })
      .catch(() => {
        if (seq !== searchSeq || controller.signal.aborted) return;
        emitSearch({
          query: trimmed,
          songs: [],
          loading: false,
          error: "On Demand search is unavailable right now.",
        });
      });
  }, 250);
}

export function ExternalDiscovery({ query, state, onSong }: Props) {
  const { songs, loading, error } = useSyncExternalStore(
    subscribeOnDemandSearch,
    getOnDemandSearchSnapshot,
  );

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
                      src={(() => {
                        const coverPath = `/api/discovery/cover?url=${encodeURIComponent(thumbUrl)}`;
                        const acqEnvId = player.getEnvIdForCapability("acquisition");
                        return acqEnvId
                          ? resolveEnvApiUrl(acqEnvId, coverPath)
                          : resolveRemoteApiUrl(coverPath);
                      })()}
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
