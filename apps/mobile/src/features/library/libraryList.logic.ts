import {
  filterTracksByEnvironment,
  foldSearchText,
  LOCAL_ENVIRONMENT_ID,
  type EnvironmentId,
  type EnvironmentSummary,
} from "@grace/client-runtime";
import type { MusicMemory, Track, TrackId } from "@grace/contracts";
import type { LibraryFilter, LibrarySort } from "../../state/graceStore.ts";
import type { NativeMenuAction } from "../../ui/uikit.ts";

export interface AlbumSummary {
  readonly key: string;
  readonly album: string;
  readonly artist: string;
  readonly trackCount: number;
  readonly seed: Track;
}

const textCollator =
  typeof Intl !== "undefined" && typeof Intl.Collator === "function"
    ? new Intl.Collator(undefined, { sensitivity: "variant" })
    : null;

function compareText(a: string, b: string): number {
  return textCollator ? textCollator.compare(a, b) : a.localeCompare(b);
}

function normalizeQuery(raw: string): string {
  return foldSearchText(raw);
}

function matchesTrackQuery(
  track: Track,
  query: string,
  searchIndex?: ReadonlyMap<TrackId, string>,
): boolean {
  if (!query) return true;
  const indexed = searchIndex?.get(track.id);
  if (indexed !== undefined) return indexed.includes(query);
  return (
    foldSearchText(track.title).includes(query) ||
    foldSearchText(track.artist).includes(query) ||
    foldSearchText(track.album).includes(query)
  );
}

function sortTracks(
  tracks: ReadonlyArray<Track>,
  sort: LibrarySort,
  favoriteOrder?: ReadonlyMap<string, number>,
): ReadonlyArray<Track> {
  const copy = [...tracks];
  copy.sort((a, b) => {
    if (sort === "Title") return compareText(a.title, b.title);
    if (sort === "Artist") {
      const byArtist = compareText(a.artist, b.artist);
      return byArtist !== 0 ? byArtist : compareText(a.title, b.title);
    }
    if (favoriteOrder) {
      const orderA = favoriteOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const orderB = favoriteOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) {
        return sort === "Oldest" ? orderB - orderA : orderA - orderB;
      }
    }
    if (sort === "Oldest") return a.updatedAtMs - b.updatedAtMs;
    return b.updatedAtMs - a.updatedAtMs;
  });
  return copy;
}

export function filterAndSortTracks(params: {
  readonly tracks: ReadonlyArray<Track>;
  readonly favoriteIds: ReadonlySet<string>;
  readonly pinnedTrackIds: ReadonlySet<string>;
  readonly filter: LibraryFilter;
  readonly sort: LibrarySort;
  readonly query: string;
  readonly environmentFilter?: "all" | EnvironmentId;
  readonly trackEnvironments?: ReadonlyMap<TrackId, EnvironmentId>;
  readonly searchIndex?: ReadonlyMap<TrackId, string>;
  readonly alreadySortedByTitle?: boolean;
}): ReadonlyArray<Track> {
  const q = normalizeQuery(params.query);
  const envScoped =
    params.environmentFilter && params.environmentFilter !== "all" && params.trackEnvironments
      ? filterTracksByEnvironment(params.tracks, params.trackEnvironments, params.environmentFilter)
      : params.tracks;
  const needsFilter = params.filter === "Favorites" || params.filter === "Offline" || q.length > 0;
  const filtered = needsFilter
    ? envScoped.filter((track) => {
        if (params.filter === "Favorites" && !params.favoriteIds.has(track.id)) return false;
        if (params.filter === "Offline" && !params.pinnedTrackIds.has(track.id)) return false;
        return matchesTrackQuery(track, q, params.searchIndex);
      })
    : envScoped;
  if (params.sort === "Title" && params.alreadySortedByTitle && params.filter !== "Favorites") {
    return filtered;
  }
  const favoriteOrder =
    params.filter === "Favorites"
      ? new Map([...params.favoriteIds].map((id, idx) => [id, idx]))
      : undefined;
  return sortTracks(filtered, params.sort, favoriteOrder);
}

export function getFilterableEnvironments(
  environments: ReadonlyArray<EnvironmentSummary>,
): ReadonlyArray<EnvironmentSummary> {
  return environments.filter(
    (env) => env.kind !== "local" || (env.id === LOCAL_ENVIRONMENT_ID && env.trackCount > 0),
  );
}

export function filterMemoriesByEnvironment(
  memories: ReadonlyArray<MusicMemory>,
  environmentFilter: "all" | EnvironmentId,
  trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>,
  query: string,
): ReadonlyArray<MusicMemory> {
  let scoped = memories;
  if (environmentFilter === LOCAL_ENVIRONMENT_ID) {
    scoped = [];
  } else if (environmentFilter !== "all") {
    scoped = memories.filter(
      (memory) =>
        memory.trackId !== undefined && trackEnvironments.get(memory.trackId) === environmentFilter,
    );
  }
  return filterMemories(scoped, query);
}

