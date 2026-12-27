import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { describe, expect, it } from "../testing/effectTest.ts";
import { testServicesLayer } from "../testing/app.testkit.ts";
import * as LibraryStore from "./LibraryStore.ts";

const DAY_MS = 86_400_000;
const BASE_NOW_MS = 1_796_880_000_000;

const bucketStartMs = (bucket: number, tzOffsetMin: number): number =>
  bucket * DAY_MS - tzOffsetMin * 60_000;

const insertPlayEvent = (
  sql: SqlClient.SqlClient,
  userId: string,
  playedAtMs: number,
  seq: number,
) => sql`
  INSERT INTO play_events (
    user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
  ) VALUES (
    ${userId}, NULL, ${`Song ${seq}`}, 'Streak Artist', 'Streak Album', 180000, ${playedAtMs}, 0, 'grace'
  )
`;

const referenceStreakDays = (
  sql: SqlClient.SqlClient,
  userId: string,
  nowMs: number,
  tzOffsetMin: number,
) =>
  Effect.gen(function* () {
    const clampedTzMin = Math.max(-840, Math.min(840, Math.trunc(tzOffsetMin)));
    const tzOffsetMs = clampedTzMin * 60_000;
    const todayBucket = Math.floor((nowMs + tzOffsetMs) / DAY_MS);
    const rows = yield* sql<{ readonly day_bucket: number }>`
      SELECT DISTINCT CAST((played_at_ms + ${tzOffsetMs}) / ${DAY_MS} AS INTEGER) AS day_bucket
      FROM play_events
      WHERE user_id = ${userId} AND played_at_ms > 0
      ORDER BY day_bucket DESC
      LIMIT 366
    `;
    let streakDays = 0;
    const latestBucket = rows[0]?.day_bucket;
    if (latestBucket !== undefined && latestBucket >= todayBucket - 1) {
      let expected = latestBucket;
      for (const row of rows) {
        if (row.day_bucket === expected) {
          streakDays += 1;
          expected -= 1;
        } else if (row.day_bucket < expected) {
          break;
        }
      }
    }
    return streakDays;
  });

const checkStreak = (userId: string, nowMs: number, tzOffsetMin: number, expected: number) =>
  Effect.gen(function* () {
    const store = yield* LibraryStore.LibraryStore;
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(nowMs);
    const ref = yield* referenceStreakDays(sql, userId, nowMs, tzOffsetMin);
    const stats = yield* store.getListeningStats(userId as never, "all", tzOffsetMin);
    expect(ref).toBe(expected);
    expect(stats.streakDays).toBe(expected);
  });

