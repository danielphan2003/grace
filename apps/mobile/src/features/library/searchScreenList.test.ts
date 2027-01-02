import { defaultRemoteCapabilities, type GraceClientSnapshot } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-runtime", () => ({}));
vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "ios", select: (v: any) => v.ios },
  Application: { state: "active", addOnStateChangedListener: () => ({ remove() {} }) },
}));

type FakeNode = { children: FakeNode[]; parent: FakeNode | null };

let nextViewPtr = 1;
const nodesByPtr = new Map<number, FakeNode>();
const nullNode: FakeNode = { children: [], parent: null };

class FakeRootView {
  layoutNodePtr: number;
  layoutNode: FakeNode;
  children: FakeRootView[] = [];
  afterUpdates = 0;
  hidden = false;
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
  appendChild(child: FakeRootView) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    this.children.push(child);
  }
  insertBefore(child: FakeRootView, beforeChild: FakeRootView) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    const beforeIndex = this.children.indexOf(beforeChild);
    this.children.splice(beforeIndex < 0 ? this.children.length : beforeIndex, 0, child);
  }
  removeChild(child: FakeRootView) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
  }
  afterUpdate() {
    this.afterUpdates += 1;
  }
  setHidden(hidden: boolean) {
    this.hidden = hidden;
  }
  setGestureRecognizers() {}
  setBorderColor() {}
  setBackgroundColor() {}
  setBackgroundGradient() {}
  setBoxShadows() {}
  setDropShadows() {}
  setTintColor() {}
  setTranslation() {}
  setScale() {}
  setRotation() {}
  dispose() {}
}

const fakeListViews: FakeListView[] = [];