export function groupAlbums(
  tracks: ReadonlyArray<Track>,
  query: string,
  sort: LibrarySort,
  searchIndex?: ReadonlyMap<TrackId, string>,
): ReadonlyArray<AlbumSummary> {
  const q = normalizeQuery(query);
  const byKey = new Map<string, { album: string; artist: string; count: number; seed: Track }>();
  for (const track of tracks) {
    const rawAlbum = track.album.trim();
    const rawArtist = track.artist.trim();
    const albumName = rawAlbum || "Singles";
    const artistName = rawArtist || "Unknown artist";
    if (q) {
      const indexed = searchIndex?.get(track.id);
      const matched =
        indexed !== undefined
          ? indexed.includes(q) ||
            (!rawAlbum && "singles".includes(q)) ||
            (!rawArtist && "unknown artist".includes(q))
          : foldSearchText(albumName).includes(q) ||
            foldSearchText(artistName).includes(q) ||
            foldSearchText(track.title).includes(q);
      if (!matched) continue;
    }
    const key = `${albumName.toLowerCase()}\0${artistName.toLowerCase()}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      if (track.updatedAtMs > existing.seed.updatedAtMs) {
        existing.seed = track;
      }
    } else {
      byKey.set(key, { album: albumName, artist: artistName, count: 1, seed: track });
    }
  }
  const albums: AlbumSummary[] = [...byKey.entries()].map(([key, value]) => ({
    key,
    album: value.album,
    artist: value.artist,
    trackCount: value.count,
    seed: value.seed,
  }));
  albums.sort((a, b) => {
    if (sort === "Title") return compareText(a.album, b.album);
    if (sort === "Artist") return compareText(a.artist, b.artist);
    if (sort === "Oldest") return a.seed.updatedAtMs - b.seed.updatedAtMs;
    return b.seed.updatedAtMs - a.seed.updatedAtMs;
  });
  return albums;
}

export function chunkPairs<T>(items: ReadonlyArray<T>): ReadonlyArray<readonly [T, T | null]> {
  const rows: Array<readonly [T, T | null]> = [];
  for (let i = 0; i < items.length; i += 2) {
    rows.push([items[i]!, items[i + 1] ?? null]);
  }
  return rows;
}

export function filterMemories(
  memories: ReadonlyArray<MusicMemory>,
  query: string,
): ReadonlyArray<MusicMemory> {
  const q = normalizeQuery(query);
  if (!q) return memories;
  return memories.filter(
    (m) =>
      foldSearchText(m.recognizedTitle).includes(q) ||
      foldSearchText(m.recognizedArtist).includes(q) ||
      foldSearchText(m.placeLabel ?? "").includes(q) ||
      foldSearchText(m.note ?? "").includes(q),
  );
}

export function buildAlbumSharedKey(album: string, artist: string): string {
  const albumKey = (album.trim() || "Singles").toLowerCase();
  const artistKey = (artist.trim() || "Unknown artist").toLowerCase();
  return `album-cover:${albumKey}\0${artistKey}`;
}

export function buildTrackMenuActions(options: {
  readonly isFavorite: boolean;
  readonly isPinned: boolean;
  readonly hasAlbum: boolean;
  readonly hasArtist: boolean;
  readonly includeQueueActions?: boolean;
  readonly isOnDemand?: boolean;
  readonly isLocal?: boolean;
  readonly canRadio?: boolean;
  readonly canMemory?: boolean;
  readonly canRefetchMetadata?: boolean;
}): ReadonlyArray<NativeMenuAction> {
  const isLocal = options.isLocal ?? false;
  const canRadio = options.canRadio ?? true;
  const canMemory = options.canMemory ?? true;
  const canRefetchMetadata = options.canRefetchMetadata ?? false;
  const actions: NativeMenuAction[] = [];
  if (options.includeQueueActions) {
    actions.push(
      { id: "play_next", title: "Play next", icon: "playlist_play" },
      { id: "add_queue", title: "Add to queue", icon: "playlist_add" },
    );
  }
  actions.push({
    id: "favorite",
    title: options.isFavorite ? "Remove from favorites" : "Add to favorites",
    icon: options.isFavorite ? "favorite" : "favorite_border",
  });
  if (!isLocal) {
    actions.push({
      id: "pin",
      title: options.isPinned ? "Remove offline download" : "Save offline",
      icon: options.isPinned ? "offline_pin" : "download",
    });
  }
  if (options.isOnDemand) {
    actions.push({ id: "audio_source", title: "Audio source", icon: "tune" });
  }
  if (!isLocal && canRefetchMetadata) {
    actions.push({ id: "refetch_metadata", title: "Refetch song info", icon: "refresh" });
  }
  if (canRadio) {
    actions.push({ id: "radio", title: "Start sonic radio", icon: "radio" });
  }
  if (canMemory) {
    actions.push({ id: "memory", title: "Save listening memory", icon: "bookmark_add" });
  }
  if (options.hasAlbum) {
    actions.push({ id: "album", title: "Go to album", icon: "album" });
  }
  if (options.hasArtist) {
    actions.push({ id: "artist", title: "Go to artist", icon: "person" });
  }
  return actions;
}
