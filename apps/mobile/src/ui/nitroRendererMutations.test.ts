import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-runtime", () => ({}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios", select: (v: any) => v.ios } }));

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
}

const hybridClasses = new Map<string, any>([
  ["core.Platform", { OS: "ios" }],
  ["renderer.Application", { createView: () => new FakeView() }],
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
