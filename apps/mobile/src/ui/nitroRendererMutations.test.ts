import { describe, expect, it, vi } from "vite-plus/test";
import listPatchVectors from "./nitroListPatchVectors.json";

vi.mock("nitro-ui-runtime", () => ({}));
vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "ios", select: (v: any) => v.ios },
  Application: { state: "active", addOnStateChangedListener: () => ({ remove() {} }) },
}));

type FakeNode = { id: number; children: FakeNode[]; parent: FakeNode | null };

let nextViewPtr = 1;
let nextNodeId = 1;
const nodesByPtr = new Map<number, FakeNode>();
const counters = { solves: 0, visits: 0, rootSolves: 0, applyLayouts: 0 };
let mainRootNode: FakeNode | undefined;
let fakeViews: FakeView[] = [];

class FakeView {
  layoutNodePtr: number;
  layoutNode: FakeNode;
  children: FakeView[] = [];
  afterUpdates = 0;
  hidden = false;
  clipsToBounds = false;
  opacity = 1;
  cornerRadius = 0;
  cornerCurve = "circular";
  maskedCorners: string[] = [];
  borderWidth?: number;
  backgroundColor?: number;
  isUserInteractionEnabled = true;
  parent?: FakeView;
  constructor() {
    this.layoutNodePtr = nextViewPtr++;
    const node: FakeNode = { id: nextNodeId++, children: [], parent: null };
    this.layoutNode = node;
    nodesByPtr.set(this.layoutNodePtr, node);
    fakeViews.push(this);
  }
  getFrame() {
    return { x: 0, y: 0, width: 390, height: 844 };
  }
  getFrameInWindow() {
    return this.getFrame();
  }
  setFrame() {}
  appendChild(child: FakeView) {
    if (child.parent !== undefined) child.parent.removeChild(child);
    this.children.push(child);
    child.parent = this;
    const pn = this.layoutNode;
    const cn = child.layoutNode;
    if (cn.parent !== null) {
      const idx = cn.parent.children.indexOf(cn);
      if (idx >= 0) cn.parent.children.splice(idx, 1);
    }
    pn.children.push(cn);
    cn.parent = pn;
  }
  insertBefore(child: FakeView, beforeChild: FakeView) {
    if (child === beforeChild) return;
    if (child.parent !== undefined) child.parent.removeChild(child);
    const idx = this.children.indexOf(beforeChild);
    if (idx < 0) {
      this.appendChild(child);
      return;
    }
    this.children.splice(idx, 0, child);
    child.parent = this;
    const pn = this.layoutNode;
    const cn = child.layoutNode;
    const bn = beforeChild.layoutNode;
    const bidx = pn.children.indexOf(bn);
    pn.children.splice(bidx < 0 ? pn.children.length : bidx, 0, cn);
    cn.parent = pn;
  }
  removeChild(child: FakeView) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    if (child.parent === this) child.parent = undefined;
    const pn = this.layoutNode;
    const cn = child.layoutNode;
    const cidx = pn.children.indexOf(cn);
    if (cidx >= 0) pn.children.splice(cidx, 1);
    if (cn.parent === pn) cn.parent = null;
  }
  afterUpdate() {
    this.afterUpdates++;
  }
  setHidden(h: boolean) {
    this.hidden = h;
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

class FakeLabel extends FakeView {
  text = "";
  color = 0;
  fontSize = 17;
  fontWeight = "regular";
  font: unknown = undefined;
  lineHeight?: number;
  textAlign?: string;
  numberOfLines = 0;
  ellipsizeMode = "tail";
  iosRenderer = "label";
}

class FakeListView extends FakeView {
  horizontal = false;
  showsVerticalScrollIndicator = true;
  showsHorizontalScrollIndicator = true;
  snapshotRenderer:
    | ((cellId: number, container: FakeView, itemId: string, index: number) => void)
    | undefined;
  snapshotItems: any[] = [];
  snapshotCalls = 0;
  patchCalls: Array<{ indices: number[]; items: any[]; animated: boolean }> = [];
  constructor(_queueMicrotask: (fn: () => void) => void) {
    super();
  }
  setHorizontal(h: boolean) {
    this.horizontal = h;
  }
  setOnScroll() {}
  setRefreshControl() {}
  clearRefreshControl() {}
  setEstimatedItemSize() {}
  setAnchorItemId() {}
  setContentPadding() {}
  clearDataSource() {
    this.snapshotRenderer = undefined;
  }
  applySnapshot(items: any[], _animated: boolean, renderer: any, onApplied: () => void) {
    this.snapshotCalls++;
    this.snapshotItems = items;
    this.snapshotRenderer = renderer;
    queueMicrotask(() => {
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        const container = new FakeView();
        renderer(index + 1, container, item.id, index);
      }
      onApplied();
    });
  }
  applyItemUpdates(
    indices: number[],
    items: any[],
    animated: boolean,
    renderer: any,
    onApplied: () => void,
  ) {
    this.patchCalls.push({
      indices: [...indices],
      items: items.map((item) => ({ ...item })),
      animated,
    });
    this.snapshotRenderer = renderer;
    queueMicrotask(() => {
      for (let i = 0; i < indices.length; i++) {
        const index = indices[i]!;
        const item = items[i]!;
        this.snapshotItems[index] = item;
        const container = new FakeView();
        renderer(index + 1, container, item.id, index);
      }
      onApplied();
    });
  }
}

