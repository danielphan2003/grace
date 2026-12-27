import type { HistoryMlPriorsResponse, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import type { GraceApiClient } from "./api.ts";
import { PlaybackTelemetryEngine } from "./telemetry.ts";
import { STORAGE_HISTORY_PRIORS } from "./telemetryStorage.ts";
import { makeStorage } from "./test-utils.ts";

const FIXED_NOW_MS = 1_796_880_000_000;
const DEFAULT_REFRESH_INTERVAL_MS = 5 * 60_000;
const FAILURE_RETRY_BACKOFF_MS = 30_000;

const makePriors = (totalPlays: number, trackCount = 2): HistoryMlPriorsResponse => ({
  totalPlays,
  earliestPlayAtMs: FIXED_NOW_MS - 100_000,
  latestPlayAtMs: FIXED_NOW_MS - 1_000 + totalPlays,
  daypartPlays: [1, 0, 0, 0, 0, 0, 0, 0],
  dayOfWeekPlays: [1, 0, 0, 0, 0, 0, 0],
  quarterPlays: [1, 0, 0, 0],
  tracks: Array.from({ length: trackCount }, (_, index) => ({
    trackId: `trk_priors_${index}` as TrackId,
    plays: totalPlays,
    firstPlayedAtMs: FIXED_NOW_MS - 100_000,
    lastPlayedAtMs: FIXED_NOW_MS - 1_000 + totalPlays,
    daypartPlays: [1, 0, 0, 0, 0, 0, 0, 0],
  })),
  artists: [
    {
      artist: "Artist",
      plays: totalPlays,
      lastPlayedAtMs: FIXED_NOW_MS - 1_000 + totalPlays,
    },
  ],
});

const makeApi = (handler: (tzOffsetMin: number) => Promise<HistoryMlPriorsResponse>) => {
  const getHistoryMlPriors = vi.fn(handler);
  return {
    api: { getHistoryMlPriors } as unknown as GraceApiClient,
    getHistoryMlPriors,
  };
};

describe("PlaybackTelemetryEngine history priors refresh throttle", () => {
  it("fetches immediately on cold start even when stored priors already exist", async () => {
    const storage = makeStorage({
      [STORAGE_HISTORY_PRIORS]: JSON.stringify(makePriors(1)),
    });
    const engine = new PlaybackTelemetryEngine({ storage, platform: "mobile" });
    const { api, getHistoryMlPriors } = makeApi(async () => makePriors(2));

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, { nowMs: FIXED_NOW_MS }),
    ).toBe(true);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.getItem(STORAGE_HISTORY_PRIORS) ?? "{}").totalPlays).toBe(2);
  });

  it("throttles repeat calls inside the interval with no fetch, refit, or storage write", async () => {
    const storage = makeStorage();
    const setItemSpy = vi.spyOn(storage, "setItem");
    const engine = new PlaybackTelemetryEngine({ storage, platform: "mobile" });
    let totalPlays = 1;
    const { api, getHistoryMlPriors } = makeApi(async () => makePriors(totalPlays));

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, { nowMs: FIXED_NOW_MS }),
    ).toBe(true);
    const revisionAfterHydrate = engine.getRevision();
    const modelAfterHydrate = engine.getModel();
    const writesAfterHydrate = setItemSpy.mock.calls.length;

    totalPlays = 2;
    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + DEFAULT_REFRESH_INTERVAL_MS - 1,
      }),
    ).toBe(false);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(1);
    expect(engine.getRevision()).toBe(revisionAfterHydrate);
    expect(engine.getModel()).toBe(modelAfterHydrate);
    expect(setItemSpy).toHaveBeenCalledTimes(writesAfterHydrate);
  });

  it("refreshes once the configured minimum interval expires", async () => {
    const storage = makeStorage();
    const engine = new PlaybackTelemetryEngine({ storage, platform: "mobile" });
    let totalPlays = 1;
    const { api, getHistoryMlPriors } = makeApi(async () => makePriors(totalPlays));

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, { nowMs: FIXED_NOW_MS }),
    ).toBe(true);
    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + DEFAULT_REFRESH_INTERVAL_MS - 1,
      }),
    ).toBe(false);

    totalPlays = 2;
    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + DEFAULT_REFRESH_INTERVAL_MS,
      }),
    ).toBe(true);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(2);

    totalPlays = 3;
    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + DEFAULT_REFRESH_INTERVAL_MS + 4_999,
        minRefreshIntervalMs: 5_000,
      }),
    ).toBe(false);
    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + DEFAULT_REFRESH_INTERVAL_MS + 5_000,
        minRefreshIntervalMs: 5_000,
      }),
    ).toBe(true);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(3);
  });

  it("retries failed fetches after a shorter backoff without throwing", async () => {
    const storage = makeStorage();
    const engine = new PlaybackTelemetryEngine({ storage, platform: "mobile" });
    let shouldFail = true;
    const { api, getHistoryMlPriors } = makeApi(async () => {
      if (shouldFail) throw new Error("network down");
      return makePriors(4);
    });

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, { nowMs: FIXED_NOW_MS }),
    ).toBe(false);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(1);

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + FAILURE_RETRY_BACKOFF_MS - 1,
      }),
    ).toBe(false);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(1);

    shouldFail = false;
    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + FAILURE_RETRY_BACKOFF_MS,
      }),
    ).toBe(true);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(2);

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + FAILURE_RETRY_BACKOFF_MS + DEFAULT_REFRESH_INTERVAL_MS - 1,
      }),
    ).toBe(false);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(2);
  });

  it("refetches immediately when the timezone offset changes", async () => {
    const storage = makeStorage();
    const engine = new PlaybackTelemetryEngine({ storage, platform: "mobile" });
    const tzSpy = vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(60);
    try {
      let totalPlays = 1;
      const { api, getHistoryMlPriors } = makeApi(async () => makePriors(totalPlays));

      expect(
        await engine.hydrateFromHistoryPriors(api, undefined, undefined, { nowMs: FIXED_NOW_MS }),
      ).toBe(true);
      expect(getHistoryMlPriors).toHaveBeenLastCalledWith(-60);

      tzSpy.mockReturnValue(120);
      totalPlays = 2;
      expect(
        await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
          nowMs: FIXED_NOW_MS + 1_000,
        }),
      ).toBe(true);
      expect(getHistoryMlPriors).toHaveBeenCalledTimes(2);
      expect(getHistoryMlPriors).toHaveBeenLastCalledWith(-120);

      expect(
        await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
          nowMs: FIXED_NOW_MS + 2_000,
        }),
      ).toBe(false);
      expect(getHistoryMlPriors).toHaveBeenCalledTimes(2);
    } finally {
      tzSpy.mockRestore();
    }
  });

  it("bypasses the throttle when forced", async () => {
    const storage = makeStorage();
    const engine = new PlaybackTelemetryEngine({ storage, platform: "mobile" });
    let totalPlays = 1;
    const { api, getHistoryMlPriors } = makeApi(async () => makePriors(totalPlays));

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, { nowMs: FIXED_NOW_MS }),
    ).toBe(true);
    totalPlays = 2;
    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + 1_000,
        force: true,
      }),
    ).toBe(true);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent calls through the existing in-flight promise even when forced", async () => {
    const storage = makeStorage();
    const engine = new PlaybackTelemetryEngine({ storage, platform: "mobile" });
    let resolvePriors: ((priors: HistoryMlPriorsResponse) => void) | undefined;
    const pending = new Promise<HistoryMlPriorsResponse>((resolve) => {
      resolvePriors = resolve;
    });
    const { api, getHistoryMlPriors } = makeApi(() => pending);

    const first = engine.hydrateFromHistoryPriors(api, undefined, undefined, {
      nowMs: FIXED_NOW_MS,
    });
    const second = engine.hydrateFromHistoryPriors(api, undefined, undefined, {
      nowMs: FIXED_NOW_MS + 1_000,
      force: true,
    });
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(1);
    resolvePriors?.(makePriors(3));
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(1);
  });

  it("returns false without refitting or persisting when the refreshed payload is unchanged", async () => {
    const storage = makeStorage();
    const setItemSpy = vi.spyOn(storage, "setItem");
    const engine = new PlaybackTelemetryEngine({ storage, platform: "mobile" });
    const { api, getHistoryMlPriors } = makeApi(async () => makePriors(2));

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, { nowMs: FIXED_NOW_MS }),
    ).toBe(true);
    const revision = engine.getRevision();
    const model = engine.getModel();
    const writes = setItemSpy.mock.calls.length;

    expect(
      await engine.hydrateFromHistoryPriors(api, undefined, undefined, {
        nowMs: FIXED_NOW_MS + DEFAULT_REFRESH_INTERVAL_MS,
      }),
    ).toBe(false);
    expect(getHistoryMlPriors).toHaveBeenCalledTimes(2);
    expect(engine.getRevision()).toBe(revision);
    expect(engine.getModel()).toBe(model);
    expect(setItemSpy).toHaveBeenCalledTimes(writes);
  });
});
