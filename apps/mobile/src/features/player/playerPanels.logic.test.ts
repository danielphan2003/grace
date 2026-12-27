import { DEFAULT_LYRICS_PREFS, type GraceClientSnapshot } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildPlayerQueueListItems,
  createTrackFavoriteSelector,
  resolvePlayerQueueReorder,
  resolvePlayerQueueRowMutation,
  selectPlayerLyricsViewState,
  selectPlayerQueueListState,
} from "./playerPanels.logic.ts";

function makeTrack(id: string): Track {
  return {
    id: id as TrackId,
    title: `Song ${id}`,
    artist: "Artist",
    album: "Album",
    durationMs: 200_000,
    sizeBytes: 30_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_000,
  };
}

function makeSnapshot(overrides: Partial<GraceClientSnapshot> = {}): GraceClientSnapshot {
  return {
    favoriteIds: new Set<TrackId>(),
    environments: [],
    queue: [],
    queueIndex: 0,
    lyrics: null,
    lyricsStatus: "idle",
    lyricsOffsetMs: 0,
    lyricsPrefs: DEFAULT_LYRICS_PREFS,
    audio: { isPlaying: false } as GraceClientSnapshot["audio"],
    ...overrides,
  } as GraceClientSnapshot;
}

function shallowEqualRecord<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a) as Array<keyof T>;
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.is(a[key], b[key]));
}

function createQueueItemsMemo() {
  let cachedKey: {
    readonly upcoming: ReadonlyArray<Track>;
    readonly queueIndex: number;
    readonly queueLength: number;
    readonly themeKey: string;
  } | null = null;
  let cachedItems: ReturnType<typeof buildPlayerQueueListItems> | null = null;
  let lastQueue: GraceClientSnapshot["queue"] | null = null;
  let lastQueueIndex = Number.NaN;
  let lastUpcoming: ReadonlyArray<Track> = [];
  return (snapshot: GraceClientSnapshot) => {
    const selection = selectPlayerQueueListState(snapshot);
    const envStateKey = selection.environments.map((e) => `${e.id}:${e.status}`).join(",");
    const themeKey = `d:#000000:${envStateKey}`;
    if (lastQueue !== snapshot.queue || lastQueueIndex !== snapshot.queueIndex) {
      lastQueue = snapshot.queue;
      lastQueueIndex = snapshot.queueIndex;
      lastUpcoming = snapshot.queue.slice(snapshot.queueIndex + 1);
    }
    if (
      cachedKey !== null &&
      cachedItems !== null &&
      cachedKey.upcoming === lastUpcoming &&
      cachedKey.queueIndex === snapshot.queueIndex &&
      cachedKey.queueLength === snapshot.queue.length &&
      cachedKey.themeKey === themeKey
    ) {
      return cachedItems;
    }
    cachedKey = {
      upcoming: lastUpcoming,
      queueIndex: snapshot.queueIndex,
      queueLength: snapshot.queue.length,
      themeKey,
    };
    cachedItems = buildPlayerQueueListItems(cachedKey);
    return cachedItems;
  };
}

