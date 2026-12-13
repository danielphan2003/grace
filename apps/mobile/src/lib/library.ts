import type { Track, TrackId } from "@grace/contracts";

export interface AlbumSummary {
  readonly key: string;
  readonly album: string;
  readonly artist: string;
  readonly coverHash?: string | undefined;
  readonly trackCount: number;
  readonly tracks: ReadonlyArray<Track>;
}

export interface ArtistSummary {
  readonly artist: string;
  readonly coverHash?: string | undefined;
  readonly trackCount: number;
  readonly albumCount: number;
  readonly tracks: ReadonlyArray<Track>;
}

export const buildAlbumKey = (album: string, artist: string): string => `${album}::${artist}`;

export const buildLibraryIndex = (
  tracks: ReadonlyArray<Track>,
  favoriteIds: ReadonlySet<TrackId>,
  pinnedTrackIds: ReadonlySet<TrackId>,
) => {
  const albumMap = new Map<
    string,
    {
      readonly key: string;
      readonly album: string;
      readonly artist: string;
      readonly coverHash?: string | undefined;
      readonly tracks: Array<Track>;
    }
  >();
  const artistMap = new Map<
    string,
    {
      readonly artist: string;
      readonly coverHash?: string | undefined;
      readonly albumKeys: Set<string>;
      readonly tracks: Array<Track>;
    }
  >();
  const favoriteTracks: Array<Track> = [];
  const offlineTracks: Array<Track> = [];

  for (const track of tracks) {
    if (favoriteIds.has(track.id)) {
      favoriteTracks.push(track);
    }
    if (pinnedTrackIds.has(track.id)) {
      offlineTracks.push(track);
    }

    const albumKey = buildAlbumKey(track.album, track.artist);
    const existingAlbum = albumMap.get(albumKey);
    if (existingAlbum === undefined) {
      albumMap.set(albumKey, {
        key: albumKey,
        album: track.album,
        artist: track.artist,
        coverHash: track.coverHash,
        tracks: [track],
      });
    } else {
      existingAlbum.tracks.push(track);
    }

    const existingArtist = artistMap.get(track.artist);
    if (existingArtist === undefined) {
      artistMap.set(track.artist, {
        artist: track.artist,
        coverHash: track.coverHash,
        albumKeys: new Set([albumKey]),
        tracks: [track],
      });
    } else {
      existingArtist.albumKeys.add(albumKey);
      existingArtist.tracks.push(track);
    }
  }

  const albums: Array<AlbumSummary> = Array.from(albumMap.values(), (entry) => ({
    key: entry.key,
    album: entry.album,
    artist: entry.artist,
    coverHash: entry.coverHash,
    trackCount: entry.tracks.length,
    tracks: entry.tracks,
  }));

  const artists: Array<ArtistSummary> = Array.from(artistMap.values(), (entry) => ({
    artist: entry.artist,
    coverHash: entry.coverHash,
    trackCount: entry.tracks.length,
    albumCount: entry.albumKeys.size,
    tracks: entry.tracks,
  }));

  return {
    albums,
    artists,
    albumMap: new Map(albums.map((album) => [album.key, album])),
    artistMap: new Map(artists.map((artist) => [artist.artist, artist])),
    favoriteTracks,
    offlineTracks,
  };
};

export const formatPlaybackRate = (rate: number): string => {
  const rounded = Math.round(rate * 100) / 100;
  return Number.isInteger(rounded) ? `${rounded}.0x` : `${rounded}x`;
};

export const formatTemporaryAudio = (bytes: number) =>
  (Math.max(0, bytes) / (1024 * 1024)).toFixed(1) + " MiB";
