import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import * as LibraryStore from "./LibraryStore.ts";

export interface StreamTicketCleanupSchedule {
  readonly initialDelay?: Duration.Duration | undefined;
  readonly interval?: Duration.Duration | undefined;
}

// Stream ticket resolution no longer prunes expired rows on the read path; sweep them
// periodically (and on ticket issuance) so stream_tickets stays bounded.
export const makeStreamTicketCleanupLoop = Effect.fn(
  "StreamTicketMaintenance.makeStreamTicketCleanupLoop",
)(function* (schedule: StreamTicketCleanupSchedule = {}) {
  const store = yield* LibraryStore.LibraryStore;
  const sweep = Effect.fn("StreamTicketMaintenance.cleanupExpiredStreamTickets")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* store.deleteExpiredStreamTickets(nowMs);
  });
  yield* Effect.sleep(schedule.initialDelay ?? Duration.minutes(1));
  yield* sweep().pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("Background expired stream ticket cleanup failed").pipe(
          Effect.annotateLogs({ cause: String(cause) }),
        ),
    ),
    Effect.repeat(Schedule.spaced(schedule.interval ?? Duration.minutes(5))),
  );
});
