import {
  createTrackSearchIndex,
  filterTracksByEnvironment,
  foldSearchText,
  LOCAL_ENVIRONMENT_ID,
  normalizeOnDemandId,
  searchIndexRevision,
  type EnvironmentId,
  type EnvironmentSummary,
  type GraceClientSnapshot,
  type TrackSearchIndex,
} from "@grace/client-runtime";
import type { MusicMemory, Track, TrackId } from "@grace/contracts";
import type { ListItem } from "nitro-ui-renderer";
import type { LibraryFilter, LibrarySort } from "../../state/graceStore.ts";
import type { NativeMenuAction } from "../../ui/uikit.ts";
import { collationSortKey, compareCollationWithKeys } from "@grace/client-runtime";

export interface AlbumSummary {
  readonly key: string;
  readonly album: string;
  readonly artist: string;
  readonly trackCount: number;
  readonly seed: Track;
}

const DEFAULT_ALBUM_NAME = "Singles";
const DEFAULT_ARTIST_NAME = "Unknown artist";
const FOLDED_DEFAULT_ALBUM_NAME = DEFAULT_ALBUM_NAME.toLowerCase();
const FOLDED_DEFAULT_ARTIST_NAME = DEFAULT_ARTIST_NAME.toLowerCase();

export interface TrackRowFlags {
  readonly isActive: boolean;
  readonly isPlaying: boolean;
  readonly isFavorite: boolean;
  readonly isPinned: boolean;
  readonly isPinning: boolean;
  readonly isUnavailable: boolean;
}

type TrackRowFlagState =
  | {
      readonly activeTrackId: string | null;
      readonly isPlaying: boolean;
    }
  | {
      readonly currentTrack: { readonly id: string } | null;
      readonly audio: { readonly isPlaying: boolean };
    };

export function trackRowFlags(
  state: TrackRowFlagState & {
    readonly favoriteIds: ReadonlySet<TrackId>;
    readonly pinnedTrackIds: ReadonlySet<TrackId>;
    readonly pinningTrackIds: ReadonlySet<TrackId>;
    readonly unavailableTrackIds: ReadonlySet<TrackId>;
  },
  trackId: TrackId,
): TrackRowFlags {
  const isActive =
    "activeTrackId" in state ? state.activeTrackId === trackId : state.currentTrack?.id === trackId;
  const isPlaying =
    isActive && ("activeTrackId" in state ? state.isPlaying : state.audio.isPlaying);
  return {
    isActive,
    isPlaying,
    isFavorite: state.favoriteIds.has(trackId),
    isPinned: state.pinnedTrackIds.has(trackId),
    isPinning: state.pinningTrackIds.has(trackId),
    isUnavailable: state.unavailableTrackIds.has(trackId),
  };
}

export interface TrackRowFlagInputs {
  readonly activeTrackId: string | null;
  readonly isPlaying: boolean;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly pinnedTrackIds: ReadonlySet<TrackId>;
  readonly pinningTrackIds: ReadonlySet<TrackId>;
  readonly unavailableTrackIds: ReadonlySet<TrackId>;
}

export function sameTrackRowFlags(a: TrackRowFlags, b: TrackRowFlags): boolean {
  return (
    a.isActive === b.isActive &&
    a.isPlaying === b.isPlaying &&
    a.isFavorite === b.isFavorite &&
    a.isPinned === b.isPinned &&
    a.isPinning === b.isPinning &&
    a.isUnavailable === b.isUnavailable
  );
}

function addSetDifference(
  previous: ReadonlySet<TrackId>,
  next: ReadonlySet<TrackId>,
  changed: Set<TrackId>,
): void {
  if (previous === next) return;
  for (const id of next) {
    if (!previous.has(id)) changed.add(id);
  }
  for (const id of previous) {
    if (!next.has(id)) changed.add(id);
  }
}

export function collectChangedTrackRowIds(
  previous: TrackRowFlagInputs,
  next: TrackRowFlagInputs,
): ReadonlyArray<TrackId> {
  const changed = new Set<TrackId>();
  if (previous.activeTrackId !== next.activeTrackId) {
    if (previous.activeTrackId !== null) changed.add(previous.activeTrackId as TrackId);
    if (next.activeTrackId !== null) changed.add(next.activeTrackId as TrackId);
  }
  if (previous.isPlaying !== next.isPlaying) {
    const active = next.activeTrackId ?? previous.activeTrackId;
    if (active !== null) changed.add(active as TrackId);
  }
  addSetDifference(previous.favoriteIds, next.favoriteIds, changed);
  addSetDifference(previous.pinnedTrackIds, next.pinnedTrackIds, changed);
  addSetDifference(previous.pinningTrackIds, next.pinningTrackIds, changed);
  addSetDifference(previous.unavailableTrackIds, next.unavailableTrackIds, changed);
  return [...changed];
}

