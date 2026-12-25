// @effect-diagnostics globalTimers:off -- debounced UI integration with the shared GraceApiClient On Demand catalog endpoint
import { formatDuration } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { Globe, Heart, Music2 } from "lucide-react";
import { useSyncExternalStore } from "react";
import {
  gracePlayerStore as player,
  type GracePlayerState,
  type OnDemandCatalogSong,
} from "../audio/GracePlayerStore.ts";
import { createExternalStore } from "../lib/externalStore.ts";
import { createLongPressHandlers } from "../lib/longPress.ts";
import { DiscoveryCover } from "./CoverArt.tsx";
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

const searchStore = createExternalStore<OnDemandSearchSnapshot>(IDLE_SEARCH_SNAPSHOT);
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchController: AbortController | null = null;
let searchSeq = 0;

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
    if (searchStore.getSnapshot() !== IDLE_SEARCH_SNAPSHOT) {
      searchStore.set(IDLE_SEARCH_SNAPSHOT);
    }
    return;
  }
  const current = searchStore.getSnapshot();
  searchStore.set({
    query: trimmed,
    songs: current.query === trimmed ? current.songs : [],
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
        searchStore.set({
          query: trimmed,
          songs: results,
          loading: false,
          error: null,
        });
      })
      .catch(() => {
        if (seq !== searchSeq || controller.signal.aborted) return;
        searchStore.set({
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
    searchStore.subscribe,
    searchStore.getSnapshot,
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
                    <DiscoveryCover
                      artworkUrl={thumbUrl}
                      envId={player.getEnvIdForCapability("acquisition") ?? undefined}
                      fallback={<Music2 size={18} />}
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
            </div>
          </article>
        );
      })}
    </section>
  );
}
