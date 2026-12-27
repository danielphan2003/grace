import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Track, TrackId } from "@grace/contracts";
import type { TrackSuggestion } from "@grace/domain";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import {
  Library,
  resolveSuggestionPicks,
  sameSuggestionsSource,
  scheduleDeferredSuggestions,
  validateStaleSuggestionPicks,
  type Props,
  type SuggestionsResult,
  type SuggestionsSource,
} from "./Library.tsx";

vi.mock("./CoverArt.tsx", () => ({
  CoverArt: () => null,
}));

const tid = (id: string) => id as TrackId;

const track = (id: string, title: string): Track => ({
  id: tid(id),
  title,
  artist: "Artist",
  album: "Album",
  durationMs: 180_000,
  sizeBytes: 1_000,
  codec: "flac",
  hasLyrics: false,
  updatedAtMs: 0,
});

const suggestion = (id: string, title: string): TrackSuggestion<Track> => ({
  track: track(id, title),
  score: 1,
  suggestionScore: 1,
  shuffleScore: 1,
  skipProbability: 0,
  confidence: 1,
  tag: "Now",
  reasons: [],
});

const pickFor = (candidate: Track, tag = "Now"): TrackSuggestion<Track> => ({
  track: candidate,
  score: 1,
  suggestionScore: 1,
  shuffleScore: 1,
  skipProbability: 0,
  confidence: 1,
  tag,
  reasons: [],
});

function makeSource(overrides: Partial<SuggestionsSource> = {}): SuggestionsSource {
  return {
    tracks: [],
    favoriteIds: new Set<TrackId>(),
    favoriteAddedAtMs: new Map<TrackId, number>(),
    mlSettings: { smartSuggestions: true } as GracePlayerState["mlSettings"],
    telemetryRevision: 1,
    currentTrackId: null,
    ...overrides,
  };
}

function stubIdleCallback() {
  const callbacks = new Map<number, () => void>();
  let nextHandle = 0;
  const cancelIdleCallback = vi.fn((handle: number) => {
    callbacks.delete(handle);
  });
  const requestIdleCallback = vi.fn(
    (callback: () => void, _options?: { readonly timeout?: number }) => {
      nextHandle += 1;
      callbacks.set(nextHandle, callback);
      return nextHandle;
    },
  );
  vi.stubGlobal("requestIdleCallback", requestIdleCallback);
  vi.stubGlobal("cancelIdleCallback", cancelIdleCallback);
  return { callbacks, requestIdleCallback, cancelIdleCallback };
}