describe("playerPanels selectors", () => {
  it("keeps the queue selection stable across unrelated fields and favorite toggles", () => {
    const favoriteIds = new Set<TrackId>(["t1" as TrackId]);
    const environments: GraceClientSnapshot["environments"] = [];
    const first = makeSnapshot({ favoriteIds, environments });
    const unrelated = makeSnapshot({
      favoriteIds,
      environments,
      queue: [makeTrack("t1")],
      queueIndex: 0,
      currentTrack: makeTrack("t1"),
      lyricsStatus: "loading",
      telemetryRevision: 3,
    });

    expect(
      shallowEqualRecord(selectPlayerQueueListState(first), selectPlayerQueueListState(unrelated)),
    ).toBe(true);

    const favoriteChanged = makeSnapshot({
      favoriteIds: new Set<TrackId>(["t1" as TrackId, "t2" as TrackId]),
      environments,
    });
    expect(
      shallowEqualRecord(
        selectPlayerQueueListState(first),
        selectPlayerQueueListState(favoriteChanged),
      ),
    ).toBe(true);

    const environmentsChanged = makeSnapshot({
      favoriteIds,
      environments: [...environments],
    });
    expect(
      shallowEqualRecord(
        selectPlayerQueueListState(first),
        selectPlayerQueueListState(environmentsChanged),
      ),
    ).toBe(false);
  });

  it("updates per-row favorite selectors independently of the queue selection", () => {
    const t1 = "t1" as TrackId;
    const t2 = "t2" as TrackId;
    const environments: GraceClientSnapshot["environments"] = [];
    const first = makeSnapshot({ favoriteIds: new Set<TrackId>([t1]), environments });
    const toggled = makeSnapshot({ favoriteIds: new Set<TrackId>(), environments });
    const selectT1Favorite = createTrackFavoriteSelector(t1);
    const selectT2Favorite = createTrackFavoriteSelector(t2);

    expect(selectT1Favorite(first)).toBe(true);
    expect(selectT1Favorite(toggled)).toBe(false);
    expect(selectT2Favorite(first)).toBe(false);
    expect(selectT2Favorite(toggled)).toBe(false);
    expect(
      shallowEqualRecord(selectPlayerQueueListState(first), selectPlayerQueueListState(toggled)),
    ).toBe(true);
  });

  it("keeps the lyrics selection stable across unrelated snapshot fields", () => {
    const prefs = DEFAULT_LYRICS_PREFS;
    const first = makeSnapshot({ lyricsPrefs: prefs });
    const unrelated = makeSnapshot({
      lyricsPrefs: prefs,
      tracks: [makeTrack("t1")],
      queue: [makeTrack("t2")],
      favoriteIds: new Set<TrackId>(["t1" as TrackId]),
      telemetryRevision: 7,
      audio: { isPlaying: false, positionMs: 90_000 } as GraceClientSnapshot["audio"],
    });

    expect(
      shallowEqualRecord(
        selectPlayerLyricsViewState(first),
        selectPlayerLyricsViewState(unrelated),
      ),
    ).toBe(true);

    const playing = makeSnapshot({
      lyricsPrefs: prefs,
      audio: { isPlaying: true } as GraceClientSnapshot["audio"],
    });
    expect(
      shallowEqualRecord(selectPlayerLyricsViewState(first), selectPlayerLyricsViewState(playing)),
    ).toBe(false);

    const offsetChanged = makeSnapshot({ lyricsPrefs: prefs, lyricsOffsetMs: 250 });
    expect(
      shallowEqualRecord(
        selectPlayerLyricsViewState(first),
        selectPlayerLyricsViewState(offsetChanged),
      ),
    ).toBe(false);

    const statusChanged = makeSnapshot({ lyricsPrefs: prefs, lyricsStatus: "error" });
    expect(
      shallowEqualRecord(
        selectPlayerLyricsViewState(first),
        selectPlayerLyricsViewState(statusChanged),
      ),
    ).toBe(false);
  });
});

