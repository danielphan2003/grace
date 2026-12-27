import { defaultRemoteCapabilities, type GraceClientSnapshot } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-runtime", () => ({}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios", select: (v: any) => v.ios } }));

const fakeStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let snapshot: GraceClientSnapshot | null = null;
  return {
    setSnapshot(next: GraceClientSnapshot) {
      snapshot = next;
      for (const listener of listeners) listener();
    },
    getSnapshot() {
      if (snapshot === null) throw new Error("snapshot not initialized");
      return snapshot;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount() {
      return listeners.size;
    },
    resetListeners() {
      listeners.clear();
    },
  };
});

const renderedTrackRows = vi.hoisted(() => [] as Array<Record<string, any>>);

vi.mock("../../state/graceStore.ts", async () => {
  const { useGraceSnapshotSelector } = await import("../../state/graceSelector.ts");
  return {
    useGraceSelector: (selector: any, isEqual?: any) =>
      useGraceSnapshotSelector(fakeStore, selector, isEqual),
  };
});

vi.mock("./TrackRow.tsx", () => ({
  TrackRow: (props: Record<string, any>) => {
    renderedTrackRows.push(props);
    return null;
  },
}));

type FakeNode = { children: FakeNode[]; parent: FakeNode | null };

let nextViewPtr = 1;
const nodesByPtr = new Map<number, FakeNode>();
const nullNode: FakeNode = { children: [], parent: null };

class FakeRootView {
  layoutNodePtr: number;
  layoutNode: FakeNode;
  constructor() {
    this.layoutNodePtr = nextViewPtr++;
    this.layoutNode = { children: [], parent: null };
    nodesByPtr.set(this.layoutNodePtr, this.layoutNode);
  }
  getFrame() {
    return { x: 0, y: 0, width: 390, height: 844 };
  }
  getFrameInWindow() {
    return this.getFrame();
  }
  appendChild() {}
  insertBefore() {}
  removeChild() {}
  afterUpdate() {}
  setHidden() {}
  setGestureRecognizers() {}
}

const layoutConstants = {
  NLPoint: 0,
  NLPercent: 1,
  NLColumn: 0,
  NLRow: 1,
  NLRowReverse: 2,
  NLColumnReverse: 3,
  NLNoWrap: 0,
  NLWrap: 1,
  NLWrapReverse: 2,
  NLJustifyStart: 0,
  NLJustifyCenter: 1,
  NLJustifyEnd: 2,
  NLJustifySpaceBetween: 3,
  NLJustifySpaceAround: 4,
  NLJustifySpaceEvenly: 5,
  NLAlignAuto: 0,
  NLAlignStretch: 1,
  NLAlignStart: 2,
  NLAlignEnd: 3,
  NLAlignCenter: 4,
  NLAlignBaseline: 5,
  NLAbsolute: 0,
  NLRelative: 1,
  NLStatic: 2,
  NLOverflowVisible: 0,
  NLOverflowHidden: 1,
  NLOverflowScroll: 2,
  NLLeft: 0,
  NLRight: 1,
  NLTop: 2,
  NLBottom: 3,
};

(globalThis as any).__DEV__ = false;
(globalThis as any).NitroModulesProxy = {
  version: "1.0.0-alpha.nightly.137.gd4793c40b8b8",
  getHybridClass: () => FakeRootView,
  hasHybridClass: () => true,
  isHybridObject: () => false,
  getAllHybridClassNames: () => [],
  buildType: "release",
};
(globalThis as any).nitroLayout = {
  ...layoutConstants,
  NLNullNode: () => nullNode,
  NLNodeFromHandle(ptr: number) {
    const node = nodesByPtr.get(ptr);
    if (node === undefined) throw new Error(`unknown layout node ${ptr}`);
    return node;
  },
  NLParent: (n: FakeNode) => n.parent ?? nullNode,
  NLFirstChild: (n: FakeNode) => n.children[0] ?? nullNode,
  NLNextSibling: () => nullNode,
  NLChildCount: (n: FakeNode) => n.children.length,
  NLAppendChild(parent: FakeNode, child: FakeNode) {
    parent.children.push(child);
    child.parent = parent;
  },
  NLInsertBefore(parent: FakeNode, child: FakeNode) {
    parent.children.push(child);
    child.parent = parent;
  },
  NLRemoveChild(parent: FakeNode, child: FakeNode) {
    const index = parent.children.indexOf(child);
    if (index >= 0) parent.children.splice(index, 1);
    if (child.parent === parent) child.parent = null;
  },
  NLSolve: () => {},
  NLApplyLayout: () => {},
  NLSetWidth: () => {},
  NLSetHeight: () => {},
  NLSetFlexGrow: () => {},
  NLSetFlexShrink: () => {},
  NLSetFlexBasis: () => {},
  NLSetFlexDirection: () => {},
  NLSetFlexWrap: () => {},
  NLSetRowGap: () => {},
  NLSetColumnGap: () => {},
  NLSetJustifyContent: () => {},
  NLSetAlignItems: () => {},
  NLSetAlignSelf: () => {},
  NLSetPositionType: () => {},
  NLSetOverflow: () => {},
  NLSetInset: () => {},
  NLSetMargin: () => {},
  NLSetPadding: () => {},
  NLSetBorder: () => {},
  NLSetHidden: () => {},
  NLSetMinWidth: () => {},
  NLSetMaxWidth: () => {},
  NLSetMinHeight: () => {},
  NLSetMaxHeight: () => {},
  NLSetAspectRatio: () => {},
};

