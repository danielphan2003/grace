import * as BunServices from "@effect/platform-bun/BunServices";
import { decodeUserIdentity, TrackId, type UserIdentity } from "@grace/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { bunSqliteDriver, makeTestConfigLayer, testServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";
import * as StreamTicketMaintenance from "./StreamTicketMaintenance.ts";

const makeSpySqlClient = (base: SqlClient.SqlClient, queries: string[]): SqlClient.SqlClient => {
  const recordTemplate = (strings: TemplateStringsArray) => {
    queries.push(strings.join("?").replace(/\s+/gu, " ").trim());
  };
  return new Proxy(base, {
    apply(target, thisArg, argArray) {
      if (Array.isArray(argArray[0]) && "raw" in argArray[0]) {
        recordTemplate(argArray[0] as TemplateStringsArray);
      }
      return Reflect.apply(target, thisArg, argArray);
    },
    get(target, prop, receiver) {
      if (prop === "unsafe") {
        return (sql: string, params?: ReadonlyArray<unknown>) => {
          queries.push(sql.replace(/\s+/gu, " ").trim());
          return target.unsafe(sql, params as ReadonlyArray<never>);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
};

const makeSpiedStoreLayer = (writerQueries: string[], readerQueries: string[]) => {
  const baseSqlite = Sqlite.makeLayer(bunSqliteDriver, {
    filename: ":memory:",
    backgroundMaintenance: false,
  });
  const spySqlite = Layer.effectContext(
    Effect.gen(function* () {
      const baseWriter = yield* SqlClient.SqlClient;
      const baseReader = yield* Sqlite.ReadOnlySql;
      return Context.empty().pipe(
        Context.add(SqlClient.SqlClient, makeSpySqlClient(baseWriter, writerQueries)),
        Context.add(Sqlite.ReadOnlySql, makeSpySqlClient(baseReader, readerQueries)),
      );
    }),
  ).pipe(Layer.provide(baseSqlite));

  return LibraryStore.layer.pipe(
    Layer.provideMerge(spySqlite),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(makeTestConfigLayer()),
    Layer.provideMerge(BunServices.layer),
  );
};

const yieldTimes = (count: number) =>
  Effect.gen(function* () {
    for (let index = 0; index < count; index += 1) {
      yield* Effect.yieldNow;
    }
  });

const makeFileStoreLayer = (dbPath: string, musicDir: string) =>
  LibraryStore.layer.pipe(
    Layer.provideMerge(
      Sqlite.makeLayer(bunSqliteDriver, {
        filename: dbPath,
        backgroundMaintenance: false,
      }),
    ),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(makeTestConfigLayer({ dbPath, musicDir })),
    Layer.provideMerge(BunServices.layer),
  );

const loadConfig = (env: Record<string, string | undefined>) =>
  Effect.service(ServerConfig.ServerConfig).pipe(
    Effect.provide(
      ServerConfig.layer.pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
      ),
    ),
  );

const WRITE_SQL_PATTERN = /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA)\b/u;

const ticketHashes = (sql: SqlClient.SqlClient) =>
  sql<{ readonly ticket_hash: string }>`
    SELECT ticket_hash FROM stream_tickets ORDER BY ticket_hash
  `.pipe(Effect.map((rows) => rows.map((row) => row.ticket_hash)));

const wsTicketHashes = (sql: SqlClient.SqlClient) =>
  sql<{ readonly ticket_hash: string }>`
    SELECT ticket_hash FROM ws_tickets ORDER BY ticket_hash
  `.pipe(Effect.map((rows) => rows.map((row) => row.ticket_hash)));

describe("@grace/server/library/StreamTicketReadPerf", () => {
  it.effect(
    "resolves stream tickets with a reader SELECT only, rejects expired rows without writing, and preserves replay",
    () =>
      Effect.gen(function* () {
        const writerQueries: string[] = [];
        const readerQueries: string[] = [];
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const user = yield* store.upsertUser({
            username: "ticket-read-spy",
            displayName: "Ticket Read Spy",
            role: "member",
          });
          const identity = yield* decodeUserIdentity(user);
          const trackId = TrackId.make("trk_stream_ticket_read_a");
          const otherTrackId = TrackId.make("trk_stream_ticket_read_b");
          const base = 1_700_000_000_000;
          const liveHash = "hash_stream_live";
          const expiredHash = "hash_stream_expired";

          yield* store.createStreamTicket({
            ticketHash: liveHash,
            user: identity,
            trackId,
            expiresAtMs: base + 60_000,
            nowMs: base,
          });
          yield* store.createStreamTicket({
            ticketHash: expiredHash,
            user: identity,
            trackId,
            expiresAtMs: base + 1_000,
            nowMs: base,
          });
          writerQueries.length = 0;
          readerQueries.length = 0;

          const first = yield* store.resolveStreamTicket(liveHash, trackId, base + 2_000);
          expect(Option.map(first, (resolved) => resolved.id)).toEqual(Option.some(identity.id));
          const replay = yield* store.resolveStreamTicket(liveHash, trackId, base + 59_999);
          expect(Option.map(replay, (resolved) => resolved.id)).toEqual(Option.some(identity.id));
          const wrongTrack = yield* store.resolveStreamTicket(liveHash, otherTrackId, base + 3_000);
          expect(Option.isNone(wrongTrack)).toBe(true);
          const atExpiry = yield* store.resolveStreamTicket(liveHash, trackId, base + 60_000);
          expect(Option.isNone(atExpiry)).toBe(true);

          expect(writerQueries).toEqual([]);
          expect(readerQueries).toHaveLength(4);
          for (const query of readerQueries) {
            expect(query).toContain("SELECT t.user_id");
            expect(query).toContain("FROM stream_tickets t");
            expect(query).not.toMatch(WRITE_SQL_PATTERN);
          }

          // An expired row is rejected by the JS expiry check and left for cleanup, not deleted on read.
          readerQueries.length = 0;
          const expired = yield* store.resolveStreamTicket(expiredHash, trackId, base + 1_000);
          expect(Option.isNone(expired)).toBe(true);
          expect(writerQueries).toEqual([]);
          expect(readerQueries).toHaveLength(1);
          expect(readerQueries[0]).not.toMatch(WRITE_SQL_PATTERN);
          expect(yield* ticketHashes(sql)).toEqual([expiredHash, liveHash]);
        }).pipe(Effect.provide(makeSpiedStoreLayer(writerQueries, readerQueries)));
      }),
  );

  it.effect(
    "prunes expired stream tickets on create and maintenance cleanup without touching live rows",
    () =>
      Effect.gen(function* () {
        const writerQueries: string[] = [];
        const readerQueries: string[] = [];
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const user = yield* store.upsertUser({
            username: "ticket-cleanup",
            displayName: "Ticket Cleanup",
            role: "member",
          });
          const identity = yield* decodeUserIdentity(user);
          const trackId = TrackId.make("trk_stream_ticket_cleanup");
          const base = 1_700_000_000_000;

          yield* store.createStreamTicket({
            ticketHash: "hash_cleanup_live",
            user: identity,
            trackId,
            expiresAtMs: base + 60_000,
            nowMs: base,
          });
          yield* store.createStreamTicket({
            ticketHash: "hash_cleanup_soon",
            user: identity,
            trackId,
            expiresAtMs: base + 1_000,
            nowMs: base,
          });
          expect(yield* ticketHashes(sql)).toEqual(["hash_cleanup_live", "hash_cleanup_soon"]);

          writerQueries.length = 0;
          readerQueries.length = 0;
          expect(yield* store.deleteExpiredStreamTickets(base + 999)).toBe(0);
          expect(yield* ticketHashes(sql)).toEqual(["hash_cleanup_live", "hash_cleanup_soon"]);
          expect(readerQueries).toEqual([]);
          expect(
            writerQueries.filter((query) => query.includes("DELETE FROM stream_tickets")),
          ).toHaveLength(1);

          writerQueries.length = 0;
          expect(yield* store.deleteExpiredStreamTickets(base + 1_000)).toBe(1);
          expect(yield* ticketHashes(sql)).toEqual(["hash_cleanup_live"]);
          const deleteQueries = writerQueries.filter((query) =>
            query.includes("DELETE FROM stream_tickets"),
          );
          expect(deleteQueries).toHaveLength(1);
          expect(deleteQueries[0]).toContain("WHERE rowid IN");
          expect(deleteQueries[0]).toContain("ORDER BY expires_at_ms");
          expect(deleteQueries[0]).toContain("LIMIT ?");
          expect(deleteQueries[0]).toContain("RETURNING ticket_hash");

          // Seed an expired row directly, then verify createStreamTicket still prunes it transactionally.
          yield* sql`
            INSERT INTO stream_tickets (
              ticket_hash, user_id, display_name, role, track_id, expires_at_ms
            ) VALUES (
              'hash_cleanup_seeded_expired', ${identity.id}, ${identity.displayName},
              ${identity.role}, ${trackId}, ${base + 1_500}
            )
          `;
          writerQueries.length = 0;
          yield* store.createStreamTicket({
            ticketHash: "hash_cleanup_fresh",
            user: identity,
            trackId,
            expiresAtMs: base + 120_000,
            nowMs: base + 2_000,
          });
          expect(yield* ticketHashes(sql)).toEqual(["hash_cleanup_fresh", "hash_cleanup_live"]);
          expect(writerQueries.some((query) => query.includes("DELETE FROM stream_tickets"))).toBe(
            true,
          );
          expect(writerQueries.some((query) => query.includes("INSERT INTO stream_tickets"))).toBe(
            true,
          );
        }).pipe(Effect.provide(makeSpiedStoreLayer(writerQueries, readerQueries)));
      }),
  );

  it.effect(
    "bounds opportunistic create cleanup and explicit cleanup batches while keeping live rows",
    () =>
      Effect.gen(function* () {
        const writerQueries: string[] = [];
        const readerQueries: string[] = [];
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const user = yield* store.upsertUser({
            username: "ticket-bounded",
            displayName: "Ticket Bounded",
            role: "member",
          });
          const identity = yield* decodeUserIdentity(user);
          const trackId = TrackId.make("trk_stream_ticket_bounded");
          const base = 1_700_000_000_000;
          const batchSize = LibraryStore.STREAM_TICKET_CLEANUP_BATCH_SIZE;
          const nowMs = base + 1_000;

          yield* store.createStreamTicket({
            ticketHash: "hash_bounded_live",
            user: identity,
            trackId,
            expiresAtMs: base + 60_000,
            nowMs: base,
          });
          yield* sql`
            WITH RECURSIVE seq(x) AS (
              SELECT 1
              UNION ALL
              SELECT x + 1 FROM seq WHERE x < ${batchSize + 2}
            )
            INSERT INTO stream_tickets (
              ticket_hash, user_id, display_name, role, track_id, expires_at_ms
            )
            SELECT
              printf('hash_bounded_%04d', x), ${identity.id}, ${identity.displayName},
              ${identity.role}, ${trackId}, ${base}
            FROM seq
          `;
          writerQueries.length = 0;
          readerQueries.length = 0;

          // createStreamTicket prunes one bounded batch, then inserts the fresh ticket.
          yield* store.createStreamTicket({
            ticketHash: "hash_bounded_fresh",
            user: identity,
            trackId,
            expiresAtMs: base + 120_000,
            nowMs,
          });
          const remainingExpired = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM stream_tickets
            WHERE expires_at_ms <= ${nowMs}
          `;
          expect(remainingExpired[0]?.count).toBe(2);
          const afterCreate = yield* ticketHashes(sql);
          expect(afterCreate).toContain("hash_bounded_live");
          expect(afterCreate).toContain("hash_bounded_fresh");
          expect(afterCreate).toHaveLength(4);

          // Explicit cleanup accepts a smaller bounded limit and drains the tail.
          expect(yield* store.deleteExpiredStreamTickets(nowMs, 1)).toBe(1);
          expect(yield* store.deleteExpiredStreamTickets(nowMs, 10)).toBe(1);
          expect(yield* store.deleteExpiredStreamTickets(nowMs, 10)).toBe(0);
          expect(yield* ticketHashes(sql)).toEqual(["hash_bounded_fresh", "hash_bounded_live"]);
          expect(readerQueries).toEqual([]);
          expect(writerQueries.some((query) => query.includes("DELETE FROM stream_tickets"))).toBe(
            true,
          );
        }).pipe(Effect.provide(makeSpiedStoreLayer(writerQueries, readerQueries)));
      }),
  );

  it.effect(
    "keeps WebSocket ticket consumption single-use on the writer and prunes expired WS and stream tickets",
    () =>
      Effect.gen(function* () {
        const writerQueries: string[] = [];
        const readerQueries: string[] = [];
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const user = yield* store.upsertUser({
            username: "ws-consume-atomic",
            displayName: "WS Consume Atomic",
            role: "member",
          });
          const identity = yield* decodeUserIdentity(user);
          const base = 1_700_000_000_000;
          const streamTrackId = TrackId.make("trk_ws_stream_cleanup");
          yield* store.createStreamTicket({
            ticketHash: "hash_ws_stream_expired_at_create",
            user: identity,
            trackId: streamTrackId,
            expiresAtMs: base + 1_000,
            nowMs: base,
          });
          yield* store.createWsTicket({
            ticketHash: "hash_ws_live",
            user: identity,
            expiresAtMs: base + 60_000,
            nowMs: base + 2_000,
          });
          // createWsTicket opportunistically prunes expired stream tickets in its transaction.
          expect(yield* ticketHashes(sql)).toEqual([]);

          yield* store.createStreamTicket({
            ticketHash: "hash_ws_stream_expired_at_consume",
            user: identity,
            trackId: streamTrackId,
            expiresAtMs: base + 3_000,
            nowMs: base + 2_000,
          });
          yield* store.createWsTicket({
            ticketHash: "hash_ws_expired",
            user: identity,
            expiresAtMs: base + 3_000,
            nowMs: base + 2_000,
          });
          writerQueries.length = 0;
          readerQueries.length = 0;

          const gate = yield* Deferred.make<void>();
          const consume = () =>
            Deferred.await(gate).pipe(
              Effect.andThen(store.consumeWsTicket("hash_ws_live", base + 4_000)),
            );
          const fiberA = yield* Effect.forkScoped(consume());
          const fiberB = yield* Effect.forkScoped(consume());
          yield* Deferred.succeed(gate, undefined);
          const results = yield* Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)]);
          const resolvedUsers = results.flatMap((result) =>
            Option.isSome(result) ? [result.value] : [],
          );
          expect(resolvedUsers).toHaveLength(1);
          expect(resolvedUsers[0]?.id).toBe(identity.id);
          expect(results.filter(Option.isNone)).toHaveLength(1);
          expect(readerQueries).toEqual([]);
          expect(writerQueries.some((query) => query.includes("SELECT t.user_id"))).toBe(true);
          expect(writerQueries.some((query) => query.includes("DELETE FROM ws_tickets"))).toBe(
            true,
          );
          expect(writerQueries.some((query) => query.includes("DELETE FROM stream_tickets"))).toBe(
            true,
          );
          expect(yield* wsTicketHashes(sql)).toEqual([]);
          expect(yield* ticketHashes(sql)).toEqual([]);
          expect(Option.isNone(yield* store.consumeWsTicket("hash_ws_live", base + 4_000))).toBe(
            true,
          );

          yield* store.createWsTicket({
            ticketHash: "hash_ws_expired_only",
            user: identity,
            expiresAtMs: base + 5_000,
            nowMs: base + 4_000,
          });
          expect(
            Option.isNone(yield* store.consumeWsTicket("hash_ws_expired_only", base + 6_000)),
          ).toBe(true);
          expect(yield* wsTicketHashes(sql)).toEqual([]);
        }).pipe(Effect.provide(makeSpiedStoreLayer(writerQueries, readerQueries)));
      }),
  );

  it.effect(
    "uses the stream ticket primary key for resolution and the expiry index for cleanup",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const resolvePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT t.user_id, u.username, t.display_name, t.role, t.expires_at_ms
          FROM stream_tickets t
          LEFT JOIN users u ON u.id = t.user_id
          WHERE t.ticket_hash = 'hash' AND t.track_id = 'trk'
          LIMIT 1
        `;
        const resolvePlanText = resolvePlan.map((row) => row.detail).join("\n");
        expect(resolvePlanText).toContain("SEARCH t USING INDEX");
        expect(resolvePlanText).toContain("ticket_hash=?");
        expect(resolvePlanText).not.toContain("SCAN stream_tickets");

        const deletePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          DELETE FROM stream_tickets
          WHERE rowid IN (
            SELECT rowid
            FROM stream_tickets
            WHERE expires_at_ms <= 0
            ORDER BY expires_at_ms
            LIMIT 500
          )
          RETURNING ticket_hash
        `;
        const deletePlanText = deletePlan.map((row) => row.detail).join("\n");
        expect(deletePlanText).toContain("USING COVERING INDEX idx_stream_tickets_expires");
        expect(deletePlanText).toContain("USING INTEGER PRIMARY KEY (rowid=?)");
        expect(deletePlanText).not.toContain("SCAN stream_tickets");
        expect(deletePlanText).not.toContain("USE TEMP B-TREE");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "resolves a stream ticket on the reader while a long writer transaction holds the writer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-stream-ticket-lock-" });
        const dbPath = path.join(dir, "grace.sqlite");
        const servicesLayer = makeFileStoreLayer(dbPath, dir);

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const writer = yield* SqlClient.SqlClient;
          const user = yield* store.upsertUser({
            username: "ticket-lock",
            displayName: "Ticket Lock",
            role: "member",
          });
          const identity = yield* decodeUserIdentity(user);
          const trackId = TrackId.make("trk_stream_ticket_lock");
          const base = 1_700_000_000_000;
          const hash = "hash_stream_lock";
          yield* store.createStreamTicket({
            ticketHash: hash,
            user: identity,
            trackId,
            expiresAtMs: base + 60_000,
            nowMs: base,
          });

          const transactionStarted = yield* Deferred.make<void>();
          const releaseTransaction = yield* Deferred.make<void>();
          yield* Effect.gen(function* () {
            const writerFiber = yield* writer
              .withTransaction(
                Effect.gen(function* () {
                  yield* writer`
                    UPDATE users SET display_name = display_name WHERE id = ${identity.id}
                  `;
                  yield* Deferred.succeed(transactionStarted, undefined);
                  yield* Deferred.await(releaseTransaction);
                }),
              )
              .pipe(Effect.forkScoped);
            yield* Deferred.await(transactionStarted);

            const resolution = yield* Deferred.make<Option.Option<UserIdentity>>();
            const resolveFiber = yield* store.resolveStreamTicket(hash, trackId, base + 1_000).pipe(
              Effect.flatMap((resolved) => Deferred.succeed(resolution, resolved)),
              Effect.forkScoped,
            );

            yield* yieldTimes(5);
            const resolvedBeforeRelease = yield* Deferred.isDone(resolution);
            expect(resolvedBeforeRelease).toBe(true);
            if (resolvedBeforeRelease) {
              const resolved = yield* Deferred.await(resolution);
              expect(Option.map(resolved, (value) => value.id)).toEqual(Option.some(identity.id));
            }

            yield* Deferred.succeed(releaseTransaction, undefined);
            yield* Fiber.join(writerFiber);
            yield* Fiber.join(resolveFiber);
          }).pipe(
            Effect.ensuring(Deferred.succeed(releaseTransaction, undefined).pipe(Effect.ignore)),
          );
        }).pipe(Effect.provide(servicesLayer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "commits ticket creation and cleanup before reader visibility and isolates uncommitted writer rows",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-stream-ticket-wal-" });
        const dbPath = path.join(dir, "grace.sqlite");
        const servicesLayer = makeFileStoreLayer(dbPath, dir);

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const writer = yield* SqlClient.SqlClient;
          const user = yield* store.upsertUser({
            username: "ticket-wal",
            displayName: "Ticket WAL",
            role: "member",
          });
          const identity = yield* decodeUserIdentity(user);
          const trackId = TrackId.make("trk_stream_ticket_wal");
          const base = 1_700_000_000_000;
          const committedHash = "hash_wal_committed";
          yield* store.createStreamTicket({
            ticketHash: committedHash,
            user: identity,
            trackId,
            expiresAtMs: base + 60_000,
            nowMs: base,
          });

          // createStreamTicket commits before returning, so the separate reader sees it immediately.
          const visible = yield* store.resolveStreamTicket(committedHash, trackId, base + 1_000);
          expect(Option.map(visible, (value) => value.id)).toEqual(Option.some(identity.id));

          const inserted = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Effect.gen(function* () {
            const uncommittedHash = "hash_wal_uncommitted";
            const writerFiber = yield* writer
              .withTransaction(
                Effect.gen(function* () {
                  yield* writer`
                    INSERT INTO stream_tickets (
                      ticket_hash, user_id, display_name, role, track_id, expires_at_ms
                    ) VALUES (
                      ${uncommittedHash}, ${identity.id}, ${identity.displayName},
                      ${identity.role}, ${trackId}, ${base + 60_000}
                    )
                  `;
                  yield* Deferred.succeed(inserted, undefined);
                  yield* Deferred.await(release);
                }),
              )
              .pipe(Effect.forkScoped);
            yield* Deferred.await(inserted);

            // WAL snapshot isolation: the reader neither sees nor waits on the uncommitted row.
            const beforeCommit = yield* store.resolveStreamTicket(
              uncommittedHash,
              trackId,
              base + 2_000,
            );
            expect(Option.isNone(beforeCommit)).toBe(true);
            const committedStillVisible = yield* store.resolveStreamTicket(
              committedHash,
              trackId,
              base + 2_000,
            );
            expect(Option.isSome(committedStillVisible)).toBe(true);

            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(writerFiber);
            const afterCommit = yield* store.resolveStreamTicket(
              uncommittedHash,
              trackId,
              base + 2_000,
            );
            expect(Option.map(afterCommit, (value) => value.id)).toEqual(Option.some(identity.id));
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined).pipe(Effect.ignore)));

          // Cleanup commits before returning and removes rows from reader visibility.
          expect(yield* store.deleteExpiredStreamTickets(base + 60_000)).toBe(2);
          const afterCleanup = yield* store.resolveStreamTicket(
            committedHash,
            trackId,
            base + 59_999,
          );
          expect(Option.isNone(afterCleanup)).toBe(true);
        }).pipe(Effect.provide(servicesLayer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "periodically deletes expired stream tickets in bounded batches on the maintenance loop",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const base = 1_700_000_000_000;
        yield* TestClock.setTime(base);
        const user = yield* store.upsertUser({
          username: "ticket-loop",
          displayName: "Ticket Loop",
          role: "member",
        });
        const identity = yield* decodeUserIdentity(user);
        const trackId = TrackId.make("trk_stream_ticket_loop");
        yield* store.createStreamTicket({
          ticketHash: "hash_loop_short_1",
          user: identity,
          trackId,
          expiresAtMs: base + 1_000,
          nowMs: base,
        });
        yield* store.createStreamTicket({
          ticketHash: "hash_loop_short_2",
          user: identity,
          trackId,
          expiresAtMs: base + 2_000,
          nowMs: base,
        });
        yield* store.createStreamTicket({
          ticketHash: "hash_loop_short_3",
          user: identity,
          trackId,
          expiresAtMs: base + 3_000,
          nowMs: base,
        });
        yield* store.createStreamTicket({
          ticketHash: "hash_loop_long",
          user: identity,
          trackId,
          expiresAtMs: base + 60_000,
          nowMs: base,
        });

        yield* Effect.forkScoped(
          StreamTicketMaintenance.makeStreamTicketCleanupLoop({
            initialDelay: Duration.seconds(10),
            interval: Duration.seconds(30),
            batchSize: 2,
          }),
        );
        expect(yield* ticketHashes(sql)).toEqual([
          "hash_loop_long",
          "hash_loop_short_1",
          "hash_loop_short_2",
          "hash_loop_short_3",
        ]);

        yield* TestClock.adjust(Duration.seconds(10));
        yield* yieldTimes(5);
        expect(yield* ticketHashes(sql)).toEqual(["hash_loop_long", "hash_loop_short_3"]);

        yield* TestClock.adjust(Duration.seconds(30));
        yield* yieldTimes(5);
        expect(yield* ticketHashes(sql)).toEqual(["hash_loop_long"]);

        yield* TestClock.adjust(Duration.seconds(30));
        yield* yieldTimes(5);
        expect(yield* ticketHashes(sql)).toEqual([]);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "stops the stream ticket cleanup loop promptly on interruption and skips disabled intervals",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const base = 1_700_000_000_000;
        yield* TestClock.setTime(base);
        const user = yield* store.upsertUser({
          username: "ticket-loop-interrupt",
          displayName: "Ticket Loop Interrupt",
          role: "member",
        });
        const identity = yield* decodeUserIdentity(user);
        const trackId = TrackId.make("trk_stream_ticket_loop_interrupt");
        yield* store.createStreamTicket({
          ticketHash: "hash_interrupt_first",
          user: identity,
          trackId,
          expiresAtMs: base + 1_000,
          nowMs: base,
        });

        const fiber = yield* Effect.forkScoped(
          StreamTicketMaintenance.makeStreamTicketCleanupLoop({
            initialDelay: Duration.seconds(10),
            interval: Duration.seconds(30),
            batchSize: 10,
          }),
        );
        yield* TestClock.adjust(Duration.seconds(10));
        yield* yieldTimes(5);
        expect(yield* ticketHashes(sql)).toEqual([]);

        yield* store.createStreamTicket({
          ticketHash: "hash_interrupt_second",
          user: identity,
          trackId,
          expiresAtMs: base + 20_000,
          nowMs: base + 10_000,
        });
        yield* Fiber.interrupt(fiber);
        yield* TestClock.adjust(Duration.seconds(30));
        yield* yieldTimes(5);
        expect(yield* ticketHashes(sql)).toEqual(["hash_interrupt_second"]);

        yield* Effect.forkScoped(
          StreamTicketMaintenance.makeStreamTicketCleanupLoop({
            interval: Duration.millis(0),
          }),
        );
        yield* yieldTimes(5);
        expect(yield* ticketHashes(sql)).toEqual(["hash_interrupt_second"]);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("uses a 10s initial delay and 60s interval by default for cleanup", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const sql = yield* SqlClient.SqlClient;
      const base = 1_700_000_000_000;
      yield* TestClock.setTime(base);
      const user = yield* store.upsertUser({
        username: "ticket-loop-default",
        displayName: "Ticket Loop Default",
        role: "member",
      });
      const identity = yield* decodeUserIdentity(user);
      const trackId = TrackId.make("trk_stream_ticket_loop_default");
      yield* store.createStreamTicket({
        ticketHash: "hash_default_first",
        user: identity,
        trackId,
        expiresAtMs: base + 1_000,
        nowMs: base,
      });

      yield* Effect.forkScoped(StreamTicketMaintenance.makeStreamTicketCleanupLoop());
      yield* TestClock.adjust(Duration.seconds(9));
      yield* yieldTimes(5);
      expect(yield* ticketHashes(sql)).toEqual(["hash_default_first"]);

      yield* TestClock.adjust(Duration.seconds(1));
      yield* yieldTimes(5);
      expect(yield* ticketHashes(sql)).toEqual([]);

      yield* store.createStreamTicket({
        ticketHash: "hash_default_second",
        user: identity,
        trackId,
        expiresAtMs: base + 20_000,
        nowMs: base + 10_000,
      });
      yield* TestClock.adjust(Duration.seconds(59));
      yield* yieldTimes(5);
      expect(yield* ticketHashes(sql)).toEqual(["hash_default_second"]);

      yield* TestClock.adjust(Duration.seconds(1));
      yield* yieldTimes(5);
      expect(yield* ticketHashes(sql)).toEqual([]);
    }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("parses configurable stream ticket cleanup cadence", () =>
    Effect.gen(function* () {
      const defaults = yield* loadConfig({});
      expect(defaults.streamTicketCleanupIntervalSec).toBe(60);
      const configured = yield* loadConfig({ GRACE_STREAM_TICKET_CLEANUP_INTERVAL_SEC: "15" });
      expect(configured.streamTicketCleanupIntervalSec).toBe(15);
      const disabled = yield* loadConfig({ GRACE_STREAM_TICKET_CLEANUP_INTERVAL_SEC: "0" });
      expect(disabled.streamTicketCleanupIntervalSec).toBe(0);
      const invalid = yield* Effect.exit(
        loadConfig({ GRACE_STREAM_TICKET_CLEANUP_INTERVAL_SEC: "soon" }),
      );
      expect(invalid._tag).toBe("Failure");
      if (invalid._tag === "Failure") {
        expect(String(invalid.cause)).toContain("GRACE_STREAM_TICKET_CLEANUP_INTERVAL_SEC");
      }
    }),
  );
});
