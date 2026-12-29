// @effect-diagnostics globalTimers:off -- defers first Library suggestion scoring until after paint without blocking the web boot path.
import {
  createTrackSearchIndex,
  filterTracksByEnvironment,
  foldSearchText,
  formatBytes,
  formatDuration,
  LOCAL_ENVIRONMENT_ID,
  type OfflinePolicy,
  searchIndexRevision,
  type TrackSearchIndex,
} from "@grace/client-runtime";
import type { MusicMemory, Track, TrackId } from "@grace/contracts";
import { WEB_TRANSIENT_CACHE_DEFAULT_BYTES, type TrackSuggestion } from "@grace/domain";
import {
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowRight,
  AudioLines,
  CheckCircle2,
  ChevronRight,
  Circle,
  Download,
  Ear,
  FolderOpen,
  Heart,
  ListFilter,
  MapPin,
  Play,
  RefreshCw,
  Search,
  Settings,
  Shuffle,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
} from "react";
import {
  gracePlayerStore as player,
  OFFLINE_POLICIES,
  type GracePlayerState,
} from "../audio/GracePlayerStore.ts";
import { LOCAL_AUDIO_ACCEPT, supportsDirectoryPicker } from "../audio/LocalLibrary.ts";
import { copyToClipboard, createLongPressHandlers } from "../lib/longPress.ts";
import { pickLocalFiles } from "../lib/fileInput.ts";
import { createAsciiSortKeys, sortRowsByKey } from "../lib/trackSortKey.ts";
import type { MenuAnchor } from "./Menu.tsx";
import { CoverArt } from "./CoverArt.tsx";
import { PullToRefresh } from "./PullToRefresh.tsx";
import { SwipeRow } from "./SwipeRow.tsx";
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
export interface Props {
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
const sortKeys = createAsciiSortKeys(collator);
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
type CacheKey = readonly unknown[];
interface CacheEntry<T> {
  readonly key: CacheKey;
  readonly value: T;
}
const CACHE_LIMIT = 16;
const sameCacheKey = (a: CacheKey, b: CacheKey) =>
  a.length === b.length && a.every((value, index) => value === b[index]);
function cachedByKey<T>(
  cache: WeakMap<ReadonlyArray<Track>, CacheEntry<T>[]>,
  tracks: ReadonlyArray<Track>,
  key: CacheKey,
  compute: () => T,
): T {
  const entries = cache.get(tracks);
  if (entries !== undefined) {
    for (const entry of entries) {
      if (sameCacheKey(entry.key, key)) return entry.value;
    }
  }
  const value = compute();
  const next = entries ?? [];
  next.unshift({ key, value });
  if (next.length > CACHE_LIMIT) next.length = CACHE_LIMIT;
  cache.set(tracks, next);
  return value;
}
const sortedEnvRowsCache = new WeakMap<ReadonlyArray<Track>, CacheEntry<Track[]>[]>();
const searchRowsCache = new WeakMap<ReadonlyArray<Track>, CacheEntry<Track[]>[]>();
const baseRowsCache = new WeakMap<ReadonlyArray<Track>, CacheEntry<Track[]>[]>();
const envTracksCache = new WeakMap<ReadonlyArray<Track>, CacheEntry<ReadonlyArray<Track>>[]>();
const envTrackMapCache = new WeakMap<ReadonlyArray<Track>, Map<TrackId, Track>>();
interface NormalizedSearchTextEntry {
  readonly track: Track;
  readonly title: string;
  readonly album: string;
  readonly artist: string;
  readonly artists: ReadonlyArray<string> | undefined;
  readonly text: string;
}
const normalizedSearchTextCache = new WeakMap<
  ReadonlyArray<Track>,
  Map<TrackId, NormalizedSearchTextEntry>
>();
const environmentCacheKey = (state: GracePlayerState): CacheKey => [
  state.environmentFilter === "all" ? null : state.trackEnvironments,
  state.environmentFilter,
];
function environmentTracks(state: GracePlayerState): ReadonlyArray<Track> {
  const { tracks, trackEnvironments, environmentFilter } = state;
  if (environmentFilter === "all") return tracks;
  return cachedByKey(envTracksCache, tracks, [trackEnvironments, environmentFilter], () =>
    filterTracksByEnvironment(tracks, trackEnvironments, environmentFilter),
  );
}
function trackMapFor(tracks: ReadonlyArray<Track>): Map<TrackId, Track> {
  let map = envTrackMapCache.get(tracks);
  if (map === undefined) {
    map = new Map(tracks.map((track) => [track.id, track]));
    envTrackMapCache.set(tracks, map);
  }
  return map;
}
function sameStringList(
  a: ReadonlyArray<string> | undefined,
  b: ReadonlyArray<string> | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
function searchTextFor(tracks: ReadonlyArray<Track>, track: Track): string {
  let texts = normalizedSearchTextCache.get(tracks);
  if (texts === undefined) {
    texts = new Map();
    normalizedSearchTextCache.set(tracks, texts);
  }
  const cached = texts.get(track.id);
  if (
    cached !== undefined &&
    cached.track === track &&
    cached.title === track.title &&
    cached.album === track.album &&
    cached.artist === track.artist &&
    sameStringList(cached.artists, track.artists)
  ) {
    return cached.text;
  }
  const text = [track.title, track.album, formatTrackArtist(track), ...trackArtists(track)]
    .join(" ")
    .normalize("NFC")
    .toLowerCase();
  texts.set(track.id, {
    track,
    title: track.title,
    album: track.album,
    artist: track.artist,
    artists: track.artists === undefined ? undefined : [...track.artists],
    text,
  });
  return text;
}
function trackComparator(
  sort: Sort,
  albums: boolean,
  favoriteOrder: ReadonlyMap<TrackId, number> | null,
) {
  const title = albums ? "album" : "title";
  return (a: Track, b: Track) => {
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
  };
}
const sortTrackRows = (
  rows: Track[],
  sort: Sort,
  albums: boolean,
  favoriteOrder: ReadonlyMap<TrackId, number> | null,
) => {
  const compare = trackComparator(sort, albums, favoriteOrder);
  if ((sort !== "Title" && sort !== "Artist") || !sortKeys.enabled) return rows.sort(compare);
  const titleField = albums ? "album" : "title";
  const keyFor = (track: Track) =>
    sort === "Artist"
      ? sortKeys.pair(track.artist, track[titleField])
      : sortKeys.single(track[titleField]);
  const sampleCount = Math.min(rows.length, 32);
  let sampledKeyed = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    const track = rows[Math.floor((index * rows.length) / sampleCount)]!;
    if (keyFor(track) !== null) sampledKeyed += 1;
  }
  if (sampledKeyed * 8 < sampleCount) return rows.sort(compare);
  return sortRowsByKey(rows, compare, keyFor, {
    keyFor: (track) =>
      sort === "Artist"
        ? sortKeys.pairPrefilter(track.artist, track[titleField])
        : sortKeys.singlePrefilter(track[titleField]),
    compareKeys: sortKeys.comparePrefilter,
  });
};
function sortedEnvironmentTracks(state: GracePlayerState, sort: Sort): Track[] {
  return cachedByKey(sortedEnvRowsCache, state.tracks, [...environmentCacheKey(state), sort], () =>
    sortTrackRows([...environmentTracks(state)], sort, false, null),
  );
}
interface WebSearchIndexEntry {
  readonly sorted: ReadonlyArray<Track>;
  readonly searchIndex: ReadonlyMap<TrackId, string>;
  readonly searchIndexRevision: number;
  readonly index: TrackSearchIndex;
}
const webSearchIndexCache = new WeakMap<ReadonlyArray<Track>, WebSearchIndexEntry>();
function webSearchIndexFor(
  sorted: ReadonlyArray<Track>,
  tracks: ReadonlyArray<Track>,
  searchIndex: ReadonlyMap<TrackId, string>,
  revision: number,
): TrackSearchIndex {
  const cached = webSearchIndexCache.get(tracks);
  if (
    cached !== undefined &&
    cached.sorted === sorted &&
    cached.searchIndex === searchIndex &&
    cached.searchIndexRevision === revision
  ) {
    return cached.index;
  }
  const haystacks = new Array<string>(sorted.length);
  for (let i = 0; i < sorted.length; i += 1) {
    const track = sorted[i]!;
    const indexed = searchIndex.get(track.id);
    haystacks[i] =
      indexed !== undefined && indexed.length > 0
        ? indexed
        : foldSearchText(searchTextFor(tracks, track));
  }
  const index = createTrackSearchIndex(haystacks);
  webSearchIndexCache.set(tracks, {
    sorted,
    searchIndex,
    searchIndexRevision: revision,
    index,
  });
  return index;
}
function filterTracksBySearch(
  sorted: ReadonlyArray<Track>,
  tracks: ReadonlyArray<Track>,
  query: string,
  searchIndex: ReadonlyMap<TrackId, string>,
  revision: number,
): Track[] {
  const terms = query
    .trim()
    .normalize("NFC")
    .toLowerCase()
    .split(/\s+/u)
    .map((term) => ({ term, folded: foldSearchText(term) === term }));
  if (terms.every((entry) => entry.folded)) {
    const index = webSearchIndexFor(sorted, tracks, searchIndex, revision);
    const matched = index.matchTerms(terms.map((entry) => entry.term));
    const rows = new Array<Track>(matched.length);
    for (let i = 0; i < matched.length; i += 1) rows[i] = sorted[matched[i]!]!;
    return rows;
  }
  return sorted.filter((track) => {
    const raw = searchTextFor(tracks, track);
    let folded: string | undefined;
    return terms.every(({ term, folded: isFolded }) => {
      if (!isFolded) return raw.includes(term);
      folded ??= searchIndex.get(track.id) || foldSearchText(raw);
      return folded.includes(term);
    });
  });
}
function mergeSortedTracks(
  rows: Track[],
  extras: Track[],
  compare: (a: Track, b: Track) => number,
): Track[] {
  if (extras.length === 0) return rows;
  extras.sort(compare);
  const merged: Track[] = [];
  let row = 0;
  let extra = 0;
  while (row < rows.length && extra < extras.length) {
    if (compare(rows[row]!, extras[extra]!) <= 0) merged.push(rows[row++]!);
    else merged.push(extras[extra++]!);
  }
  while (row < rows.length) merged.push(rows[row++]!);
  while (extra < extras.length) merged.push(extras[extra++]!);
  return merged;
}
export function libraryRows(
  { state, tab, sort, group, query, lyricMatches }: Props,
  searching: boolean,
): Track[] {
  const { tracks, favoriteIds, pinned, pinning, recentTrackIds, searchIndex } = state;
  if (group?.kind === "album") {
    const key = albumKey(group.track);
    return cachedByKey(baseRowsCache, tracks, ["album", key], () =>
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
  const envTracks = group ? tracks : environmentTracks(state);
  if (searching && !query.trim()) {
    const byId = trackMapFor(envTracks);
    return recentTrackIds.map((id) => byId.get(id)).filter((t): t is Track => t !== undefined);
  }
  if (group) {
    const targetArtist = (
      group.artist ??
      trackArtists(group.track)[0] ??
      group.track.artist
    ).toLowerCase();
    return cachedByKey(baseRowsCache, tracks, ["artist", targetArtist, sort], () =>
      sortTrackRows(
        tracks.filter((t) =>
          trackArtists(t).some((artist) => artist.toLowerCase() === targetArtist),
        ),
        sort,
        false,
        null,
      ),
    );
  }
  if (searching) {
    const trimmedQuery = query.trim();
    const envKey = environmentCacheKey(state);
    const searchRevision = searchIndexRevision(searchIndex);
    const rows = cachedByKey(
      searchRowsCache,
      tracks,
      ["search", ...envKey, sort, trimmedQuery, searchIndex, searchRevision],
      () =>
        filterTracksBySearch(
          sortedEnvironmentTracks(state, sort),
          tracks,
          query,
          searchIndex,
          searchRevision,
        ),
    );
    const extras: Track[] = [];
    if (lyricMatches !== undefined && lyricMatches.length > 0) {
      const seen = new Set(rows.map((t) => t.id));
      const byId = trackMapFor(envTracks);
      for (const match of lyricMatches) {
        const track = byId.get(match.id) ?? match;
        if (seen.has(track.id)) continue;
        seen.add(track.id);
        extras.push(track);
      }
    }
    return mergeSortedTracks(rows, extras, trackComparator(sort, false, null));
  }
  const envKey = environmentCacheKey(state);
  if (tab === "Albums") {
    return cachedByKey(baseRowsCache, tracks, ["albums", ...envKey, sort], () => {
      const byAlbum = new Map<string, Track>();
      for (const track of envTracks) {
        const key = albumKey(track);
        const existing = byAlbum.get(key);
        if (!existing || newest(track, existing) < 0) byAlbum.set(key, track);
      }
      return sortTrackRows([...byAlbum.values()], sort, true, null);
    });
  }
  if (tab === "Songs") return sortedEnvironmentTracks(state, sort);
  if (tab === "Memories") return [];
  if (tab === "Offline") {
    return cachedByKey(baseRowsCache, tracks, ["offline", ...envKey, sort, pinned, pinning], () =>
      sortTrackRows(
        envTracks.filter((t) => pinned.has(t.id) || pinning.has(t.id)),
        sort,
        false,
        null,
      ),
    );
  }
  if (tab !== "Favorites") return [];
  return cachedByKey(baseRowsCache, tracks, ["favorites", ...envKey, sort, favoriteIds], () => {
    if (sort === "Newest" || sort === "Oldest") {
      const byId = trackMapFor(envTracks);
      const rows: Track[] = [];
      if (sort === "Newest") {
        for (const id of favoriteIds) {
          const track = byId.get(id);
          if (track !== undefined) rows.push(track);
        }
      } else {
        const ids = [...favoriteIds];
        for (let index = ids.length - 1; index >= 0; index -= 1) {
          const track = byId.get(ids[index]!);
          if (track !== undefined) rows.push(track);
        }
      }
      return rows;
    }
    return sortedEnvironmentTracks(state, sort).filter((track) => favoriteIds.has(track.id));
  });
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

export interface SuggestionsSource {
  readonly tracks: GracePlayerState["tracks"];
  readonly favoriteIds: GracePlayerState["favoriteIds"];
  readonly favoriteAddedAtMs: GracePlayerState["favoriteAddedAtMs"];
  readonly mlSettings: GracePlayerState["mlSettings"];
  readonly telemetryRevision: number;
  readonly currentTrackId: TrackId | null;
}
export interface SuggestionsResult extends SuggestionsSource {
  readonly picks: ReadonlyArray<TrackSuggestion<Track>>;
}
const SUGGESTION_LIMIT = 6;
const SUGGESTION_IDLE_TIMEOUT_MS = 200;
export function sameSuggestionsSource(
  result: SuggestionsSource | null,
  source: SuggestionsSource,
): boolean {
  return (
    result !== null &&
    result.tracks === source.tracks &&
    result.favoriteIds === source.favoriteIds &&
    result.favoriteAddedAtMs === source.favoriteAddedAtMs &&
    result.mlSettings === source.mlSettings &&
    result.telemetryRevision === source.telemetryRevision &&
    result.currentTrackId === source.currentTrackId
  );
}
const FAVORITE_SUGGESTION_TAGS = new Set(["Fresh favorite", "Favorite pick"]);
export function validateStaleSuggestionPicks(
  picks: ReadonlyArray<TrackSuggestion<Track>>,
  source: SuggestionsSource,
): ReadonlyArray<TrackSuggestion<Track>> {
  if (picks.length === 0 || source.tracks.length === 0) return [];
  const byId = trackMapFor(source.tracks);
  const valid: TrackSuggestion<Track>[] = [];
  const seen = new Set<TrackId>();
  for (const pick of picks) {
    if (valid.length >= SUGGESTION_LIMIT) break;
    const current = byId.get(pick.track.id);
    if (current === undefined || current.id === source.currentTrackId || seen.has(current.id)) {
      continue;
    }
    if (FAVORITE_SUGGESTION_TAGS.has(pick.tag) && !source.favoriteIds.has(current.id)) {
      continue;
    }
    seen.add(current.id);
    valid.push(pick.track === current ? pick : { ...pick, track: current });
  }
  return valid;
}
export function resolveSuggestionPicks(
  result: SuggestionsResult | null,
  source: SuggestionsSource,
  enabled: boolean,
): ReadonlyArray<TrackSuggestion<Track>> | null {
  if (!enabled || result === null) return null;
  if (sameSuggestionsSource(result, source)) {
    return result.picks.length > 0 ? result.picks : null;
  }
  const valid = validateStaleSuggestionPicks(result.picks, source);
  return valid.length > 0 ? valid : null;
}
export function scheduleDeferredSuggestions(
  enabled: boolean,
  source: SuggestionsSource,
  compute: () => ReadonlyArray<TrackSuggestion<Track>>,
  onResult: (result: SuggestionsResult) => void,
  onError?: (error: unknown) => void,
): () => void {
  if (!enabled) return () => {};
  let cancelled = false;
  let settled = false;
  let cancelPending: (() => void) | null = null;
  let scheduleGeneration = 0;
  const isHidden = () => typeof document !== "undefined" && document.hidden === true;
  const clearPending = () => {
    scheduleGeneration += 1;
    const cancel = cancelPending;
    cancelPending = null;
    cancel?.();
  };
  const removeVisibilityListener = () => {
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
  const finish = () => {
    settled = true;
    removeVisibilityListener();
  };
  const run = () => {
    if (cancelled || settled) return;
    cancelPending = null;
    if (isHidden()) return;
    let picks: ReadonlyArray<TrackSuggestion<Track>>;
    try {
      picks = compute();
    } catch (error) {
      if (!cancelled && !settled) {
        finish();
        onError?.(error);
      }
      return;
    }
    if (cancelled || settled) return;
    finish();
    onResult({ ...source, picks });
  };
  const schedule = () => {
    if (cancelled || settled || cancelPending !== null || isHidden()) return;
    const generation = ++scheduleGeneration;
    const generationRun = () => {
      if (cancelled || settled || generation !== scheduleGeneration) return;
      run();
    };
    if (typeof requestIdleCallback === "function" && typeof cancelIdleCallback === "function") {
      const handle = requestIdleCallback(generationRun, { timeout: SUGGESTION_IDLE_TIMEOUT_MS });
      cancelPending = () => cancelIdleCallback(handle);
    } else {
      const handle = setTimeout(generationRun, 0);
      cancelPending = () => clearTimeout(handle);
    }
  };
  const onVisibilityChange = () => {
    if (cancelled || settled) return;
    if (isHidden()) clearPending();
    else schedule();
  };
  if (
    typeof document !== "undefined" &&
    typeof document.addEventListener === "function" &&
    typeof document.removeEventListener === "function"
  ) {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  schedule();
  return () => {
    cancelled = true;
    clearPending();
    removeVisibilityListener();
  };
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
  const headerLongPress = createLongPressHandlers(() => copyToClipboard(name));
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
  const tabsRef = useRef<HTMLDivElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const suggestionsEnabled =
    root &&
    !hidden &&
    !selection.length &&
    tab === "Songs" &&
    state.mlSettings.smartSuggestions &&
    list.length >= 3;
  const suggestionSource: SuggestionsSource = {
    tracks: state.tracks,
    favoriteIds: state.favoriteIds,
    favoriteAddedAtMs: state.favoriteAddedAtMs,
    mlSettings: state.mlSettings,
    telemetryRevision: state.telemetryRevision,
    currentTrackId: state.currentTrack?.id ?? null,
  };
  const [suggestionResult, setSuggestionResult] = useState<SuggestionsResult | null>(null);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- schedules ML suggestion scoring from GracePlayerStore after paint and resyncs with its revisioned catalog, favorites, and telemetry
  useEffect(
    () =>
      scheduleDeferredSuggestions(
        suggestionsEnabled,
        suggestionSource,
        () => player.getSuggestions(SUGGESTION_LIMIT),
        setSuggestionResult,
      ),
    [
      suggestionsEnabled,
      state.tracks,
      state.favoriteIds,
      state.favoriteAddedAtMs,
      state.mlSettings,
      state.telemetryRevision,
      state.currentTrack?.id,
    ],
  );
  const suggestionPicks = resolveSuggestionPicks(
    suggestionResult,
    suggestionSource,
    suggestionsEnabled,
  );
  const recognition = state.effectiveCapabilities.recognition
    ? player.getRecognitionTarget()
    : null;
  const [identifyOpen, setIdentifyOpen] = useState(false);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- dismiss the SongRec dialog with Escape when open.
  useEffect(() => {
    if (!identifyOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIdentifyOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [identifyOpen]);
  const isEmptyLibrary = !state.tracks.length && !group && !searching && !memoriesTab;
  const tabsVisible = (!isEmptyLibrary || recognition || state.memories.length > 0) && root;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- observe the horizontally scrolling library tab strip so its edge scroll fades track scroll position and viewport width
  useEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    const update = () => {
      const remaining = strip.scrollWidth - strip.clientWidth - strip.scrollLeft;
      if (strip.scrollLeft > 2) strip.dataset.overflowStart = "true";
      else delete strip.dataset.overflowStart;
      if (remaining > 2) strip.dataset.overflowEnd = "true";
      else delete strip.dataset.overflowEnd;
    };
    const observer = new ResizeObserver(update);
    observer.observe(strip);
    for (const button of strip.querySelectorAll("button")) observer.observe(button);
    strip.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      observer.disconnect();
      strip.removeEventListener("scroll", update);
    };
  }, [tabsVisible]);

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
            <h1 className="truncate" title={name} {...headerLongPress}>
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
            {!isEmptyLibrary && mobile ? (
              <div className="browser-actions" role="group" aria-label="Library actions">
                <button className="toolbar-seg" aria-label="Search library" onClick={onSearch}>
                  <Search />
                </button>
                <button
                  className="toolbar-seg"
                  aria-label={"Sort library, " + sort}
                  aria-haspopup="dialog"
                  onClick={(e) => onSort(e.currentTarget)}
                >
                  <ListFilter />
                </button>
                {recognition && (
                  <button
                    className="toolbar-seg"
                    aria-label="Recognize song"
                    aria-haspopup="dialog"
                    onClick={() => setIdentifyOpen(true)}
                  >
                    <Ear />
                  </button>
                )}
                <button
                  className="toolbar-seg"
                  ref={props.settingsButton}
                  aria-label="Settings"
                  aria-haspopup="dialog"
                  onClick={(e) => onSettings(e.currentTarget)}
                >
                  <Settings />
                </button>
              </div>
            ) : (
              <>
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
              </>
            )}
          </>
        )}
        {(!mobile || isEmptyLibrary || group || searching) && (
          <>
            {recognition && (
              <button
                className="icon"
                aria-label="Recognize song"
                aria-haspopup="dialog"
                onClick={() => setIdentifyOpen(true)}
              >
                <Ear />
              </button>
            )}
            <button
              className="icon"
              ref={props.settingsButton}
              aria-label="Settings"
              aria-haspopup="dialog"
              onClick={(e) => onSettings(e.currentTarget)}
            >
              <Settings />
            </button>
          </>
        )}
      </div>
      {!isEmptyLibrary && !mobile && !group && searchBox}
      {tabsVisible && (
        <div className="tabs" role="tablist" aria-label="Library views" ref={tabsRef}>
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
      {(() => {
        const filterableEnvs = state.environments.filter(
          (env) => env.kind !== "local" || env.trackCount > 0,
        );
        if (isEmptyLibrary || !root || filterableEnvs.length <= 1) return null;
        return (
          <div className="env-filter-row" role="group" aria-label="Filter by environment">
            <button
              type="button"
              className="env-pill"
              aria-pressed={state.environmentFilter === "all"}
              onClick={() => player.setEnvironmentFilter("all")}
            >
              All
            </button>
            {filterableEnvs.map((env) => (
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
        );
      })()}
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
        <PullToRefresh enabled={mobile} onRefresh={() => player.syncAllEnvironments()}>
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
                        props.onQuery(
                          `${memory.recognizedTitle} ${memory.recognizedArtist}`.trim(),
                        );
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
        </PullToRefresh>
      ) : (
        <PullToRefresh enabled={mobile} onRefresh={() => player.syncAllEnvironments()}>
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
                    {suggestionPicks !== null &&
                      suggestionPicks.length > 0 &&
                      (() => {
                        const top = suggestionPicks[0]!;
                        const second = suggestionPicks[1]?.track ?? top.track;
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
              const row = (
                <div
                  className={
                    "row" + (current ? " active" : "") + (unavailable ? " unavailable" : "")
                  }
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
              if (selection.length) return row;
              return (
                <SwipeRow
                  key={t.id}
                  enabled={mobile}
                  favorite={favorite}
                  trackTitle={t.title}
                  onFavorite={() => void player.toggleFavorite(t.id)}
                  onPlayNext={() => player.playNext(t)}
                >
                  {row}
                </SwipeRow>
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
        </PullToRefresh>
      )}
      {identifyOpen && recognition && (
        <div
          className="listen-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Recognize song"
          onClick={(event) => {
            if (event.target === event.currentTarget) setIdentifyOpen(false);
          }}
        >
          <div className="listen-modal">
            <div className="listen-modal-title">Recognize song</div>
            <Suspense fallback={null}>
              <IdentifySong
                key={recognition.id}
                target={recognition}
                onSearch={state.remoteCapabilities.onDemand ? props.onQuery : undefined}
                onDone={() => setIdentifyOpen(false)}
              />
            </Suspense>
          </div>
        </div>
      )}
    </section>
  );
}
