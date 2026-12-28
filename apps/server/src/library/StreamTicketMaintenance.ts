import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import * as LibraryStore from "./LibraryStore.ts";

const DEFAULT_INITIAL_DELAY = Duration.seconds(10);
const DEFAULT_INTERVAL = Duration.seconds(60);

export interface StreamTicketCleanupSchedule {
  readonly initialDelay?: Duration.Duration | undefined;
  readonly interval?: Duration.Duration | undefined;
  readonly batchSize?: number | undefined;
}

// Stream ticket resolution no longer prunes expired rows on the read path; sweep them
// periodically (and on ticket issuance) so stream_tickets stays bounded.
export const makeStreamTicketCleanupLoop = Effect.fn(
  "StreamTicketMaintenance.makeStreamTicketCleanupLoop",
)(function* (schedule: StreamTicketCleanupSchedule = {}) {
  const interval = schedule.interval ?? DEFAULT_INTERVAL;
  if (Duration.toMillis(interval) <= 0) {
    return;
  }
  const initialDelay =
    schedule.initialDelay ??
    (Duration.toMillis(interval) < Duration.toMillis(DEFAULT_INITIAL_DELAY)
      ? interval
      : DEFAULT_INITIAL_DELAY);
  const store = yield* LibraryStore.LibraryStore;
  const sweep = Effect.fn("StreamTicketMaintenance.cleanupExpiredStreamTickets")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* store.deleteExpiredStreamTickets(nowMs, schedule.batchSize);
  });
  yield* Effect.sleep(initialDelay);
  yield* sweep().pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) =>
        Effect.logWarning("Background expired stream ticket cleanup failed").pipe(
          Effect.annotateLogs({ cause: String(cause) }),
        ),
    ),
    Effect.repeat(Schedule.spaced(interval)),
  );
});
