import type { Track, TrackId } from "@grace/contracts";
import { WEB_TRANSIENT_CACHE_DEFAULT_BYTES } from "@grace/domain";
import { Search, Settings, Shuffle, X } from "lucide-react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";
import { formatBytes } from "../lib/format.ts";
import { AlbumCard, type AlbumSummary } from "./AlbumCard.tsx";
import { CoverArt } from "./CoverArt.tsx";
import { TrackRow } from "./TrackRow.tsx";

const tabs = ["Albums", "Artists", "Songs", "Favorites"] as const;
export type Route =
  | { page: "Listen" }
  | { page: "Offline" }
  | { page: "Library"; tab: (typeof tabs)[number]; detail?: string };
interface BrowseProps {
  state: GracePlayerState;
  albums: AlbumSummary[];
  navigate: (route: Route) => void;
  actions: (track: Track) => void;
  selection: ReadonlySet<TrackId> | null;
  select: (ids: ReadonlySet<TrackId> | null) => void;
}
function Songs({
  state,
  tracks,
  label,
  actions,
  selection,
  select,
}: BrowseProps & { tracks: readonly Track[]; label: string }) {
  const chosen = tracks.filter((t) => selection?.has(t.id));
  return (
    <section aria-label={label}>
      {tracks.length === 0 && <p className="text-ink-secondary">No songs here yet.</p>}
      {selection && (
        <div className="sticky top-0 z-10 flex items-center justify-end gap-5 bg-canvas py-3 text-sm">
          <span>{chosen.length} selected</span>
          <button
            disabled={!chosen.length}
            onClick={() => {
              player.addTracksToQueue(chosen, true);
              select(null);
            }}
          >
            Play
          </button>
          <button
            disabled={!chosen.length}
            onClick={() => {
              player.addTracksToQueue(chosen);
              select(null);
            }}
          >
            Add to queue
          </button>
          <button onClick={() => select(null)}>Cancel</button>
        </div>
      )}
      {tracks.map((track, index) => (
        <TrackRow
          key={track.id}
          track={track}
          index={index}
          isActive={state.currentTrack?.id === track.id}
          isPlaying={state.audio.isPlaying}
          isCached={state.cachedTrackIds.has(track.id)}
          isFavorite={state.favoriteIds.has(track.id)}
          selectionMode={selection !== null}
          isSelected={selection?.has(track.id) ?? false}
          showAlbumColumn={true}
          onOpenActions={() => actions(track)}
          onSelect={() => {
            if (!selection) {
              if (state.currentTrack?.id === track.id) player.togglePlay();
              else void player.playFromList(tracks, index, label);
              return;
            }
            const ids = new Set(selection);
            if (ids.has(track.id)) ids.delete(track.id);
            else ids.add(track.id);
            select(ids);
          }}
        />
      ))}
    </section>
  );
}