export type LibraryListTypes = {
  readonly top: {
    readonly filter: LibraryFilter;
  };
  readonly shuffle: {
    readonly filter: LibraryFilter;
    readonly count: number;
    readonly summary: string;
    readonly first: Track;
    readonly second: Track;
    readonly themeKey: string;
  };
  readonly suggestions: {
    readonly title: string;
    readonly subtitle: string;
    readonly first: Track;
    readonly second: Track;
    readonly themeKey: string;
  };
  readonly track: {
    readonly track: Track;
    readonly index: number;
    readonly isActive: boolean;
    readonly isPlaying: boolean;
    readonly isFavorite: boolean;
    readonly isPinned: boolean;
    readonly isPinning: boolean;
    readonly isUnavailable: boolean;
    readonly themeKey: string;
  };
  readonly albumPair: {
    readonly left: AlbumSummary;
    readonly right: AlbumSummary | null;
    readonly themeKey: string;
  };
  readonly memory: {
    readonly memory: MusicMemory;
    readonly linkedTrack: Track | null;
    readonly isActive: boolean;
    readonly isPlaying: boolean;
    readonly isFavorite: boolean;
    readonly themeKey: string;
  };
  readonly searchCatalog: {
    readonly query: string;
    readonly themeKey: string;
  };
  readonly empty: {
    readonly title: string;
    readonly subtitle: string;
    readonly showOnboardingActions?: boolean;
    readonly themeKey: string;
  };
  readonly spacer: {
    readonly height: number;
  };
};

export interface LibrarySuggestedCard {
  readonly title: string;
  readonly subtitle: string;
  readonly first: Track;
  readonly second: Track;
}

export interface LibraryListRowInput {
  readonly baseItems: ReadonlyArray<ListItem<LibraryListTypes>>;
  readonly flags: TrackRowFlagInputs;
  readonly suggestedCard: LibrarySuggestedCard | null;
  readonly bottomSpacerHeight: number;
  readonly themeKey: string;
}

export interface LibraryRowUpdate {
  readonly index: number;
  readonly item: ListItem<LibraryListTypes>;
}

interface LibraryRowIndex {
  readonly rows: Array<ListItem<LibraryListTypes>>;
  readonly trackRowIndex: Map<string, number>;
  readonly memoryRowIndices: Array<number>;
  readonly suggestionRowIndex: number | null;
  readonly spacerRowIndex: number | null;
}

export interface LibraryListRowState {
  readonly baseItems: ReadonlyArray<ListItem<LibraryListTypes>>;
  readonly rowsIndex: LibraryRowIndex;
  readonly flags: TrackRowFlagInputs;
}

export type LibraryListRowOperation =
  | {
      readonly kind: "replace";
      readonly items: ReadonlyArray<ListItem<LibraryListTypes>>;
      readonly state: LibraryListRowState;
    }
  | {
      readonly kind: "incremental";
      readonly updates: ReadonlyArray<LibraryRowUpdate>;
      readonly state: LibraryListRowState;
    };

function indexLibraryRows(items: ReadonlyArray<ListItem<LibraryListTypes>>): LibraryRowIndex {
  const rows = [...items];
  const trackRowIndex = new Map<string, number>();
  const memoryRowIndices: Array<number> = [];
  let suggestionRowIndex: number | null = null;
  let spacerRowIndex: number | null = null;
  for (let i = 0; i < rows.length; i += 1) {
    const item = rows[i]!;
    if (item.type === "track") {
      trackRowIndex.set(item.data.track.id, i);
    } else if (item.type === "memory") {
      memoryRowIndices.push(i);
    } else if (item.type === "suggestions") {
      suggestionRowIndex = i;
    } else if (item.type === "spacer") {
      spacerRowIndex = i;
    }
  }
  return { rows, trackRowIndex, memoryRowIndices, suggestionRowIndex, spacerRowIndex };
}