const flushTask = () =>
  new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.addEventListener(
      "message",
      () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      },
      { once: true },
    );
    channel.port2.postMessage(null);
  });
const flushMicrotasks = async () => {
  await flushTask();
  await flushTask();
};

function makeTrack(overrides: Omit<Partial<Track>, "id"> & { readonly id: string }): Track {
  return {
    title: "Track",
    artist: "Artist",
    album: "Album",
    durationMs: 180_000,
    sizeBytes: 4_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_000,
    ...overrides,
    id: overrides.id as TrackId,
  };
}

function makeSnapshot(overrides: Partial<GraceClientSnapshot> = {}): GraceClientSnapshot {
  const tracks = [
    makeTrack({ id: "t1", title: "Alpha", artist: "Artist A", album: "Album One" }),
    makeTrack({ id: "t2", title: "Beta", artist: "Artist B", album: "Album Two" }),
  ];
  return {
    tracks,
    recentTrackIds: [],
    searchIndex: new Map(),
    favoriteIds: new Set<TrackId>(),
    pinnedTrackIds: new Set<TrackId>(),
    pinningTrackIds: new Set<TrackId>(),
    unavailableTrackIds: new Set<TrackId>(),
    environments: [],
    currentTrack: tracks[0]!,
    audio: { isPlaying: false } as GraceClientSnapshot["audio"],
    effectiveCapabilities: defaultRemoteCapabilities("env-home", "Home").features,
    onDemandQuery: "",
    onDemandSearching: false,
    onDemandResults: [],
    telemetryRevision: 1,
    syncStatus: "idle",
    connected: true,
    localTrackCount: 0,
    memories: [],
    ...overrides,
  } as GraceClientSnapshot;
}

function makeActions() {
  return {
    onPress: vi.fn(),
    onOpenAlbum: vi.fn(),
    onOpenArtist: vi.fn(),
    onSaveMemory: vi.fn(),
    onOpenAudioSource: vi.fn(),
    onRefetchMetadata: vi.fn(),
  };
}

