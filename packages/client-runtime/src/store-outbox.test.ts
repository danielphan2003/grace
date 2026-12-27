import type { TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  encodeTrackRef,
  GraceClientStore,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
  type GraceFetchFn,
} from "./index.ts";
import { makeStorage } from "./test-utils.ts";
import {
  flushMicrotasks,
  jsonResponse,
  makeCapabilitiesResponse,
  makeFakeAudio,
  makeStatsResponse,
  makeSyncResponse,
} from "./store-test-helpers.ts";

const linkedEnvsPayload = (envIds: ReadonlyArray<"env_a" | "env_b">): string =>
  JSON.stringify(
    envIds.map((id, index) => ({
      id,
      name: id,
      serverUrl: id === "env_a" ? "https://a.test" : "https://b.test",
      authKind: "bearer",
      token: `tok_${id}`,
      addedAtMs: index + 1,
    })),
  );

const envForUrl = (url: string): "env_a" | "env_b" =>
  url.startsWith("https://b.test") || url.startsWith("https://b.test/") ? "env_b" : "env_a";

const respondSyncEndpoints = (envId: "env_a" | "env_b", url: string) => {
  if (url.includes("/api/capabilities")) return makeCapabilitiesResponse(envId, envId);
  if (url.includes("/api/sync?")) return makeSyncResponse([], { cursor: 1 });
  if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [], favoritedAtMs: {} });
  if (url.includes("/api/history?")) return jsonResponse({ entries: [] });
  if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 0 });
  if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
  return jsonResponse({}, 404);
};

const parsePlayBody = (
  init: Parameters<GraceFetchFn>[1],
): {
  readonly trackId: TrackId;
  readonly positionMs: number;
  readonly playedAtMs?: number;
  readonly clientPlayId?: string;
} => JSON.parse(String(init?.body ?? "{}"));

const FAVORITE_PATH_RE = /\/api\/tracks\/([^/?]+)\/favorite(?:\?|$)/u;

const isFavoriteUrl = (url: string): boolean => FAVORITE_PATH_RE.test(url);

const favoriteRawTrackId = (url: string): string => {
  const match = FAVORITE_PATH_RE.exec(url);
  return decodeURIComponent(match?.[1] ?? "");
};

