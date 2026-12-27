import type { MusicMemory, Track } from "@grace/contracts";

const EMPTY_TRACK_BUCKET: Track[] = [];
const DEFAULT_ALBUM_NAME = "Singles";
const DEFAULT_ARTIST_NAME = "Unknown artist";

function normalizedAlbumName(album: string): string {
  return (album.trim() || DEFAULT_ALBUM_NAME).toLowerCase();
}

function normalizedAlbumArtistName(artist: string): string {
  return (artist.trim() || DEFAULT_ARTIST_NAME).toLowerCase();
}

function albumArtistKey(album: string, artist: string): string {
  return `${normalizedAlbumName(album)}\0${normalizedAlbumArtistName(artist)}`;
}

function artistKey(artist: string): string {
  return artist.trim().toLowerCase();
}

function trackMatchesArtistKey(track: Track, key: string): boolean {
  if (artistKey(track.artist) === key) return true;
  if (key.length === 0) return false;
  const artists = track.artists;
  if (!artists) return false;
  for (const artist of artists) {
    if (artistKey(artist) === key) return true;
  }
  return false;
}

export type AlbumTracksIndex = ReadonlyMap<string, ReadonlyArray<Track>>;
export type ArtistTracksIndex = ReadonlyMap<string, ReadonlyArray<Track>>;
export type TracksByIdIndex = ReadonlyMap<string, Track>;
export type MemoriesByIdIndex = ReadonlyMap<string, MusicMemory>;

export interface AlbumDetailTrackLookup {
  readonly albumTracks: ReadonlyArray<Track>;
  readonly artistTracks: ReadonlyArray<Track>;
  readonly seed: Track | null;
}

type TrackBucketCache = WeakMap<ReadonlyArray<Track>, Map<string, Track[]>>;
type TrackIdCache = WeakMap<ReadonlyArray<Track>, Map<string, Track | null>>;
type MemoryIdCache = WeakMap<ReadonlyArray<MusicMemory>, Map<string, MusicMemory | null>>;

const albumTracksIndexCache = new WeakMap<ReadonlyArray<Track>, AlbumTracksIndex>();
const artistTracksIndexCache = new WeakMap<ReadonlyArray<Track>, ArtistTracksIndex>();
const tracksByIdIndexCache = new WeakMap<ReadonlyArray<Track>, TracksByIdIndex>();
const memoriesByIdIndexCache = new WeakMap<ReadonlyArray<MusicMemory>, MemoriesByIdIndex>();

const albumTracksByKeyCache: TrackBucketCache = new WeakMap();
const artistTracksByKeyCache: TrackBucketCache = new WeakMap();
const trackByIdCache: TrackIdCache = new WeakMap();
const memoryByIdCache: MemoryIdCache = new WeakMap();

function bucketCacheFor(
  cache: TrackBucketCache,
  tracks: ReadonlyArray<Track>,
): Map<string, Track[]> {
  let buckets = cache.get(tracks);
  if (!buckets) {
    buckets = new Map();
    cache.set(tracks, buckets);
  }
  return buckets;
}

function trackIdCacheFor(tracks: ReadonlyArray<Track>): Map<string, Track | null> {
  let cache = trackByIdCache.get(tracks);
  if (!cache) {
    cache = new Map();
    trackByIdCache.set(tracks, cache);
  }
  return cache;
}

export function getAlbumTracksIndex(tracks: ReadonlyArray<Track>): AlbumTracksIndex {
  const cached = albumTracksIndexCache.get(tracks);
  if (cached) return cached;
  const index = new Map<string, Track[]>();
  for (const track of tracks) {
    const key = albumArtistKey(track.album, track.artist);
    const bucket = index.get(key);
    if (bucket) {
      bucket.push(track);
    } else {
      index.set(key, [track]);
    }
  }
  albumTracksIndexCache.set(tracks, index);
  return index;
}

export function albumTracksFor(
  tracks: ReadonlyArray<Track>,
  album: string,
  artist: string,
): ReadonlyArray<Track> {
  const targetAlbum = normalizedAlbumName(album);
  const targetArtist = normalizedAlbumArtistName(artist);
  const key = `${targetAlbum}\0${targetArtist}`;
  const buckets = bucketCacheFor(albumTracksByKeyCache, tracks);
  const cached = buckets.get(key);
  if (cached !== undefined) return cached;
  const bucket: Track[] = [];
  for (const track of tracks) {
    if (
      normalizedAlbumName(track.album) === targetAlbum &&
      normalizedAlbumArtistName(track.artist) === targetArtist
    ) {
      bucket.push(track);
    }
  }
  const result = bucket.length > 0 ? bucket : EMPTY_TRACK_BUCKET;
  buckets.set(key, result);
  return result;
}

