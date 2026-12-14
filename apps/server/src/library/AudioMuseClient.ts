// @effect-diagnostics globalFetchInEffect:off -- calls local airgapped AudioMuse-AI socket bridge over loopback HTTP.
import { type SimilarTracksSource, type Track, TrackId } from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "./LibraryStore.ts";

const AudioMuseSimilarItem = Schema.Struct({
  item_id: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
});

const decodeAudioMuseSimilarList = Schema.decodeUnknownEffect(Schema.Array(AudioMuseSimilarItem));

export interface SimilarTracksResult {
  readonly source: SimilarTracksSource;
  readonly tracks: ReadonlyArray<Track>;
}

export class AudioMuseClient extends Context.Service<
  AudioMuseClient,
  {
    readonly similarTracks: (
      seed: Track,
      limit?: number,
    ) => Effect.Effect<SimilarTracksResult, LibraryStore.LibraryStoreError>;
    readonly triggerAnalysis: () => Effect.Effect<boolean>;
  }
>()("@grace/server/library/AudioMuseClient") {}

const AUDIOMUSE_TIMEOUT_MS = 6_000;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;

  const baseUrlOption = config.audioMuseUrl.pipe(
    Option.map((raw) => raw.trim().replace(/\/+$/u, "")),
    Option.filter((raw) => raw.length > 0),
  );

  const authHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (Option.isSome(config.audioMuseApiToken) && config.audioMuseApiToken.value.length > 0) {
      headers.authorization = `Bearer ${config.audioMuseApiToken.value}`;
    }
    return headers;
  };

  const queryAudioMuse = Effect.fn("AudioMuseClient.queryAudioMuse")(function* (
    baseUrl: string,
    params: URLSearchParams,
  ) {
    return yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch(`${baseUrl}/api/similar_tracks?${params.toString()}`, {
          method: "GET",
          headers: authHeaders(),
          signal: AbortSignal.timeout(AUDIOMUSE_TIMEOUT_MS),
          redirect: "error",
        });
        if (response.status === 404) {
          await response.body?.cancel();
          return { notFound: true as const, items: [] as ReadonlyArray<unknown> };
        }
        if (!response.ok) {
          await response.body?.cancel();
          return { notFound: false as const, items: [] as ReadonlyArray<unknown> };
        }
        const payload = (await response.json()) as unknown;
        return {
          notFound: false as const,
          items: Array.isArray(payload) ? payload : [],
        };
      },
      catch: () => "audiomuse_unreachable" as const,
    }).pipe(
      Effect.orElseSucceed(() => ({
        notFound: false as const,
        items: [] as ReadonlyArray<unknown>,
      })),
    );
  });

  const fallbackSimilar = Effect.fn("AudioMuseClient.fallbackSimilar")(function* (
    seed: Track,
    clampedLimit: number,
  ) {
    const seen = new Set<string>([seed.id]);
    const out: Array<Track> = [];
    const byArtist = yield* store.searchTracks(seed.artist, clampedLimit + 10);
    for (const candidate of byArtist) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      out.push(candidate);
      if (out.length >= clampedLimit) break;
    }
    if (out.length < clampedLimit) {
      const librarySlice = yield* store.searchTracks("", clampedLimit + out.length + 10);
      for (const candidate of librarySlice) {
        if (seen.has(candidate.id)) continue;
        seen.add(candidate.id);
        out.push(candidate);
        if (out.length >= clampedLimit) break;
      }
    }
    return { source: "fallback" as const, tracks: out };
  });

  const similarTracks = Effect.fn("AudioMuseClient.similarTracks")(function* (
    seed: Track,
    limit = 25,
  ) {
    const clampedLimit = Math.max(1, Math.min(limit, 50));
    if (Option.isNone(baseUrlOption)) {
      return yield* fallbackSimilar(seed, clampedLimit);
    }

    const baseUrl = baseUrlOption.value;
    const byIdParams = new URLSearchParams({
      item_id: seed.id,
      n: String(clampedLimit + 5),
    });
    let queried = yield* queryAudioMuse(baseUrl, byIdParams);
    if (queried.notFound) {
      // Existing embeddings from before the Aurral cutover may still carry legacy IDs;
      // fall back to title + artist lookup so sonic radio works immediately.
      const byMetaParams = new URLSearchParams({
        title: seed.title,
        artist: seed.artist,
        n: String(clampedLimit + 5),
      });
      queried = yield* queryAudioMuse(baseUrl, byMetaParams);
    }

    const decodedItems = yield* decodeAudioMuseSimilarList(queried.items).pipe(
      Effect.orElseSucceed(() => []),
    );
    if (decodedItems.length === 0) {
      return yield* fallbackSimilar(seed, clampedLimit);
    }

    const candidateIds = decodedItems
      .map((item) => item.item_id?.trim())
      .filter((id): id is string => id !== undefined && id.length > 0)
      .map((id) => TrackId.make(id));
    const directTracks = yield* store.getTracksByIds(candidateIds);
    const directById = new Map<string, Track>(directTracks.map((track) => [track.id, track]));

    const resolved: Array<Track> = [];
    const seen = new Set<string>([seed.id]);
    for (const item of decodedItems) {
      let matched = item.item_id !== undefined ? directById.get(item.item_id.trim()) : undefined;
      if (
        matched === undefined &&
        item.title !== undefined &&
        item.title.trim().length > 0 &&
        item.author !== undefined &&
        item.author.trim().length > 0
      ) {
        const byMeta = yield* store.findTrackByTitleArtist(item.title.trim(), item.author.trim());
        if (Option.isSome(byMeta)) {
          matched = byMeta.value;
        }
      }
      if (matched === undefined || seen.has(matched.id)) continue;
      seen.add(matched.id);
      resolved.push(matched);
      if (resolved.length >= clampedLimit) break;
    }

    if (resolved.length === 0) {
      return yield* fallbackSimilar(seed, clampedLimit);
    }
    return { source: "audiomuse" as const, tracks: resolved };
  });

  const triggerAnalysis = Effect.fn("AudioMuseClient.triggerAnalysis")(function* () {
    if (Option.isNone(baseUrlOption)) return false;
    const baseUrl = baseUrlOption.value;
    return yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch(`${baseUrl}/api/analysis/start`, {
          method: "POST",
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
          },
          body: "{}",
          signal: AbortSignal.timeout(AUDIOMUSE_TIMEOUT_MS),
          redirect: "error",
        });
        await response.body?.cancel();
        return response.ok || response.status === 409 || response.status === 423;
      },
      catch: () => "audiomuse_unreachable" as const,
    }).pipe(Effect.orElseSucceed(() => false));
  });

  return AudioMuseClient.of({
    similarTracks,
    triggerAnalysis,
  });
});

export const layer = Layer.effect(AudioMuseClient, make);
