import {
  filterTracksByEnvironment,
  foldSearchText,
  formatBytes,
  formatDuration,
  LOCAL_ENVIRONMENT_ID,
  type OfflinePolicy,
} from "@grace/client-runtime";
import type { MusicMemory, Track, TrackId } from "@grace/contracts";
import { WEB_TRANSIENT_CACHE_DEFAULT_BYTES } from "@grace/domain";
import {
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowRight,
  AudioLines,
  CheckCircle2,
  ChevronRight,
  Circle,
  Download,
  FolderOpen,
  Heart,
  MapPin,
  Play,
  RefreshCw,
  Search,
  Settings2,
  Shuffle,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { lazy, Suspense, useRef, useState, type ChangeEvent, type RefObject } from "react";
import {
  gracePlayerStore as player,
  OFFLINE_POLICIES,
  type GracePlayerState,
} from "../audio/GracePlayerStore.ts";
import { LOCAL_AUDIO_ACCEPT, supportsDirectoryPicker } from "../audio/LocalLibrary.ts";
import { createLongPressHandlers } from "../lib/longPress.ts";
import { pickLocalFiles } from "../lib/fileInput.ts";
import type { MenuAnchor } from "./Menu.tsx";
import { CoverArt } from "./CoverArt.tsx";
import { WindowedList } from "./WindowedList.tsx";

const IdentifySong = lazy(() =>
  import("./IdentifySong.tsx").then((module) => ({ default: module.IdentifySong })),
);
const ExternalDiscovery = lazy(() =>
  import("./ExternalDiscovery.tsx").then((module) => ({ default: module.ExternalDiscovery })),
);

export const filters = ["Favorites", "Albums", "Songs", "Offline", "Memories"] as const;
export const sorts = ["Newest", "Oldest", "Title", "Artist"] as const;
export type Filter = (typeof filters)[number];
export type Sort = (typeof sorts)[number];
export function trackArtists(track: Pick<Track, "artist" | "artists">): readonly string[] {
  if (track.artists && track.artists.length > 0) return track.artists;
  const parts = track.artist
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : [track.artist];
}
export function formatTrackArtist(track: Pick<Track, "artist" | "artists">): string {
  const list = trackArtists(track);
  return list.length > 1 && track.artist.includes(";") ? list.join(", ") : track.artist;
}
export const offlinePolicyFor = (policy: OfflinePolicy) =>
  OFFLINE_POLICIES.find((entry) => entry.id === policy)!;
export const formatLongDuration = (totalMs: number): string => {
  const minutes = Math.round(Math.max(0, totalMs) / 60_000);
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0 ? `${hours} hr` : `${hours} hr ${remainingMinutes} min`;
};
interface Props {
  state: GracePlayerState;
  mobile: boolean;
  hidden: boolean;
  tab: Filter;
  sort: Sort;
  group: { kind: "album" | "artist"; track: Track; artist?: string } | null;
  search: boolean;
  query: string;
  lyricMatches?: readonly Track[];
  selection: readonly TrackId[];
  positions: Map<string, number>;
  input: RefObject<HTMLInputElement | null>;
  settingsButton: RefObject<HTMLButtonElement | null>;
  back: () => void;
  onSearch: () => void;
  onFilter: (tab: Filter) => void;
  onQuery: (query: string) => void;
  onAlbum: (track: Track) => void;
  toggle: (id: TrackId) => void;
  onSettings: (anchor: HTMLElement) => void;
  onConnectServer: (anchor: HTMLElement) => void;
  onOfflinePolicy: (anchor: HTMLElement) => void;
  onSort: (anchor: HTMLElement) => void;
  onSong: (track: Track, anchor: MenuAnchor) => void;
  onMemory: (memory: MusicMemory, linked: Track | undefined, anchor: MenuAnchor) => void;
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const albumKey = (track: Track) => track.artist + "\0" + track.album;
const tie = (a: Track, b: Track) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
const newest = (a: Track, b: Track) => b.updatedAtMs - a.updatedAtMs || tie(a, b);
const favoriteRankDiff = (order: ReadonlyMap<TrackId, number>, a: Track, b: Track) =>
  (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER);
const importLocalFilesFromInput = (event: ChangeEvent<HTMLInputElement>) =>
  pickLocalFiles(event, (files) => void player.importLocalFiles(files));
interface TrackLookups {
  readonly byId: ReadonlyMap<TrackId, Track>;
  readonly bySignature: () => ReadonlyMap<string, Track>;
}
const trackLookupsCache = new WeakMap<readonly Track[], TrackLookups>();
function trackLookupsFor(tracks: readonly Track[]): TrackLookups {
  const cached = trackLookupsCache.get(tracks);
  if (cached !== undefined) return cached;
  const byId = new Map<TrackId, Track>();
  for (const track of tracks) byId.set(track.id, track);
  let bySignature: Map<string, Track> | undefined;
  const lookups: TrackLookups = {
    byId,
    bySignature: () => {
      if (bySignature === undefined) {
        bySignature = new Map<string, Track>();
        for (const track of tracks) {
          const signature = `${foldSearchText(track.title)}\0${foldSearchText(track.artist)}`;
          if (!bySignature.has(signature)) bySignature.set(signature, track);
        }
      }
      return bySignature;
    },
  };
  trackLookupsCache.set(tracks, lookups);
  return lookups;
}
function resolveMemoryTrack(lookups: TrackLookups | null, memory: MusicMemory): Track | undefined {
  if (lookups === null) return undefined;
  if (memory.trackId !== undefined) {
    const exact = lookups.byId.get(memory.trackId);
    if (exact !== undefined) return exact;
  }
  return lookups
    .bySignature()
    .get(`${foldSearchText(memory.recognizedTitle)}\0${foldSearchText(memory.recognizedArtist)}`);
}
interface LibraryRowsCache {
  readonly tracks: Props["state"]["tracks"];
  readonly favoriteIds: Props["state"]["favoriteIds"];
  readonly pinned: Props["state"]["pinned"];
  readonly pinning: Props["state"]["pinning"];
  readonly recentTrackIds: Props["state"]["recentTrackIds"];
  readonly searchIndex: Props["state"]["searchIndex"];
  readonly environmentFilter: Props["state"]["environmentFilter"];
  readonly trackEnvironments: Props["state"]["trackEnvironments"];
  readonly tab: Filter;
  readonly sort: Sort;
  readonly group: Props["group"];
  readonly query: string;
  readonly lyricMatches: readonly Track[] | undefined;
  readonly searching: boolean;
  readonly rows: Track[];
}
let libraryRowsCache: LibraryRowsCache | null = null;
const sameGroup = (left: Props["group"], right: Props["group"]) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.kind === right.kind &&
    left.track === right.track &&
    left.artist === right.artist);
function libraryRows(props: Props, searching: boolean): Track[] {
  const { state, tab, sort, group, query, lyricMatches } = props;
  const lyricKey = lyricMatches && lyricMatches.length > 0 ? lyricMatches : undefined;
  const cached = libraryRowsCache;
  if (
    cached !== null &&
    cached.tracks === state.tracks &&
    cached.favoriteIds === state.favoriteIds &&
    cached.pinned === state.pinned &&
    cached.pinning === state.pinning &&
    cached.recentTrackIds === state.recentTrackIds &&
    cached.searchIndex === state.searchIndex &&
    cached.environmentFilter === state.environmentFilter &&
    cached.trackEnvironments === state.trackEnvironments &&
    cached.tab === tab &&
    cached.sort === sort &&
    sameGroup(cached.group, group) &&
    cached.query === query &&
    cached.lyricMatches === lyricKey &&
    cached.searching === searching
  ) {
    return cached.rows;
  }
  const {
    tracks,
    favoriteIds,
    pinned,
    recentTrackIds,
    searchIndex,
    environmentFilter,
    trackEnvironments,
  } = state;
  const cacheResult = (rows: Track[]): Track[] => {
    libraryRowsCache = {
      tracks: state.tracks,
      favoriteIds: state.favoriteIds,
      pinned: state.pinned,
      pinning: state.pinning,
      recentTrackIds: state.recentTrackIds,
      searchIndex: state.searchIndex,
      environmentFilter: state.environmentFilter,
      trackEnvironments: state.trackEnvironments,
      tab,
      sort,
      group,
      query,
      lyricMatches: lyricKey,
      searching,
      rows,
    };
    return rows;
  };
  const envTracks = group
    ? tracks
    : filterTracksByEnvironment(tracks, trackEnvironments, environmentFilter);
  if (group?.kind === "album") {
    const key = albumKey(group.track);
    return cacheResult(
      tracks
        .filter((t) => albumKey(t) === key)
        .sort(
          (a, b) =>
            (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
            (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
            tie(a, b),
        ),
    );
  }
  if (searching && !query.trim()) {
    const byId = new Map(envTracks.map((t) => [t.id, t]));
    return cacheResult(recentTrackIds.map((id) => byId.get(id)).filter((t) => t !== undefined));
  }
  const albums = !searching && !group && tab === "Albums";
  let rows: Track[];
  if (group) {
    const targetArtist = (
      group.artist ??
      trackArtists(group.track)[0] ??
      group.track.artist
    ).toLowerCase();
    rows = tracks.filter((t) =>
      trackArtists(t).some((artist) => artist.toLowerCase() === targetArtist),
    );
  } else if (searching) {
    const terms = query.trim().normalize("NFC").toLowerCase().split(/\s+/u);
    rows = envTracks.filter((t) => {
      const text = [t.title, t.album, formatTrackArtist(t), ...trackArtists(t)]
        .join(" ")
        .normalize("NFC")
        .toLowerCase();
      const folded = searchIndex.get(t.id) || foldSearchText(text);
      return terms.every((term) => (foldSearchText(term) === term ? folded : text).includes(term));
    });
    const seen = new Set(rows.map((t) => t.id));
    const byId = new Map(envTracks.map((t) => [t.id, t]));
    for (const match of lyricMatches ?? []) {
      const track = byId.get(match.id) ?? match;
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      rows.push(track);
    }
  } else if (albums) {
    const byAlbum = new Map<string, Track>();
    for (const track of envTracks) {
      const key = albumKey(track);
      const existing = byAlbum.get(key);
      if (!existing || newest(track, existing) < 0) byAlbum.set(key, track);
    }
    rows = [...byAlbum.values()];
  } else if (tab === "Songs") rows = [...envTracks];
  else if (tab === "Memories") rows = [];
  else if (tab === "Offline") {
    rows = envTracks.filter((t) => pinned.has(t.id) || state.pinning.has(t.id));
  } else rows = envTracks.filter((t) => favoriteIds.has(t.id));
  const isFavoritesTab = !searching && !group && tab === "Favorites";
  const favoriteOrder = isFavoritesTab
    ? new Map([...favoriteIds].map((id, idx) => [id, idx]))
    : null;
  const title = albums ? "album" : "title";
  return cacheResult(
    rows.sort((a, b) => {
      if (sort === "Newest") {
        if (favoriteOrder) {
          const diff = favoriteRankDiff(favoriteOrder, a, b);
          if (diff !== 0) return diff;
        }
        return newest(a, b);
      }
      if (sort === "Oldest") {
        if (favoriteOrder) {
          const diff = favoriteRankDiff(favoriteOrder, a, b);
          if (diff !== 0) return -diff;
        }
        return a.updatedAtMs - b.updatedAtMs || tie(a, b);
      }
      const artist = sort === "Artist" ? collator.compare(a.artist, b.artist) : 0;
      return artist || collator.compare(a[title], b[title]) || tie(a, b);
    }),
  );
}

const memoryDateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
function sortMemories(memories: readonly MusicMemory[], sort: Sort): MusicMemory[] {
  return [...memories].sort((a, b) => {
    if (sort === "Newest") return b.heardAtMs - a.heardAtMs || a.id.localeCompare(b.id);
    if (sort === "Oldest") return a.heardAtMs - b.heardAtMs || a.id.localeCompare(b.id);
    const artist = sort === "Artist" ? collator.compare(a.recognizedArtist, b.recognizedArtist) : 0;
    return (
      artist || collator.compare(a.recognizedTitle, b.recognizedTitle) || b.heardAtMs - a.heardAtMs
    );
  });
}
interface MemoriesCache {
  readonly source: Props["state"]["memories"];
  readonly environmentFilter: Props["state"]["environmentFilter"];
  readonly environments: Props["state"]["environments"];
  readonly sort: Sort;
  readonly sorted: MusicMemory[];
}
let memoriesCache: MemoriesCache | null = null;
function sortedMemoriesFor(
  state: Props["state"],
  environmentFilter: Props["state"]["environmentFilter"],
  sort: Sort,
): MusicMemory[] {
  const cached = memoriesCache;
  if (
    cached !== null &&
    cached.source === state.memories &&
    cached.environmentFilter === environmentFilter &&
    cached.environments === state.environments &&
    cached.sort === sort
  ) {
    return cached.sorted;
  }
  const filtered =
    environmentFilter !== "all"
      ? state.memories.filter((memory) => {
          const memEnvId = player.getMemoryEnvironmentId(memory.id);
          return (
            memEnvId === environmentFilter ||
            (environmentFilter === LOCAL_ENVIRONMENT_ID && memory.id.startsWith("local_mem_"))
          );
        })
      : state.memories;
  const sorted = sortMemories(filtered, sort);
  memoriesCache = {
    source: state.memories,
    environmentFilter,
    environments: state.environments,
    sort,
    sorted,
  };
  return sorted;
}

function SearchField({ input, query, onQuery }: Pick<Props, "input" | "query" | "onQuery">) {
  const composing = useRef(false);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="field">
      <Search />
      <input
        ref={input}
        type="search"
        aria-label="Search collection"
        placeholder="Songs, albums, artists"
        value={draft ?? query}
        onCompositionStart={(e) => {
          composing.current = true;
          setDraft(e.currentTarget.value);
        }}
        onCompositionEnd={(e) => {
          composing.current = false;
          setDraft(null);
          onQuery(e.currentTarget.value);
        }}
        onChange={(e) => {
          if (
            composing.current ||
            (e.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing)
          )
            setDraft(e.currentTarget.value);
          else onQuery(e.currentTarget.value);
        }}
      />
      {(draft ?? query) && (
        <button
          className="icon"
          aria-label="Clear search"
          onClick={() => {
            composing.current = false;
            setDraft(null);
            onQuery("");
            input.current?.focus();
          }}
        >
          <X />
        </button>
      )}
    </div>
  );
}
function ShuffleRow({
  tracks,
  tab,
  shuffle,
  shuffleIgnoreTiering,
}: {
  tracks: readonly Track[];
  tab: Filter;
  shuffle: () => void;
  shuffleIgnoreTiering: () => void;
}) {
  const totalMs = tracks.reduce((n, t) => n + Math.max(0, t.durationMs), 0);
  const minutes = Math.round(totalMs / 60_000);
  const duration =
    minutes === 0
      ? formatDuration(totalMs)
      : minutes < 60
        ? minutes + " min"
        : formatLongDuration(totalMs);
  const longPress = createLongPressHandlers(() => shuffleIgnoreTiering());
  return (
    <button
      className="shuffle-row"
      title="Shuffle (hold or right-click to ignore tiering)"
      {...longPress}
      onClick={shuffle}
    >
      <span className="stack">
        <CoverArt track={tracks[1] ?? tracks[0]} />
        <CoverArt track={tracks[0]} />
        <span className="glass primary">
          <Shuffle />
        </span>
      </span>
      <span className="meta">
        <strong>Shuffle {tab.toLowerCase()}</strong>
        <small>
          {tracks.length.toLocaleString()} {tracks.length === 1 ? "song" : "songs"} · {duration}
        </small>
      </span>
    </button>
  );
}
export function Library(props: Props) {
  const {
    mobile,
    hidden,
    tab,
    sort,
    state,
    group,
    query,
    search,
    selection,
    back,
    positions,
    onSearch,
    onSort,
    onSettings,
    onConnectServer,
    onOfflinePolicy,
    onFilter,
    onAlbum,
    onSong,
    onMemory,
    toggle,
  } = props;
  const searching = !group && (search || !!query);
  const root = !group && !searching;
  const albums = root && tab === "Albums";
  const offline = root && tab === "Offline";
  const activeOfflinePolicy = offlinePolicyFor(state.offlinePolicy);
  const offlineProgress = state.offlineProgress;
  const downloadingOffline = offlineProgress.active || state.pinning.size > 0;
  const offlineBannerTitle =
    offlineProgress.active && offlineProgress.total > 0
      ? `Downloading offline · ${offlineProgress.completed} / ${offlineProgress.total}`
      : state.pinning.size > 0
        ? `Downloading offline · ${state.pinning.size} ${state.pinning.size === 1 ? "song" : "songs"}`
        : `Offline policy · ${activeOfflinePolicy.label}`;
  const offlineBannerSummary =
    offlineProgress.active && offlineProgress.total > 0
      ? offlineProgress.currentTitle || activeOfflinePolicy.label
      : state.pinning.size > 0
        ? `${activeOfflinePolicy.label} · ${activeOfflinePolicy.summary}`
        : state.offlinePolicy !== "custom" && offlineProgress.total > 0
          ? offlineProgress.failed > 0
            ? `${offlineProgress.completed} of ${offlineProgress.total} saved · ${offlineProgress.failed} failed, tap to retry`
            : `All ${offlineProgress.total} ${offlineProgress.total === 1 ? "song" : "songs"} saved offline`
          : activeOfflinePolicy.summary;
  const offlineBannerPercent =
    offlineProgress.active && offlineProgress.total > 0
      ? Math.min(100, Math.round((offlineProgress.completed / offlineProgress.total) * 100))
      : null;
  const memoriesTab = root && tab === "Memories";
  const recent = searching && !query.trim();
  const list = memoriesTab ? [] : libraryRows(props, searching);
  const sortedMemories = memoriesTab ? sortedMemoriesFor(state, state.environmentFilter, sort) : [];
  const trackLookups = state.memories.length > 0 ? trackLookupsFor(state.tracks) : null;
  const selected = new Set(selection);
  const view = group
    ? group.kind === "artist"
      ? "artist:" + (group.artist ?? trackArtists(group.track)[0] ?? group.track.artist)
      : group.kind + group.track.id
    : (searching ? "search" : tab) + ":" + state.environmentFilter;
  const name = group
    ? group.kind === "album"
      ? group.track.album
      : (group.artist ?? trackArtists(group.track)[0] ?? group.track.artist)
    : searching
      ? "Search"
      : tab;
  const shuffle = (ignoreTiering = false) => {
    if (!list.length) return;
    void player.playFromList(
      list,
      crypto.getRandomValues(new Uint32Array(1))[0]! % list.length,
      name,
      true,
      0,
      ignoreTiering ? { ignoreTiering: true } : undefined,
    );
  };
  const albumShuffleLongPress = createLongPressHandlers(() => shuffle(true));
  const add = (play: boolean) => {
    player.addTracksToQueue(
      list.filter((t) => selected.has(t.id)),
      play,
    );
    back();
  };
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const recognition = state.effectiveCapabilities.recognition
    ? player.getRecognitionTarget()
    : null;
  const isEmptyLibrary = !state.tracks.length && !group && !searching && !memoriesTab;

  const searchBox = <SearchField input={props.input} query={query} onQuery={props.onQuery} />;
  const previous = (
    <button className="icon back" aria-label="Back to library" onClick={back}>
      <ArrowLeft />
    </button>
  );
  const handleFolderPick = () => {
    if (supportsDirectoryPicker()) {
      void player.pickLocalFolder();
    } else {
      folderInputRef.current?.click();
    }
  };
  const empty = recent
    ? "No recently played songs."
    : searching
      ? "No matches."
      : offline
        ? "Pin songs or pick an offline policy to listen without a connection."
        : tab === "Favorites"
          ? "Tap the heart on any song to save it here."
          : state.environmentFilter !== "all"
            ? "No songs in this environment."
            : "No songs yet.";
  return (
    <section className="browser" aria-label="Library" inert={hidden} aria-hidden={hidden}>
      <div className={"browser-head" + (searching && mobile ? " searching" : "")}>
        {group ? (
          <>
            {previous}
            <h1 className="truncate" title={name}>
              {name}
            </h1>
          </>
        ) : mobile && searching ? (
          <>
            {previous}
            <h1 className="sr-only">Search</h1>
            {searchBox}
          </>
        ) : (
          <>
            <h1>
              {mobile && !isEmptyLibrary ? (
                "Library"
              ) : (
                <>
                  <AudioLines />
                  Grace
                </>
              )}
            </h1>
            {!isEmptyLibrary && (
              <button
                className="sort"
                aria-label={"Sort library, " + sort}
                aria-haspopup="dialog"
                onClick={(e) => onSort(e.currentTarget)}
              >
                <ArrowDownWideNarrow />
                <span>{sort}</span>
              </button>
            )}
            {mobile && !isEmptyLibrary && (
              <button className="icon" aria-label="Search" onClick={onSearch}>
                <Search />
              </button>
            )}
          </>
        )}
        <button
          className="icon"
          ref={props.settingsButton}
          aria-label="Settings"
          aria-haspopup="dialog"
          onClick={(e) => onSettings(e.currentTarget)}
        >
          <Settings2 />
        </button>
      </div>
      {!isEmptyLibrary && !mobile && !group && searchBox}
      {(!isEmptyLibrary || recognition || state.memories.length > 0) && root && (
        <div className="tabs" role="tablist" aria-label="Library views">
          {filters.map((value, i) => (
            <button
              key={value}
              id={"tab-" + value}
              role="tab"
              aria-selected={value === tab}
              aria-controls="library-panel"
              tabIndex={tab === value ? 0 : -1}
              onClick={() => onFilter(value)}
              onKeyDown={(e) => {
                if (
                  e.nativeEvent.isComposing ||
                  !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)
                )
                  return;
                e.preventDefault();
                const idx =
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? filters.length - 1
                      : (i + (e.key === "ArrowRight" ? 1 : -1) + filters.length) % filters.length;
                onFilter(filters[idx]!);
                document.getElementById("tab-" + filters[idx])?.focus();
              }}
            >
              {value}
              {value === "Offline" && downloadingOffline && (
                <span className="tab-dot" aria-hidden="true" />
              )}
            </button>
          ))}
        </div>
      )}
      {!isEmptyLibrary && root && state.environments.length > 1 && (
        <div className="env-filter-row" role="group" aria-label="Filter by environment">
          <button
            type="button"
            className="env-pill"
            aria-pressed={state.environmentFilter === "all"}
            onClick={() => player.setEnvironmentFilter("all")}
          >
            All
          </button>
          {state.environments.map((env) => (
            <button
              key={env.id}
              type="button"
              className="env-pill"
              aria-pressed={state.environmentFilter === env.id}
              onClick={() => player.setEnvironmentFilter(env.id)}
            >
              <span className={`env-status-dot status-${env.status}`} aria-hidden="true" />
              <span className="truncate">{env.name}</span>
            </button>
          ))}
        </div>
      )}
      {!!selection.length && (
        <div className="choices selection">
          <button onClick={back}>Cancel</button>
          <button onClick={() => add(true)}>Play {selection.length}</button>
          <button onClick={() => add(false)}>Add to queue</button>
        </div>
      )}
      {isEmptyLibrary ? (
        <div
          className={"empty-onboarding-stage" + (dragActive ? " drag-active" : "")}
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragActive) setDragActive(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) setDragActive(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            const files = e.dataTransfer?.files;
            if (files && files.length > 0) {
              void player.importLocalFiles(files);
            }
          }}
        >
          <div className="empty-onboarding">
            <span className="empty-brand-mark" aria-hidden="true">
              <AudioLines />
            </span>
            <h2>
              {state.remoteStatus === "connected" ? "Your library is quiet" : "Welcome to Grace"}
            </h2>
            <p className="empty-subtitle">
              {state.remoteStatus === "connected"
                ? "Scan your server's music folder, or drop audio files here for offline playback."
                : "Stream from your Grace server, or listen to audio files offline."}
            </p>
            <div className="empty-onboarding-cta">
              {state.remoteStatus !== "connected" ? (
                <button
                  type="button"
                  className="button glass primary empty-primary-btn"
                  onClick={(e) => onConnectServer(e.currentTarget)}
                >
                  Connect to a server
                  <ArrowRight />
                </button>
              ) : state.remoteCapabilities.scan ? (
                <button
                  type="button"
                  className="button glass primary empty-primary-btn"
                  disabled={state.isScanning}
                  onClick={() => void player.triggerScan()}
                >
                  <RefreshCw />
                  {state.isScanning ? "Scanning…" : "Scan music folder"}
                </button>
              ) : (
                <button
                  type="button"
                  className="button glass primary empty-primary-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload />
                  Import audio files
                </button>
              )}
              <div className="empty-secondary-links">
                {(state.remoteStatus !== "connected" || state.remoteCapabilities.scan) && (
                  <button
                    type="button"
                    className="empty-text-link"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload />
                    Import files
                  </button>
                )}
                <button type="button" className="empty-text-link" onClick={handleFolderPick}>
                  <FolderOpen />
                  Add folder
                </button>
              </div>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={LOCAL_AUDIO_ACCEPT}
              hidden
              onChange={importLocalFilesFromInput}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              hidden
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
              onChange={importLocalFilesFromInput}
            />
          </div>
        </div>
      ) : memoriesTab ? (
        <WindowedList
          reset={JSON.stringify(["memories", sort, state.environmentFilter])}
          tracks={sortedMemories}
          className={"library memories-list" + (state.currentTrack ? " with-mini" : "")}
          tab="Memories"
          position={positions}
          view={view}
          variable
          before={
            <>
              {recognition && (
                <Suspense fallback={null}>
                  <IdentifySong
                    key={recognition.id}
                    target={recognition}
                    onSearch={state.remoteCapabilities.onDemand ? props.onQuery : undefined}
                  />
                </Suspense>
              )}
              {!sortedMemories.length && (
                <div className="empty">
                  Choose Save memory in a song’s menu to remember where and when it found you.
                </div>
              )}
            </>
          }
          renderRow={(memory, index) => {
            const linked = resolveMemoryTrack(trackLookups, memory);
            const current = linked !== undefined && state.currentTrack?.id === linked.id;
            const memoryMenu = createLongPressHandlers((anchor) =>
              onMemory(memory, linked, anchor),
            );
            return (
              <article
                className={"memory-card" + (current ? " active" : "")}
                key={memory.id}
                data-index={index}
              >
                <button
                  className="memory-main"
                  aria-current={current || undefined}
                  aria-label={
                    linked
                      ? `Play ${memory.recognizedTitle} by ${memory.recognizedArtist}`
                      : `Options for ${memory.recognizedTitle} by ${memory.recognizedArtist}`
                  }
                  {...memoryMenu}
                  onClick={(e) => {
                    if (linked) {
                      const playable = sortedMemories
                        .map((item) => resolveMemoryTrack(trackLookups, item))
                        .filter((track): track is Track => track !== undefined);
                      const idx = playable.findIndex((track) => track.id === linked.id);
                      if (idx >= 0) {
                        void player.playFromList(playable, idx, "Memories");
                      } else {
                        void player.playFromList([linked], 0, "Memories");
                      }
                    } else if (state.remoteCapabilities.onDemand) {
                      onSearch();
                      props.onQuery(`${memory.recognizedTitle} ${memory.recognizedArtist}`.trim());
                    } else {
                      onMemory(memory, undefined, e.currentTarget);
                    }
                  }}
                >
                  <CoverArt track={linked} />
                  <span className="meta">
                    <strong>{memory.recognizedTitle}</strong>
                    <small>{memory.recognizedArtist}</small>
                    <span className="memory-sub">
                      <time>{memoryDateFormatter.format(memory.heardAtMs)}</time>
                      {memory.placeLabel && (
                        <span className="memory-place">
                          <MapPin />
                          <span className="truncate">{memory.placeLabel}</span>
                        </span>
                      )}
                    </span>
                    {memory.note && <span className="memory-note">{memory.note}</span>}
                  </span>
                  {current && state.audio.isPlaying && (
                    <AudioLines className="playing memory-playing" aria-label="Playing" />
                  )}
                </button>
              </article>
            );
          }}
        />
      ) : (
        <WindowedList
          reset={JSON.stringify([sort, searching ? query : "", state.environmentFilter])}
          tracks={list}
          className={
            "library" + (albums ? " albums" : "") + (state.currentTrack ? " with-mini" : "")
          }
          tab={root ? tab : undefined}
          position={positions}
          view={view}
          before={
            <div>
              {searching && <h2>{recent ? "Recently played" : "In Library"}</h2>}
              {offline && (
                <button
                  className="policy-banner"
                  aria-haspopup="dialog"
                  onClick={(e) => onOfflinePolicy(e.currentTarget)}
                >
                  <span className="policy-banner-top">
                    <Download className="policy-icon" />
                    <span className="meta">
                      <strong>{offlineBannerTitle}</strong>
                      <small>{offlineBannerSummary}</small>
                    </span>
                    <ChevronRight className="policy-chevron" />
                  </span>
                  {downloadingOffline && (
                    <span className="policy-progress" aria-hidden="true">
                      <span
                        className={offlineBannerPercent === null ? "indeterminate" : undefined}
                        style={
                          offlineBannerPercent !== null
                            ? { width: offlineBannerPercent + "%" }
                            : undefined
                        }
                      />
                    </span>
                  )}
                </button>
              )}
              {!list.length ? (
                <div className="empty">{empty}</div>
              ) : group?.kind === "album" ? (
                <div className="album-hero">
                  <CoverArt track={group.track} large />
                  <div>
                    <button
                      className="button glass primary"
                      onClick={() => {
                        if (state.shuffle) player.toggleShuffle();
                        void player.playFromList(list, 0, name);
                      }}
                    >
                      <Play fill="currentColor" />
                      Play album
                    </button>
                    <button
                      className="button glass"
                      aria-label="Shuffle album"
                      title="Shuffle album (hold or right-click to ignore tiering)"
                      {...albumShuffleLongPress}
                      onClick={() => shuffle(false)}
                    >
                      <Shuffle />
                      <span>Shuffle</span>
                    </button>
                  </div>
                </div>
              ) : root && !albums && !selection.length ? (
                <>
                  <ShuffleRow
                    tracks={list}
                    tab={tab}
                    shuffle={() => shuffle(false)}
                    shuffleIgnoreTiering={() => shuffle(true)}
                  />
                  {tab === "Songs" &&
                    state.mlSettings.smartSuggestions &&
                    list.length >= 3 &&
                    (() => {
                      const picks = player.getSuggestions(6);
                      if (picks.length === 0) return null;
                      const top = picks[0]!;
                      const second = picks[1]?.track ?? top.track;
                      return (
                        <button
                          className="shuffle-row"
                          title="Play on-device ML suggestions for right now"
                          onClick={() => void player.playSuggestions(0)}
                        >
                          <span className="stack">
                            <CoverArt track={second} />
                            <CoverArt track={top.track} />
                            <span className="glass">
                              <Sparkles />
                            </span>
                          </span>
                          <span className="meta">
                            <strong>Suggested for now</strong>
                            <small>
                              {top.tag} · {top.track.title}
                            </small>
                          </span>
                        </button>
                      );
                    })()}
                </>
              ) : null}
            </div>
          }
          renderRow={(t, i) => {
            const unavailable = state.unavailableTrackIds.has(t.id);
            if (albums)
              return (
                <button
                  key={albumKey(t)}
                  className={"tile" + (unavailable ? " unavailable" : "")}
                  onClick={() => onAlbum(t)}
                >
                  <CoverArt track={t} size={160} />
                  <span className="meta">
                    <strong>{t.album}</strong>
                    <small>{formatTrackArtist(t)}</small>
                  </span>
                </button>
              );
            const current = state.currentTrack?.id === t.id;
            const pinned = state.pinned.has(t.id);
            const pinning = state.pinning.has(t.id);
            const favorite = state.favoriteIds.has(t.id);
            const longPress = selection.length
              ? undefined
              : createLongPressHandlers((el) => onSong(t, el));
            return (
              <div
                className={"row" + (current ? " active" : "") + (unavailable ? " unavailable" : "")}
                key={t.id}
                data-index={i}
              >
                <button
                  className="entry"
                  aria-current={current || undefined}
                  aria-pressed={selection.length ? selected.has(t.id) : undefined}
                  {...longPress}
                  onClick={() => {
                    if (selection.length) toggle(t.id);
                    else if (recent) player.resumeRecent(list, i);
                    else void player.playFromList(list, i, name);
                  }}
                >
                  <CoverArt track={t} />
                  <span className="meta">
                    <strong>{t.title}</strong>
                    <small>{pinning ? "Saving…" : formatTrackArtist(t)}</small>
                  </span>
                  <span className="end">
                    {unavailable && <span className="env-offline-badge">Offline</span>}
                    {pinned && <CheckCircle2 className="pinned" aria-label="Pinned offline" />}
                    <span className="duration">
                      <time>{t.durationMs ? formatDuration(t.durationMs) : "--:--"}</time>
                      {current && state.audio.isPlaying && (
                        <AudioLines className="playing" aria-label="Playing" />
                      )}
                    </span>
                  </span>
                </button>
                {selection.length ? (
                  <button
                    className="icon"
                    aria-label={"Select " + t.title}
                    aria-pressed={selected.has(t.id)}
                    onClick={() => toggle(t.id)}
                  >
                    {selected.has(t.id) ? <CheckCircle2 /> : <Circle />}
                  </button>
                ) : (
                  <button
                    className="icon row-heart"
                    aria-label={
                      favorite
                        ? "Remove " + t.title + " from favorites"
                        : "Add " + t.title + " to favorites"
                    }
                    aria-pressed={favorite}
                    onClick={() => void player.toggleFavorite(t.id)}
                  >
                    <Heart fill={favorite ? "currentColor" : "none"} />
                  </button>
                )}
              </div>
            );
          }}
          after={
            <>
              {offline && (
                <div className="storage">
                  <h2>Streaming cache</h2>
                  <p>
                    {state.cachedTrackCount} cached ({formatBytes(state.cachedBytes)}) ·{" "}
                    {formatBytes(WEB_TRANSIENT_CACHE_DEFAULT_BYTES)} limit
                  </p>
                  <button
                    className="button"
                    disabled={!state.cachedTrackCount}
                    onClick={() => void player.clearOfflineCache()}
                  >
                    Clear streaming cache
                  </button>
                  <p>Saved songs stay on this device when the cache clears.</p>
                </div>
              )}
              {searching && state.remoteCapabilities.onDemand && (
                <Suspense fallback={null}>
                  <ExternalDiscovery query={query} state={state} onSong={onSong} />
                </Suspense>
              )}
            </>
          }
        />
      )}
    </section>
  );
}
