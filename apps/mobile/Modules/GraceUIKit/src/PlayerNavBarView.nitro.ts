import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/PlayerNavBarView";

export interface PlayerNavBarItemData {
  id: string;
  label: string;
  glyph: string;
  activeBadgeGlyph: string;
  contentDescription: string;
}

@Android({ language: "kotlin", implementation: { className: "HybridPlayerNavBarView" } })
export declare class PlayerNavBarView extends View {
  public constructor();

  items: PlayerNavBarItemData[];
  selectedIndex: number;
  setOnSelect(listener: ((index: number) => void) | undefined): void;
  setOnReselect(listener: ((index: number) => void) | undefined): void;
}