describe("playerPanels queue list", () => {
  it("builds occurrence-keyed rows without favorite state", () => {
    const tracks = [makeTrack("t1"), makeTrack("t2"), makeTrack("t1")];
    const items = buildPlayerQueueListItems({
      upcoming: tracks,
      queueIndex: 0,
      queueLength: 4,
      themeKey: "d:#111111:",
    });

    expect(items.map((item) => item.key)).toEqual(["header", "t1#1", "t2#1", "t1#2"]);
    const header = items[0]!;
    if (header.type !== "header") throw new Error("expected header");
    expect(header.data).toEqual({ count: 3, totalMs: 600_000, themeKey: "d:#111111:" });

    const first = items[1]!;
    if (first.type !== "item") throw new Error("expected item");
    expect(first.data).toMatchObject({
      occurrence: 0,
      realIdx: 1,
      queueIndex: 0,
      canMoveUp: false,
      canMoveDown: true,
    });
    expect("isFavorite" in first.data).toBe(false);

    const third = items[3]!;
    if (third.type !== "item") throw new Error("expected item");
    expect(third.data.occurrence).toBe(1);
    expect(third.data.realIdx).toBe(3);
    expect(third.data.canMoveUp).toBe(true);
    expect(third.data.canMoveDown).toBe(false);
  });

  it("keeps queue item array and row data identity across favorite toggles", () => {
    const tracks = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const environments: GraceClientSnapshot["environments"] = [];
    const first = makeSnapshot({
      favoriteIds: new Set<TrackId>(),
      environments,
      queue: tracks,
      queueIndex: 0,
    });
    const favoriteChanged = makeSnapshot({
      favoriteIds: new Set<TrackId>([tracks[1]!.id]),
      environments,
      queue: tracks,
      queueIndex: 0,
    });
    const selectItems = createQueueItemsMemo();

    const before = selectItems(first);
    const after = selectItems(favoriteChanged);

    expect(after).toBe(before);
    expect(after[1]).toBe(before[1]);
    expect(after[1]!.data).toBe(before[1]!.data);
    expect(createTrackFavoriteSelector(tracks[1]!.id)(first)).toBe(false);
    expect(createTrackFavoriteSelector(tracks[1]!.id)(favoriteChanged)).toBe(true);
  });

  it("resolves row actions against the live queue after reorder and advance", () => {
    const a = makeTrack("a");
    const b = makeTrack("b");
    const c = makeTrack("c");
    const d = makeTrack("d");
    const rowB = { trackId: b.id, occurrence: 0 };
    const initial = { queue: [a, b, c, d], queueIndex: 0 };

    expect(resolvePlayerQueueRowMutation(initial, rowB, "jump")).toEqual({
      kind: "jump",
      index: 1,
    });
    expect(resolvePlayerQueueRowMutation(initial, rowB, "remove")).toEqual({
      kind: "remove",
      index: 1,
    });
    expect(resolvePlayerQueueRowMutation(initial, rowB, "down")).toEqual({
      kind: "move",
      fromIndex: 1,
      toIndex: 2,
    });
    expect(resolvePlayerQueueRowMutation(initial, rowB, "up")).toBeNull();
    expect(resolvePlayerQueueRowMutation(initial, rowB, "play_next")).toBeNull();

    const moved = { queue: [a, c, d, b], queueIndex: 0 };
    expect(resolvePlayerQueueRowMutation(moved, rowB, "jump")).toEqual({
      kind: "jump",
      index: 3,
    });
    expect(resolvePlayerQueueRowMutation(moved, rowB, "remove")).toEqual({
      kind: "remove",
      index: 3,
    });
    expect(resolvePlayerQueueRowMutation(moved, rowB, "up")).toEqual({
      kind: "move",
      fromIndex: 3,
      toIndex: 2,
    });
    expect(resolvePlayerQueueRowMutation(moved, rowB, "down")).toBeNull();
    expect(resolvePlayerQueueRowMutation(moved, rowB, "play_next")).toEqual({
      kind: "move",
      fromIndex: 3,
      toIndex: 1,
    });

    const advanced = { queue: [a, c, d, b], queueIndex: 2 };
    expect(resolvePlayerQueueRowMutation(advanced, rowB, "jump")).toEqual({
      kind: "jump",
      index: 3,
    });
    expect(resolvePlayerQueueRowMutation(advanced, rowB, "play_next")).toBeNull();
    expect(
      resolvePlayerQueueRowMutation(advanced, { trackId: a.id, occurrence: 0 }, "jump"),
    ).toBeNull();

    const duplicates = { queue: [a, b, b, c], queueIndex: 0 };
    expect(
      resolvePlayerQueueRowMutation(duplicates, { trackId: b.id, occurrence: 0 }, "jump"),
    ).toEqual({ kind: "jump", index: 1 });
    expect(
      resolvePlayerQueueRowMutation(duplicates, { trackId: b.id, occurrence: 1 }, "jump"),
    ).toEqual({ kind: "jump", index: 2 });
    expect(
      resolvePlayerQueueRowMutation(
        { queue: [a, b, c, b], queueIndex: 0 },
        { trackId: b.id, occurrence: 1 },
        "jump",
      ),
    ).toEqual({ kind: "jump", index: 3 });
  });

  it("resolves queue reorders against the live queue index", () => {
    const a = makeTrack("a");
    const b = makeTrack("b");
    const c = makeTrack("c");
    const d = makeTrack("d");
    const queue = [a, b, c, d];

    expect(resolvePlayerQueueReorder({ queue, queueIndex: 0 }, 0, 2)).toEqual({
      fromIndex: 1,
      toIndex: 3,
    });
    expect(resolvePlayerQueueReorder({ queue, queueIndex: 1 }, 0, 1)).toEqual({
      fromIndex: 2,
      toIndex: 3,
    });
    expect(resolvePlayerQueueReorder({ queue, queueIndex: 1 }, 0, 2)).toBeNull();
    expect(resolvePlayerQueueReorder({ queue, queueIndex: 0 }, 1, 1)).toBeNull();
    expect(resolvePlayerQueueReorder({ queue, queueIndex: 0 }, -1, 0)).toBeNull();
    expect(resolvePlayerQueueReorder({ queue, queueIndex: 3 }, 0, 1)).toBeNull();
  });
});