function stubDocumentVisibility(initialHidden: boolean) {
  const listeners = new Set<() => void>();
  const doc = {
    hidden: initialHidden,
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "visibilitychange") listeners.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "visibilitychange") listeners.delete(listener);
    }),
  };
  vi.stubGlobal("document", doc);
  const setHidden = (hidden: boolean) => {
    doc.hidden = hidden;
    for (const listener of listeners) listener();
  };
  return { doc, listeners, setHidden };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("deferred Library suggestions", () => {
  it("does not compute during the call and emits picks after the idle callback", () => {
    const { callbacks, requestIdleCallback } = stubIdleCallback();
    const source = makeSource();
    const picks = [suggestion("a", "First"), suggestion("b", "Second")];
    const compute = vi.fn(() => picks);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, source, compute, onResult);

    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(compute).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();

    const callback = callbacks.values().next().value;
    expect(callback).toBeDefined();
    callback?.();

    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith({ ...source, picks });
    cleanup();
  });

  it("falls back to a zero-delay timer and still defers scoring", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.stubGlobal("cancelIdleCallback", undefined);
    const source = makeSource();
    const picks = [suggestion("a", "First")];
    const compute = vi.fn(() => picks);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, source, compute, onResult);

    expect(compute).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith({ ...source, picks });
    cleanup();
  });

  it("prefers the idle callback without also scheduling a fallback timer", () => {
    const { callbacks, requestIdleCallback, cancelIdleCallback } = stubIdleCallback();
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    const source = makeSource();
    const compute = vi.fn(() => [suggestion("a", "First")]);
    const cleanup = scheduleDeferredSuggestions(true, source, compute, vi.fn());

    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(timerSpy).not.toHaveBeenCalled();
    const [handle, callback] = [...callbacks.entries()][0]!;
    cleanup();

    expect(cancelIdleCallback).toHaveBeenCalledWith(handle);
    callback();
    expect(compute).not.toHaveBeenCalled();
  });

  it("cancels pending work on cleanup and never computes after unmount", () => {
    const { callbacks, cancelIdleCallback } = stubIdleCallback();
    const source = makeSource();
    const compute = vi.fn(() => [suggestion("a", "First")]);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, source, compute, onResult);
    const [handle, callback] = [...callbacks.entries()][0]!;

    cleanup();

    expect(cancelIdleCallback).toHaveBeenCalledWith(handle);
    callback();
    expect(compute).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();
  });

  it("cancels the fallback timer on cleanup and never computes after unmount", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.stubGlobal("cancelIdleCallback", undefined);
    const compute = vi.fn(() => [suggestion("a", "First")]);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, makeSource(), compute, onResult);

    expect(vi.getTimerCount()).toBe(1);
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(0);
    expect(compute).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();
  });

  it("skips scheduling when suggestions are ineligible", () => {
    vi.useFakeTimers();
    const { requestIdleCallback, cancelIdleCallback } = stubIdleCallback();
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    const source = makeSource();
    const compute = vi.fn(() => [suggestion("a", "First")]);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(false, source, compute, onResult);

    expect(requestIdleCallback).not.toHaveBeenCalled();
    expect(timerSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(compute).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();
    cleanup();
    expect(cancelIdleCallback).not.toHaveBeenCalled();
  });

  it("recomputes when dependencies change and marks the previous result stale", () => {
    const { callbacks } = stubIdleCallback();
    const firstSource = makeSource({ telemetryRevision: 1 });
    const secondSource = makeSource({
      tracks: [track("a", "First"), track("b", "Second"), track("c", "Third")],
      favoriteIds: new Set<TrackId>([tid("a")]),
      telemetryRevision: 2,
    });
    const oldResult: SuggestionsResult = {
      ...firstSource,
      picks: [suggestion("a", "First")],
    };
    expect(sameSuggestionsSource(oldResult, firstSource)).toBe(true);
    expect(sameSuggestionsSource(oldResult, secondSource)).toBe(false);

    const compute = vi.fn(() => [suggestion("b", "Updated")]);
    const onResult = vi.fn();
    const cleanupFirst = scheduleDeferredSuggestions(true, firstSource, compute, onResult);
    const firstCallback = [...callbacks.values()][0]!;
    cleanupFirst();
    const cleanupSecond = scheduleDeferredSuggestions(true, secondSource, compute, onResult);
    firstCallback();
    expect(compute).not.toHaveBeenCalled();

    const secondCallback = [...callbacks.values()][0]!;
    secondCallback();
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith({
      ...secondSource,
      picks: [suggestion("b", "Updated")],
    });
    cleanupSecond();
  });

  it("cancels idle callbacks across rapid dependency toggles and emits only the latest result", () => {
    const { callbacks, cancelIdleCallback } = stubIdleCallback();
    const sourceA = makeSource({ telemetryRevision: 1 });
    const sourceB = makeSource({ favoriteIds: new Set<TrackId>([tid("a")]), telemetryRevision: 2 });
    const sourceC = makeSource({ telemetryRevision: 3 });
    const picksC = [suggestion("c", "Latest")];
    const compute = vi.fn(() => picksC);
    const onResult = vi.fn();

    const cleanupA = scheduleDeferredSuggestions(true, sourceA, compute, onResult);
    const [handleA, callbackA] = [...callbacks.entries()][0]!;
    cleanupA();
    const cleanupB = scheduleDeferredSuggestions(false, sourceB, compute, onResult);
    cleanupB();
    const cleanupC = scheduleDeferredSuggestions(true, sourceC, compute, onResult);

    expect(cancelIdleCallback).toHaveBeenCalledWith(handleA);
    expect(compute).not.toHaveBeenCalled();
    callbackA();
    expect(compute).not.toHaveBeenCalled();

    const callbackC = [...callbacks.values()][0]!;
    callbackC();
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith({ ...sourceC, picks: picksC });
    cleanupC();
  });

  it("swallows scoring failures, reports them, and never emits a result", () => {
    const { callbacks } = stubIdleCallback();
    const failure = new Error("scoring failed");
    const compute = vi.fn(() => {
      throw failure;
    });
    const onResult = vi.fn();
    const onError = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, makeSource(), compute, onResult, onError);
    const callback = [...callbacks.values()][0]!;

    expect(() => callback()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(onResult).not.toHaveBeenCalled();
    cleanup();
  });

  it("swallows fallback timer scoring failures without an error callback", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.stubGlobal("cancelIdleCallback", undefined);
    const compute = vi.fn(() => {
      throw new Error("scoring failed");
    });
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, makeSource(), compute, onResult);

    expect(() => vi.advanceTimersByTime(0)).not.toThrow();
    expect(onResult).not.toHaveBeenCalled();
    cleanup();
  });

  it("waits for visibility before scoring and does not rescore when visibility returns after completion", () => {
    const { callbacks, requestIdleCallback } = stubIdleCallback();
    const { doc, listeners, setHidden } = stubDocumentVisibility(true);
    const source = makeSource();
    const picks = [suggestion("a", "First")];
    const compute = vi.fn(() => picks);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, source, compute, onResult);

    expect(requestIdleCallback).not.toHaveBeenCalled();
    expect(compute).not.toHaveBeenCalled();
    expect(doc.addEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(listeners.size).toBe(1);

    setHidden(false);
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    const callback = [...callbacks.values()][0]!;
    callback();
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith({ ...source, picks });
    expect(listeners.size).toBe(0);

    setHidden(true);
    setHidden(false);
    expect(requestIdleCallback).toHaveBeenCalledTimes(1);
    expect(compute).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it("cancels pending idle work on hide and ignores the canceled callback after visible reschedule", () => {
    const { callbacks, cancelIdleCallback } = stubIdleCallback();
    const { setHidden } = stubDocumentVisibility(false);
    const source = makeSource();
    const compute = vi.fn(() => [suggestion("a", "First")]);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, source, compute, onResult);
    const [firstHandle, firstCallback] = [...callbacks.entries()][0]!;

    setHidden(true);
    expect(cancelIdleCallback).toHaveBeenCalledWith(firstHandle);
    setHidden(false);
    expect(callbacks.size).toBe(1);
    firstCallback();
    expect(compute).not.toHaveBeenCalled();

    const secondCallback = [...callbacks.values()][0]!;
    secondCallback();
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it("skips fallback timers while hidden and schedules them when visible", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.stubGlobal("cancelIdleCallback", undefined);
    const { setHidden } = stubDocumentVisibility(true);
    const source = makeSource();
    const picks = [suggestion("a", "First")];
    const compute = vi.fn(() => picks);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, source, compute, onResult);

    expect(vi.getTimerCount()).toBe(0);
    setHidden(false);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(0);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith({ ...source, picks });
    cleanup();
  });

  it("keeps validated stale picks when a later scoring pass throws without an error handler", () => {
    const { callbacks } = stubIdleCallback();
    const tracks = [track("a", "First"), track("b", "Second"), track("c", "Third")];
    const priorResult: SuggestionsResult = {
      ...makeSource({ tracks, telemetryRevision: 1 }),
      picks: [pickFor(tracks[0]!, "Fresh favorite"), pickFor(tracks[1]!, "Matches vibe")],
    };
    const currentSource = makeSource({
      tracks,
      favoriteIds: new Set<TrackId>([tid("a")]),
      telemetryRevision: 2,
    });
    let result: SuggestionsResult | null = priorResult;
    const compute = vi.fn(() => {
      throw new Error("scoring failed");
    });
    const cleanup = scheduleDeferredSuggestions(true, currentSource, compute, (next) => {
      result = next;
    });
    const callback = [...callbacks.values()][0]!;

    expect(() => callback()).not.toThrow();
    expect(compute).toHaveBeenCalledTimes(1);
    expect(result).toBe(priorResult);
    expect(
      resolveSuggestionPicks(result, currentSource, true)?.map((pick) => pick.track.id),
    ).toEqual([tid("a"), tid("b")]);
    cleanup();
  });

  it("does not retry or emit after a scoring error when visibility changes", () => {
    const { callbacks } = stubIdleCallback();
    const { setHidden } = stubDocumentVisibility(false);
    const failure = new Error("scoring failed");
    const compute = vi.fn(() => {
      throw failure;
    });
    const onResult = vi.fn();
    const onError = vi.fn();
    const cleanup = scheduleDeferredSuggestions(true, makeSource(), compute, onResult, onError);
    const callback = [...callbacks.values()][0]!;

    callback();
    expect(onError).toHaveBeenCalledWith(failure);
    expect(compute).toHaveBeenCalledTimes(1);

    setHidden(true);
    setHidden(false);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).not.toHaveBeenCalled();
    cleanup();
  });

  it("discards a result when cleanup runs during scoring", () => {
    const { callbacks } = stubIdleCallback();
    let cleanup = () => {};
    const compute = vi.fn(() => {
      cleanup();
      return [suggestion("a", "First")];
    });
    const onResult = vi.fn();
    cleanup = scheduleDeferredSuggestions(true, makeSource(), compute, onResult);
    const callback = [...callbacks.values()][0]!;

    callback();
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onResult).not.toHaveBeenCalled();
  });

  it("matches every suggestion input by reference or value", () => {
    const base = makeSource();
    expect(sameSuggestionsSource(null, base)).toBe(false);
    expect(sameSuggestionsSource({ ...base }, base)).toBe(true);
    const variants: ReadonlyArray<Partial<SuggestionsSource>> = [
      { tracks: [track("x", "X")] },
      { favoriteIds: new Set<TrackId>([tid("x")]) },
      { favoriteAddedAtMs: new Map<TrackId, number>([[tid("x"), 1]]) },
      { mlSettings: { smartSuggestions: false } as GracePlayerState["mlSettings"] },
      { telemetryRevision: 2 },
      { currentTrackId: tid("x") },
    ];
    for (const variant of variants) {
      expect(sameSuggestionsSource({ ...base }, { ...base, ...variant })).toBe(false);
    }
  });

  it("renders fresh picks and hides empty or disabled results", () => {
    const tracks = [track("a", "First"), track("b", "Second"), track("c", "Third")];
    const source = makeSource({ tracks });
    const picks = [pickFor(tracks[0]!), pickFor(tracks[1]!)];
    const result: SuggestionsResult = { ...source, picks };

    expect(resolveSuggestionPicks(result, source, true)).toBe(picks);
    expect(resolveSuggestionPicks(result, source, false)).toBeNull();
    expect(resolveSuggestionPicks(null, source, true)).toBeNull();
    expect(resolveSuggestionPicks({ ...source, picks: [] }, source, true)).toBeNull();
  });

  it("keeps validated stale picks visible while favorites and telemetry recalculate", () => {
    const tracks = [track("a", "First"), track("b", "Second"), track("c", "Third")];
    const staleResult: SuggestionsResult = {
      ...makeSource({ tracks, telemetryRevision: 1 }),
      picks: [
        pickFor(tracks[0]!, "Fresh favorite"),
        pickFor(tracks[1]!, "Favorite pick"),
        pickFor(tracks[2]!, "Matches vibe"),
      ],
    };
    const currentSource = makeSource({
      tracks,
      favoriteIds: new Set<TrackId>([tid("b")]),
      favoriteAddedAtMs: new Map<TrackId, number>([[tid("b"), 2]]),
      telemetryRevision: 2,
    });

    expect(sameSuggestionsSource(staleResult, currentSource)).toBe(false);
    const picks = resolveSuggestionPicks(staleResult, currentSource, true);
    expect(picks?.map((pick) => pick.track.id)).toEqual([tid("b"), tid("c")]);
    expect(picks?.[0]?.track).toBe(tracks[1]);
    expect(picks?.[0]?.tag).toBe("Favorite pick");
    expect(picks?.[1]?.track).toBe(tracks[2]);
  });

  it("validates stale picks against current tracks, remaps identities, and drops the current track", () => {
    const oldTracks = [track("a", "First"), track("b", "Second"), track("c", "Third")];
    const currentTracks = [
      { ...oldTracks[1]!, title: "Second (updated)" },
      { ...oldTracks[2]!, title: "Third (updated)" },
    ];
    const staleResult: SuggestionsResult = {
      ...makeSource({ tracks: oldTracks, telemetryRevision: 1 }),
      picks: [pickFor(oldTracks[0]!), pickFor(oldTracks[1]!), pickFor(oldTracks[2]!)],
    };
    const currentSource = makeSource({
      tracks: currentTracks,
      currentTrackId: tid("c"),
      telemetryRevision: 2,
    });

    const picks = resolveSuggestionPicks(staleResult, currentSource, true);
    expect(picks).toHaveLength(1);
    expect(picks?.[0]?.track).toBe(currentTracks[0]);
    expect(picks?.[0]?.track.title).toBe("Second (updated)");
  });

  it("deduplicates stale picks and caps them at the suggestion limit", () => {
    const tracks = Array.from({ length: 8 }, (_, index) => track(`t${index}`, `Track ${index}`));
    const staleSource = makeSource({ tracks: [...tracks] });
    const staleResult: SuggestionsResult = {
      ...staleSource,
      picks: [
        pickFor(tracks[0]!),
        pickFor(tracks[0]!),
        ...tracks.slice(1).map((candidate) => pickFor(candidate)),
      ],
    };
    const currentSource = makeSource({ tracks });

    const picks = validateStaleSuggestionPicks(staleResult.picks, currentSource);
    expect(picks.map((pick) => pick.track.id)).toEqual([
      tid("t0"),
      tid("t1"),
      tid("t2"),
      tid("t3"),
      tid("t4"),
      tid("t5"),
    ]);
  });

  it("hides stale picks when none intersect the current catalog or suggestions are disabled", () => {
    const oldTracks = [track("a", "First"), track("b", "Second"), track("c", "Third")];
    const currentTracks = [track("x", "Other")];
    const staleResult: SuggestionsResult = {
      ...makeSource({ tracks: oldTracks, telemetryRevision: 1 }),
      picks: [pickFor(oldTracks[0]!), pickFor(oldTracks[1]!)],
    };
    const currentSource = makeSource({ tracks: currentTracks, telemetryRevision: 2 });

    expect(resolveSuggestionPicks(staleResult, currentSource, true)).toBeNull();
    expect(resolveSuggestionPicks(staleResult, makeSource({ tracks: [] }), true)).toBeNull();
    expect(
      resolveSuggestionPicks(
        { ...makeSource({ tracks: currentTracks }), picks: [pickFor(currentTracks[0]!)] },
        makeSource({ tracks: currentTracks }),
        false,
      ),
    ).toBeNull();
  });

  it("renders the Songs view without scoring during initial boot render", () => {
    const tracks = [track("a", "First"), track("b", "Second"), track("c", "Third")];
    const props = makeProps({ tracks });
    const suggestSpy = vi.spyOn(player, "getSuggestions");

    const html = renderToStaticMarkup(createElement(Library, props));

    expect(suggestSpy).not.toHaveBeenCalled();
    expect(html).not.toContain("Suggested for now");
    expect(html).toContain("First");
  });

  it("does not score during SSR when suggestions are disabled or the library is empty", () => {
    const suggestSpy = vi.spyOn(player, "getSuggestions");

    const disabledHtml = renderToStaticMarkup(
      createElement(
        Library,
        makeProps({
          tracks: [track("a", "First"), track("b", "Second"), track("c", "Third")],
          mlSettings: { smartSuggestions: false } as GracePlayerState["mlSettings"],
        }),
      ),
    );
    const emptyHtml = renderToStaticMarkup(createElement(Library, makeProps({ tracks: [] })));

    expect(suggestSpy).not.toHaveBeenCalled();
    expect(disabledHtml).not.toContain("Suggested for now");
    expect(emptyHtml).not.toContain("Suggested for now");
  });
});