const hybridClasses = new Map<string, any>([
  ["core.Platform", { OS: "ios" }],
  [
    "renderer.Application",
    class {
      static createView = () => new FakeView();
    },
  ],
  ["renderer.View", FakeView],
  ["renderer.ContainerView", FakeView],
  ["renderer.Label", FakeLabel],
  ["renderer.ListView", FakeListView],
  ["renderer.ImageView", FakeView],
  ["renderer.MaskedView", FakeView],
  ["renderer.ScrollView", FakeView],
  ["renderer.ScrollViewContent", FakeView],
  ["renderer.TextInput", FakeView],
  [
    "renderer.ViewController",
    class {
      view = new FakeView();
      addOnSizeChangedListener() {}
    },
  ],
]);

(globalThis as any).__DEV__ = false;
(globalThis as any).NitroModulesProxy = {
  version: "1.0.0-alpha.nightly.137.gd4793c40b8b8",
  getHybridClass(name: string) {
    let cls = hybridClasses.get(name);
    if (cls === undefined) {
      cls = FakeView;
      hybridClasses.set(name, cls);
    }
    return cls;
  },
  hasHybridClass: (name: string) => hybridClasses.has(name),
  isHybridObject: () => false,
  getAllHybridClassNames: () => [...hybridClasses.keys()],
  buildType: "release",
};

const nullNode: FakeNode = { id: -1, children: [], parent: null };

function solve(root: FakeNode, _w: number, _h: number) {
  counters.solves++;
  if (root === mainRootNode) counters.rootSolves++;
  const visit = (node: FakeNode) => {
    counters.visits++;
    for (const child of node.children) visit(child);
  };
  visit(root);
}