class FakeListView extends FakeRootView {
  snapshotApplications = 0;
  snapshotItems: any[] = [];
  showsVerticalScrollIndicator = true;
  showsHorizontalScrollIndicator = true;
  constructor(_queueMicrotask?: (fn: () => void) => void) {
    super();
    fakeListViews.push(this);
  }
  setHorizontal() {}
  setOnScroll() {}
  setRefreshControl() {}
  clearRefreshControl() {}
  setEstimatedItemSize() {}
  setAnchorItemId() {}
  setContentPadding() {}
  clearDataSource() {}
  applySnapshot(items: any[], _animated: boolean, _renderer: any, onApplied: () => void) {
    this.snapshotApplications += 1;
    this.snapshotItems = items;
    onApplied();
  }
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
  getHybridClass: (name?: string) => (name === "renderer.ListView" ? FakeListView : FakeRootView),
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
  NLNextSibling: (n: FakeNode) => {
    if (n.parent === null) return nullNode;
    const index = n.parent.children.indexOf(n);
    return n.parent.children[index + 1] ?? nullNode;
  },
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

describe("SearchScreen list pipeline", () => {
  it("keeps item identity and skips replaceData and List apply on rapid flag toggles", async () => {
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { List, ListDataSource, renderRoot } = rendererMod;
    const { selectSearchScreenState } = await import("./libraryList.logic.ts");
    const { useSearchScreenList } = await import("./searchScreenList.ts");

    const base = makeSnapshot();
    const tracks = base.tracks;
    const albums: ReadonlyArray<never> = [];
    const renderers = {};
    let setSnapshot!: (snapshot: GraceClientSnapshot) => void;
    let latest: ReturnType<typeof useSearchScreenList> | null = null;

    function App() {
      const [snapshot, set] = React.useState(base);
      setSnapshot = set;
      const state = selectSearchScreenState(snapshot);
      const result = useSearchScreenList({
        state,
        trimmed: "a",
        matchingTracks: tracks,
        matchingAlbums: albums,
        bottomSpacerHeight: 20,
      });
      latest = result;
      return React.createElement(List, { dataSource: result.dataSource, renderers });
    }

    const replaceSpy = vi.spyOn(ListDataSource.prototype, "replaceData");
    fakeListViews.length = 0;
    const rootView = new FakeRootView();
    renderRoot(React.createElement(App), {
      view: rootView,
      addOnSizeChangedListener() {},
    });
    await flushMicrotasks();
    expect(latest).not.toBeNull();
    const mounted = latest!;
    const mountedItems = mounted.items;
    const mountedReplaceCalls = replaceSpy.mock.calls.length;
    expect(mountedReplaceCalls).toBe(1);
    const listView = fakeListViews.find((view) => view.snapshotApplications > 0);
    expect(listView).toBeDefined();
    const mountedApplications = listView!.snapshotApplications;

    const flagSnapshots: GraceClientSnapshot[] = [
      {
        ...base,
        favoriteIds: new Set<TrackId>(["t2" as TrackId]),
        pinnedTrackIds: new Set<TrackId>(["t2" as TrackId]),
        pinningTrackIds: new Set<TrackId>(["t2" as TrackId]),
        unavailableTrackIds: new Set<TrackId>(["t2" as TrackId]),
        audio: { isPlaying: true } as GraceClientSnapshot["audio"],
      },
      {
        ...base,
        favoriteIds: new Set<TrackId>(),
        pinnedTrackIds: new Set<TrackId>(),
        pinningTrackIds: new Set<TrackId>(),
        unavailableTrackIds: new Set<TrackId>(["t1" as TrackId]),
        currentTrack: null,
      },
      {
        ...base,
        favoriteIds: new Set<TrackId>(["t1" as TrackId, "t2" as TrackId]),
        audio: { isPlaying: true } as GraceClientSnapshot["audio"],
        currentTrack: tracks[1]!,
      },
      { ...base, currentTrack: tracks[0]!, pinningTrackIds: new Set<TrackId>(["t2" as TrackId]) },
      {
        ...base,
        favoriteIds: new Set<TrackId>(["t2" as TrackId]),
        pinnedTrackIds: new Set<TrackId>(["t2" as TrackId]),
        unavailableTrackIds: new Set<TrackId>(),
        audio: { isPlaying: false } as GraceClientSnapshot["audio"],
        currentTrack: tracks[1]!,
      },
    ];
    for (const snapshot of flagSnapshots) {
      setSnapshot(snapshot);
      await flushMicrotasks();
      expect(latest!.items).toBe(mountedItems);
      expect(latest!.dataSource).toBe(mounted.dataSource);
      expect(replaceSpy.mock.calls.length).toBe(mountedReplaceCalls);
      expect(listView!.snapshotApplications).toBe(mountedApplications);
    }

    for (const item of latest!.items) {
      if (item.type !== "track") continue;
      expect(Object.keys(item.data).sort()).toEqual(["index", "track"]);
    }
    replaceSpy.mockRestore();
  });

  it("replaces items and List rows when the query changes, including mid-toggle", async () => {
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { List, ListDataSource, renderRoot } = rendererMod;
    const { selectSearchScreenState } = await import("./libraryList.logic.ts");
    const { useSearchScreenList } = await import("./searchScreenList.ts");

    const base = makeSnapshot({
      effectiveCapabilities: {
        ...defaultRemoteCapabilities("env-home", "Home").features,
        acquisition: false,
      },
    });
    const [t1, t2] = base.tracks;
    const albums: ReadonlyArray<never> = [];
    const renderers = {};
    let setSnapshot!: (snapshot: GraceClientSnapshot) => void;
    let setQuery!: (query: { trimmed: string; matchingTracks: ReadonlyArray<Track> }) => void;
    let latest: ReturnType<typeof useSearchScreenList> | null = null;

    function App() {
      const [snapshot, set] = React.useState(base);
      const [query, setView] = React.useState({
        trimmed: "alpha",
        matchingTracks: [t1!] as ReadonlyArray<Track>,
      });
      setSnapshot = set;
      setQuery = setView;
      const state = selectSearchScreenState(snapshot);
      latest = useSearchScreenList({
        state,
        trimmed: query.trimmed,
        matchingTracks: query.matchingTracks,
        matchingAlbums: albums,
        bottomSpacerHeight: 20,
      });
      return React.createElement(List, { dataSource: latest.dataSource, renderers });
    }

    const replaceSpy = vi.spyOn(ListDataSource.prototype, "replaceData");
    fakeListViews.length = 0;
    const rootView = new FakeRootView();
    renderRoot(React.createElement(App), {
      view: rootView,
      addOnSizeChangedListener() {},
    });
    await flushMicrotasks();
    const initialItems = latest!.items;
    expect(initialItems.map((item) => item.key)).toEqual(["hdr-library", "lib:t1", "spacer"]);
    const callsAfterMount = replaceSpy.mock.calls.length;
    expect(callsAfterMount).toBe(1);
    const listView = fakeListViews.find((view) => view.snapshotApplications > 0)!;
    expect(listView).toBeDefined();
    const applicationsAfterMount = listView.snapshotApplications;

    setSnapshot({
      ...base,
      favoriteIds: new Set<TrackId>(["t1" as TrackId]),
      pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]),
      audio: { isPlaying: true } as GraceClientSnapshot["audio"],
    });
    setQuery({ trimmed: "beta", matchingTracks: [t2!, t1!] });
    await flushMicrotasks();
    expect(latest!.items).not.toBe(initialItems);
    expect(replaceSpy.mock.calls.length).toBe(callsAfterMount + 1);
    expect(listView.snapshotApplications).toBe(applicationsAfterMount + 1);
    expect(latest!.items.map((item) => item.key)).toEqual([
      "hdr-library",
      "lib:t2",
      "lib:t1",
      "spacer",
    ]);
    const trackItems = latest!.items.filter((item) => item.type === "track");
    expect(trackItems).toHaveLength(2);
    if (trackItems[0]?.type === "track" && trackItems[1]?.type === "track") {
      expect(Object.keys(trackItems[0].data).sort()).toEqual(["index", "track"]);
      expect(trackItems[0].data.track).toBe(t2);
      expect(trackItems[0].data.index).toBe(0);
      expect(trackItems[1].data.track).toBe(t1);
      expect(trackItems[1].data.index).toBe(1);
    }

    setSnapshot({ ...base, favoriteIds: new Set<TrackId>(["t2" as TrackId]) });
    await flushMicrotasks();
    expect(replaceSpy.mock.calls.length).toBe(callsAfterMount + 1);
    expect(listView.snapshotApplications).toBe(applicationsAfterMount + 1);
    replaceSpy.mockRestore();
  });

