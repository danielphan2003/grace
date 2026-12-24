import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/GraceListHostView";

@Android({ language: "kotlin", implementation: { className: "HybridGraceListHostView" } })
export declare class GraceListHostView extends View {
  public constructor();

  showScrollBar: boolean;
  disableOverscroll: boolean;
  reorderable: boolean;
  reorderMinIndex: number;
  refreshEnabled: boolean;
  refreshing: boolean;
  setOnUserDragStart(listener: (() => void) | undefined): void;
  setOnReorder(listener: ((fromIndex: number, toIndex: number) => void) | undefined): void;
  setOnRefresh(listener: (() => void) | undefined): void;
}