function Listen(props: BrowseProps) {
  const { state, albums, navigate } = props;
  const byId = new Map(state.tracks.map((t) => [t.id, t]));
  const recent = state.recentTrackIds.map((id) => byId.get(id)).filter((t) => t !== undefined);
  return (
    <>
      {recent.length > 0 && (
        <section>
          <h2>Recently played</h2>
          <div className="rail">
            {recent.map((t, i) => (
              <button key={t.id} className="recent" onClick={() => player.resumeRecent(recent, i)}>
                <span className="art">
                  <CoverArt coverHash={t.coverHash} seedText={t.album} sizes={60} />
                </span>
                <span className="min-w-0">
                  <strong>{t.title}</strong>
                  <span>{t.artist}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
      <section>
        <h2>
          <button onClick={() => navigate({ page: "Library", tab: "Albums" })}>Albums</button>
        </h2>
        <div className="rail">
          {albums.slice(0, 16).map((item) => (
            <AlbumCard
              key={item.key}
              item={item}
              open={(detail) => navigate({ page: "Library", tab: "Albums", detail })}
            />
          ))}
        </div>
      </section>
      <section>
        <h2>
          <button onClick={() => navigate({ page: "Library", tab: "Songs" })}>Songs</button>
        </h2>
        <Songs {...props} tracks={state.tracks} label="Songs" />
      </section>
    </>
  );
}

function Library(props: BrowseProps & { route: Extract<Route, { page: "Library" }> }) {
  const {
    state,
    albums,
    navigate,
    route: { tab, detail },
  } = props;
  const album = tab === "Albums" ? albums.find((a) => a.key === detail) : undefined;
  const tracks =
    album?.tracks ??
    state.tracks.filter((t) =>
      tab === "Favorites" ? state.favoriteIds.has(t.id) : tab !== "Artists" || t.artist === detail,
    );
  const artists = new Map(state.tracks.map((t) => [t.artist, t.coverHash]));
  const label = album?.album ?? detail ?? tab;
  return (
    <>
      <nav className="room-nav" aria-label="Browse library">
        {tabs.map((name) => (
          <button
            key={name}
            aria-current={tab === name ? "page" : undefined}
            onClick={() => navigate({ page: "Library", tab: name })}
          >
            {name}
          </button>
        ))}
      </nav>
      {tab === "Albums" && !detail ? (
        <div className="collection">
          {albums.map((item) => (
            <AlbumCard
              key={item.key}
              item={item}
              open={(key) => navigate({ page: "Library", tab, detail: key })}
            />
          ))}
        </div>
      ) : tab === "Artists" && !detail ? (
        <div className="collection">
          {[...artists].map(([artist, hash]) => (
            <button
              key={artist}
              className="sleeve"
              onClick={() => navigate({ page: "Library", tab, detail: artist })}
            >
              <span className="art">
                <CoverArt coverHash={hash} seedText={artist} />
              </span>
              <strong>{artist}</strong>
            </button>
          ))}
        </div>
      ) : (
        <section>
          {detail && (
            <div className="mb-5 flex flex-wrap items-center gap-4">
              <button onClick={() => navigate({ page: "Library", tab })} className="text-accent">
                Back to {tab.toLowerCase()}
              </button>
              <h2 className="min-w-0 truncate">{label}</h2>
              {album && (
                <button
                  onClick={() =>
                    navigate({ page: "Library", tab: "Artists", detail: album.artist })
                  }
                >
                  {album.artist}
                </button>
              )}
              <button className="action" onClick={() => void player.playFromList(tracks, 0, label)}>
                Play
              </button>
              <button
                aria-label="Shuffle selection"
                onClick={() => void player.playFromList(tracks, 0, label, true)}
              >
                <Shuffle size={18} />
              </button>
            </div>
          )}
          <Songs {...props} tracks={tracks} label={label} />
        </section>
      )}
    </>
  );
}

function Offline(props: BrowseProps) {
  const { state } = props;
  const tracks = state.tracks.filter((t) => state.cachedTrackIds.has(t.id));
  return (
    <>
      <section className="max-w-lg space-y-3 text-sm text-ink-secondary">
        <h2>Temporary audio</h2>
        <p>
          {formatBytes(state.cachedBytes)} of {WEB_TRANSIENT_CACHE_DEFAULT_BYTES / 1048576} MiB in{" "}
          {state.cacheStorageMode === "opfs" ? "browser storage (OPFS)" : "session memory"}
        </p>
        <progress
          className="block h-1 w-full accent-accent"
          max={WEB_TRANSIENT_CACHE_DEFAULT_BYTES}
          value={state.cachedBytes}
          aria-label="Audio cache usage"
        />
        <p>
          Older songs make room for new ones.{" "}
          {state.cacheStorageMode === "opfs"
            ? "Your browser can also remove these files."
            : "Closing this tab clears them."}
        </p>
        <button
          className="action"
          disabled={!state.cachedTrackCount}
          onClick={() => void player.clearOfflineCache()}
        >
          Clear cache
        </button>
      </section>
      <Songs {...props} tracks={tracks} label="Cached songs" />
    </>
  );
}

export function Destinations(
  props: BrowseProps & { route: Route; search: () => void; settings: () => void },
) {
  const { route, state, navigate, search, settings } = props;
  const pages = ["Listen", "Library", "Offline"] as const;
  return (
    <>
      <header className="room-head">
        <span className="brand">Grace</span>
        <nav className="room-nav" aria-label="Main">
          {pages.map((page) => (
            <button
              key={page}
              aria-current={route.page === page ? "page" : undefined}
              onClick={() => navigate(page === "Library" ? { page, tab: "Albums" } : { page })}
            >
              {page}
            </button>
          ))}
        </nav>
        <button aria-label="Search library" onClick={search}>
          <Search size={19} />
          <span className="hidden sm:inline">Search</span>
        </button>
        <button
          aria-label={`Library and sync settings (${state.wsStatus === "live" ? "Live sync" : "Offline"})`}
          onClick={settings}
        >
          <Settings size={19} />
        </button>
      </header>
      <main key={JSON.stringify(route)} className="min-h-0 flex-1 overflow-y-auto">
        <div className="room">
          <div className="flex items-center justify-between">
            <h1>{route.page}</h1>
            {route.page === "Listen" && state.tracks.length > 0 && (
              <button className="action" onClick={() => player.playShuffleAll()}>
                <Shuffle size={16} />
                Shuffle
              </button>
            )}
          </div>
          {(state.statusMessage || state.audio.errorMessage) && (
            <div className="flex gap-3 text-sm" role="status">
              {state.statusMessage ?? state.audio.errorMessage}
              {state.statusMessage && (
                <button aria-label="Dismiss message" onClick={() => player.dismissStatusMessage()}>
                  <X size={16} />
                </button>
              )}
            </div>
          )}
          {route.page === "Offline" ? (
            <Offline {...props} />
          ) : !state.tracks.length ? (
            <section>
              <h2>Your library is empty</h2>
              <button
                className="action"
                disabled={state.isScanning}
                onClick={() => void player.triggerScan()}
              >
                {state.isScanning ? "Scanning…" : "Scan music folder"}
              </button>
            </section>
          ) : route.page === "Listen" ? (
            <Listen {...props} />
          ) : (
            <Library {...props} route={route} />
          )}
        </div>
      </main>
    </>
  );
}