interface MakePropsState {
  readonly tracks: ReadonlyArray<Track>;
  readonly mlSettings?: GracePlayerState["mlSettings"];
}

function makeProps(overrides: MakePropsState): Props {
  const tracks = overrides.tracks;
  const state = {
    tracks,
    favoriteIds: new Set<TrackId>(),
    favoriteAddedAtMs: new Map<TrackId, number>(),
    pinned: new Set<TrackId>(),
    pinning: new Set<TrackId>(),
    recentTrackIds: [],
    searchIndex: new Map<TrackId, string>(),
    environmentFilter: "all",
    trackEnvironments: new Map(),
    memories: [],
    environments: [],
    effectiveCapabilities: { recognition: false },
    unavailableTrackIds: new Set<TrackId>(),
    offlinePolicy: "custom",
    offlineProgress: { active: false, total: 0, completed: 0, failed: 0 },
    mlSettings: overrides.mlSettings ?? { smartSuggestions: true },
    telemetryRevision: 1,
    currentTrack: null,
    audio: { isPlaying: false },
    remoteCapabilities: {},
    remoteStatus: "unlinked",
    isScanning: false,
    shuffle: false,
  } as unknown as GracePlayerState;
  return {
    state,
    mobile: false,
    hidden: false,
    tab: "Songs",
    sort: "Newest",
    group: null,
    search: false,
    query: "",
    lyricMatches: [],
    selection: [],
    positions: new Map(),
    input: { current: null },
    settingsButton: { current: null },
    back: () => {},
    onSearch: () => {},
    onFilter: () => {},
    onQuery: () => {},
    onAlbum: () => {},
    toggle: () => {},
    onSettings: () => {},
    onConnectServer: () => {},
    onOfflinePolicy: () => {},
    onSort: () => {},
    onSong: () => {},
    onMemory: () => {},
  } satisfies Props;
}
