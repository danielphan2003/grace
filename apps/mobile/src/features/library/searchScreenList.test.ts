import { defaultRemoteCapabilities, type GraceClientSnapshot } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-runtime", () => ({}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios", select: (v: any) => v.ios } }));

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

describe("SearchScreen list pipeline", () => {
  it("keeps item identity and skips replaceData on flag toggles", async () => {
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { ListDataSource, renderRoot } = rendererMod;
    const { selectSearchScreenState } = await import("./libraryList.logic.ts");
    const { useSearchScreenList } = await import("./searchScreenList.ts");

    const base = makeSnapshot();
    const tracks = base.tracks;
    const albums: ReadonlyArray<never> = [];
    let setSnapshot!: (snapshot: GraceClientSnapshot) => void;
    let latest: ReturnType<typeof useSearchScreenList> | null = null;
    let initial: ReturnType<typeof useSearchScreenList> | null = null;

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
        themeKey: "theme",
      });
      if (initial === null) initial = result;
      latest = result;
      return null;
    }

    const replaceSpy = vi.spyOn(ListDataSource.prototype, "replaceData");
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
    expect(mountedReplaceCalls).toBeGreaterThan(0);

    const flagChanged: GraceClientSnapshot = {
      ...base,
      favoriteIds: new Set<TrackId>(["t2" as TrackId]),
      pinnedTrackIds: new Set<TrackId>(["t2" as TrackId]),
      pinningTrackIds: new Set<TrackId>(["t2" as TrackId]),
      unavailableTrackIds: new Set<TrackId>(["t2" as TrackId]),
      audio: { isPlaying: true } as GraceClientSnapshot["audio"],
    };
    setSnapshot(flagChanged);
    await flushMicrotasks();
    expect(latest!.items).toBe(mountedItems);
    expect(latest!.dataSource).toBe(mounted.dataSource);
    expect(replaceSpy.mock.calls.length).toBe(mountedReplaceCalls);

    setSnapshot({ ...base, currentTrack: tracks[1]! });
    await flushMicrotasks();
    expect(latest!.items).toBe(mountedItems);
    expect(replaceSpy.mock.calls.length).toBe(mountedReplaceCalls);

    for (const item of latest!.items) {
      if (item.type !== "track") continue;
      expect(Object.keys(item.data).sort()).toEqual(["index", "themeKey", "track"]);
    }
    replaceSpy.mockRestore();
  });

  it("replaces items when the query changes", async () => {
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { ListDataSource, renderRoot } = rendererMod;
    const { selectSearchScreenState } = await import("./libraryList.logic.ts");
    const { useSearchScreenList } = await import("./searchScreenList.ts");

    const snapshot = makeSnapshot({
      effectiveCapabilities: {
        ...defaultRemoteCapabilities("env-home", "Home").features,
        acquisition: false,
      },
    });
    const [t1, t2] = snapshot.tracks;
    const albums: ReadonlyArray<never> = [];
    let setQuery!: (query: { trimmed: string; matchingTracks: ReadonlyArray<Track> }) => void;
    let latest: ReturnType<typeof useSearchScreenList> | null = null;

    function App() {
      const [query, set] = React.useState({
        trimmed: "alpha",
        matchingTracks: [t1!] as ReadonlyArray<Track>,
      });
      setQuery = set;
      const state = selectSearchScreenState(snapshot);
      latest = useSearchScreenList({
        state,
        trimmed: query.trimmed,
        matchingTracks: query.matchingTracks,
        matchingAlbums: albums,
        bottomSpacerHeight: 20,
        themeKey: "theme",
      });
      return null;
    }

    const replaceSpy = vi.spyOn(ListDataSource.prototype, "replaceData");
    const rootView = new FakeRootView();
    renderRoot(React.createElement(App), {
      view: rootView,
      addOnSizeChangedListener() {},
    });
    await flushMicrotasks();
    const initialItems = latest!.items;
    expect(initialItems.map((item) => item.key)).toEqual(["hdr-library", "lib:t1", "spacer"]);
    const callsAfterMount = replaceSpy.mock.calls.length;

    setQuery({ trimmed: "beta", matchingTracks: [t2!] });
    await flushMicrotasks();
    expect(latest!.items).not.toBe(initialItems);
    expect(replaceSpy.mock.calls.length).toBeGreaterThan(callsAfterMount);
    expect(latest!.items.map((item) => item.key)).toEqual(["hdr-library", "lib:t2", "spacer"]);
    const trackItem = latest!.items.find((item) => item.type === "track");
    expect(trackItem?.type).toBe("track");
    if (trackItem?.type === "track") {
      expect(Object.keys(trackItem.data).sort()).toEqual(["index", "themeKey", "track"]);
      expect(trackItem.data.track).toBe(t2);
    }
    replaceSpy.mockRestore();
  });
});
