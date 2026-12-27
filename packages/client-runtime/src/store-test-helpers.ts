import type { Track, TrackId } from "@grace/contracts";
import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceAudioTrackRef,
  GraceHttpResponse,
} from "./host.ts";

export const jsonResponse = (
  body: unknown,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): GraceHttpResponse => ({
  ok: status >= 200 && status < 300,
  status,
  headers,
  json: async () => body,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});

export const flushMicrotasks = async (rounds = 20): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

export const makeAudioSnapshot = (
  overrides: Partial<GraceAudioSnapshot> = {},
): GraceAudioSnapshot => ({
  isPlaying: false,
  isBuffering: false,
  positionMs: 0,
  durationMs: 0,
  currentIndex: -1,
  activeTrackId: null,
  error: null,
  ...overrides,
});

export const makeStatsPayload = (
  overrides: Partial<{
    readonly trackCount: number;
    readonly albumCount: number;
    readonly artistCount: number;
    readonly memoryCount: number;
    readonly syncCursor: number;
    readonly totalDurationMs: number;
    readonly totalBytes: number;
  }> = {},
) => ({
  trackCount: 1,
  albumCount: 1,
  artistCount: 1,
  memoryCount: 0,
  syncCursor: 1,
  ...overrides,
});

export const makeStatsResponse = (
  overrides: Parameters<typeof makeStatsPayload>[0] = {},
): GraceHttpResponse => jsonResponse(makeStatsPayload(overrides));

export const makeSyncPayload = (
  upsertedTracks: ReadonlyArray<Track>,
  overrides: Partial<{
    readonly fromCursor: number;
    readonly cursor: number;
    readonly hasMore: boolean;
    readonly removedTrackIds: ReadonlyArray<TrackId>;
  }> = {},
) => ({
  fromCursor: 0,
  cursor: 1,
  hasMore: false,
  upsertedTracks,
  removedTrackIds: [],
  ...overrides,
});

export const makeSyncResponse = (
  upsertedTracks: ReadonlyArray<Track>,
  overrides: Parameters<typeof makeSyncPayload>[1] = {},
): GraceHttpResponse => jsonResponse(makeSyncPayload(upsertedTracks, overrides));

export const makeCapabilitiesPayload = (
  environmentId: string,
  name: string,
  features: Partial<{
    readonly streaming: boolean;
    readonly transcode: boolean;
    readonly liveSync: boolean;
    readonly acquisition: boolean;
    readonly sonicRadio: boolean;
    readonly scan: boolean;
    readonly openSubsonic: boolean;
  }> = {},
  extra: Record<string, unknown> = {},
) => ({
  environmentId,
  name,
  kind: "remote",
  version: "1.0.0",
  features: {
    streaming: true,
    transcode: true,
    liveSync: true,
    acquisition: false,
    sonicRadio: false,
    scan: true,
    openSubsonic: false,
    ...features,
  },
  ...extra,
});

export const makeCapabilitiesResponse = (
  environmentId: string,
  name: string,
  features: Parameters<typeof makeCapabilitiesPayload>[2] = {},
): GraceHttpResponse => jsonResponse(makeCapabilitiesPayload(environmentId, name, features));

export const makeFakeAudio = () => {
  let snapshot: GraceAudioSnapshot = makeAudioSnapshot();
  let queue: ReadonlyArray<GraceAudioTrackRef> = [];
  const seeks: number[] = [];
  const listeners = new Set<(s: GraceAudioSnapshot) => void>();
  const remoteListeners = new Set<
    (cmd: "next" | "previous" | "toggleFavorite" | "volumeNext" | "volumePrevious") => void
  >();
  const emit = () => {
    for (const l of listeners) l(snapshot);
  };
  const emitRemoteCommand = (
    cmd: "next" | "previous" | "toggleFavorite" | "volumeNext" | "volumePrevious",
  ) => {
    for (const l of remoteListeners) l(cmd);
  };
  const emitSnapshot = (next: GraceAudioSnapshot) => {
    snapshot = next;
    emit();
  };
  const host: GraceAudioHost = {
    setQueue: (tracks, startIndex, startPositionMs, autoPlay) => {
      queue = tracks;
      const active = tracks[startIndex];
      snapshot = makeAudioSnapshot({
        isPlaying: autoPlay,
        positionMs: startPositionMs,
        durationMs: active?.durationMs ?? 0,
        currentIndex: startIndex,
        activeTrackId: active?.id ?? null,
      });
      emit();
    },
    play: () => {
      snapshot = { ...snapshot, isPlaying: true };
      emit();
    },
    pause: () => {
      snapshot = { ...snapshot, isPlaying: false };
      emit();
    },
    seek: (positionMs) => {
      seeks.push(positionMs);
      snapshot = { ...snapshot, positionMs };
      emit();
    },
    next: () => {
      const nextIdx = Math.min(queue.length - 1, snapshot.currentIndex + 1);
      const active = queue[nextIdx];
      snapshot = {
        ...snapshot,
        currentIndex: nextIdx,
        activeTrackId: active?.id ?? null,
        durationMs: active?.durationMs ?? 0,
        positionMs: 0,
      };
      emit();
    },
    previous: () => {
      const prevIdx = Math.max(0, snapshot.currentIndex - 1);
      const active = queue[prevIdx];
      snapshot = {
        ...snapshot,
        currentIndex: prevIdx,
        activeTrackId: active?.id ?? null,
        durationMs: active?.durationMs ?? 0,
        positionMs: 0,
      };
      emit();
    },
    setReplayGainMode: () => {},
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeRemoteCommand: (listener) => {
      remoteListeners.add(listener);
      return () => {
        remoteListeners.delete(listener);
      };
    },
  };
  return { host, getQueue: () => queue, seeks, emitSnapshot, emitRemoteCommand };
};

export const sampleTrack: Track = {
  id: "trk_1" as TrackId,
  title: "Go Easy",
  artist: "Dua Lipa",
  album: "Radical Optimism",
  durationMs: 210_000,
  codec: "flac",
  sizeBytes: 30_000_000,
  replayGainTrackDb: -6.5,
  replayGainAlbumDb: -4.2,
  hasLyrics: true,
  updatedAtMs: 1_700_000_000_000,
};
