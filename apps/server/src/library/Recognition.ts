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

const RecognitionFailureReason = Schema.Literals([
  "unsupported_media_type",
  "clip_too_large",
  "invalid_audio",
  "unavailable",
  "rate_limited",
]);

class RecognitionError extends Schema.TaggedError<RecognitionError>()("RecognitionError", {
  reason: RecognitionFailureReason,
  retryAfterSec: Schema.optional(Schema.Int),
}) {
  override get message() {
    return this.reason === "rate_limited" ? "Recognition rate limited" : "Song recognition failed";
  }
}

export const identify = Effect.fn("Recognition.identify")(function* (
  service: RecognitionService | undefined,
  store: LibraryStore["Service"],
  userId: UserId,
  input: IdentifySongInput,
) {
  const mime = input.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!supportsAudio(mime)) {
    return yield* new RecognitionError({ reason: "unsupported_media_type" });
  }
  const audio = Buffer.from(input.audioBase64, "base64");
  if (audio.length > 5 * 1024 * 1024) {
    return yield* new RecognitionError({ reason: "clip_too_large" });
  }
  if (!audio.length || audio.toString("base64") !== input.audioBase64) {
    return yield* new RecognitionError({ reason: "invalid_audio" });
  }
  if (!service?.available) {
    return yield* new RecognitionError({ reason: "unavailable" });
  }
  const heardAtMs = yield* Clock.currentTimeMillis;
  const song = yield* Effect.tryPromise({
    try: () => service.identify(audio, mime),
    catch: (error) =>
      error instanceof RecognitionRateLimitedError
        ? new RecognitionError({ reason: "rate_limited", retryAfterSec: error.retryAfterSec })
        : new RecognitionError({ reason: "unavailable" }),
  });
  if (!song) return IdentifySongResponse.make({ song: null });
  const track = Option.getOrUndefined(yield* store.matchSong(song.artist, song.title));
  let memory: MusicMemory | undefined;
  if (input.saveMemory) {
    const duplicateWindowMs = 5 * 60_000;
    const duplicate = Option.getOrUndefined(
      yield* store.findRecentListenMemory(
        userId,
        song.title,
        song.artist,
        heardAtMs - duplicateWindowMs,
        heardAtMs + duplicateWindowMs,
      ),
    );
    if (duplicate !== undefined) {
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