describe("SearchTrackRow", () => {
  it("re-renders only for own-row flags across rapid toggles", async () => {
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { renderRoot } = rendererMod;
    const { SearchTrackRow } = await import("./SearchTrackRow.tsx");
    const tracks = makeSnapshot().tracks;
    const t1 = tracks[0]!;
    const actions = makeActions();
    const base = makeSnapshot();
    renderedTrackRows.length = 0;
    fakeStore.resetListeners();
    fakeStore.setSnapshot(base);

    const rootView = new FakeRootView();
    renderRoot(React.createElement(SearchTrackRow, { track: t1, index: 0, actions }), {
      view: rootView,
      addOnSizeChangedListener() {},
    });
    await flushMicrotasks();
    expect(renderedTrackRows).toHaveLength(1);
    expect(renderedTrackRows[0]).toMatchObject({
      track: t1,
      isActive: true,
      isPlaying: false,
      isFavorite: false,
      isPinned: false,
      isPinning: false,
      isUnavailable: false,
    });

    // Flags for another row keep this row's render count unchanged.
    fakeStore.setSnapshot({
      ...base,
      favoriteIds: new Set<TrackId>(["t2" as TrackId]),
      pinnedTrackIds: new Set<TrackId>(["t2" as TrackId]),
      pinningTrackIds: new Set<TrackId>(["t2" as TrackId]),
      unavailableTrackIds: new Set<TrackId>(["t2" as TrackId]),
    });
    await flushMicrotasks();
    expect(renderedTrackRows).toHaveLength(1);

    const toggles: GraceClientSnapshot[] = [
      { ...base, favoriteIds: new Set<TrackId>(["t1" as TrackId]) },
      {
        ...base,
        favoriteIds: new Set<TrackId>(["t1" as TrackId]),
        pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]),
      },
      {
        ...base,
        favoriteIds: new Set<TrackId>(["t1" as TrackId]),
        pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]),
        pinningTrackIds: new Set<TrackId>(["t2" as TrackId]),
        audio: { isPlaying: true } as GraceClientSnapshot["audio"],
      },
      {
        ...base,
        favoriteIds: new Set<TrackId>(),
        unavailableTrackIds: new Set<TrackId>(["t1" as TrackId]),
        audio: { isPlaying: false } as GraceClientSnapshot["audio"],
        currentTrack: null,
      },
      {
        ...base,
        favoriteIds: new Set<TrackId>(["t1" as TrackId, "t2" as TrackId]),
        pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]),
        audio: { isPlaying: true } as GraceClientSnapshot["audio"],
        currentTrack: t1,
      },
    ];
    for (const snapshot of toggles) {
      fakeStore.setSnapshot(snapshot);
      await flushMicrotasks();
      const flags = renderedTrackRows.at(-1)!;
      expect(flags.isFavorite).toBe(snapshot.favoriteIds.has(t1.id));
      expect(flags.isPinned).toBe(snapshot.pinnedTrackIds.has(t1.id));
      expect(flags.isPinning).toBe(snapshot.pinningTrackIds.has(t1.id));
      expect(flags.isUnavailable).toBe(snapshot.unavailableTrackIds.has(t1.id));
      expect(flags.isActive).toBe(snapshot.currentTrack?.id === t1.id);
      expect(flags.isPlaying).toBe(snapshot.currentTrack?.id === t1.id && snapshot.audio.isPlaying);
    }
    const finalRow = renderedTrackRows.at(-1)!;
    finalRow.onPress();
    expect(actions.onPress).toHaveBeenCalledWith(t1, 0);
    finalRow.onOpenAlbum();
    expect(actions.onOpenAlbum).toHaveBeenCalledWith(t1);
    expect(actions.onOpenArtist).toHaveBeenCalledTimes(0);
    finalRow.onOpenArtist();
    expect(actions.onOpenArtist).toHaveBeenCalledWith(t1);
    finalRow.onSaveMemory();
    expect(actions.onSaveMemory).toHaveBeenCalledWith(t1);
    finalRow.onOpenAudioSource();
    expect(actions.onOpenAudioSource).toHaveBeenCalledWith(t1);
    finalRow.onRefetchMetadata();
    expect(actions.onRefetchMetadata).toHaveBeenCalledWith(t1);
  });

  it("uses fresh flags and index when a recycled row receives a new track", async () => {
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { renderRoot } = rendererMod;
    const { SearchTrackRow } = await import("./SearchTrackRow.tsx");
    const tracks = makeSnapshot().tracks;
    const t1 = tracks[0]!;
    const t2 = tracks[1]!;
    const actions = makeActions();
    const snapshot = makeSnapshot({
      favoriteIds: new Set<TrackId>(["t2" as TrackId]),
      pinnedTrackIds: new Set<TrackId>(["t2" as TrackId]),
      currentTrack: t1,
    });
    renderedTrackRows.length = 0;
    fakeStore.resetListeners();
    fakeStore.setSnapshot(snapshot);
    let setRow!: (row: { track: Track; index: number }) => void;

    function App() {
      const [row, set] = React.useState({ track: t1, index: 0 });
      setRow = set;
      return React.createElement(SearchTrackRow, {
        track: row.track,
        index: row.index,
        actions,
      });
    }

    const rootView = new FakeRootView();
    renderRoot(React.createElement(App), { view: rootView, addOnSizeChangedListener() {} });
    await flushMicrotasks();
    expect(fakeStore.listenerCount()).toBe(1);
    expect(renderedTrackRows.at(-1)).toMatchObject({
      track: t1,
      isActive: true,
      isFavorite: false,
      isPinned: false,
    });

    // The store snapshot stays identical; only the recycled row's props change.
    setRow({ track: t2, index: 3 });
    await flushMicrotasks();
    expect(fakeStore.listenerCount()).toBe(1);
    expect(renderedTrackRows.at(-1)).toMatchObject({
      track: t2,
      isActive: false,
      isFavorite: true,
      isPinned: true,
    });
    renderedTrackRows.at(-1)!.onPress();
    expect(actions.onPress).toHaveBeenLastCalledWith(t2, 3);

    setRow({ track: t2, index: 5 });
    await flushMicrotasks();
    renderedTrackRows.at(-1)!.onPress();
    expect(actions.onPress).toHaveBeenLastCalledWith(t2, 5);
  });

  it("unsubscribes and ignores later snapshots after unmount", async () => {
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { renderRoot } = rendererMod;
    const { SearchTrackRow } = await import("./SearchTrackRow.tsx");
    const track = makeSnapshot().tracks[0]!;
    const actions = makeActions();
    const base = makeSnapshot();
    renderedTrackRows.length = 0;
    fakeStore.resetListeners();
    fakeStore.setSnapshot(base);
    let setShow!: (show: boolean) => void;

    function App() {
      const [show, set] = React.useState(true);
      setShow = set;
      return show ? React.createElement(SearchTrackRow, { track, index: 0, actions }) : null;
    }

    const rootView = new FakeRootView();
    renderRoot(React.createElement(App), { view: rootView, addOnSizeChangedListener() {} });
    await flushMicrotasks();
    expect(fakeStore.listenerCount()).toBe(1);
    const rendersBeforeUnmount = renderedTrackRows.length;
    setShow(false);
    await flushMicrotasks();
    expect(fakeStore.listenerCount()).toBe(0);
    fakeStore.setSnapshot({
      ...base,
      favoriteIds: new Set<TrackId>([track.id]),
      audio: { isPlaying: true } as GraceClientSnapshot["audio"],
    });
    await flushMicrotasks();
    expect(renderedTrackRows).toHaveLength(rendersBeforeUnmount);
    expect(actions.onPress).not.toHaveBeenCalled();
  });
});