function applyLibraryRowFlagUpdates(
  rowsIndex: LibraryRowIndex,
  previousFlags: TrackRowFlagInputs,
  nextFlags: TrackRowFlagInputs,
  suggestedCard: LibrarySuggestedCard | null,
  bottomSpacerHeight: number,
  themeKey: string,
): Array<LibraryRowUpdate> {
  const updates: Array<LibraryRowUpdate> = [];
  const changedTrackIds = collectChangedTrackRowIds(previousFlags, nextFlags);
  for (const trackId of changedTrackIds) {
    const index = rowsIndex.trackRowIndex.get(trackId);
    if (index === undefined) continue;
    const previousItem = rowsIndex.rows[index];
    if (previousItem === undefined || previousItem.type !== "track") continue;
    const nextRowFlags = trackRowFlags(nextFlags, previousItem.data.track.id);
    if (sameTrackRowFlags(previousItem.data, nextRowFlags)) continue;
    const nextItem: ListItem<LibraryListTypes> = {
      ...previousItem,
      data: { ...previousItem.data, ...nextRowFlags },
    };
    rowsIndex.rows[index] = nextItem;
    updates.push({ index, item: nextItem });
  }

  const memoryFlagsChanged =
    previousFlags.activeTrackId !== nextFlags.activeTrackId ||
    previousFlags.isPlaying !== nextFlags.isPlaying ||
    previousFlags.favoriteIds !== nextFlags.favoriteIds;
  if (memoryFlagsChanged) {
    for (const index of rowsIndex.memoryRowIndices) {
      const previousItem = rowsIndex.rows[index];
      if (previousItem === undefined || previousItem.type !== "memory") continue;
      const linkedTrack = previousItem.data.linkedTrack;
      const isActive = linkedTrack !== null && linkedTrack.id === nextFlags.activeTrackId;
      const isPlaying = isActive && nextFlags.isPlaying;
      const isFavorite = linkedTrack !== null && nextFlags.favoriteIds.has(linkedTrack.id);
      if (
        previousItem.data.isActive === isActive &&
        previousItem.data.isPlaying === isPlaying &&
        previousItem.data.isFavorite === isFavorite
      ) {
        continue;
      }
      const nextItem: ListItem<LibraryListTypes> = {
        ...previousItem,
        data: { ...previousItem.data, isActive, isPlaying, isFavorite },
      };
      rowsIndex.rows[index] = nextItem;
      updates.push({ index, item: nextItem });
    }
  }

  const suggestionIndex = rowsIndex.suggestionRowIndex;
  if (suggestionIndex !== null && suggestedCard !== null) {
    const previousItem = rowsIndex.rows[suggestionIndex];
    if (previousItem !== undefined && previousItem.type === "suggestions") {
      const data = previousItem.data;
      if (
        data.title !== suggestedCard.title ||
        data.subtitle !== suggestedCard.subtitle ||
        data.first !== suggestedCard.first ||
        data.second !== suggestedCard.second ||
        data.themeKey !== themeKey
      ) {
        const nextItem: ListItem<LibraryListTypes> = {
          ...previousItem,
          data: {
            title: suggestedCard.title,
            subtitle: suggestedCard.subtitle,
            first: suggestedCard.first,
            second: suggestedCard.second,
            themeKey,
          },
        };
        rowsIndex.rows[suggestionIndex] = nextItem;
        updates.push({ index: suggestionIndex, item: nextItem });
      }
    }
  }

  const spacerIndex = rowsIndex.spacerRowIndex;
  if (spacerIndex !== null) {
    const previousItem = rowsIndex.rows[spacerIndex];
    if (
      previousItem !== undefined &&
      previousItem.type === "spacer" &&
      previousItem.data.height !== bottomSpacerHeight
    ) {
      const nextItem: ListItem<LibraryListTypes> = {
        ...previousItem,
        data: { height: bottomSpacerHeight },
      };
      rowsIndex.rows[spacerIndex] = nextItem;
      updates.push({ index: spacerIndex, item: nextItem });
    }
  }

  return updates;
}

export function createLibraryListRowState(input: LibraryListRowInput): LibraryListRowState {
  return {
    baseItems: input.baseItems,
    rowsIndex: indexLibraryRows(input.baseItems),
    flags: input.flags,
  };
}

export function reconcileLibraryListRows(
  previous: LibraryListRowState | null,
  input: LibraryListRowInput,
): LibraryListRowOperation {
  if (previous === null || previous.baseItems !== input.baseItems) {
    return {
      kind: "replace",
      items: input.baseItems,
      state: createLibraryListRowState(input),
    };
  }
  const updates = applyLibraryRowFlagUpdates(
    previous.rowsIndex,
    previous.flags,
    input.flags,
    input.suggestedCard,
    input.bottomSpacerHeight,
    input.themeKey,
  );
  return {
    kind: "incremental",
    updates,
    state: {
      baseItems: input.baseItems,
      rowsIndex: previous.rowsIndex,
      flags: input.flags,
    },
  };
}

export function totalDurationMs(tracks: ReadonlyArray<Track>): number {
  return tracks.reduce((sum, track) => sum + Math.max(0, track.durationMs), 0);
}

export function formatSongCount(count: number): string {
  return `${count} ${count === 1 ? "song" : "songs"}`;
}

export function formatAlbumCount(count: number): string {
  return `${count} ${count === 1 ? "album" : "albums"}`;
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

interface FallbackSearchEntry {
  readonly index: number;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly rawTitle: string;
  readonly rawArtist: string;
  readonly rawAlbum: string;
}

interface MobileSearchIndexEntry {
  readonly searchIndex: ReadonlyMap<TrackId, string>;
  readonly searchIndexRevision: number;
  readonly trackCount: number;
  readonly index: TrackSearchIndex;
  readonly fallback: ReadonlyArray<FallbackSearchEntry>;
}

const mobileSearchIndexCache = new WeakMap<ReadonlyArray<Track>, MobileSearchIndexEntry>();

function mobileFallbackCurrent(
  tracks: ReadonlyArray<Track>,
  fallback: ReadonlyArray<FallbackSearchEntry>,
): boolean {
  for (let i = 0; i < fallback.length; i += 1) {
    const field = fallback[i]!;
    const track = tracks[field.index];
    if (
      track === undefined ||
      track.title !== field.rawTitle ||
      track.artist !== field.rawArtist ||
      track.album !== field.rawAlbum
    ) {
      return false;
    }
  }
  return true;
}

function mobileSearchIndexFor(
  tracks: ReadonlyArray<Track>,
  searchIndex: ReadonlyMap<TrackId, string>,
  revision: number,
): MobileSearchIndexEntry {
  const cached = mobileSearchIndexCache.get(tracks);
  if (
    cached !== undefined &&
    cached.searchIndex === searchIndex &&
    cached.searchIndexRevision === revision &&
    cached.trackCount === tracks.length &&
    mobileFallbackCurrent(tracks, cached.fallback)
  ) {
    return cached;
  }
  const haystacks = new Array<string>(tracks.length);
  const fallback: FallbackSearchEntry[] = [];
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    const indexed = searchIndex.get(track.id);
    if (indexed !== undefined) {
      haystacks[i] = indexed;
    } else {
      haystacks[i] = "";
      fallback.push({
        index: i,
        title: foldSearchText(track.title),
        artist: foldSearchText(track.artist),
        album: foldSearchText(track.album),
        rawTitle: track.title,
        rawArtist: track.artist,
        rawAlbum: track.album,
      });
    }
  }
  const entry: MobileSearchIndexEntry = {
    searchIndex,
    searchIndexRevision: revision,
    trackCount: tracks.length,
    index: createTrackSearchIndex(haystacks),
    fallback,
  };
  mobileSearchIndexCache.set(tracks, entry);
  return entry;
}

