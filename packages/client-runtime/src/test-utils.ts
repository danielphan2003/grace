import { TrackId, type Track } from "@grace/contracts";
import type { GraceStorageHost } from "./host.ts";

export const FIXED_TS_MS = 1_796_880_000_000;

export const makeTrack = (id: string, overrides?: Partial<Track>): Track => ({
  id: TrackId.make(id),
  title: overrides?.title ?? `Song ${id}`,
  artist: overrides?.artist ?? "Artist",
  album: overrides?.album ?? "Album",
  durationMs: overrides?.durationMs ?? 200_000,
  codec: overrides?.codec ?? "flac",
  sizeBytes: overrides?.sizeBytes ?? 25_000_000,
  hasLyrics: overrides?.hasLyrics ?? true,
  updatedAtMs: overrides?.updatedAtMs ?? FIXED_TS_MS,
  ...(overrides?.coverHash ? { coverHash: overrides.coverHash } : {}),
});

export const makeStorage = (
  initial?: Record<string, string>,
): GraceStorageHost & { readonly data: Map<string, string> } => {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    listKeys: () => [...data.keys()],
    data,
  };
};