  it("dedupes matching tracks for ListDataSource and unmounts the list cleanly", async () => {
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { List, ListDataSource, renderRoot } = rendererMod;
    const { selectSearchScreenState } = await import("./libraryList.logic.ts");
    const { useSearchScreenList } = await import("./searchScreenList.ts");

    const base = makeSnapshot({
      effectiveCapabilities: {
        ...defaultRemoteCapabilities("env-home", "Home").features,
        acquisition: false,
      },
    });
    const [t1, t2] = base.tracks;
    const duplicateT1 = makeTrack({ id: "t1", title: "Alpha duplicate" });
    const albums: ReadonlyArray<never> = [];
    const renderers = {};
    let setShow!: (show: boolean) => void;
    let latest: ReturnType<typeof useSearchScreenList> | null = null;

    function Inner() {
      const state = selectSearchScreenState(base);
      latest = useSearchScreenList({
        state,
        trimmed: "a",
        matchingTracks: [t1!, duplicateT1, t2!],
        matchingAlbums: albums,
        bottomSpacerHeight: 20,
      });
      return React.createElement(List, { dataSource: latest.dataSource, renderers });
    }

    function App() {
      const [show, set] = React.useState(true);
      setShow = set;
      return show ? React.createElement(Inner) : null;
    }

    const replaceSpy = vi.spyOn(ListDataSource.prototype, "replaceData");
    fakeListViews.length = 0;
    const rootView = new FakeRootView();
    renderRoot(React.createElement(App), {
      view: rootView,
      addOnSizeChangedListener() {},
    });
    await flushMicrotasks();
    expect(latest!.items.map((item) => item.key)).toEqual([
      "hdr-library",
      "lib:t1",
      "lib:t2",
      "spacer",
    ]);
    const duplicateIndex = latest!.items.find((item) => item.key === "lib:t2");
    expect(duplicateIndex?.type).toBe("track");
    if (duplicateIndex?.type === "track") expect(duplicateIndex.data.index).toBe(1);
    const listView = fakeListViews.find((view) => view.snapshotApplications > 0)!;
    const callsBeforeUnmount = replaceSpy.mock.calls.length;
    setShow(false);
    await flushMicrotasks();
    expect(replaceSpy.mock.calls.length).toBe(callsBeforeUnmount);
    expect(listView.snapshotItems.length).toBeGreaterThan(0);
    replaceSpy.mockRestore();
  });
});