export function albumDetailTracksFor(
  tracks: ReadonlyArray<Track>,
  album: string,
  artist: string,
  seedTrackId: string | null | undefined,
): AlbumDetailTrackLookup {
  const targetAlbum = normalizedAlbumName(album);
  const targetArtist = normalizedAlbumArtistName(artist);
  const albumKey = `${targetAlbum}\0${targetArtist}`;
  const targetArtistKey = artistKey(artist);
  const albumBuckets = bucketCacheFor(albumTracksByKeyCache, tracks);
  const artistBuckets = bucketCacheFor(artistTracksByKeyCache, tracks);
  const cachedAlbum = albumBuckets.get(albumKey);
  const cachedArtist = artistBuckets.get(targetArtistKey);
  const seedId = seedTrackId ?? null;
  const seedCache = seedId === null ? null : trackIdCacheFor(tracks);
  const seedCached = seedId === null || (seedCache !== null && seedCache.has(seedId));
  if (cachedAlbum !== undefined && cachedArtist !== undefined && seedCached) {
    return {
      albumTracks: cachedAlbum,
      artistTracks: cachedArtist,
      seed: seedId === null ? null : (seedCache?.get(seedId) ?? null),
    };
  }

  const albumBucket: Track[] | null = cachedAlbum === undefined ? [] : null;
  const artistBucket: Track[] | null = cachedArtist === undefined ? [] : null;
  const wantSeed = seedId !== null && !seedCached;
  let seed: Track | null = null;
  for (const track of tracks) {
    if (
      albumBucket !== null &&
      normalizedAlbumName(track.album) === targetAlbum &&
      normalizedAlbumArtistName(track.artist) === targetArtist
    ) {
      albumBucket.push(track);
    }
    if (artistBucket !== null && trackMatchesArtistKey(track, targetArtistKey)) {
      artistBucket.push(track);
    }
    if (wantSeed && seed === null && track.id === seedId) {
      seed = track;
    }
  }

  const albumTracks =
    albumBucket === null ? cachedAlbum! : albumBucket.length > 0 ? albumBucket : EMPTY_TRACK_BUCKET;
  if (albumBucket !== null) albumBuckets.set(albumKey, albumTracks);
  const artistTracks =
    artistBucket === null
      ? cachedArtist!
      : artistBucket.length > 0
        ? artistBucket
        : EMPTY_TRACK_BUCKET;
  if (artistBucket !== null) artistBuckets.set(targetArtistKey, artistTracks);
  if (wantSeed && seedCache !== null && seedId !== null) {
    seedCache.set(seedId, seed);
  }
  return {
    albumTracks,
    artistTracks,
    seed: wantSeed ? seed : seedId === null ? null : (seedCache?.get(seedId) ?? null),
  };
}

export function getArtistTracksIndex(tracks: ReadonlyArray<Track>): ArtistTracksIndex {
  const cached = artistTracksIndexCache.get(tracks);
  if (cached) return cached;
  const index = new Map<string, Track[]>();
  for (const track of tracks) {
    const keys = new Set<string>([artistKey(track.artist)]);
    for (const artist of track.artists ?? []) {
      const key = artistKey(artist);
      if (key.length > 0) keys.add(key);
    }
    for (const key of keys) {
      const bucket = index.get(key);
      if (bucket) {
        bucket.push(track);
      } else {
        index.set(key, [track]);
      }
    }
  }
  artistTracksIndexCache.set(tracks, index);
  return index;
}

export function artistTracksFor(
  tracks: ReadonlyArray<Track>,
  artist: string,
): ReadonlyArray<Track> {
  const key = artistKey(artist);
  const buckets = bucketCacheFor(artistTracksByKeyCache, tracks);
  const cached = buckets.get(key);
  if (cached !== undefined) return cached;
  const bucket: Track[] = [];
  for (const track of tracks) {
    if (trackMatchesArtistKey(track, key)) bucket.push(track);
  }
  const result = bucket.length > 0 ? bucket : EMPTY_TRACK_BUCKET;
  buckets.set(key, result);
  return result;
}

export function getTracksByIdIndex(tracks: ReadonlyArray<Track>): TracksByIdIndex {
  const cached = tracksByIdIndexCache.get(tracks);
  if (cached) return cached;
  const index = new Map<string, Track>();
  for (const track of tracks) {
    if (!index.has(track.id)) index.set(track.id, track);
  }
  tracksByIdIndexCache.set(tracks, index);
  return index;
}

export function trackById(
  tracks: ReadonlyArray<Track>,
  trackId: string | null | undefined,
): Track | null {
  if (trackId === null || trackId === undefined) return null;
  const cache = trackIdCacheFor(tracks);
  const cached = cache.get(trackId);
  if (cached !== undefined) return cached;
  let found: Track | null = null;
  for (const track of tracks) {
    if (track.id === trackId) {
      found = track;
      break;
    }
  }
  cache.set(trackId, found);
  return found;
}

export function tracksByIds(
  tracks: ReadonlyArray<Track>,
  trackIds: ReadonlyArray<string>,
): ReadonlyMap<string, Track> {
  const found = new Map<string, Track>();
  const wanted = new Set<string>();
  for (const trackId of trackIds) {
    if (trackId.length > 0 && !found.has(trackId)) wanted.add(trackId);
  }
  if (wanted.size === 0) return found;
  for (const track of tracks) {
    if (!wanted.has(track.id)) continue;
    found.set(track.id, track);
    wanted.delete(track.id);
    if (wanted.size === 0) break;
  }
  return found;
}

export function getMemoriesByIdIndex(memories: ReadonlyArray<MusicMemory>): MemoriesByIdIndex {
  const cached = memoriesByIdIndexCache.get(memories);
  if (cached) return cached;
  const index = new Map<string, MusicMemory>();
  for (const memory of memories) {
    if (!index.has(memory.id)) index.set(memory.id, memory);
  }
  memoriesByIdIndexCache.set(memories, index);
  return index;
}

export function memoryById(
  memories: ReadonlyArray<MusicMemory>,
  memoryId: string,
): MusicMemory | null {
  let cache = memoryByIdCache.get(memories);
  if (!cache) {
    cache = new Map();
    memoryByIdCache.set(memories, cache);
  }
  const cached = cache.get(memoryId);
  if (cached !== undefined) return cached;
  let found: MusicMemory | null = null;
  for (const memory of memories) {
    if (memory.id === memoryId) {
      found = memory;
      break;
    }
  }
  cache.set(memoryId, found);
  return found;
}