(globalThis as any).nitroLayout = {
  NLNullNode: () => nullNode,
  NLNodeFromHandle(ptr: number) {
    const node = nodesByPtr.get(ptr);
    if (node === undefined) throw new Error(`unknown layout node ${ptr}`);
    return node;
  },
  NLParent: (n: FakeNode) => n.parent ?? nullNode,
  NLFirstChild: (n: FakeNode) => n.children[0] ?? nullNode,
  NLNextSibling(n: FakeNode) {
    if (n.parent === null) return nullNode;
    const idx = n.parent.children.indexOf(n);
    return n.parent.children[idx + 1] ?? nullNode;
  },
  NLChildCount: (n: FakeNode) => n.children.length,
  NLAppendChild(parent: FakeNode, child: FakeNode) {
    if (child.parent !== null) {
      const idx = child.parent.children.indexOf(child);
      if (idx >= 0) child.parent.children.splice(idx, 1);
    }
    parent.children.push(child);
    child.parent = parent;
  },
  NLInsertBefore(parent: FakeNode, child: FakeNode, before: FakeNode) {
    if (child.parent !== null) {
      const idx = child.parent.children.indexOf(child);
      if (idx >= 0) child.parent.children.splice(idx, 1);
    }
    const idx = parent.children.indexOf(before);
    parent.children.splice(idx < 0 ? parent.children.length : idx, 0, child);
    child.parent = parent;
  },
  NLRemoveChild(parent: FakeNode, child: FakeNode) {
    const idx = parent.children.indexOf(child);
    if (idx >= 0) parent.children.splice(idx, 1);
    if (child.parent === parent) child.parent = null;
  },
  NLSolve: solve,
  NLApplyLayout: () => {
    counters.applyLayouts++;
  },
  NLSetWidth() {},
  NLSetHeight() {},
  NLSetFlexGrow() {},
  NLSetFlexShrink() {},
  NLSetFlexBasis() {},
  NLSetFlexDirection() {},
  NLSetFlexWrap() {},
  NLSetRowGap() {},
  NLSetColumnGap() {},
  NLSetJustifyContent() {},
  NLSetAlignItems() {},
  NLSetAlignSelf() {},
  NLSetPositionType() {},
  NLSetOverflow() {},
  NLSetInset() {},
  NLSetMargin() {},
  NLSetPadding() {},
  NLSetBorder() {},
  NLSetHidden() {},
  NLSetMinWidth() {},
  NLSetMaxWidth() {},
  NLSetMinHeight() {},
  NLSetMaxHeight() {},
  NLSetAspectRatio() {},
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

function resetHarness() {
  nextViewPtr = 1;
  nextNodeId = 1;
  nodesByPtr.clear();
  counters.solves = 0;
  counters.visits = 0;
  counters.rootSolves = 0;
  counters.applyLayouts = 0;
  mainRootNode = undefined;
  fakeViews = [];
}

describe("nitro renderer layout mutations", () => {
  it("lays out a portal once per new List cell", async () => {
    resetHarness();
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { List, ListDataSource, View, renderRoot } = rendererMod;
    const rootView = new FakeView();
    mainRootNode = rootView.layoutNode;
    const dataSource = new ListDataSource();
    renderRoot(
      React.createElement(List, {
        dataSource,
        renderers: {
          row: ({ item }: any) =>
            React.createElement(View, {
              layout: { width: item.data.width, height: item.data.height },
              style: { opacity: 1 },
            }),
        },
      }),
      { view: rootView, addOnSizeChangedListener() {} },
    );
    await flushMicrotasks();
    expect(counters.solves).toBe(1);
    expect(counters.rootSolves).toBe(1);
    const N = 20;
    dataSource.replaceData(
      Array.from({ length: N }, (_, i) => ({
        key: `k${i}`,
        type: "row",
        data: { width: 100, height: 40 },
      })),
    );
    await flushMicrotasks();
    expect(counters.solves).toBe(1 + N);
    expect(counters.rootSolves).toBe(1);
  });

  it("still lays out and afterUpdate on real layout and style changes", async () => {
    resetHarness();
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { Text, renderRoot } = rendererMod;
    const rootView = new FakeView();
    mainRootNode = rootView.layoutNode;
    let setState: any;
    function App() {
      const [state, set] = React.useState({ width: 100, opacity: 1 });
      setState = set;
      return React.createElement(
        Text,
        {
          layout: { width: state.width },
          style: { opacity: state.opacity },
        },
        "hello",
      );
    }
    renderRoot(React.createElement(App), { view: rootView, addOnSizeChangedListener() {} });
    await flushMicrotasks();
    const label = fakeViews.find((v) => v instanceof FakeLabel)!;
    expect(label).toBeDefined();
    const solves0 = counters.solves;
    const root0 = counters.rootSolves;
    const after0 = label.afterUpdates;
    setState({ width: 200, opacity: 1 });
    await flushMicrotasks();
    expect(counters.solves).toBe(solves0 + 1);
    expect(counters.rootSolves).toBe(root0 + 1);
    expect(label.afterUpdates).toBe(after0 + 1);
    const solves1 = counters.solves;
    const root1 = counters.rootSolves;
    const after1 = label.afterUpdates;
    setState({ width: 200, opacity: 0.5 });
    await flushMicrotasks();
    expect(counters.solves).toBe(solves1 + 1);
    expect(counters.rootSolves).toBe(root1 + 1);
    expect(label.afterUpdates).toBe(after1 + 1);
  });

  it("still lays out on structural appendChild and removeChild mutations", async () => {
    resetHarness();
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { View, renderRoot } = rendererMod;
    const rootView = new FakeView();
    mainRootNode = rootView.layoutNode;
    let setShowChild: any;
    function App() {
      const [showChild, set] = React.useState(false);
      setShowChild = set;
      return React.createElement(
        React.Fragment,
        null,
        showChild ? React.createElement(View, { layout: { width: 10, height: 10 } }) : null,
      );
    }
    renderRoot(React.createElement(App), { view: rootView, addOnSizeChangedListener() {} });
    await flushMicrotasks();
    expect(rootView.children.length).toBe(0);
    const solves0 = counters.solves;
    const root0 = counters.rootSolves;
    setShowChild(true);
    await flushMicrotasks();
    expect(counters.solves).toBe(solves0 + 1);
    expect(counters.rootSolves).toBe(root0 + 1);
    expect(rootView.children.length).toBe(1);
    const solves1 = counters.solves;
    const root1 = counters.rootSolves;
    setShowChild(false);
    await flushMicrotasks();
    expect(counters.solves).toBe(solves1 + 1);
    expect(counters.rootSolves).toBe(root1 + 1);
    expect(rootView.children.length).toBe(0);
  });
});

type TestListTypes = { readonly row: { readonly value: string } };
type TestRow = { key: string; type: "row"; data: { value: string } };

function testRow(key: string, value: string): TestRow {
  return { key, type: "row", data: { value } };
}

const testRowConfig = {
  isContentEqualByType: { row: (a: TestRow, b: TestRow) => a.data.value === b.data.value },
};

describe("nitro renderer ListDataSource updates", () => {
  const row = testRow;

  it("matches sequential updateItem versions and publishes one patch snapshot", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const initial = [row("a", "a0"), row("b", "b0"), row("c", "c0")];
    const sequential = new ListDataSource<TestListTypes>(testRowConfig);
    const batched = new ListDataSource<TestListTypes>(testRowConfig);
    sequential.replaceData(initial);
    batched.replaceData(initial);
    const updates = [
      { index: 2, item: row("c", "c1") },
      { index: 0, item: row("a", "a1") },
      { index: 2, item: row("c", "c2") },
      { index: 1, item: row("b", "b0") },
    ];
    for (const update of updates) {
      sequential.updateItem(update.index, update.item);
    }
    let publishes = 0;
    batched.subscribe(() => {
      publishes++;
    });
    batched.updateItems(updates);
    expect(publishes).toBe(1);
    expect(batched.getSnapshot().entries).toEqual(sequential.getSnapshot().entries);
    const snapshot = batched.getSnapshot();
    expect(snapshot.patch?.indices).toEqual([0, 2]);
    expect(snapshot.patch?.entries.map((entry: any) => entry.id)).toEqual([
      snapshot.entries[0]!.id,
      snapshot.entries[2]!.id,
    ]);
    sequential.updateItem(1, row("b", "b2"));
    batched.updateItem(1, row("b", "b2"));
    expect(batched.getSnapshot().entries).toEqual(sequential.getSnapshot().entries);

    const before = batched.getSnapshot();
    batched.updateItems([]);
    expect(batched.getSnapshot()).toBe(before);
    expect(publishes).toBe(2);
  });

  it("skips duplicate identity scans when updateItem keeps the row identity", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    dataSource.replaceData([row("a", "a0"), row("b", "b0")]);
    let publishes = 0;
    dataSource.subscribe(() => {
      publishes++;
    });
    const validate = vi.fn(() => {
      throw new Error("duplicate scan");
    });
    (dataSource as any).validateUniqueIdentity = validate;
    dataSource.updateItem(0, row("a", "a0"));
    expect(validate).not.toHaveBeenCalled();
    expect(publishes).toBe(1);
    expect(dataSource.getSnapshot().patch).toEqual({ indices: [], entries: [] });
    expect(() => dataSource.updateItem(0, row("c", "c0"))).toThrow("duplicate scan");
    expect(validate).toHaveBeenCalledTimes(1);
    expect(publishes).toBe(1);
  });

  it("rejects duplicate identities only when a batch changes identities", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>();
    dataSource.replaceData([row("a", "a0"), row("b", "b0"), row("c", "c0")]);
    const snapshots: any[] = [];
    dataSource.subscribe((snapshot: any) => {
      snapshots.push(snapshot);
    });
    const validate = vi.fn(() => {
      throw new Error("duplicate scan");
    });
    (dataSource as any).validateUniqueIdentity = validate;
    dataSource.updateItems([
      { index: 0, item: row("a", "a1") },
      { index: 1, item: row("b", "b1") },
    ]);
    expect(validate).not.toHaveBeenCalled();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].patch?.indices).toEqual([0, 1]);

    const before = dataSource.getSnapshot();
    expect(() =>
      dataSource.updateItems([
        { index: 0, item: row("a", "a2") },
        { index: 2, item: row("a", "dup") },
      ]),
    ).toThrow(/duplicate/);
    expect(dataSource.getSnapshot()).toBe(before);
    expect(snapshots).toHaveLength(1);

    expect(() =>
      dataSource.updateItems([
        { index: 0, item: row("b", "collides-before-free") },
        { index: 1, item: row("y", "would-free-b") },
      ]),
    ).toThrow(/duplicate/);
    expect(dataSource.getSnapshot()).toBe(before);
    expect(snapshots).toHaveLength(1);

    expect(() =>
      dataSource.updateItems([
        { index: 0, item: row("a", "valid-before-invalid") },
        { index: 99, item: row("z", "out-of-range") },
      ]),
    ).toThrow(RangeError);
    expect(dataSource.getSnapshot()).toBe(before);
    expect(snapshots).toHaveLength(1);

    const sequential = new ListDataSource<TestListTypes>();
    const batched = new ListDataSource<TestListTypes>();
    const initial = [row("a", "a0"), row("b", "b0"), row("c", "c0")];
    sequential.replaceData(initial);
    batched.replaceData(initial);
    const identityUpdates = [
      { index: 0, item: row("x", "x0") },
      { index: 2, item: row("a", "moved") },
    ];
    for (const update of identityUpdates) {
      sequential.updateItem(update.index, update.item);
    }
    batched.updateItems(identityUpdates);
    expect(batched.getSnapshot().entries).toEqual(sequential.getSnapshot().entries);
    expect(batched.getSnapshot().patch).toBeUndefined();
  });

  it("emits patch metadata for same-order replaceData and falls back structurally", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    dataSource.replaceData([row("a", "a0"), row("b", "b0"), row("c", "c0")]);
    dataSource.replaceData([row("a", "a0"), row("b", "b1"), row("c", "c0")]);
    const changed = dataSource.getSnapshot();
    expect(changed.patch?.indices).toEqual([1]);
    expect(changed.patch?.entries.map((entry: any) => entry.id)).toEqual([changed.entries[1]!.id]);

    dataSource.replaceData([row("a", "a0"), row("b", "b1"), row("c", "c0")]);
    expect(dataSource.getSnapshot().patch).toEqual({ indices: [], entries: [] });

    dataSource.replaceData([row("c", "c0"), row("b", "b1"), row("a", "a0")]);
    expect(dataSource.getSnapshot().patch).toBeUndefined();
    dataSource.replaceData([row("c", "c0"), row("b", "b1"), row("a", "a0"), row("d", "d0")]);
    expect(dataSource.getSnapshot().patch).toBeUndefined();
    dataSource.removeItem(0);
    expect(dataSource.getSnapshot().patch).toBeUndefined();
  });

  it("deduplicates repeated indices in one batch and treats no-op updates as empty patches", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    dataSource.replaceData([row("a", "a0"), row("b", "b0"), row("c", "c0")]);
    const snapshots: any[] = [];
    dataSource.subscribe((snapshot: any) => {
      snapshots.push(snapshot);
    });
    dataSource.updateItems([
      { index: 2, item: row("c", "c1") },
      { index: 0, item: row("a", "a1") },
      { index: 2, item: row("c", "c2") },
    ]);
    expect(snapshots).toHaveLength(1);
    const patched = snapshots[0];
    expect(patched.patch?.indices).toEqual([0, 2]);
    expect(patched.patch?.entries.map((entry: any) => entry.id)).toEqual([
      patched.entries[0]!.id,
      patched.entries[2]!.id,
    ]);
    expect(new Set(patched.patch?.indices).size).toBe(patched.patch?.indices.length);

    const beforeEmpty = dataSource.getSnapshot();
    dataSource.updateItems([]);
    expect(dataSource.getSnapshot()).toBe(beforeEmpty);
    expect(snapshots).toHaveLength(1);

    const beforeNoop = dataSource.getSnapshot();
    dataSource.updateItems([{ index: 1, item: row("b", "b0") }]);
    expect(snapshots).toHaveLength(2);
    expect(dataSource.getSnapshot().patch).toEqual({ indices: [], entries: [] });
    expect(dataSource.getSnapshot().entries).toEqual(beforeNoop.entries);
  });

  it("matches the shared same-order and reorder vectors", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const initial = listPatchVectors.initialRows.map((entry) => row(entry.id, `v${entry.version}`));
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    dataSource.replaceData(initial);
    const sameOrder = listPatchVectors.sameOrderPatch;
    dataSource.updateItems(
      sameOrder.indices.map((index, offset) => ({
        index,
        item: row(sameOrder.descriptors[offset]!.id, `v${sameOrder.descriptors[offset]!.version}`),
      })),
    );
    const snapshot = dataSource.getSnapshot();
    expect(snapshot.patch?.indices).toEqual(sameOrder.indices);
    expect(snapshot.patch?.entries.map((entry: any) => [entry.item.key, entry.version])).toEqual(
      sameOrder.descriptors.map((descriptor) => [descriptor.id, descriptor.version]),
    );
    expect(snapshot.entries.map((entry: any) => [entry.item.key, entry.version])).toEqual(
      sameOrder.expectedRows.map((entry) => [entry.id, entry.version]),
    );

    const reordered = new ListDataSource<TestListTypes>(testRowConfig);
    reordered.replaceData(initial);
    reordered.moveItem(2, 0);
    reordered.moveItem(3, 2);
    expect(reordered.getSnapshot().patch).toBeUndefined();
    expect(
      reordered.getSnapshot().entries.map((entry: any) => [entry.item.key, entry.version]),
    ).toEqual(listPatchVectors.reorderedRows.map((entry) => [entry.id, entry.version]));
  });
});

