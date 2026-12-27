import { getViewLayoutNode } from "nitro-ui-renderer";

import type { NativeViewHandle } from "./Motion.ts";

type LayoutNode = ReturnType<typeof getViewLayoutNode>;

interface NitroLayoutApi {
  readonly NLPoint: number;
  readonly NLBottom: number;
  NLSetHeight(node: LayoutNode, value: number, unit: number): void;
  NLSetMargin(node: LayoutNode, edge: number, value: number, unit: number): void;
  NLSolve(node: LayoutNode, width: number, height: number): void;
  NLApplyLayout(node: LayoutNode): void;
}

const layoutApi = (): NitroLayoutApi | undefined =>
  (globalThis as unknown as { nitroLayout?: NitroLayoutApi }).nitroLayout;

export function hasNativeViewLayout(): boolean {
  return layoutApi() !== undefined;
}

/**
 * Updates a view's layout height and bottom margin through Nitro's native layout node and
 * re-solves the host subtree, avoiding a React render for every spring frame.
 */
export function applyNativeViewLayoutHeight(
  view: NativeViewHandle,
  hostView: NativeViewHandle,
  height: number,
  marginBottom: number,
): boolean {
  const layout = layoutApi();
  if (layout === undefined) return false;
  const node = getViewLayoutNode(view);
  layout.NLSetHeight(node, height, layout.NLPoint);
  layout.NLSetMargin(node, layout.NLBottom, marginBottom, layout.NLPoint);
  const hostNode = getViewLayoutNode(hostView);
  const frame = hostView.getFrame();
  layout.NLSolve(hostNode, frame.width, frame.height);
  layout.NLApplyLayout(hostNode);
  return true;
}
