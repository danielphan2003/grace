// @effect-diagnostics nodeBuiltinImport:off -- Random memory identifiers use the server crypto implementation.
import * as NodeCrypto from "node:crypto";
import {
  IdentifySongResponse,
  type IdentifySongInput,
  MemoryId,
  MusicMemory,
  type UserId,
} from "@grace/contracts";
import {
  RecognitionRateLimitedError,
  supportsAudio,
  type RecognitionService,
} from "@grace/providers";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { LibraryStore } from "./LibraryStore.ts";

class RecognitionError extends Schema.TaggedError<RecognitionError>()("RecognitionError", {
  status: Schema.Int,
  retryAfterSec: Schema.optional(Schema.Int),
}) {
  override get message() {
    return this.status === 429 ? "Recognition rate limited" : "Song recognition failed";
  }
}

export const identify = Effect.fn("Recognition.identify")(function* (
  service: RecognitionService | undefined,
  store: LibraryStore["Service"],
  userId: UserId,
  input: IdentifySongInput,
) {
  const mime = input.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!supportsAudio(mime)) return yield* new RecognitionError({ status: 415 });
  const audio = Buffer.from(input.audioBase64, "base64");
  if (audio.length > 5 * 1024 * 1024) return yield* new RecognitionError({ status: 413 });
  if (!audio.length || audio.toString("base64") !== input.audioBase64)
    return yield* new RecognitionError({ status: 400 });
  if (!service?.available) return yield* new RecognitionError({ status: 503 });
  const heardAtMs = yield* Clock.currentTimeMillis;
  const song = yield* Effect.tryPromise({
    try: () => service.identify(audio, mime),
    catch: (error) =>
      error instanceof RecognitionRateLimitedError
        ? new RecognitionError({ status: 429, retryAfterSec: error.retryAfterSec })
        : new RecognitionError({ status: 503 }),
  });
  if (!song) return IdentifySongResponse.make({ song: null });
  const track = Option.getOrUndefined(yield* store.matchSong(song.artist, song.title));
  let memory: MusicMemory | undefined;
  if (input.saveMemory) {
    const existing = yield* store
      .listMemories(userId)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<MusicMemory>));
    const duplicate = existing.find(
      (item) =>
        item.source === "listen" &&
        item.recognizedTitle.toLowerCase() === song.title.toLowerCase() &&
        item.recognizedArtist.toLowerCase() === song.artist.toLowerCase() &&
        Math.abs(heardAtMs - item.heardAtMs) <= 5 * 60_000,
    );
    if (duplicate) {
      memory = duplicate;
    } else {
      memory = MusicMemory.make({
        id: MemoryId.make("mem_" + NodeCrypto.randomUUID()),
        userId,
        recognizedTitle: song.title,
        recognizedArtist: song.artist,
        heardAtMs,
        source: "listen",
        ...(track && { trackId: track.id }),
      });
      yield* store.recordMemory(memory);
    }
  }
  return IdentifySongResponse.make({ song, ...(track && { track }), ...(memory && { memory }) });
});