function matchMobileSearchIndices(entry: MobileSearchIndexEntry, query: string): number[] {
  const primary = entry.index.matchPhrase(query);
  if (entry.fallback.length === 0) return primary;
  const fallbackMatches: number[] = [];
  for (let i = 0; i < entry.fallback.length; i += 1) {
    const field = entry.fallback[i]!;
    if (
      field.title.includes(query) ||
      field.artist.includes(query) ||
      field.album.includes(query)
    ) {
      fallbackMatches.push(field.index);
    }
  }
  if (fallbackMatches.length === 0) return primary;
  const merged: number[] = [];
  let primaryIndex = 0;
  let fallbackIndex = 0;
  while (primaryIndex < primary.length && fallbackIndex < fallbackMatches.length) {
    if (primary[primaryIndex]! <= fallbackMatches[fallbackIndex]!) {
      merged.push(primary[primaryIndex]!);
      primaryIndex += 1;
    } else {
      merged.push(fallbackMatches[fallbackIndex]!);
      fallbackIndex += 1;
    }
  }
  while (primaryIndex < primary.length) merged.push(primary[primaryIndex++]!);
  while (fallbackIndex < fallbackMatches.length) merged.push(fallbackMatches[fallbackIndex++]!);
  return merged;
}

function sortTracks(
  tracks: ReadonlyArray<Track>,
  sort: LibrarySort,
  favoriteOrder?: ReadonlyMap<string, number>,
): ReadonlyArray<Track> {
  if (sort === "Title" || sort === "Artist") {
    const entries = new Array<KeyedTrackSortEntry>(tracks.length);
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i]!;
      entries[i] = {
        track,
        titleKey: collationSortKey(track.title),
        artistKey: sort === "Artist" ? collationSortKey(track.artist) : null,
      };
    }
    entries.sort((a, b) => {
      if (sort === "Artist") {
        const byArtist = compareCollationWithKeys(
          a.track.artist,
          a.artistKey,
          b.track.artist,
          b.artistKey,
        );
        if (byArtist !== 0) return byArtist;
      }
      return compareCollationWithKeys(a.track.title, a.titleKey, b.track.title, b.titleKey);
    });
    const sorted = new Array<Track>(tracks.length);
    for (let i = 0; i < entries.length; i += 1) sorted[i] = entries[i]!.track;
    return sorted;
  }
  const copy = [...tracks];
  copy.sort((a, b) => {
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

interface KeyedTrackSortEntry {
  readonly track: Track;
  readonly titleKey: string | null;
  readonly artistKey: string | null;
}

export function filterAndSortTracks(params: {
  readonly tracks: ReadonlyArray<Track>;
  readonly favoriteIds: ReadonlySet<string>;
  readonly favoriteAddedAtMs?: ReadonlyMap<string, number>;
  readonly pinnedTrackIds: ReadonlySet<string>;
  readonly filter: LibraryFilter;
  readonly sort: LibrarySort;
  readonly query: string;
  readonly environmentFilter?: "all" | EnvironmentId;
  readonly trackEnvironments?: ReadonlyMap<TrackId, EnvironmentId>;
  readonly searchIndex?: ReadonlyMap<TrackId, string>;
  readonly alreadySortedByTitle?: boolean;
}): ReadonlyArray<Track> {
  const q = foldSearchText(params.query);
  const envScoped =
    params.environmentFilter && params.environmentFilter !== "all" && params.trackEnvironments
      ? filterTracksByEnvironment(params.tracks, params.trackEnvironments, params.environmentFilter)
      : params.tracks;
  const needsFilter = params.filter === "Favorites" || params.filter === "Offline" || q.length > 0;
  let filtered: ReadonlyArray<Track>;
  if (q.length > 0 && params.searchIndex !== undefined) {
    const revision = searchIndexRevision(params.searchIndex);
    const entry = mobileSearchIndexFor(envScoped, params.searchIndex, revision);
    const indices = matchMobileSearchIndices(entry, q);
    const matches: Track[] = [];
    for (let i = 0; i < indices.length; i += 1) {
      const track = envScoped[indices[i]!]!;
      if (params.filter === "Favorites" && !params.favoriteIds.has(track.id)) continue;
      if (params.filter === "Offline" && !params.pinnedTrackIds.has(track.id)) continue;
      matches.push(track);
    }
    filtered = matches;
  } else if (needsFilter) {
    filtered = envScoped.filter((track) => {
      if (params.filter === "Favorites" && !params.favoriteIds.has(track.id)) return false;
      if (params.filter === "Offline" && !params.pinnedTrackIds.has(track.id)) return false;
      return matchesTrackQuery(track, q, params.searchIndex);
    });
  } else {
    filtered = envScoped;
  }
  if (params.sort === "Title" && params.alreadySortedByTitle && params.filter !== "Favorites") {
    return filtered;
  }
  const favoriteOrder =
    params.filter === "Favorites"
      ? new Map(
          [...params.favoriteIds]
            .sort(
              (a, b) =>
                (params.favoriteAddedAtMs?.get(b) ?? 0) - (params.favoriteAddedAtMs?.get(a) ?? 0),
            )
            .map((id, idx) => [id, idx]),
        )
      : undefined;
  return sortTracks(filtered, params.sort, favoriteOrder);
}

export function getFilterableEnvironments(
  environments: ReadonlyArray<EnvironmentSummary>,
): ReadonlyArray<EnvironmentSummary> {
  return environments.filter((env) => env.kind !== "local" || env.trackCount > 0);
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

const tracksByIdCache = new WeakMap<ReadonlyArray<Track>, ReadonlyMap<TrackId, Track>>();
const tracksBySignatureCache = new WeakMap<ReadonlyArray<Track>, ReadonlyMap<string, Track>>();

export function tracksByIdFor(tracks: ReadonlyArray<Track>): ReadonlyMap<TrackId, Track> {
  const cached = tracksByIdCache.get(tracks);
  if (cached !== undefined) return cached;
  const byId = new Map<TrackId, Track>();
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    byId.set(track.id, track);
  }
  tracksByIdCache.set(tracks, byId);
  return byId;
}

function tracksBySignatureFor(tracks: ReadonlyArray<Track>): ReadonlyMap<string, Track> {
  const cached = tracksBySignatureCache.get(tracks);
  if (cached !== undefined) return cached;
  const bySignature = new Map<string, Track>();
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    const sig = `${foldSearchText(track.title)}\0${foldSearchText(track.artist)}`;
    if (!bySignature.has(sig)) bySignature.set(sig, track);
  }
  tracksBySignatureCache.set(tracks, bySignature);
  return bySignature;
}

export function createMemoryTrackResolver(
  tracks: ReadonlyArray<Track>,
): (memory: MusicMemory) => Track | null {
  const byId = tracksByIdFor(tracks);
  return (memory) => {
    if (memory.trackId !== undefined) {
      const direct = byId.get(memory.trackId);
      if (direct !== undefined) return direct;
    }
    const sig = `${foldSearchText(memory.recognizedTitle)}\0${foldSearchText(memory.recognizedArtist)}`;
    return tracksBySignatureFor(tracks).get(sig) ?? null;
  };
}

interface CachedAlbumGroup {
  readonly key: string;
  readonly album: string;
  readonly artist: string;
  readonly foldedAlbum: string;
  readonly foldedArtist: string;
  readonly allSeed: Track;
  readonly tracks: Array<Track>;
  foldedTitles?: Array<string>;
  foldedTitleHaystack?: string;
}

interface IndexedAlbumGroupHaystack {
  readonly perTrack: Array<string>;
  readonly haystack: string;
}

interface IndexedAlbumGroupingEntry {
  readonly searchIndex: ReadonlyMap<TrackId, string>;
  readonly searchIndexRevision: number;
  readonly groups: ReadonlyArray<IndexedAlbumGroupHaystack>;
}

interface AlbumGroupingCache {
  readonly groups: ReadonlyArray<CachedAlbumGroup>;
  readonly albumsBySort: Map<LibrarySort, ReadonlyArray<AlbumSummary>>;
  indexedHaystacks: IndexedAlbumGroupingEntry | null;
}

const albumGroupingCache = new WeakMap<ReadonlyArray<Track>, AlbumGroupingCache>();

function buildAlbumGrouping(tracks: ReadonlyArray<Track>): AlbumGroupingCache {
  const byKey = new Map<
    string,
    {
      album: string;
      artist: string;
      foldedAlbum: string;
      foldedArtist: string;
      allSeed: Track;
      tracks: Array<Track>;
    }
  >();
  for (const track of tracks) {
    const rawAlbum = track.album.trim();
    const rawArtist = track.artist.trim();
    const albumName = rawAlbum || DEFAULT_ALBUM_NAME;
    const artistName = rawArtist || DEFAULT_ARTIST_NAME;
    const key = albumArtistKey(albumName, artistName);
    const existing = byKey.get(key);
    if (existing) {
      existing.tracks.push(track);
      if (track.updatedAtMs > existing.allSeed.updatedAtMs) {
        existing.allSeed = track;
      }
    } else {
      byKey.set(key, {
        album: albumName,
        artist: artistName,
        foldedAlbum: foldSearchText(albumName),
        foldedArtist: foldSearchText(artistName),
        allSeed: track,
        tracks: [track],
      });
    }
  }
  const groups: Array<CachedAlbumGroup> = [...byKey.entries()].map(([key, value]) => ({
    key,
    album: value.album,
    artist: value.artist,
    foldedAlbum: value.foldedAlbum,
    foldedArtist: value.foldedArtist,
    allSeed: value.allSeed,
    tracks: value.tracks,
  }));
  return { groups, albumsBySort: new Map(), indexedHaystacks: null };
}

function albumGroupingFor(tracks: ReadonlyArray<Track>): AlbumGroupingCache {
  const cached = albumGroupingCache.get(tracks);
  if (cached !== undefined) return cached;
  const built = buildAlbumGrouping(tracks);
  albumGroupingCache.set(tracks, built);
  return built;
}

interface KeyedAlbumSortEntry {
  readonly album: AlbumSummary;
  readonly key: string | null;
  readonly text: string;
}

function sortAlbumSummaries(albums: Array<AlbumSummary>, sort: LibrarySort): void {
  if (sort === "Title" || sort === "Artist") {
    const entries = new Array<KeyedAlbumSortEntry>(albums.length);
    for (let i = 0; i < albums.length; i += 1) {
      const album = albums[i]!;
      const text = sort === "Title" ? album.album : album.artist;
      entries[i] = { album, key: collationSortKey(text), text };
    }
    entries.sort((a, b) => compareCollationWithKeys(a.text, a.key, b.text, b.key));
    for (let i = 0; i < entries.length; i += 1) albums[i] = entries[i]!.album;
    return;
  }
  albums.sort((a, b) =>
    sort === "Oldest"
      ? a.seed.updatedAtMs - b.seed.updatedAtMs
      : b.seed.updatedAtMs - a.seed.updatedAtMs,
  );
}

function baseAlbumsFor(cache: AlbumGroupingCache, sort: LibrarySort): ReadonlyArray<AlbumSummary> {
  const cached = cache.albumsBySort.get(sort);
  if (cached !== undefined) return cached;
  const albums: Array<AlbumSummary> = cache.groups.map((group) => ({
    key: group.key,
    album: group.album,
    artist: group.artist,
    trackCount: group.tracks.length,
    seed: group.allSeed,
  }));
  sortAlbumSummaries(albums, sort);
  cache.albumsBySort.set(sort, albums);
  return albums;
}

function ensureFoldedTitles(group: CachedAlbumGroup): Array<string> {
  if (group.foldedTitles === undefined) {
    const titles = group.tracks.map((track) => foldSearchText(track.title));
    group.foldedTitles = titles;
    group.foldedTitleHaystack = titles.join("\u0000");
  }
  return group.foldedTitles;
}

function indexedGroupHaystacks(
  cache: AlbumGroupingCache,
  searchIndex: ReadonlyMap<TrackId, string>,
  revision: number,
): ReadonlyArray<IndexedAlbumGroupHaystack> {
  const cached = cache.indexedHaystacks;
  if (
    cached !== null &&
    cached.searchIndex === searchIndex &&
    cached.searchIndexRevision === revision
  ) {
    return cached.groups;
  }
  const built = cache.groups.map((group) => {
    const perTrack: Array<string> = [];
    for (const track of group.tracks) {
      const indexed = searchIndex.get(track.id);
      if (indexed !== undefined) {
        let text = indexed;
        if (!track.album.trim()) text += `\u0000${FOLDED_DEFAULT_ALBUM_NAME}`;
        if (!track.artist.trim()) text += `\u0000${FOLDED_DEFAULT_ARTIST_NAME}`;
        perTrack.push(text);
      } else {
        const albumName = track.album.trim() || DEFAULT_ALBUM_NAME;
        const artistName = track.artist.trim() || DEFAULT_ARTIST_NAME;
        perTrack.push(
          `${foldSearchText(albumName)}\u0000${foldSearchText(artistName)}\u0000${foldSearchText(track.title)}`,
        );
      }
    }
    return { perTrack, haystack: perTrack.join("\u0000") };
  });
  cache.indexedHaystacks = { searchIndex, searchIndexRevision: revision, groups: built };
  return built;
}

export function groupAlbums(
  tracks: ReadonlyArray<Track>,
  query: string,
  sort: LibrarySort,
  searchIndex?: ReadonlyMap<TrackId, string>,
): ReadonlyArray<AlbumSummary> {
  const q = foldSearchText(query);
  const cache = albumGroupingFor(tracks);
  if (!q) return baseAlbumsFor(cache, sort);
  const albums: Array<AlbumSummary> = [];
  if (searchIndex !== undefined) {
    const revision = searchIndexRevision(searchIndex);
    const indexedGroups = indexedGroupHaystacks(cache, searchIndex, revision);
    for (let groupIndex = 0; groupIndex < cache.groups.length; groupIndex += 1) {
      const group = cache.groups[groupIndex]!;
      const indexed = indexedGroups[groupIndex]!;
      if (!indexed.haystack.includes(q)) continue;
      let count = 0;
      let seed: Track | null = null;
      for (let i = 0; i < group.tracks.length; i += 1) {
        if (!indexed.perTrack[i]!.includes(q)) continue;
        count += 1;
        const track = group.tracks[i]!;
        if (seed === null || track.updatedAtMs > seed.updatedAtMs) seed = track;
      }
      if (count > 0 && seed !== null) {
        albums.push({
          key: group.key,
          album: group.album,
          artist: group.artist,
          trackCount: count,
          seed,
        });
      }
    }
  } else {
    for (const group of cache.groups) {
      if (group.foldedAlbum.includes(q) || group.foldedArtist.includes(q)) {
        albums.push({
          key: group.key,
          album: group.album,
          artist: group.artist,
          trackCount: group.tracks.length,
          seed: group.allSeed,
        });
        continue;
      }
      const foldedTitles = ensureFoldedTitles(group);
      if (!group.foldedTitleHaystack!.includes(q)) continue;
      let count = 0;
      let seed: Track | null = null;
      for (let i = 0; i < group.tracks.length; i += 1) {
        if (!foldedTitles[i]!.includes(q)) continue;
        count += 1;
        const track = group.tracks[i]!;
        if (seed === null || track.updatedAtMs > seed.updatedAtMs) seed = track;
      }
      if (count > 0 && seed !== null) {
        albums.push({
          key: group.key,
          album: group.album,
          artist: group.artist,
          trackCount: count,
          seed,
        });
      }
    }
  }
  sortAlbumSummaries(albums, sort);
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
  const q = foldSearchText(query);
  if (!q) return memories;
  return memories.filter(
    (m) =>
      foldSearchText(m.recognizedTitle).includes(q) ||
      foldSearchText(m.recognizedArtist).includes(q) ||
      foldSearchText(m.placeLabel ?? "").includes(q) ||
      foldSearchText(m.note ?? "").includes(q),
  );
}

function albumArtistKey(album: string, artist: string): string {
  const albumKey = (album.trim() || DEFAULT_ALBUM_NAME).toLowerCase();
  const artistKey = (artist.trim() || DEFAULT_ARTIST_NAME).toLowerCase();
  return `${albumKey}\0${artistKey}`;
}

export function buildAlbumSharedKey(album: string, artist: string): string {
  return `album-cover:${albumArtistKey(album, artist)}`;
}

export function albumDetailParams(album: AlbumSummary): {
  readonly album: string;
  readonly artist: string;
  readonly seedTrackId: TrackId;
} {
  return { album: album.album, artist: album.artist, seedTrackId: album.seed.id };
}

export function filterAlbumTracks(
  tracks: ReadonlyArray<Track>,
  album: string,
  artist: string,
): ReadonlyArray<Track> {
  const key = albumArtistKey(album, artist);
  return tracks.filter((track) => albumArtistKey(track.album, track.artist) === key);
}

export function selectDetailTrackState(s: GraceClientSnapshot) {
  return {
    tracks: s.tracks,
    activeTrackId: s.currentTrack?.id ?? null,
    isPlaying: s.audio.isPlaying,
    favoriteIds: s.favoriteIds,
    pinnedTrackIds: s.pinnedTrackIds,
    pinningTrackIds: s.pinningTrackIds,
    unavailableTrackIds: s.unavailableTrackIds,
  };
}

export function selectSearchScreenState(s: GraceClientSnapshot) {
  return {
    tracks: s.tracks,
    recentTrackIds: s.recentTrackIds,
    searchIndex: s.searchIndex,
    hasCurrentTrack: s.currentTrack !== null,
    canAcquisition: s.effectiveCapabilities.acquisition,
    onDemandQuery: s.onDemandQuery,
    onDemandSearching: s.onDemandSearching,
    onDemandResults: s.onDemandResults,
  };
}

export function isOnDemandResultFavorite(
  state: Pick<GraceClientSnapshot, "favoriteIds" | "onDemand">,
  resultId: string,
): boolean {
  const id = normalizeOnDemandId(resultId);
  const upgraded = state.onDemand[id]?.upgradedTrack;
  return (
    state.favoriteIds.has(id) || (upgraded !== undefined && state.favoriteIds.has(upgraded.id))
  );
}

export type SearchScreenState = ReturnType<typeof selectSearchScreenState>;

export function selectTrackRowFlags(trackId: TrackId) {
  return (s: GraceClientSnapshot): TrackRowFlags => trackRowFlags(s, trackId);
}

export function dedupeTracksById(tracks: ReadonlyArray<Track>): ReadonlyArray<Track> {
  if (tracks.length < 2) return tracks;
  const seen = new Set<TrackId>();
  let out: Array<Track> | null = null;
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    if (seen.has(track.id)) {
      if (out === null) out = tracks.slice(0, i);
      continue;
    }
    seen.add(track.id);
    if (out !== null) out.push(track);
  }
  return out ?? tracks;
}