describe("nitro renderer List patch updates", () => {
  const row = testRow;

  async function mountList(dataSource: any) {
    resetHarness();
    const React = await import("react");
    const rendererMod: any = await import("nitro-ui-renderer");
    const { List, View, renderRoot } = rendererMod;
    const rootView = new FakeView();
    mainRootNode = rootView.layoutNode;
    renderRoot(
      React.createElement(List, {
        dataSource,
        renderers: {
          row: () =>
            React.createElement(View, {
              layout: { width: 100, height: 40 },
              style: { opacity: 1 },
            }),
        },
      }),
      { view: rootView, addOnSizeChangedListener() {} },
    );
    await flushMicrotasks();
    return fakeViews.find((view) => view instanceof FakeListView) as FakeListView;
  }

  it("uses native patches for same-order updates and falls back on structural changes", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    const list = await mountList(dataSource);
    dataSource.replaceData([row("a", "a0"), row("b", "b0"), row("c", "c0"), row("d", "d0")]);
    await flushMicrotasks();
    const initialSnapshots = list.snapshotCalls;
    expect(list.patchCalls).toHaveLength(0);
    expect(list.snapshotItems).toHaveLength(4);

    dataSource.updateItems([
      { index: 2, item: row("c", "c1") },
      { index: 1, item: row("b", "b1") },
    ]);
    await flushMicrotasks();
    expect(list.patchCalls).toHaveLength(1);
    expect(list.patchCalls[0]?.indices).toEqual([1, 2]);
    expect(list.patchCalls[0]?.items.map((item: any) => item.id)).toEqual([
      list.snapshotItems[1]!.id,
      list.snapshotItems[2]!.id,
    ]);
    expect(list.snapshotCalls).toBe(initialSnapshots);

    dataSource.replaceData([row("a", "a0"), row("b", "b2"), row("c", "c1"), row("d", "d0")]);
    await flushMicrotasks();
    expect(list.patchCalls).toHaveLength(2);
    expect(list.patchCalls[1]?.indices).toEqual([1]);
    expect(list.snapshotCalls).toBe(initialSnapshots);

    dataSource.updateItem(0, row("a", "a0"));
    await flushMicrotasks();
    expect(list.patchCalls).toHaveLength(2);
    expect(list.snapshotCalls).toBe(initialSnapshots);

    dataSource.insertItem(2, row("x", "x0"));
    await flushMicrotasks();
    expect(list.snapshotCalls).toBe(initialSnapshots + 1);
    expect(list.snapshotItems).toHaveLength(5);

    dataSource.moveItem(0, 4);
    await flushMicrotasks();
    expect(list.snapshotCalls).toBe(initialSnapshots + 2);

    dataSource.removeItem(1);
    await flushMicrotasks();
    expect(list.snapshotCalls).toBe(initialSnapshots + 3);
    expect(list.snapshotItems).toHaveLength(4);

    dataSource.updateItem(0, row("z", "z0"));
    await flushMicrotasks();
    expect(list.snapshotCalls).toBe(initialSnapshots + 4);
    expect(list.patchCalls).toHaveLength(2);
  });

  it("falls back to a full snapshot when a newer patch supersedes a pending patch", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>();
    const list = await mountList(dataSource);
    dataSource.replaceData([row("a", "a0"), row("b", "b0"), row("c", "c0")]);
    await flushMicrotasks();
    const initialSnapshots = list.snapshotCalls;

    dataSource.updateItems([{ index: 0, item: row("a", "a1") }]);
    dataSource.updateItems([{ index: 1, item: row("b", "b1") }]);
    dataSource.updateItems([{ index: 2, item: row("c", "c1") }]);
    await flushMicrotasks();
    await flushMicrotasks();
    expect(list.patchCalls).toHaveLength(1);
    expect(list.snapshotCalls).toBe(initialSnapshots + 1);
    const finalEntries = dataSource.getSnapshot().entries;
    expect(list.snapshotItems.map((item: any) => item.version)).toEqual(
      finalEntries.map((entry: any) => entry.version),
    );
  });

  it("falls back to a full snapshot when native applyItemUpdates throws", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    const list = await mountList(dataSource);
    dataSource.replaceData([row("a", "a0"), row("b", "b0"), row("c", "c0")]);
    await flushMicrotasks();
    const initialSnapshots = list.snapshotCalls;
    const nativeApplyItemUpdates = list.applyItemUpdates;
    let patchAttempts = 0;
    list.applyItemUpdates = () => {
      patchAttempts++;
      throw new Error("native patch failed");
    };

    dataSource.updateItems([
      { index: 0, item: row("a", "a1") },
      { index: 2, item: row("c", "c1") },
    ]);
    await flushMicrotasks();
    expect(patchAttempts).toBe(1);
    expect(list.patchCalls).toHaveLength(0);
    expect(list.snapshotCalls).toBe(initialSnapshots + 1);
    const afterFallback = dataSource.getSnapshot().entries;
    expect(list.snapshotItems.map((item: any) => [item.id, item.version])).toEqual(
      afterFallback.map((entry: any) => [entry.id, entry.version]),
    );

    list.applyItemUpdates = nativeApplyItemUpdates;
    dataSource.updateItems([{ index: 1, item: row("b", "b1") }]);
    await flushMicrotasks();
    expect(list.patchCalls).toHaveLength(1);
    expect(list.patchCalls[0]?.indices).toEqual([1]);
    expect(list.snapshotCalls).toBe(initialSnapshots + 1);
    const afterRecovery = dataSource.getSnapshot().entries;
    expect(list.snapshotItems.map((item: any) => [item.id, item.version])).toEqual(
      afterRecovery.map((entry: any) => [entry.id, entry.version]),
    );
  });

  it("falls back to a full snapshot when native applyItemUpdates is missing or not callable", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    const list = await mountList(dataSource);
    dataSource.replaceData([row("a", "a0"), row("b", "b0"), row("c", "c0")]);
    await flushMicrotasks();
    const initialSnapshots = list.snapshotCalls;
    list.applyItemUpdates = undefined as any;

    dataSource.updateItems([{ index: 0, item: row("a", "a1") }]);
    await flushMicrotasks();
    expect(list.patchCalls).toHaveLength(0);
    expect(list.snapshotCalls).toBe(initialSnapshots + 1);
    expect(list.snapshotItems.map((item: any) => [item.id, item.version])).toEqual(
      dataSource.getSnapshot().entries.map((entry: any) => [entry.id, entry.version]),
    );

    list.applyItemUpdates = null as any;
    dataSource.updateItems([{ index: 2, item: row("c", "c2") }]);
    await flushMicrotasks();
    expect(list.snapshotCalls).toBe(initialSnapshots + 2);
    expect(list.snapshotItems.map((item: any) => [item.id, item.version])).toEqual(
      dataSource.getSnapshot().entries.map((entry: any) => [entry.id, entry.version]),
    );
  });

  it("keeps patch and full-snapshot fallback results equivalent", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const initial = [row("a", "a0"), row("b", "b0"), row("c", "c0"), row("d", "d0")];
    async function run(forceFallback: boolean) {
      const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
      const list = await mountList(dataSource);
      if (forceFallback) {
        list.applyItemUpdates = undefined as any;
      }
      dataSource.replaceData(initial);
      await flushMicrotasks();
      dataSource.updateItems([
        { index: 2, item: row("c", "c1") },
        { index: 1, item: row("b", "b1") },
      ]);
      await flushMicrotasks();
      dataSource.replaceData([row("a", "a0"), row("b", "b2"), row("c", "c1"), row("d", "d0")]);
      await flushMicrotasks();
      dataSource.updateItems([]);
      dataSource.updateItems([{ index: 0, item: row("a", "a0") }]);
      await flushMicrotasks();
      dataSource.updateItems([
        { index: 3, item: row("d", "d1") },
        { index: 0, item: row("a", "a1") },
      ]);
      await flushMicrotasks();
      return {
        descriptors: list.snapshotItems.map((item: any) => ({
          id: item.id,
          type: item.type,
          version: item.version,
          width: item.width,
          height: item.height,
        })),
        entries: dataSource.getSnapshot().entries.map((entry: any) => ({
          id: entry.id,
          version: entry.version,
          type: entry.item.type,
        })),
        patchCalls: list.patchCalls.length,
        snapshotCalls: list.snapshotCalls,
      };
    }
    const patched = await run(false);
    const fallback = await run(true);
    expect(patched.patchCalls).toBeGreaterThan(0);
    expect(fallback.patchCalls).toBe(0);
    expect(patched.descriptors).toEqual(fallback.descriptors);
    expect(patched.entries).toEqual(fallback.entries);
    expect(patched.entries.map((entry: any) => entry.version)).toEqual([9, 7, 5, 8]);
  });

  it("rejects duplicate row identities in a batch without notifying native", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>();
    const list = await mountList(dataSource);
    dataSource.replaceData([row("a", "a0"), row("b", "b0"), row("c", "c0")]);
    await flushMicrotasks();
    const initialSnapshots = list.snapshotCalls;
    const before = dataSource.getSnapshot();
    expect(() =>
      dataSource.updateItems([
        { index: 0, item: row("a", "a1") },
        { index: 2, item: row("a", "duplicate") },
      ]),
    ).toThrow(/duplicate/);
    await flushMicrotasks();
    expect(dataSource.getSnapshot()).toBe(before);
    expect(list.snapshotCalls).toBe(initialSnapshots);
    expect(list.patchCalls).toHaveLength(0);
  });

  it("does not call native for zero-length or no-op updates", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    const list = await mountList(dataSource);
    dataSource.replaceData([row("a", "a0"), row("b", "b0")]);
    await flushMicrotasks();
    const initialSnapshots = list.snapshotCalls;
    dataSource.updateItems([]);
    await flushMicrotasks();
    dataSource.updateItems([{ index: 0, item: row("a", "a0") }]);
    await flushMicrotasks();
    dataSource.updateItem(1, row("b", "b0"));
    await flushMicrotasks();
    expect(list.snapshotCalls).toBe(initialSnapshots);
    expect(list.patchCalls).toHaveLength(0);
  });

  it("matches shared vectors and forwards descriptor dimensions to native patches", async () => {
    const { ListDataSource } = await import("nitro-ui-renderer");
    const initial = listPatchVectors.initialRows.map((entry) => row(entry.id, `v${entry.version}`));
    const dataSource = new ListDataSource<TestListTypes>(testRowConfig);
    const list = await mountList(dataSource);
    dataSource.replaceData(initial);
    await flushMicrotasks();
    const initialSnapshots = list.snapshotCalls;
    const sameOrder = listPatchVectors.sameOrderPatch;
    dataSource.updateItems(
      sameOrder.indices.map((index, offset) => ({
        index,
        item: row(sameOrder.descriptors[offset]!.id, `v${sameOrder.descriptors[offset]!.version}`),
      })),
    );
    await flushMicrotasks();
    expect(list.patchCalls).toHaveLength(1);
    expect(list.patchCalls[0]?.indices).toEqual(sameOrder.indices);
    expect(list.patchCalls[0]?.animated).toBe(true);
    expect(list.patchCalls[0]?.items.map((item: any) => [item.id, item.version])).toEqual(
      sameOrder.descriptors.map((descriptor) => [
        JSON.stringify(["row", descriptor.id]),
        descriptor.version,
      ]),
    );
    expect(list.snapshotItems.map((item: any) => [item.id, item.version])).toEqual(
      sameOrder.expectedRows.map((entry) => [JSON.stringify(["row", entry.id]), entry.version]),
    );
    expect(list.snapshotCalls).toBe(initialSnapshots);

    const reordered = new ListDataSource<TestListTypes>(testRowConfig);
    const reorderedList = await mountList(reordered);
    reordered.replaceData(initial);
    await flushMicrotasks();
    const reorderedSnapshots = reorderedList.snapshotCalls;
    reordered.moveItem(2, 0);
    await flushMicrotasks();
    reordered.moveItem(3, 2);
    await flushMicrotasks();
    expect(reorderedList.snapshotCalls).toBe(reorderedSnapshots + 2);
    expect(reorderedList.snapshotItems.map((item: any) => [item.id, item.version])).toEqual(
      listPatchVectors.reorderedRows.map((entry) => [
        JSON.stringify(["row", entry.id]),
        entry.version,
      ]),
    );

    reordered.updateItems([{ index: 2, item: row("d", "v8") }]);
    await flushMicrotasks();
    expect(reorderedList.patchCalls).toHaveLength(1);
    expect(reorderedList.patchCalls[0]?.indices).toEqual([2]);
    expect(reorderedList.snapshotItems.map((item: any) => [item.id, item.version])).toEqual(
      listPatchVectors.staleAfterReorder.expectedRows.map((entry) => [
        JSON.stringify(["row", entry.id]),
        entry.version,
      ]),
    );

    const sized = new ListDataSource<TestListTypes>(testRowConfig);
    const sizedList = await mountList(sized);
    sized.replaceData([{ ...row("a", "a0"), width: 120, height: 44 }]);
    await flushMicrotasks();
    sized.updateItem(0, { ...row("a", "a1"), width: 140, height: 48 });
    await flushMicrotasks();
    expect(sizedList.patchCalls).toHaveLength(1);
    expect(sizedList.patchCalls[0]?.items[0]).toMatchObject({ width: 140, height: 48 });
  });

  it("falls back to a full snapshot for malformed patch metadata", async () => {
    const makeEntry = (id: string, version: number) => ({
      id: JSON.stringify(["row", id]),
      item: { key: id, type: "row", data: { value: `v${version}` } },
      version,
    });
    const baseEntries = () => [
      makeEntry("a", 1),
      makeEntry("b", 2),
      makeEntry("c", 3),
      makeEntry("d", 4),
    ];
    let snapshot: any = { entries: baseEntries(), animated: false };
    const listeners = new Set<(next: any) => void>();
    const source = {
      getSnapshot: () => snapshot,
      subscribe(listener: (next: any) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      publish(next: any) {
        snapshot = next;
        for (const listener of listeners) {
          listener(snapshot);
        }
      },
    };
    const list = await mountList(source);
    const initialSnapshots = list.snapshotCalls;
    expect(list.snapshotItems).toHaveLength(4);

    const variants: Array<{ entries: any[]; patch: any }> = [
      {
        entries: [makeEntry("a", 5), makeEntry("b", 2), makeEntry("c", 6), makeEntry("d", 4)],
        patch: { indices: [2, 0], entries: [makeEntry("c", 6), makeEntry("a", 5)] },
      },
      {
        entries: [makeEntry("a", 5), makeEntry("b", 7), makeEntry("c", 3), makeEntry("d", 4)],
        patch: { indices: [1, 1], entries: [makeEntry("b", 7), makeEntry("b", 7)] },
      },
      {
        entries: [makeEntry("a", 8), makeEntry("b", 2), makeEntry("c", 3), makeEntry("d", 4)],
        patch: { indices: [4], entries: [makeEntry("x", 9)] },
      },
      {
        entries: [makeEntry("a", 9), makeEntry("b", 2), makeEntry("c", 3), makeEntry("d", 4)],
        patch: { indices: [0.5], entries: [makeEntry("a", 9)] },
      },
      {
        entries: [makeEntry("a", 10), makeEntry("b", 2), makeEntry("c", 3), makeEntry("d", 4)],
        patch: { indices: [0], entries: [] },
      },
      {
        entries: [makeEntry("a", 11), makeEntry("b", 2), makeEntry("c", 3), makeEntry("d", 4)],
        patch: { indices: [0], entries: [makeEntry("b", 9)] },
      },
      {
        entries: [makeEntry("a", 12), makeEntry("b", 2), makeEntry("c", 3), makeEntry("d", 4)],
        patch: { indices: [], entries: [] },
      },
      {
        entries: [makeEntry("z", 5), makeEntry("b", 2), makeEntry("c", 3), makeEntry("d", 4)],
        patch: { indices: [0], entries: [makeEntry("z", 5)] },
      },
      {
        entries: [makeEntry("c", 3), makeEntry("a", 1), makeEntry("d", 4), makeEntry("b", 2)],
        patch: { indices: [1], entries: [makeEntry("b", 5)] },
      },
    ];
    let expectedSnapshots = initialSnapshots;
    for (const variant of variants) {
      source.publish({ entries: variant.entries, animated: true, patch: variant.patch });
      await flushMicrotasks();
      expectedSnapshots++;
      expect(list.patchCalls).toHaveLength(0);
      expect(list.snapshotCalls).toBe(expectedSnapshots);
      expect(list.snapshotItems.map((item: any) => [item.id, item.version])).toEqual(
        variant.entries.map((entry) => [entry.id, entry.version]),
      );
    }
  });
});
