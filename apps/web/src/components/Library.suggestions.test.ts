import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Track, TrackId } from "@grace/contracts";
import type { TrackSuggestion } from "@grace/domain";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import {
  Library,
  sameSuggestionsSource,
  scheduleDeferredSuggestions,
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

  it("skips scheduling when suggestions are ineligible", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.stubGlobal("cancelIdleCallback", undefined);
    const source = makeSource();
    const compute = vi.fn(() => [suggestion("a", "First")]);
    const onResult = vi.fn();
    const cleanup = scheduleDeferredSuggestions(false, source, compute, onResult);

    vi.advanceTimersByTime(0);
    expect(compute).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();
    cleanup();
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

  it("renders the Songs view without scoring during initial boot render", () => {
    const tracks = [track("a", "First"), track("b", "Second"), track("c", "Third")];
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
      mlSettings: { smartSuggestions: true },
      telemetryRevision: 1,
      currentTrack: null,
      audio: { isPlaying: false },
      remoteCapabilities: {},
      remoteStatus: "unlinked",
      isScanning: false,
      shuffle: false,
    } as unknown as GracePlayerState;
    const props = {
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
    const suggestSpy = vi.spyOn(player, "getSuggestions");

    const html = renderToStaticMarkup(createElement(Library, props));

    expect(suggestSpy).not.toHaveBeenCalled();
    expect(html).not.toContain("Suggested for now");
    expect(html).toContain("First");
  });
});