describe("GraceClientStore offline outbox hardening", () => {
  it("supports a serial kill switch with FIFO ordering and one in-flight request", async () => {
    const rawStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedEnvsPayload(["env_a"]),
      "grace.pendingFavorites.v1": JSON.stringify({ trk_serial_3: true, trk_serial_1: false }),
      "grace.pendingPlays.v1": JSON.stringify([
        { trackId: "trk_serial_1", positionMs: 10, playedAtMs: 100 },
        { trackId: "trk_serial_2", positionMs: 20, playedAtMs: 200 },
        { trackId: "trk_serial_1", positionMs: 30, playedAtMs: 300 },
        { trackId: "trk_serial_3", positionMs: 40, playedAtMs: 400 },
      ]),
    });
    const log: Array<string> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const fetch: GraceFetchFn = async (url, init) => {
      const envId = envForUrl(url);
      if (isFavoriteUrl(url)) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        log.push(`${init?.method ?? ""}:${favoriteRawTrackId(url)}`);
        await Promise.resolve();
        inFlight -= 1;
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/history/play")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const body = parsePlayBody(init);
        log.push(`play:${body.trackId}:${body.positionMs}`);
        await Promise.resolve();
        inFlight -= 1;
        return jsonResponse({ ok: true });
      }
      return respondSyncEndpoints(envId, url);
    };
    const store = new GraceClientStore({
      storage: rawStorage,
      audio: makeFakeAudio().host,
      fetch,
      offlineReplayMode: "serial",
    });
    await store.syncEnvironment("env_a");
    expect(maxInFlight).toBe(1);
    expect(log).toEqual([
      "PUT:trk_serial_3",
      "DELETE:trk_serial_1",
      "play:trk_serial_1:10",
      "play:trk_serial_2:20",
      "play:trk_serial_1:30",
      "play:trk_serial_3:40",
    ]);
    expect(JSON.parse(rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}")).toEqual({});
    expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([]);
    store.dispose();
  });

  it("bounds concurrency and never parallels plays for the same track", async () => {
    const pendingPlays = [
      { trackId: "trk_hot", positionMs: 100, playedAtMs: 1000 },
      { trackId: "trk_other_1", positionMs: 10, playedAtMs: 1100 },
      { trackId: "trk_hot", positionMs: 200, playedAtMs: 1200 },
      { trackId: "trk_other_2", positionMs: 20, playedAtMs: 1300 },
      { trackId: "trk_hot", positionMs: 300, playedAtMs: 1400 },
      { trackId: "trk_other_3", positionMs: 30, playedAtMs: 1500 },
      { trackId: "trk_other_4", positionMs: 40, playedAtMs: 1600 },
    ];
    const rawStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedEnvsPayload(["env_a"]),
      "grace.pendingPlays.v1": JSON.stringify(pendingPlays),
    });
    let releaseHotFirst!: () => void;
    const hotFirstGate = new Promise<void>((resolve) => {
      releaseHotFirst = resolve;
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const hotPositions: Array<number> = [];
    const fetch: GraceFetchFn = async (url, init) => {
      const envId = envForUrl(url);
      if (url.includes("/api/history/play")) {
        const body = parsePlayBody(init);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (body.trackId === ("trk_hot" as TrackId)) hotPositions.push(body.positionMs);
        if (body.trackId === ("trk_hot" as TrackId) && body.positionMs === 100) {
          await hotFirstGate;
        } else {
          await Promise.resolve();
        }
        inFlight -= 1;
        return jsonResponse({ ok: true });
      }
      return respondSyncEndpoints(envId, url);
    };
    const store = new GraceClientStore({
      storage: rawStorage,
      audio: makeFakeAudio().host,
      fetch,
      offlineReplayConcurrency: 3,
    });
    const syncPromise = store.syncEnvironment("env_a");
    await flushMicrotasks(50);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(hotPositions).toEqual([100]);
    releaseHotFirst();
    await syncPromise;
    expect(hotPositions).toEqual([100, 200, 300]);
    expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([]);
    store.dispose();
  });

  it("serializes overlapping syncs and retries post-apply failures with the same clientPlayId", async () => {
    const rawStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedEnvsPayload(["env_a"]),
      "grace.pendingFavorites.v1": JSON.stringify({ trk_dup_fav_1: true, trk_dup_fav_2: false }),
      "grace.pendingPlays.v1": JSON.stringify([
        { trackId: "trk_dup_1", positionMs: 1, playedAtMs: 101 },
        { trackId: "trk_dup_2", positionMs: 2, playedAtMs: 102 },
        { trackId: "trk_dup_3", positionMs: 3, playedAtMs: 103 },
        { trackId: "trk_dup_4", positionMs: 4, playedAtMs: 104 },
      ]),
    });
    const appliedPlays = new Map<
      string,
      { readonly trackId: string; readonly positionMs: number }
    >();
    const seenClientIds = new Set<string>();
    const playBodies: ReturnType<typeof parsePlayBody>[] = [];
    const favoriteAttempts: Array<string> = [];
    let failAfterApply = true;
    const fetch: GraceFetchFn = async (url, init) => {
      const envId = envForUrl(url);
      if (isFavoriteUrl(url)) {
        favoriteAttempts.push(`${init?.method ?? ""}:${favoriteRawTrackId(url)}`);
        await Promise.resolve();
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/history/play")) {
        const body = parsePlayBody(init);
        playBodies.push(body);
        await Promise.resolve();
        const clientPlayId = body.clientPlayId;
        if (typeof clientPlayId !== "string" || clientPlayId.length === 0) {
          return jsonResponse({ error: "missing clientPlayId" }, 400);
        }
        if (seenClientIds.has(clientPlayId)) return jsonResponse({ ok: true });
        seenClientIds.add(clientPlayId);
        appliedPlays.set(clientPlayId, {
          trackId: body.trackId,
          positionMs: body.positionMs,
        });
        if (failAfterApply && body.trackId === ("trk_dup_2" as TrackId)) {
          failAfterApply = false;
          return jsonResponse({ error: "response lost after apply" }, 503);
        }
        return jsonResponse({ ok: true });
      }
      return respondSyncEndpoints(envId, url);
    };
    const store = new GraceClientStore({
      storage: rawStorage,
      audio: makeFakeAudio().host,
      fetch,
    });
    await Promise.all([store.syncEnvironment("env_a"), store.syncEnvironment("env_a")]);
    expect(appliedPlays.size).toBe(4);
    expect(JSON.parse(rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}")).toEqual({});
    expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([]);
    expect(favoriteAttempts.sort()).toEqual(["DELETE:trk_dup_fav_2", "PUT:trk_dup_fav_1"]);
    const attemptsByTrack = new Map<string, number>();
    for (const body of playBodies) {
      attemptsByTrack.set(body.trackId, (attemptsByTrack.get(body.trackId) ?? 0) + 1);
    }
    expect(attemptsByTrack.get("trk_dup_1")).toBe(1);
    expect(attemptsByTrack.get("trk_dup_2")).toBe(2);
    expect(attemptsByTrack.get("trk_dup_3")).toBe(1);
    expect(attemptsByTrack.get("trk_dup_4")).toBe(1);
    const failedTrackBodies = playBodies.filter((body) => body.trackId === "trk_dup_2");
    expect(failedTrackBodies).toHaveLength(2);
    expect(typeof failedTrackBodies[0]?.clientPlayId).toBe("string");
    expect(failedTrackBodies[1]?.clientPlayId).toBe(failedTrackBodies[0]?.clientPlayId);
    store.dispose();
  });

  it("stops scheduling on dispose and retains unapplied plays in order", async () => {
    const pendingPlays = Array.from({ length: 12 }, (_, index) => ({
      trackId: `trk_cancel_${index + 1}`,
      positionMs: 100 + index,
      playedAtMs: 1000 + index,
    }));
    const rawStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedEnvsPayload(["env_a"]),
      "grace.pendingPlays.v1": JSON.stringify(pendingPlays),
    });
    const releases: Array<() => void> = [];
    const attempted: Array<string> = [];
    const fetch: GraceFetchFn = async (url, init) => {
      const envId = envForUrl(url);
      if (url.includes("/api/history/play")) {
        const body = parsePlayBody(init);
        attempted.push(body.trackId);
        await new Promise<void>((resolve) => releases.push(resolve));
        return jsonResponse({ ok: true });
      }
      return respondSyncEndpoints(envId, url);
    };
    const store = new GraceClientStore({
      storage: rawStorage,
      audio: makeFakeAudio().host,
      fetch,
      offlineReplayConcurrency: 4,
    });
    const syncPromise = store.syncEnvironment("env_a");
    await flushMicrotasks(40);
    expect(attempted).toHaveLength(4);
    store.dispose();
    while (releases.length > 0) {
      releases.pop()!();
      await flushMicrotasks(10);
    }
    await syncPromise;
    expect(attempted).toEqual(["trk_cancel_1", "trk_cancel_2", "trk_cancel_3", "trk_cancel_4"]);
    const remaining = JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]") as Array<{
      readonly trackId: string;
    }>;
    expect(remaining.map((play) => play.trackId)).toEqual(
      pendingPlays.slice(4).map((play) => play.trackId),
    );
  });

  it("isolates per-track failures and converges identically in serial and concurrent modes", async () => {
    const runScenario = async (mode: "concurrent" | "serial") => {
      const rawStorage = makeStorage({
        [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedEnvsPayload(["env_a"]),
        "grace.pendingFavorites.v1": JSON.stringify({ trk_iso_f1: true, trk_iso_f2: true }),
        "grace.pendingPlays.v1": JSON.stringify([
          { trackId: "trk_iso_a", positionMs: 1, playedAtMs: 10 },
          { trackId: "trk_iso_b", positionMs: 2, playedAtMs: 20 },
          { trackId: "trk_iso_a", positionMs: 3, playedAtMs: 30 },
          { trackId: "trk_iso_b", positionMs: 4, playedAtMs: 40 },
          { trackId: "trk_iso_c", positionMs: 5, playedAtMs: 50 },
        ]),
      });
      let failB = true;
      let failF2 = true;
      const appliedPlays: Array<{ readonly trackId: string; readonly positionMs: number }> = [];
      const favoriteRequests: Array<string> = [];
      const fetch: GraceFetchFn = async (url, init) => {
        const envId = envForUrl(url);
        if (isFavoriteUrl(url)) {
          const key = `${init?.method ?? ""}:${favoriteRawTrackId(url)}`;
          favoriteRequests.push(key);
          if (failF2 && key === "PUT:trk_iso_f2") {
            return jsonResponse({ error: "failed" }, 503);
          }
          return jsonResponse({ ok: true });
        }
        if (url.includes("/api/history/play")) {
          const body = parsePlayBody(init);
          if (failB && body.trackId === ("trk_iso_b" as TrackId)) {
            return jsonResponse({ error: "failed" }, 503);
          }
          appliedPlays.push({ trackId: body.trackId, positionMs: body.positionMs });
          return jsonResponse({ ok: true });
        }
        return respondSyncEndpoints(envId, url);
      };
      const store = new GraceClientStore({
        storage: rawStorage,
        audio: makeFakeAudio().host,
        fetch,
        ...(mode === "serial"
          ? { offlineReplayMode: "serial" as const }
          : { offlineReplayConcurrency: 3 }),
      });
      const canonicalPlays = () =>
        [...appliedPlays].sort((a, b) => {
          const left = `${a.trackId}:${a.positionMs}`;
          const right = `${b.trackId}:${b.positionMs}`;
          return left < right ? -1 : left > right ? 1 : 0;
        });
      await store.syncEnvironment("env_a");
      const afterFirst = {
        plays: canonicalPlays(),
        favorites: [...favoriteRequests].sort(),
        pendingPlays: JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]") as unknown,
        pendingFavorites: JSON.parse(
          rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}",
        ) as unknown,
      };
      failB = false;
      failF2 = false;
      appliedPlays.length = 0;
      favoriteRequests.length = 0;
      await store.syncEnvironment("env_a");
      const afterRetry = {
        plays: canonicalPlays(),
        favorites: [...favoriteRequests].sort(),
        pendingPlays: JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]") as unknown,
        pendingFavorites: JSON.parse(
          rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}",
        ) as unknown,
      };
      store.dispose();
      return { afterFirst, afterRetry };
    };

    const serial = await runScenario("serial");
    const concurrent = await runScenario("concurrent");
    expect(concurrent).toEqual(serial);
    expect(serial.afterFirst.plays).toEqual([
      { trackId: "trk_iso_a", positionMs: 1 },
      { trackId: "trk_iso_a", positionMs: 3 },
      { trackId: "trk_iso_c", positionMs: 5 },
    ]);
    expect(serial.afterFirst.pendingPlays).toEqual([
      { trackId: "trk_iso_b", positionMs: 2, playedAtMs: 20 },
      { trackId: "trk_iso_b", positionMs: 4, playedAtMs: 40 },
    ]);
    expect(serial.afterFirst.pendingFavorites).toEqual({ trk_iso_f2: true });
    expect(serial.afterRetry.plays).toEqual([
      { trackId: "trk_iso_b", positionMs: 2 },
      { trackId: "trk_iso_b", positionMs: 4 },
    ]);
    expect(serial.afterRetry.pendingPlays).toEqual([]);
    expect(serial.afterRetry.pendingFavorites).toEqual({});
  });

  it("orders a direct favorite toggle behind an in-flight replayed favorite", async () => {
    const rawStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedEnvsPayload(["env_a"]),
      "grace.pendingFavorites.v1": JSON.stringify({ trk_toggle_order: true }),
    });
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const log: Array<string> = [];
    let serverFavorite = false;
    const fetch: GraceFetchFn = async (url, init) => {
      const envId = envForUrl(url);
      if (isFavoriteUrl(url)) {
        const key = `${init?.method ?? ""}:${favoriteRawTrackId(url)}`;
        log.push(key);
        if (key === "PUT:trk_toggle_order") await putGate;
        serverFavorite = init?.method === "PUT";
        return jsonResponse({ ok: true });
      }
      return respondSyncEndpoints(envId, url);
    };
    const store = new GraceClientStore({
      storage: rawStorage,
      audio: makeFakeAudio().host,
      fetch,
      offlineReplayMode: "serial",
    });
    const syncPromise = store.syncEnvironment("env_a");
    await flushMicrotasks(40);
    expect(log).toEqual(["PUT:trk_toggle_order"]);
    const togglePromise = store.toggleFavorite("trk_toggle_order" as TrackId);
    await flushMicrotasks(40);
    expect(log).toEqual(["PUT:trk_toggle_order"]);
    releasePut();
    await togglePromise;
    await syncPromise;
    expect(log).toEqual(["PUT:trk_toggle_order", "DELETE:trk_toggle_order"]);
    expect(serverFavorite).toBe(false);
    expect(JSON.parse(rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}")).toEqual({});
    store.dispose();
  });

  it("matches serial and concurrent replay across randomized outboxes, retries, and multi-env syncs", async () => {
    const makeRng = (seed: number) => {
      let state = seed >>> 0;
      return (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
      };
    };

    const runScenario = async (seed: number, mode: "concurrent" | "serial") => {
      vi.useFakeTimers();
      try {
        const fixedNow = 1_800_000_000_000;
        vi.setSystemTime(fixedNow);
        const rng = makeRng(seed);
        const rawIds = Array.from({ length: 6 }, (_, index) => `trk_diff_${index + 1}`);
        const scopedTrack = new Map<
          string,
          { readonly envId: "env_a" | "env_b"; readonly rawTrackId: string }
        >();
        const scopedIds: Array<TrackId> = [];
        for (const raw of rawIds) {
          const scopedA = raw as TrackId;
          scopedTrack.set(scopedA, { envId: "env_a", rawTrackId: raw });
          scopedIds.push(scopedA);
          const scopedB = encodeTrackRef("env_b", raw) as TrackId;
          scopedTrack.set(scopedB, { envId: "env_b", rawTrackId: raw });
          scopedIds.push(scopedB);
        }
        const pendingFavorites: Record<string, boolean> = { local_cleanup: true };
        for (const scopedId of scopedIds) {
          if (rng() < 0.45) pendingFavorites[scopedId] = rng() < 0.5;
        }
        const pendingPlays: Array<{
          readonly trackId: TrackId;
          readonly positionMs: number;
          readonly playedAtMs?: number;
        }> = [];
        const playCount = 14 + Math.floor(rng() * 8);
        for (let index = 0; index < playCount; index += 1) {
          const scopedId = scopedIds[Math.floor(rng() * scopedIds.length)]!;
          const positionMs = 1000 + index * 137;
          const legacy = index % 4 === 0;
          pendingPlays.push({
            trackId: scopedId,
            positionMs,
            ...(legacy ? {} : { playedAtMs: fixedNow + index * 1000 }),
          });
        }
        if (rng() < 0.8) {
          pendingPlays.push({
            trackId: "local_cleanup" as TrackId,
            positionMs: 7,
            playedAtMs: fixedNow - 10,
          });
        }

        const favoriteFailurePlan = new Map<string, number>();
        for (const [key, favorite] of Object.entries(pendingFavorites)) {
          if (key === "local_cleanup") continue;
          const scoped = scopedTrack.get(key)!;
          if (rng() < 0.25) {
            favoriteFailurePlan.set(`${scoped.envId}|${scoped.rawTrackId}|${favorite}`, 1);
          }
        }
        const playFailurePlan = new Map<
          string,
          { readonly preFailures: number; readonly postApplyFailure: boolean }
        >();
        for (const play of pendingPlays) {
          const scoped = scopedTrack.get(play.trackId);
          if (scoped === undefined) continue;
          const key = `${scoped.envId}|${scoped.rawTrackId}|${play.positionMs}`;
          if (rng() < 0.3) {
            playFailurePlan.set(key, {
              preFailures: 1,
              postApplyFailure: rng() < 0.25,
            });
          }
        }

        const favorites = new Map<string, Set<string>>([
          ["env_a", new Set()],
          ["env_b", new Set()],
        ]);
        const appliedPlays = new Map<
          string,
          {
            readonly envId: string;
            readonly trackId: string;
            readonly positionMs: number;
            readonly playedAtMs: number;
          }
        >();
        const seenPlayIds = new Set<string>();
        const attemptCounts = new Map<string, number>();
        const postAppliedFailures = new Set<string>();
        let missingClientPlayId = 0;
        const fetch: GraceFetchFn = async (url, init) => {
          const envId = envForUrl(url);
          if (isFavoriteUrl(url)) {
            const rawTrackId = favoriteRawTrackId(url);
            const favorite = init?.method === "PUT";
            const planKey = `${envId}|${rawTrackId}|${favorite}`;
            const count = (attemptCounts.get(planKey) ?? 0) + 1;
            attemptCounts.set(planKey, count);
            const planFailures = favoriteFailurePlan.get(planKey) ?? 0;
            await Promise.resolve();
            if (count <= planFailures) return jsonResponse({ error: "failed" }, 503);
            const set = favorites.get(envId)!;
            if (favorite) set.add(rawTrackId);
            else set.delete(rawTrackId);
            return jsonResponse({ ok: true });
          }
          if (url.includes("/api/history/play")) {
            const body = parsePlayBody(init);
            if (typeof body.clientPlayId !== "string" || body.clientPlayId.length === 0) {
              missingClientPlayId += 1;
              return jsonResponse({ error: "missing clientPlayId" }, 400);
            }
            const planKey = `${envId}|${body.trackId}|${body.positionMs}`;
            const count = (attemptCounts.get(planKey) ?? 0) + 1;
            attemptCounts.set(planKey, count);
            const plan = playFailurePlan.get(planKey);
            await Promise.resolve();
            if (plan !== undefined && count <= plan.preFailures) {
              return jsonResponse({ error: "failed" }, 503);
            }
            const dedupeKey = `${envId}|${body.trackId}|${body.clientPlayId}`;
            if (seenPlayIds.has(dedupeKey)) return jsonResponse({ ok: true });
            seenPlayIds.add(dedupeKey);
            appliedPlays.set(dedupeKey, {
              envId,
              trackId: body.trackId,
              positionMs: body.positionMs,
              playedAtMs: body.playedAtMs ?? -1,
            });
            if (plan?.postApplyFailure === true && !postAppliedFailures.has(planKey)) {
              postAppliedFailures.add(planKey);
              return jsonResponse({ error: "response lost after apply" }, 503);
            }
            return jsonResponse({ ok: true });
          }
          return respondSyncEndpoints(envId, url);
        };
        const rawStorage = makeStorage({
          [STORAGE_KEY_LINKED_ENVIRONMENTS]: linkedEnvsPayload(["env_a", "env_b"]),
          "grace.pendingFavorites.v1": JSON.stringify(pendingFavorites),
          "grace.pendingPlays.v1": JSON.stringify(pendingPlays),
        });
        const store = new GraceClientStore({
          storage: rawStorage,
          audio: makeFakeAudio().host,
          fetch,
          ...(mode === "serial"
            ? { offlineReplayMode: "serial" as const }
            : { offlineReplayConcurrency: 2 + (seed % 3) }),
        });
        for (let cycle = 0; cycle < 12; cycle += 1) {
          await store.syncAll();
          const pendingFav = JSON.parse(
            rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}",
          ) as Record<string, boolean>;
          const pendingPlayList = JSON.parse(
            rawStorage.getItem("grace.pendingPlays.v1") ?? "[]",
          ) as ReadonlyArray<unknown>;
          if (Object.keys(pendingFav).length === 0 && pendingPlayList.length === 0) break;
        }
        expect(missingClientPlayId).toBe(0);
        expect(JSON.parse(rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}")).toEqual({});
        expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([]);

        const serverFavorites = Object.fromEntries(
          [...favorites.entries()].map(([envId, set]) => [envId, [...set].sort()]),
        );
        const expectedFavorites = new Map<string, Set<string>>([
          ["env_a", new Set()],
          ["env_b", new Set()],
        ]);
        for (const [key, favorite] of Object.entries(pendingFavorites)) {
          const scoped = scopedTrack.get(key);
          if (scoped === undefined) continue;
          if (favorite) expectedFavorites.get(scoped.envId)!.add(scoped.rawTrackId);
        }
        const normalizedExpectedFavorites = Object.fromEntries(
          [...expectedFavorites.entries()].map(([envId, set]) => [envId, [...set].sort()]),
        );
        expect(serverFavorites).toEqual(normalizedExpectedFavorites);

        const resolvedPlays = pendingPlays.map((play, index) => {
          const scoped = scopedTrack.get(play.trackId);
          if (scoped === undefined) return null;
          const playedAtMs =
            play.playedAtMs ?? Math.max(0, fixedNow - (pendingPlays.length - index));
          return {
            envId: scoped.envId,
            trackId: scoped.rawTrackId,
            positionMs: play.positionMs,
            playedAtMs,
          };
        });
        const expectedPlays = resolvedPlays
          .filter((play): play is NonNullable<typeof play> => play !== null)
          .sort((a, b) => {
            const left = `${a.envId}|${a.trackId}|${a.playedAtMs}|${a.positionMs}`;
            const right = `${b.envId}|${b.trackId}|${b.playedAtMs}|${b.positionMs}`;
            return left < right ? -1 : left > right ? 1 : 0;
          });
        const actualPlays = [...appliedPlays.values()].sort((a, b) => {
          const left = `${a.envId}|${a.trackId}|${a.playedAtMs}|${a.positionMs}`;
          const right = `${b.envId}|${b.trackId}|${b.playedAtMs}|${b.positionMs}`;
          return left < right ? -1 : left > right ? 1 : 0;
        });
        expect(actualPlays).toEqual(expectedPlays);
        const perTrackOrder = new Map<string, Array<number>>();
        for (const play of appliedPlays.values()) {
          const key = `${play.envId}|${play.trackId}`;
          const list = perTrackOrder.get(key) ?? [];
          list.push(play.positionMs);
          perTrackOrder.set(key, list);
        }
        const expectedPerTrack = new Map<string, Array<number>>();
        for (const play of resolvedPlays) {
          if (play === null) continue;
          const key = `${play.envId}|${play.trackId}`;
          const list = expectedPerTrack.get(key) ?? [];
          list.push(play.positionMs);
          expectedPerTrack.set(key, list);
        }
        expect(Object.fromEntries([...perTrackOrder.entries()].sort())).toEqual(
          Object.fromEntries([...expectedPerTrack.entries()].sort()),
        );
        store.dispose();
        return { serverFavorites, actualPlays };
      } finally {
        vi.useRealTimers();
      }
    };

    for (const seed of [11, 29, 47, 83, 131, 199]) {
      const serial = await runScenario(seed, "serial");
      const concurrent = await runScenario(seed, "concurrent");
      expect(concurrent).toEqual(serial);
    }
  });
});
