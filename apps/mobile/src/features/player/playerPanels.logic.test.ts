import { DEFAULT_LYRICS_PREFS, type GraceClientSnapshot } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import type { ListItem } from "nitro-ui-renderer";
import { describe, expect, it } from "vite-plus/test";
import {
  buildPlayerQueueListItems,
  createTrackFavoriteSelector,
  playerQueueListContentEqual,
  resolvePlayerQueueReorder,
  resolvePlayerQueueRowIndex,
  resolvePlayerQueueRowMutation,
  selectPlayerLyricsViewState,
  selectPlayerQueueListState,
  type PlayerQueueRowAction,
  type PlayerQueueRowMutation,
  type PlayerQueueRowRef,
  type QueueRowTypes,
} from "./playerPanels.logic.ts";

function makeTrack(id: string, overrides: Partial<Omit<Track, "id">> = {}): Track {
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
    ...overrides,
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

function snapshotReadingOnly(
  snapshot: GraceClientSnapshot,
  allowed: ReadonlyArray<string>,
): GraceClientSnapshot {
  return new Proxy(snapshot, {
    get(target, property, receiver) {
      if (typeof property === "string" && !allowed.includes(property)) {
        throw new Error(`Unexpected snapshot read: ${property}`);
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

function queueItemEqual(a: ListItem<QueueRowTypes>, b: ListItem<QueueRowTypes>): boolean {
  if (a.type === "header" && b.type === "header") {
    return playerQueueListContentEqual.header(a, b);
  }
  if (a.type === "empty" && b.type === "empty") {
    return playerQueueListContentEqual.empty(a, b);
  }
  if (a.type === "item" && b.type === "item") {
    return playerQueueListContentEqual.item(a, b);
  }
  return false;
}

function reconcileQueueItemKeys(
  previous: ReadonlyArray<ListItem<QueueRowTypes>>,
  next: ReadonlyArray<ListItem<QueueRowTypes>>,
): {
  readonly changed: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
} {
  const previousByKey = new Map<string, ListItem<QueueRowTypes>>();
  for (const item of previous) previousByKey.set(`${item.type}:${item.key}`, item);
  const nextKeys = new Set<string>();
  const changed: Array<string> = [];
  for (const item of next) {
    const identity = `${item.type}:${item.key}`;
    nextKeys.add(identity);
    const old = previousByKey.get(identity);
    if (old === undefined || !queueItemEqual(old, item)) changed.push(item.key);
  }
  const removed = previous
    .filter((item) => !nextKeys.has(`${item.type}:${item.key}`))
    .map((item) => item.key);
  return { changed, removed };
}

function createQueueListHarness() {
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
  let lastSelection: ReturnType<typeof selectPlayerQueueListState> | null = null;
  let lastAppliedItems: ReadonlyArray<ListItem<QueueRowTypes>> | null = null;
  let replaceDataCalls = 0;
  const rowSelectors = new Map<
    string,
    {
      readonly trackId: TrackId;
      readonly selector: (snapshot: GraceClientSnapshot) => boolean;
      selected: boolean;
    }
  >();
  return {
    get replaceDataCalls() {
      return replaceDataCalls;
    },
    apply(snapshot: GraceClientSnapshot, options?: { readonly parentRenders?: boolean }) {
      const selection = selectPlayerQueueListState(snapshot);
      const selectionChanged =
        lastSelection === null || !shallowEqualRecord(lastSelection, selection);
      const shouldRender = selectionChanged || options?.parentRenders === true;
      if (shouldRender) {
        lastSelection = selection;
        const envStateKey = selection.environments.map((e) => `${e.id}:${e.status}`).join(",");
        const themeKey = `d:#000000:${envStateKey}`;
        if (lastQueue !== snapshot.queue || lastQueueIndex !== snapshot.queueIndex) {
          lastQueue = snapshot.queue;
          lastQueueIndex = snapshot.queueIndex;
          lastUpcoming = snapshot.queue.slice(snapshot.queueIndex + 1);
        }
        if (
          cachedKey === null ||
          cachedItems === null ||
          cachedKey.upcoming !== lastUpcoming ||
          cachedKey.queueIndex !== snapshot.queueIndex ||
          cachedKey.queueLength !== snapshot.queue.length ||
          cachedKey.themeKey !== themeKey
        ) {
          cachedKey = {
            upcoming: lastUpcoming,
            queueIndex: snapshot.queueIndex,
            queueLength: snapshot.queue.length,
            themeKey,
          };
          cachedItems = buildPlayerQueueListItems(cachedKey);
        }
        if (cachedItems !== lastAppliedItems) {
          lastAppliedItems = cachedItems;
          replaceDataCalls += 1;
        }
      }
      const changedRowKeys: Array<string> = [];
      const presentKeys = new Set<string>();
      for (const item of lastAppliedItems ?? []) {
        if (item.type !== "item") continue;
        presentKeys.add(item.key);
        const existing = rowSelectors.get(item.key);
        if (existing === undefined) {
          const selector = createTrackFavoriteSelector(item.data.track.id);
          rowSelectors.set(item.key, {
            trackId: item.data.track.id,
            selector,
            selected: selector(snapshot),
          });
        } else if (existing.trackId !== item.data.track.id) {
          const selector = createTrackFavoriteSelector(item.data.track.id);
          const selected = selector(snapshot);
          if (selected !== existing.selected) changedRowKeys.push(item.key);
          rowSelectors.set(item.key, { trackId: item.data.track.id, selector, selected });
        } else {
          const selected = existing.selector(snapshot);
          if (selected !== existing.selected) {
            existing.selected = selected;
            changedRowKeys.push(item.key);
          }
        }
      }
      for (const key of rowSelectors.keys()) {
        if (!presentKeys.has(key)) rowSelectors.delete(key);
      }
      return {
        items: lastAppliedItems ?? [],
        changedRowKeys,
        rowFavorite: (key: string) => rowSelectors.get(key)?.selected,
      };
    },
  };
}

interface QueueState {
  readonly queue: ReadonlyArray<Track>;
  readonly queueIndex: number;
}

function modelMove(state: QueueState, fromIndex: number, toIndex: number): QueueState {
  const len = state.queue.length;
  if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len) {
    return state;
  }
  const queue = [...state.queue];
  const [moved] = queue.splice(fromIndex, 1);
  if (moved === undefined) return state;
  queue.splice(toIndex, 0, moved);
  let queueIndex = state.queueIndex;
  if (fromIndex === queueIndex) {
    queueIndex = toIndex;
  } else if (fromIndex < queueIndex && toIndex >= queueIndex) {
    queueIndex -= 1;
  } else if (fromIndex > queueIndex && toIndex <= queueIndex) {
    queueIndex += 1;
  }
  return { queue, queueIndex };
}

function modelRemove(state: QueueState, index: number): QueueState {
  if (index < 0 || index >= state.queue.length) return state;
  const queue = state.queue.filter((_, i) => i !== index);
  if (queue.length === 0) return { queue, queueIndex: -1 };
  if (index === state.queueIndex) {
    return { queue, queueIndex: Math.min(index, queue.length - 1) };
  }
  return { queue, queueIndex: index < state.queueIndex ? state.queueIndex - 1 : state.queueIndex };
}

function modelAdvance(state: QueueState, index: number): QueueState {
  if (index < 0 || index >= state.queue.length) return state;
  return { queue: state.queue, queueIndex: index };
}

function modelClearUpcoming(state: QueueState): QueueState {
  if (state.queueIndex < 0 || state.queueIndex + 1 >= state.queue.length) return state;
  return { queue: state.queue.slice(0, state.queueIndex + 1), queueIndex: state.queueIndex };
}

function modelInsertUpcoming(state: QueueState, offset: number, track: Track): QueueState {
  if (state.queueIndex < 0) return state;
  const insertAt = state.queueIndex + 1 + offset;
  return {
    queue: [...state.queue.slice(0, insertAt), track, ...state.queue.slice(insertAt)],
    queueIndex: state.queueIndex,
  };
}

function referenceRowMutation(
  state: QueueState,
  row: PlayerQueueRowRef,
  action: PlayerQueueRowAction,
): PlayerQueueRowMutation | null {
  const items = buildPlayerQueueListItems({
    upcoming: state.queue.slice(state.queueIndex + 1),
    queueIndex: state.queueIndex,
    queueLength: state.queue.length,
    themeKey: "theme",
  });
  const key = `${row.trackId}#${row.occurrence + 1}`;
  const item = items.find((candidate) => candidate.type === "item" && candidate.key === key);
  if (item === undefined || item.type !== "item") return null;
  const index = item.data.realIdx;
  if (action === "jump") return { kind: "jump", index };
  if (action === "remove") return { kind: "remove", index };
  if (action === "up") {
    return item.data.canMoveUp ? { kind: "move", fromIndex: index, toIndex: index - 1 } : null;
  }
  if (action === "down") {
    return item.data.canMoveDown ? { kind: "move", fromIndex: index, toIndex: index + 1 } : null;
  }
  return item.data.canMoveUp
    ? { kind: "move", fromIndex: index, toIndex: state.queueIndex + 1 }
    : null;
}

function applyReferenceMutation(state: QueueState, mutation: PlayerQueueRowMutation): QueueState {
  if (mutation.kind === "move") return modelMove(state, mutation.fromIndex, mutation.toIndex);
  if (mutation.kind === "remove") return modelRemove(state, mutation.index);
  return modelAdvance(state, mutation.index);
}

function makeSeededRandom(seed: number): (maxExclusive: number) => number {
  let state = seed >>> 0;
  return (maxExclusive: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return maxExclusive <= 0 ? 0 : state % maxExclusive;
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

  it("reads only the fields each queue selector depends on", () => {
    const t1 = "t1" as TrackId;
    const environments: GraceClientSnapshot["environments"] = [];
    const snapshot = makeSnapshot({ favoriteIds: new Set<TrackId>([t1]), environments });
    const queueOnly = snapshotReadingOnly(snapshot, ["environments"]);
    const favoriteOnly = snapshotReadingOnly(snapshot, ["favoriteIds"]);

    const selection = selectPlayerQueueListState(queueOnly);
    expect(Object.keys(selection)).toEqual(["environments"]);
    expect(selection.environments).toBe(environments);
    expect(createTrackFavoriteSelector(t1)(favoriteOnly)).toBe(true);
    expect(createTrackFavoriteSelector("t2" as TrackId)(favoriteOnly)).toBe(false);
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

  it("keeps queue items untouched and updates only changed favorite rows on toggle", () => {
    const current = makeTrack("current");
    const tracks = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];
    const queue = [current, ...tracks];
    const environments: GraceClientSnapshot["environments"] = [];
    const first = makeSnapshot({
      favoriteIds: new Set<TrackId>(),
      environments,
      queue,
      queueIndex: 0,
    });
    const favoriteChanged = makeSnapshot({
      favoriteIds: new Set<TrackId>([tracks[1]!.id]),
      environments,
      queue,
      queueIndex: 0,
    });
    const harness = createQueueListHarness();

    const before = harness.apply(first);
    expect(harness.replaceDataCalls).toBe(1);
    const after = harness.apply(favoriteChanged);
    expect(harness.replaceDataCalls).toBe(1);
    expect(after.items).toBe(before.items);
    expect(after.items[2]).toBe(before.items[2]);
    expect(after.items[2]!.data).toBe(before.items[2]!.data);
    expect(after.changedRowKeys).toEqual(["t2#1"]);
    expect(after.rowFavorite("t1#1")).toBe(false);
    expect(after.rowFavorite("t2#1")).toBe(true);
    expect(after.rowFavorite("t3#1")).toBe(false);
    expect(createTrackFavoriteSelector(tracks[1]!.id)(first)).toBe(false);
    expect(createTrackFavoriteSelector(tracks[1]!.id)(favoriteChanged)).toBe(true);

    const parentRendered = harness.apply(favoriteChanged, { parentRenders: true });
    expect(harness.replaceDataCalls).toBe(1);
    expect(parentRendered.items).toBe(before.items);
    expect(parentRendered.changedRowKeys).toEqual([]);
  });

  it("updates every duplicate row for a toggled track without replacing queue data", () => {
    const current = makeTrack("current");
    const a = makeTrack("a");
    const b = makeTrack("b");
    const queue = [current, a, b, a];
    const environments: GraceClientSnapshot["environments"] = [];
    const initial = makeSnapshot({
      favoriteIds: new Set<TrackId>(),
      environments,
      queue,
      queueIndex: 0,
    });
    const toggledA = makeSnapshot({
      favoriteIds: new Set<TrackId>([a.id]),
      environments,
      queue,
      queueIndex: 0,
    });
    const harness = createQueueListHarness();
    harness.apply(initial);

    const result = harness.apply(toggledA);
    expect(harness.replaceDataCalls).toBe(1);
    expect(result.changedRowKeys).toEqual(["a#1", "a#2"]);
    expect(result.rowFavorite("a#1")).toBe(true);
    expect(result.rowFavorite("a#2")).toBe(true);
    expect(result.rowFavorite("b#1")).toBe(false);

    const toggledBOnly = harness.apply(
      makeSnapshot({
        favoriteIds: new Set<TrackId>([a.id, b.id]),
        environments,
        queue,
        queueIndex: 0,
      }),
    );
    expect(harness.replaceDataCalls).toBe(1);
    expect(toggledBOnly.changedRowKeys).toEqual(["b#1"]);
    expect(toggledBOnly.rowFavorite("a#1")).toBe(true);
    expect(toggledBOnly.rowFavorite("a#2")).toBe(true);
    expect(toggledBOnly.rowFavorite("b#1")).toBe(true);
  });

  it("replaces queue rows on structural, advance, duplicate-removal, theme, and empty changes", () => {
    const current = makeTrack("current");
    const a = makeTrack("a");
    const b = makeTrack("b");
    const c = makeTrack("c");
    const d = makeTrack("d");
    const environments: GraceClientSnapshot["environments"] = [];
    const first = makeSnapshot({
      environments,
      queue: [current, a, b, c, d],
      queueIndex: 0,
    });
    const harness = createQueueListHarness();
    const initial = harness.apply(first);
    expect(harness.replaceDataCalls).toBe(1);
    expect(initial.items.map((item) => item.key)).toEqual(["header", "a#1", "b#1", "c#1", "d#1"]);

    const removed = harness.apply(
      makeSnapshot({
        environments,
        queue: [current, a, c, d],
        queueIndex: 0,
      }),
      { parentRenders: true },
    );
    expect(harness.replaceDataCalls).toBe(2);
    expect(removed.items.map((item) => item.key)).toEqual(["header", "a#1", "c#1", "d#1"]);
    expect(reconcileQueueItemKeys(initial.items, removed.items)).toEqual({
      changed: ["header", "c#1", "d#1"],
      removed: ["b#1"],
    });

    const reorderedQueue = [current, a, c, d, b];
    const reordered = harness.apply(
      makeSnapshot({ environments, queue: reorderedQueue, queueIndex: 0 }),
      { parentRenders: true },
    );
    expect(harness.replaceDataCalls).toBe(3);
    expect(reconcileQueueItemKeys(removed.items, reordered.items)).toEqual({
      changed: ["header", "d#1", "b#1"],
      removed: [],
    });

    const advanced = harness.apply(
      makeSnapshot({ environments, queue: reorderedQueue, queueIndex: 1 }),
      { parentRenders: true },
    );
    expect(harness.replaceDataCalls).toBe(4);
    expect(advanced.items.map((item) => item.key)).toEqual(["header", "c#1", "d#1", "b#1"]);
    expect(reconcileQueueItemKeys(reordered.items, advanced.items)).toEqual({
      changed: ["header", "c#1", "d#1", "b#1"],
      removed: ["a#1"],
    });

    const duplicateQueue = [current, a, b, b, c];
    const duplicateFirst = harness.apply(
      makeSnapshot({ environments, queue: duplicateQueue, queueIndex: 0 }),
      { parentRenders: true },
    );
    expect(harness.replaceDataCalls).toBe(5);
    expect(duplicateFirst.items.map((item) => item.key)).toEqual([
      "header",
      "a#1",
      "b#1",
      "b#2",
      "c#1",
    ]);
    const duplicateRemoved = harness.apply(
      makeSnapshot({ environments, queue: [current, a, b, c], queueIndex: 0 }),
      { parentRenders: true },
    );
    expect(harness.replaceDataCalls).toBe(6);
    expect(duplicateRemoved.items.map((item) => item.key)).toEqual(["header", "a#1", "b#1", "c#1"]);
    expect(reconcileQueueItemKeys(duplicateFirst.items, duplicateRemoved.items)).toEqual({
      changed: ["header", "c#1"],
      removed: ["b#2"],
    });

    const changedEnv = makeSnapshot({
      environments: [{ id: "env-a", status: "online" } as never],
      queue: [current, a, b, c],
      queueIndex: 0,
    });
    const themed = harness.apply(changedEnv);
    expect(harness.replaceDataCalls).toBe(7);
    expect(reconcileQueueItemKeys(duplicateRemoved.items, themed.items).changed).toEqual([
      "header",
      "a#1",
      "b#1",
      "c#1",
    ]);

    const emptySnapshot = makeSnapshot({
      environments,
      queue: [current],
      queueIndex: 0,
    });
    const empty = harness.apply(emptySnapshot, { parentRenders: true });
    expect(harness.replaceDataCalls).toBe(8);
    expect(empty.items.map((item) => item.key)).toEqual(["header", "empty"]);
    const emptyAgain = harness.apply(emptySnapshot, { parentRenders: true });
    expect(harness.replaceDataCalls).toBe(8);
    expect(emptyAgain.items).toBe(empty.items);
  });

  it("resolves stale row presses after duplicate removal, reorder, and advance", () => {
    const a = makeTrack("a");
    const b = makeTrack("b");
    const c = makeTrack("c");
    const d = makeTrack("d");
    const rowB0: PlayerQueueRowRef = { trackId: b.id, occurrence: 0 };
    const rowB1: PlayerQueueRowRef = { trackId: b.id, occurrence: 1 };
    const rowC: PlayerQueueRowRef = { trackId: c.id, occurrence: 0 };
    const rowD: PlayerQueueRowRef = { trackId: d.id, occurrence: 0 };

    const initial = { queue: [a, b, c, b, d], queueIndex: 0 };
    expect(resolvePlayerQueueRowMutation(initial, rowB1, "remove")).toEqual({
      kind: "remove",
      index: 3,
    });

    const firstDuplicateRemoved = modelRemove(initial, 1);
    expect(firstDuplicateRemoved.queue.map((t) => t.id)).toEqual(["a", "c", "b", "d"]);
    expect(resolvePlayerQueueRowIndex(firstDuplicateRemoved, b.id, 0)).toBe(2);
    expect(resolvePlayerQueueRowIndex(firstDuplicateRemoved, b.id, 1)).toBeNull();
    expect(resolvePlayerQueueRowMutation(firstDuplicateRemoved, rowB0, "remove")).toEqual({
      kind: "remove",
      index: 2,
    });
    for (const action of ["up", "down", "play_next", "remove", "jump"] as const) {
      expect(resolvePlayerQueueRowMutation(firstDuplicateRemoved, rowB1, action)).toBeNull();
    }
    expect(resolvePlayerQueueRowMutation(firstDuplicateRemoved, rowC, "jump")).toEqual({
      kind: "jump",
      index: 1,
    });

    const secondDuplicateRemoved = modelRemove(initial, 3);
    expect(resolvePlayerQueueRowMutation(secondDuplicateRemoved, rowB0, "jump")).toEqual({
      kind: "jump",
      index: 1,
    });
    expect(resolvePlayerQueueRowMutation(secondDuplicateRemoved, rowB1, "jump")).toBeNull();

    const movedB = modelMove({ queue: [a, b, c, d], queueIndex: 0 }, 1, 3);
    expect(movedB.queue.map((t) => t.id)).toEqual(["a", "c", "d", "b"]);
    expect(resolvePlayerQueueRowMutation(movedB, rowB0, "jump")).toEqual({
      kind: "jump",
      index: 3,
    });
    expect(resolvePlayerQueueRowMutation(movedB, rowB0, "remove")).toEqual({
      kind: "remove",
      index: 3,
    });
    expect(resolvePlayerQueueRowMutation(movedB, rowB0, "up")).toEqual({
      kind: "move",
      fromIndex: 3,
      toIndex: 2,
    });
    expect(resolvePlayerQueueRowMutation(movedB, rowB0, "down")).toBeNull();
    expect(resolvePlayerQueueRowMutation(movedB, rowB0, "play_next")).toEqual({
      kind: "move",
      fromIndex: 3,
      toIndex: 1,
    });
    expect(resolvePlayerQueueRowMutation(movedB, rowD, "up")).toEqual({
      kind: "move",
      fromIndex: 2,
      toIndex: 1,
    });
    expect(resolvePlayerQueueRowMutation(movedB, rowC, "play_next")).toBeNull();

    const duplicatedQueue = { queue: [a, b, b, c], queueIndex: 0 };
    const advancedToFirstDuplicate = modelAdvance(duplicatedQueue, 1);
    expect(resolvePlayerQueueRowMutation(advancedToFirstDuplicate, rowB0, "jump")).toEqual({
      kind: "jump",
      index: 2,
    });
    expect(resolvePlayerQueueRowMutation(advancedToFirstDuplicate, rowB1, "jump")).toBeNull();
    expect(resolvePlayerQueueRowMutation(advancedToFirstDuplicate, rowC, "jump")).toEqual({
      kind: "jump",
      index: 3,
    });
    expect(resolvePlayerQueueRowMutation(advancedToFirstDuplicate, rowC, "up")).toEqual({
      kind: "move",
      fromIndex: 3,
      toIndex: 2,
    });

    const advancedPastB = modelAdvance({ queue: [a, b, c], queueIndex: 0 }, 2);
    for (const action of ["up", "down", "play_next", "remove", "jump"] as const) {
      expect(resolvePlayerQueueRowMutation(advancedPastB, rowB0, action)).toBeNull();
      expect(resolvePlayerQueueRowMutation(advancedPastB, rowC, action)).toBeNull();
    }

    const cleared = modelClearUpcoming({ queue: [a, b, c], queueIndex: 0 });
    expect(cleared).toEqual({ queue: [a], queueIndex: 0 });
    for (const action of ["up", "down", "play_next", "remove", "jump"] as const) {
      expect(resolvePlayerQueueRowMutation(cleared, rowB0, action)).toBeNull();
      expect(
        resolvePlayerQueueRowMutation({ queue: [], queueIndex: -1 }, rowB0, action),
      ).toBeNull();
    }

    const removedCurrent = modelRemove({ queue: [a, b, c], queueIndex: 0 }, 0);
    expect(removedCurrent).toEqual({ queue: [b, c], queueIndex: 0 });
    expect(resolvePlayerQueueRowMutation(removedCurrent, rowB0, "jump")).toBeNull();
    expect(resolvePlayerQueueRowMutation(removedCurrent, rowC, "jump")).toEqual({
      kind: "jump",
      index: 1,
    });
  });

  it("matches a reference model across seeded duplicate and mutated queues", () => {
    const pool = ["a", "b", "c", "d"].map((id) => makeTrack(id));
    const actions: ReadonlyArray<PlayerQueueRowAction> = [
      "jump",
      "remove",
      "up",
      "down",
      "play_next",
    ];
    const nextInt = makeSeededRandom(0x154);
    let checked = 0;
    let duplicateRows = 0;
    const resolved: Record<PlayerQueueRowAction, number> = {
      jump: 0,
      remove: 0,
      up: 0,
      down: 0,
      play_next: 0,
    };
    for (let iteration = 0; iteration < 300; iteration += 1) {
      const length = nextInt(9);
      const queue: Track[] = [];
      for (let index = 0; index < length; index += 1) {
        queue.push(pool[nextInt(pool.length)]!);
      }
      let state: QueueState = {
        queue,
        queueIndex: length === 0 ? -1 : nextInt(length),
      };
      const initialItems = buildPlayerQueueListItems({
        upcoming: state.queue.slice(state.queueIndex + 1),
        queueIndex: state.queueIndex,
        queueLength: state.queue.length,
        themeKey: "theme",
      });
      const rows: Array<PlayerQueueRowRef> = [];
      for (const item of initialItems) {
        if (item.type === "item") {
          rows.push({ trackId: item.data.track.id, occurrence: item.data.occurrence });
        }
      }
      const mutationCount = 1 + nextInt(3);
      for (let step = 0; step < mutationCount; step += 1) {
        const operation = nextInt(5);
        const queueLength = state.queue.length;
        if (operation === 0 && queueLength > 0) {
          state = modelRemove(state, nextInt(queueLength));
        } else if (operation === 1 && queueLength > 1) {
          state = modelMove(state, nextInt(queueLength), nextInt(queueLength));
        } else if (operation === 2 && queueLength > 0) {
          state = modelAdvance(state, nextInt(queueLength));
        } else if (operation === 3) {
          state = modelClearUpcoming(state);
        } else if (operation === 4 && state.queueIndex >= 0) {
          const upcomingLength = state.queue.length - state.queueIndex - 1;
          state = modelInsertUpcoming(
            state,
            nextInt(upcomingLength + 1),
            pool[nextInt(pool.length)]!,
          );
        }
      }

      for (const row of rows) {
        if (row.occurrence > 0) duplicateRows += 1;
        for (const action of actions) {
          checked += 1;
          const actual = resolvePlayerQueueRowMutation(state, row, action);
          const expected = referenceRowMutation(state, row, action);
          expect(actual).toEqual(expected);
          if (actual === null) continue;
          resolved[action] += 1;
          if (actual.kind === "jump") {
            expect(state.queue[actual.index]?.id).toBe(row.trackId);
            const next = applyReferenceMutation(state, actual);
            expect(next.queueIndex).toBe(actual.index);
            expect(next.queue[next.queueIndex]?.id).toBe(row.trackId);
          } else if (actual.kind === "remove") {
            expect(state.queue[actual.index]?.id).toBe(row.trackId);
            const next = applyReferenceMutation(state, actual);
            expect(next.queue.length).toBe(state.queue.length - 1);
            expect(next.queueIndex).toBe(state.queueIndex);
          } else {
            expect(state.queue[actual.fromIndex]?.id).toBe(row.trackId);
            const movedTrack = state.queue[actual.fromIndex];
            const next = applyReferenceMutation(state, actual);
            expect(next.queue[actual.toIndex]).toBe(movedTrack);
            expect(next.queueIndex).toBe(state.queueIndex);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
    expect(duplicateRows).toBeGreaterThan(30);
    expect(resolved.jump).toBeGreaterThan(30);
    expect(resolved.remove).toBeGreaterThan(30);
    expect(resolved.up).toBeGreaterThan(5);
    expect(resolved.down).toBeGreaterThan(5);
    expect(resolved.play_next).toBeGreaterThan(5);
  });

  it("matches reference reorder bounds and outcomes across seeded queues", () => {
    const pool = ["a", "b", "c", "d"].map((id) => makeTrack(id));
    const nextInt = makeSeededRandom(0xbeef);
    let validReorders = 0;
    for (let iteration = 0; iteration < 250; iteration += 1) {
      const length = nextInt(9);
      const queue: Track[] = [];
      for (let index = 0; index < length; index += 1) {
        queue.push(pool[nextInt(pool.length)]!);
      }
      let state: QueueState = {
        queue,
        queueIndex: length === 0 ? -1 : nextInt(length),
      };
      if (nextInt(3) === 0 && length > 0) {
        state = modelAdvance(state, nextInt(length));
      }
      const upcomingStart = state.queueIndex + 1;
      const upcomingLength = state.queue.length - upcomingStart;
      const from = nextInt(Math.max(1, upcomingLength + 2)) - 1;
      const to = nextInt(Math.max(1, upcomingLength + 2)) - 1;
      const actual = resolvePlayerQueueReorder(state, from, to);
      const valid =
        from !== to && from >= 0 && to >= 0 && from < upcomingLength && to < upcomingLength;
      const expected = valid
        ? { fromIndex: upcomingStart + from, toIndex: upcomingStart + to }
        : null;
      expect(actual).toEqual(expected);
      if (actual === null) continue;
      validReorders += 1;
      const sourceIndex = actual.fromIndex;
      const movedTrack = state.queue[sourceIndex];
      const next = modelMove(state, actual.fromIndex, actual.toIndex);
      expect(next.queue[actual.toIndex]).toBe(movedTrack);
      expect(next.queueIndex).toBe(state.queueIndex);
    }
    expect(validReorders).toBeGreaterThan(25);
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
    expect(resolvePlayerQueueReorder({ queue: [], queueIndex: -1 }, 0, 1)).toBeNull();
    expect(resolvePlayerQueueReorder({ queue: [a], queueIndex: 0 }, 0, 1)).toBeNull();
  });

  it("builds header and empty rows for an empty upcoming queue", () => {
    const items = buildPlayerQueueListItems({
      upcoming: [],
      queueIndex: -1,
      queueLength: 0,
      themeKey: "d:#222222:",
    });
    expect(items.map((item) => item.key)).toEqual(["header", "empty"]);
    expect(items[0]).toEqual({
      key: "header",
      type: "header",
      data: { count: 0, totalMs: 0, themeKey: "d:#222222:" },
    });
    expect(items[1]).toEqual({
      key: "empty",
      type: "empty",
      data: { themeKey: "d:#222222:" },
    });
  });
});
