import type { MusicMemory, Track } from "@grace/contracts";

const EMPTY_TRACKS: ReadonlyArray<Track> = [];
const DEFAULT_ALBUM_NAME = "Singles";
const DEFAULT_ARTIST_NAME = "Unknown artist";

function albumArtistKey(album: string, artist: string): string {
  const albumKey = (album.trim() || DEFAULT_ALBUM_NAME).toLowerCase();
  const artistKey = (artist.trim() || DEFAULT_ARTIST_NAME).toLowerCase();
  return `${albumKey}\0${artistKey}`;
}

function artistKey(artist: string): string {
  return artist.trim().toLowerCase();
}

export type AlbumTracksIndex = ReadonlyMap<string, ReadonlyArray<Track>>;
export type ArtistTracksIndex = ReadonlyMap<string, ReadonlyArray<Track>>;
export type TracksByIdIndex = ReadonlyMap<string, Track>;
export type MemoriesByIdIndex = ReadonlyMap<string, MusicMemory>;

const albumTracksIndexCache = new WeakMap<ReadonlyArray<Track>, AlbumTracksIndex>();
const artistTracksIndexCache = new WeakMap<ReadonlyArray<Track>, ArtistTracksIndex>();
const tracksByIdIndexCache = new WeakMap<ReadonlyArray<Track>, TracksByIdIndex>();
const memoriesByIdIndexCache = new WeakMap<ReadonlyArray<MusicMemory>, MemoriesByIdIndex>();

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
  return getAlbumTracksIndex(tracks).get(albumArtistKey(album, artist)) ?? EMPTY_TRACKS;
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
      if (key.length === 0) continue;
      const bucket = index.get(key);
      if (bucket) {
        if (!bucket.includes(track)) bucket.push(track);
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
  return getArtistTracksIndex(tracks).get(artistKey(artist)) ?? EMPTY_TRACKS;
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
  return getTracksByIdIndex(tracks).get(trackId) ?? null;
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
  return getMemoriesByIdIndex(memories).get(memoryId) ?? null;
}
