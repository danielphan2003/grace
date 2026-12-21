import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/SwipeActionsView";

/**
 * One swipe action rendered as a stretching colored pill with a Material glyph.
 * Colors accept CSS strings (#rgb, #rrggbb, #rrggbbaa, rgb(), rgba()).
 */
export interface GraceSwipeAction {
  readonly id: string;
  readonly title: string;
  readonly accessibilityLabel: string;
  readonly iconGlyph: string;
  readonly fill: string;
  readonly iconColor: string;
  /** "dismiss" slides the row away, "close" returns it, "none" triggers and closes. */
  readonly fullSwipe: string;
}

/**
 * Gmail-style row swipe: index 0 runs on left swipe, index 1 runs on right swipe.
 * An empty `actions` array (with `hasActions = false`) disables swiping.
 */
@Android({ language: "kotlin", implementation: { className: "HybridSwipeActionsView" } })
export declare class SwipeActionsView extends View {
  public constructor();

  actions: GraceSwipeAction[];
  /** Enables swipe recognition when actions are supplied lazily via `setActionProvider`. */
  hasActions: boolean;
  compact: boolean;
  /** Changing `resetKey` snaps a recycled row closed without animation. */
  resetKey: string;
  close(): void;
  setActionProvider(provider: (() => GraceSwipeAction[]) | undefined): void;
  setOnAction(listener: ((id: string) => void) | undefined): void;
}