describe("@grace/server/library/LibraryStore getListeningStats streak skip-scan", () => {
  it.effect(
    "matches reference query across streak lengths, gaps, stale plays, and user isolation",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const now = BASE_NOW_MS;
        const tzMin = 0;
        const today = Math.floor(now / DAY_MS);

        const mkUser = (username: string) =>
          store.upsertUser({ username, displayName: username, role: "member" });

        // Empty user: 0 days.
        const emptyUser = yield* mkUser("streak-empty");
        yield* checkStreak(emptyUser.id, now, tzMin, 0);

        // Today only (with multiple plays on the same day): 1 day.
        const oneDayUser = yield* mkUser("streak-one-day");
        yield* insertPlayEvent(sql, oneDayUser.id, bucketStartMs(today, tzMin) + 1_000, 1);
        yield* insertPlayEvent(sql, oneDayUser.id, bucketStartMs(today, tzMin) + 5_000, 2);
        yield* checkStreak(oneDayUser.id, now, tzMin, 1);

        // Yesterday only: 1 day.
        const yesterdayUser = yield* mkUser("streak-yesterday");
        yield* insertPlayEvent(sql, yesterdayUser.id, bucketStartMs(today - 1, tzMin) + 1_000, 1);
        yield* checkStreak(yesterdayUser.id, now, tzMin, 1);

        // Stale 2-day-old play: 0 days.
        const staleUser = yield* mkUser("streak-stale");
        yield* insertPlayEvent(sql, staleUser.id, bucketStartMs(today - 2, tzMin) + 1_000, 1);
        yield* checkStreak(staleUser.id, now, tzMin, 0);

        // 14-day active streak with an older gap and unrelated user rows interleaved.
        const activeUser = yield* mkUser("streak-14");
        const otherUser = yield* mkUser("streak-other");
        for (let d = 0; d < 14; d += 1) {
          yield* insertPlayEvent(sql, activeUser.id, bucketStartMs(today - d, tzMin) + 10_000, d);
        }
        // Gap at today - 14, older play at today - 15 should not extend streak.
        yield* insertPlayEvent(sql, activeUser.id, bucketStartMs(today - 15, tzMin) + 10_000, 99);
        // Other user has a play on the gap day; must not leak into activeUser.
        yield* insertPlayEvent(sql, otherUser.id, bucketStartMs(today - 14, tzMin) + 10_000, 100);
        yield* insertPlayEvent(sql, otherUser.id, bucketStartMs(today, tzMin) + 10_000, 101);
        yield* checkStreak(activeUser.id, now, tzMin, 14);
        yield* checkStreak(otherUser.id, now, tzMin, 1);

        // Exactly 366-day streak.
        const max366User = yield* mkUser("streak-366");
        for (let d = 0; d < 366; d += 1) {
          yield* insertPlayEvent(sql, max366User.id, bucketStartMs(today - d, tzMin) + 1_000, d);
        }
        yield* checkStreak(max366User.id, now, tzMin, 366);

        // 400-day streak capped at 366.
        const cap400User = yield* mkUser("streak-400");
        for (let d = 0; d < 400; d += 1) {
          yield* insertPlayEvent(sql, cap400User.id, bucketStartMs(today - d, tzMin) + 1_000, d);
        }
        yield* checkStreak(cap400User.id, now, tzMin, 366);

        // Future timestamp (todayBucket + 1) counts forward like the reference query.
        const futureUser = yield* mkUser("streak-future");
        yield* insertPlayEvent(sql, futureUser.id, bucketStartMs(today + 1, tzMin) + 1_000, 1);
        yield* insertPlayEvent(sql, futureUser.id, bucketStartMs(today, tzMin) + 1_000, 2);
        yield* checkStreak(futureUser.id, now, tzMin, 2);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "matches reference query across positive/negative timezones and midnight boundaries",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const now = BASE_NOW_MS;
        const timezones = [0, 420, 840, -300, -720, -840];

        for (const tzMin of timezones) {
          const user = yield* store.upsertUser({
            username: `streak-tz-${tzMin}`,
            displayName: `TZ ${tzMin}`,
            role: "member",
          });
          const tzOffsetMs = tzMin * 60_000;
          const today = Math.floor((now + tzOffsetMs) / DAY_MS);

          // Exact last millisecond of today-2, first millisecond of today-1, last ms of today-1,
          // first ms of today -> consecutive 3-day streak ending today.
          yield* insertPlayEvent(sql, user.id, bucketStartMs(today - 1, tzMin) - 1, 1);
          yield* insertPlayEvent(sql, user.id, bucketStartMs(today - 1, tzMin), 2);
          yield* insertPlayEvent(sql, user.id, bucketStartMs(today, tzMin) - 1, 3);
          yield* insertPlayEvent(sql, user.id, bucketStartMs(today, tzMin), 4);
          yield* checkStreak(user.id, now, tzMin, 3);

          // Same events queried from a shifted timezone still match the reference query.
          const shiftedTz = tzMin >= 0 ? -300 : 420;
          const refShifted = yield* referenceStreakDays(sql, user.id, now, shiftedTz);
          const statsShifted = yield* store.getListeningStats(user.id, "all", shiftedTz);
          expect(statsShifted.streakDays).toBe(refShifted);
        }
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "handles epoch-0, played_at_ms=1, played_at_ms=0, and negative timestamps for all offsets",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const timezones = [0, 420, 840, -300, -720, -840];

        // Non-positive timestamps only: always 0 regardless of now or timezone.
        const zeroUser = yield* store.upsertUser({
          username: "streak-zero-ts",
          displayName: "Zero TS",
          role: "member",
        });
        yield* insertPlayEvent(sql, zeroUser.id, 0, 1);
        yield* insertPlayEvent(sql, zeroUser.id, -5_000, 2);
        yield* insertPlayEvent(sql, zeroUser.id, -DAY_MS, 3);
        for (const tzMin of timezones) {
          yield* checkStreak(zeroUser.id, DAY_MS, tzMin, 0);
        }

        // played_at_ms = 1 (bucket 0 under truncation-toward-zero for ALL clamped tz offsets!)
        // followed by a play in bucket 1 -> must yield streak = 2 even for negative tz offsets
        // where naive (b * dayMs - tzOffsetMs) would be positive and miss played_at_ms = 1!
        for (const tzMin of timezones) {
          const user = yield* store.upsertUser({
            username: `streak-epoch-${tzMin}`,
            displayName: `Epoch ${tzMin}`,
            role: "member",
          });
          yield* insertPlayEvent(sql, user.id, 0, 0);
          yield* insertPlayEvent(sql, user.id, -1_000, 1);
          yield* insertPlayEvent(sql, user.id, 1, 2);
          yield* insertPlayEvent(sql, user.id, bucketStartMs(1, tzMin), 3);

          const nowOnBucket1 = bucketStartMs(1, tzMin) + 1_000;
          yield* checkStreak(user.id, nowOnBucket1, tzMin, 2);

          // On bucket 0 directly, played_at_ms = 1 still counts as day 1 (latest = 0, stops cleanly).
          const userBucket0 = yield* store.upsertUser({
            username: `streak-epoch0-${tzMin}`,
            displayName: `Epoch0 ${tzMin}`,
            role: "member",
          });
          yield* insertPlayEvent(sql, userBucket0.id, 1, 1);
          const nowOnBucket0 = Math.max(10_000, bucketStartMs(1, tzMin) - 10_000);
          yield* checkStreak(userBucket0.id, nowOnBucket0, tzMin, 1);
        }
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "uses covering index range seek (no temp B-tree or full scan) in EXPLAIN QUERY PLAN",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "streak-plan-user",
          displayName: "Streak Plan User",
          role: "member",
        });
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
          INSERT INTO play_events (
            user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
          )
          SELECT ${user.id}, NULL, 'Plan Song', 'Plan Artist', 'Plan Album', 1000, 1000000 + i * 1000, 0, 'grace'
          FROM n
        `;
        const streakSql = `WITH RECURSIVE
          latest AS (
            SELECT CAST((played_at_ms + ?) / ? AS INTEGER) AS bucket
            FROM play_events
            WHERE user_id = ? AND played_at_ms > 0
            ORDER BY played_at_ms DESC
            LIMIT 1
          ),
          streak(bucket, n) AS (
            SELECT bucket, 1
            FROM latest
            WHERE bucket >= ?
            UNION ALL
            SELECT s.bucket - 1, s.n + 1
            FROM streak s
            WHERE s.n < 366
              AND s.bucket > 0
              AND EXISTS (
                SELECT 1
                FROM play_events p
                WHERE p.user_id = ?
                  AND p.played_at_ms >= CASE WHEN s.bucket = 1 THEN 1 ELSE MAX(1, (s.bucket - 1) * ? - ?) END
                  AND p.played_at_ms < s.bucket * ? - ?
                  AND CAST((p.played_at_ms + ?) / ? AS INTEGER) = s.bucket - 1
              )
          )
        SELECT COALESCE(MAX(n), 0) AS day_bucket FROM streak`;
        const params = [0, DAY_MS, user.id, 1, user.id, DAY_MS, 0, DAY_MS, 0, 0, DAY_MS];

        for (const analyzed of [false, true]) {
          if (analyzed) yield* sql`ANALYZE`;
          const plan = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${streakSql}`,
            params,
          );
          const details = plan.map((row) => row.detail).join("\n");
          expect(details).toMatch(
            /SEARCH play_events USING COVERING INDEX idx_play_events_user_played_at(?:_id)? \(user_id=\? AND played_at_ms>\?\)/,
          );
          expect(details).toContain(
            "SEARCH p EXISTS USING COVERING INDEX idx_play_events_user_played_at (user_id=? AND played_at_ms>? AND played_at_ms<?)",
          );
          expect(details).not.toContain("TEMP B-TREE");
          expect(details).not.toContain("SCAN play_events");
          expect(details).not.toContain("SCAN p");
        }
      }).pipe(Effect.provide(testServicesLayer)),
  );
});