export function findSearchTrackActionIndex(
  tracks: ReadonlyArray<Track>,
  track: Track,
  fallbackIndex: number,
): number {
  if (tracks[fallbackIndex] === track) return fallbackIndex;
  const byIdentity = tracks.indexOf(track);
  if (byIdentity >= 0) return byIdentity;
  for (let i = 0; i < tracks.length; i += 1) {
    if (tracks[i]!.id === track.id) return i;
  }
  return -1;
}

export function resolveLatestSearchTrack(
  tracks: ReadonlyArray<Track>,
  libraryById: ReadonlyMap<TrackId, Track> | null,
  track: Track,
): Track {
  const direct = libraryById?.get(track.id);
  if (direct !== undefined) return direct;
  return tracks.find((candidate) => candidate.id === track.id) ?? track;
}

export type SearchRowTypes = {
  readonly heading: {
    readonly title: string;
    readonly icon?: "public";
    readonly loading?: boolean;
  };
  readonly albumsStrip: {
    readonly albums: ReadonlyArray<AlbumSummary>;
  };
  readonly track: {
    readonly track: Track;
    readonly index: number;
  };
  readonly onDemand: {
    readonly result: GraceClientSnapshot["onDemandResults"][number];
  };
  readonly empty: {
    readonly message: string;
  };
  readonly spacer: {
    readonly height: number;
  };
};

