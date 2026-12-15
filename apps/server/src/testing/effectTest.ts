import { describe, expect, test } from "bun:test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

const TestEnv = Layer.mergeAll(TestConsole.layer, TestClock.layer());

type TestServices = Layer.Success<typeof TestEnv>;
type EffectTestFn<A, E, R> = () => Effect.Effect<A, E, R>;

const runEffectTest = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(restore(effect));
        if (Exit.isFailure(exit)) {
          const errors = Cause.prettyErrors(exit.cause);
          for (const error of errors) {
            yield* Effect.logError(error);
          }
        }
        return yield* exit;
      }),
    ),
  );

const registerEffectTest = <A, E>(
  register: typeof test,
  name: string,
  fn: EffectTestFn<A, E, TestServices | Scope.Scope>,
  timeout?: number,
) =>
  register(name, () => runEffectTest(Effect.scoped(fn()).pipe(Effect.provide(TestEnv))), timeout);

const registerLiveTest = <A, E>(
  register: typeof test,
  name: string,
  fn: EffectTestFn<A, E, Scope.Scope>,
  timeout?: number,
) => register(name, () => runEffectTest(Effect.scoped(fn())), timeout);

interface EffectRunner<R> {
  <A, E>(name: string, fn: EffectTestFn<A, E, R>, timeout?: number): void;
  readonly only: <A, E>(name: string, fn: EffectTestFn<A, E, R>, timeout?: number) => void;
  readonly skip: <A, E>(name: string, fn: EffectTestFn<A, E, R>, timeout?: number) => void;
}

const effectRunner: EffectRunner<TestServices | Scope.Scope> = Object.assign(
  <A, E>(name: string, fn: EffectTestFn<A, E, TestServices | Scope.Scope>, timeout?: number) =>
    registerEffectTest(test, name, fn, timeout),
  {
    only: <A, E>(
      name: string,
      fn: EffectTestFn<A, E, TestServices | Scope.Scope>,
      timeout?: number,
    ) => registerEffectTest(test.only as typeof test, name, fn, timeout),
    skip: <A, E>(
      name: string,
      fn: EffectTestFn<A, E, TestServices | Scope.Scope>,
      timeout?: number,
    ) => registerEffectTest(test.skip as typeof test, name, fn, timeout),
  },
);

const liveRunner: EffectRunner<Scope.Scope> = Object.assign(
  <A, E>(name: string, fn: EffectTestFn<A, E, Scope.Scope>, timeout?: number) =>
    registerLiveTest(test, name, fn, timeout),
  {
    only: <A, E>(name: string, fn: EffectTestFn<A, E, Scope.Scope>, timeout?: number) =>
      registerLiveTest(test.only as typeof test, name, fn, timeout),
    skip: <A, E>(name: string, fn: EffectTestFn<A, E, Scope.Scope>, timeout?: number) =>
      registerLiveTest(test.skip as typeof test, name, fn, timeout),
  },
);

export const it = Object.assign(test, {
  effect: effectRunner,
  live: liveRunner,
});

export { describe, expect };
