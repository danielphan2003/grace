import * as BunServices from "@effect/platform-bun/BunServices";
import { UserIdentity } from "@grace/contracts";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as LibraryStore from "../library/LibraryStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { makeTestConfigLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as AuthService from "./AuthService.ts";

const makeSpyAuthLayer = (counters: { findUserByTokenHash: number }) => {
  const baseStoreLayer = LibraryStore.layer.pipe(
    Layer.provideMerge(
      Sqlite.makeLayer(
        { open: (options) => SqliteClient.make(options) },
        { filename: ":memory:", backgroundMaintenance: false },
      ),
    ),
    Layer.provideMerge(Reactivity.layer),
  );

  const spyStoreLayer = Layer.effect(
    LibraryStore.LibraryStore,
    Effect.gen(function* () {
      const inner = yield* LibraryStore.LibraryStore;
      return LibraryStore.LibraryStore.of({
        ...inner,
        findUserByTokenHash: (tokenHash) => {
          counters.findUserByTokenHash += 1;
          return inner.findUserByTokenHash(tokenHash);
        },
      });
    }),
  ).pipe(Layer.provideMerge(baseStoreLayer));

  const configLayer = makeTestConfigLayer({ devUser: Option.none() });

  return AuthService.layer.pipe(
    Layer.provideMerge(spyStoreLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(BunServices.layer),
  );
};

const bearerRequest = (token: string) =>
  HttpServerRequest.fromWeb(
    new Request("http://grace.local/api/me", {
      headers: { authorization: `Bearer ${token}` },
    }),
  );

const expectUnauthorized = (
  effect: Effect.Effect<unknown, AuthService.UnauthorizedError | LibraryStore.LibraryStoreError>,
) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
      expect((err as { readonly _tag?: string } | undefined)?._tag).toBe("UnauthorizedError");
    }
  });

describe("@grace/server/auth/AuthService", () => {
  it.effect(
    "caches positive bearer lookups and invalidates on token or user mutation and TTL expiry",
    () =>
      Effect.gen(function* () {
        const counters = { findUserByTokenHash: 0 };
        yield* Effect.gen(function* () {
          const auth = yield* AuthService.AuthService;
          const store = yield* LibraryStore.LibraryStore;
          const userRecord = yield* store.upsertUser({
            username: "token-cache",
            displayName: "Token Cache",
            role: "member",
          });
          const user = UserIdentity.make({
            id: userRecord.id,
            username: userRecord.username,
            displayName: userRecord.displayName,
            role: userRecord.role,
          });

          const token1 = yield* auth.createApiToken(user, "one");
          const req1 = bearerRequest(token1.token);
          const first = yield* auth.authenticateRequest(req1);
          expect(first.username).toBe("token-cache");
          expect(counters.findUserByTokenHash).toBe(1);

          // Warm cache hit does not touch the store.
          const second = yield* auth.authenticateRequest(req1);
          expect(second).toBe(first);
          expect(counters.findUserByTokenHash).toBe(1);

          // Negative lookups are never cached.
          const badReq = bearerRequest("grc_missing");
          yield* expectUnauthorized(auth.authenticateRequest(badReq));
          yield* expectUnauthorized(auth.authenticateRequest(badReq));
          expect(counters.findUserByTokenHash).toBe(3);

          // Newly created tokens work immediately and token mutation clears the cache.
          const token2 = yield* auth.createApiToken(user, "two");
          const req2 = bearerRequest(token2.token);
          const fromNewToken = yield* auth.authenticateRequest(req2);
          expect(fromNewToken.username).toBe("token-cache");
          expect(counters.findUserByTokenHash).toBe(4);
          yield* auth.authenticateRequest(req1);
          expect(counters.findUserByTokenHash).toBe(5);

          // Revoking after a cache hit returns 401 immediately and is not negatively cached.
          const beforeRevokeHit = counters.findUserByTokenHash;
          yield* auth.authenticateRequest(req2);
          expect(counters.findUserByTokenHash).toBe(beforeRevokeHit);
          expect(yield* auth.revokePresentingToken(token2.token)).toBe(true);
          yield* expectUnauthorized(auth.authenticateRequest(req2));
          expect(counters.findUserByTokenHash).toBe(beforeRevokeHit + 1);
          yield* expectUnauthorized(auth.authenticateRequest(req2));
          expect(counters.findUserByTokenHash).toBe(beforeRevokeHit + 2);

          // User mutation invalidates cached identity fields.
          yield* auth.authenticateRequest(req1);
          const beforeUserMutation = counters.findUserByTokenHash;
          yield* store.upsertUser({
            username: "token-cache",
            displayName: "Renamed",
            role: "admin",
          });
          const mutated = yield* auth.authenticateRequest(req1);
          expect(mutated.displayName).toBe("Renamed");
          expect(mutated.role).toBe("admin");
          expect(counters.findUserByTokenHash).toBe(beforeUserMutation + 1);

          // TTL expiry forces a fresh lookup, then the refreshed entry is cached again.
          yield* TestClock.adjust("31 seconds");
          yield* auth.authenticateRequest(req1);
          expect(counters.findUserByTokenHash).toBe(beforeUserMutation + 2);
          yield* auth.authenticateRequest(req1);
          expect(counters.findUserByTokenHash).toBe(beforeUserMutation + 2);
        }).pipe(Effect.provide(makeSpyAuthLayer(counters)));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("bounds the positive token cache with LRU eviction", () =>
    Effect.gen(function* () {
      const counters = { findUserByTokenHash: 0 };
      yield* Effect.gen(function* () {
        const auth = yield* AuthService.AuthService;
        const store = yield* LibraryStore.LibraryStore;
        const userRecord = yield* store.upsertUser({
          username: "token-eviction",
          displayName: "Token Eviction",
          role: "member",
        });
        const user = UserIdentity.make({
          id: userRecord.id,
          username: userRecord.username,
          displayName: userRecord.displayName,
          role: userRecord.role,
        });

        const tokens: Array<string> = [];
        for (let i = 0; i < 257; i += 1) {
          const created = yield* auth.createApiToken(user, `token-${i}`);
          tokens.push(created.token);
        }

        for (const token of tokens) {
          yield* auth.authenticateRequest(bearerRequest(token));
        }
        expect(counters.findUserByTokenHash).toBe(257);

        // The oldest entry was evicted by the 257th distinct token.
        yield* auth.authenticateRequest(bearerRequest(tokens[0]!));
        expect(counters.findUserByTokenHash).toBe(258);
        // The most recent entry remains cached.
        yield* auth.authenticateRequest(bearerRequest(tokens[256]!));
        expect(counters.findUserByTokenHash).toBe(258);
      }).pipe(Effect.provide(makeSpyAuthLayer(counters)));
    }).pipe(Effect.provide(BunServices.layer)),
  );
});
