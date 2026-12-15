import { describe, expect, it } from "../testing/effectTest.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DrainableWorker from "./DrainableWorker.ts";

class SimulatedItemError extends Schema.TaggedError<SimulatedItemError>()("SimulatedItemError", {
  item: Schema.String,
}) {
  override get message(): string {
    return `Simulated failure for ${this.item}.`;
  }
}

describe("@grace/server/util/DrainableWorker", () => {
  it.effect("waits for in-flight work and continues after item failures", () =>
    Effect.gen(function* () {
      const processed = yield* Ref.make<ReadonlyArray<string>>([]);
      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();

      const worker = yield* DrainableWorker.makeDrainableWorker((item: string) =>
        Effect.gen(function* () {
          if (item === "first") {
            yield* Deferred.succeed(firstStarted, undefined);
            yield* Deferred.await(releaseFirst);
          }
          if (item === "broken") {
            return yield* new SimulatedItemError({ item });
          }
          yield* Ref.update(processed, (items) => [...items, item]);
        }),
      );

      expect(yield* worker.enqueue("first")).toBe(true);
      expect(yield* worker.enqueue("broken")).toBe(true);
      expect(yield* worker.enqueue("third")).toBe(true);

      yield* Deferred.await(firstStarted);

      const drainFiber = yield* Effect.forkChild(worker.drain);
      expect(yield* Ref.get(processed)).toEqual([]);

      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(drainFiber);

      expect(yield* Ref.get(processed)).toEqual(["first", "third"]);
    }),
  );
});