export interface SearchListItemsInput {
  readonly trimmed: string;
  readonly matchingTracks: ReadonlyArray<Track>;
  readonly matchingAlbums: ReadonlyArray<AlbumSummary>;
  readonly canAcquisition: boolean;
  readonly onDemandQuery: string;
  readonly onDemandSearching: boolean;
  readonly onDemandResults: GraceClientSnapshot["onDemandResults"];
  readonly bottomSpacerHeight: number;
}

export function buildSearchListItems(
  input: SearchListItemsInput,
): ReadonlyArray<ListItem<SearchRowTypes>> {
  const rows: Array<ListItem<SearchRowTypes>> = [];
  const pushTrackRows = (prefix: string, tracks: ReadonlyArray<Track>): void => {
    const seen = new Set<string>();
    let index = 0;
    for (const track of tracks) {
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      rows.push({
        key: `${prefix}:${track.id}`,
        type: "track",
        data: { track, index },
      });
      index += 1;
    }
  };

  if (input.trimmed.length === 0) {
    rows.push({
      key: "hdr-recent",
      type: "heading",
      data: { title: "Recently played" },
    });
    if (input.matchingTracks.length === 0) {
      rows.push({
        key: "empty-recent",
        type: "empty",
        data: { message: "Recently played songs will appear here." },
      });
    } else {
      pushTrackRows("rec", input.matchingTracks);
    }
  } else {
    const seenAlbumKeys = new Set<string>();
    const albums = input.matchingAlbums.filter((album) => {
      if (seenAlbumKeys.has(album.key)) return false;
      seenAlbumKeys.add(album.key);
      return true;
    });
    if (albums.length > 0) {
      rows.push({
        key: "hdr-albums",
        type: "heading",
        data: { title: "Albums" },
      });
      rows.push({
        key: `albums-strip:${input.trimmed}`,
        type: "albumsStrip",
        data: { albums },
      });
    }

    rows.push({
      key: "hdr-library",
      type: "heading",
      data: { title: "In Library" },
    });

    if (input.matchingTracks.length === 0) {
      rows.push({
        key: "empty-library",
        type: "empty",
        data: { message: "No library matches. Try another title, album, or artist." },
      });
    } else {
      pushTrackRows("lib", input.matchingTracks);
    }

    if (input.trimmed.length >= 2 && input.canAcquisition) {
      const isCurrentQuery =
        input.onDemandQuery.trim().toLowerCase() === input.trimmed.toLowerCase();
      const odLoading = input.onDemandSearching || !isCurrentQuery;
      const odResults = isCurrentQuery && !odLoading ? input.onDemandResults : [];
      rows.push({
        key: "hdr-ondemand",
        type: "heading",
        data: {
          title: "On Demand",
          icon: "public",
          loading: odLoading,
        },
      });
      if (!odLoading && odResults.length === 0) {
        rows.push({
          key: "empty-ondemand",
          type: "empty",
          data: { message: "No On Demand matches found." },
        });
      } else {
        const seenResultIds = new Set<string>();
        for (const result of odResults) {
          if (seenResultIds.has(result.id)) continue;
          seenResultIds.add(result.id);
          rows.push({
            key: `od:${result.id}`,
            type: "onDemand",
            data: { result },
          });
        }
      }
    }
  }

  rows.push({
    key: "spacer",
    type: "spacer",
    data: { height: input.bottomSpacerHeight },
  });

  return rows;
}

export function buildTrackMenuActions(options: {
  readonly isFavorite: boolean;
  readonly isPinned: boolean;
  readonly hasAlbum: boolean;
  readonly hasArtist: boolean;
  readonly includeQueueActions?: boolean;
  readonly isOnDemand?: boolean;
  readonly isLocal?: boolean;
  readonly canMemory?: boolean;
  readonly canRefetchMetadata?: boolean;
}): ReadonlyArray<NativeMenuAction> {
  const isLocal = options.isLocal ?? false;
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
