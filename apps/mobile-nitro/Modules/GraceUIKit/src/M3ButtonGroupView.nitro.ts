import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3ButtonGroupView";

@Android({ language: "kotlin", implementation: { className: "HybridM3ButtonGroupView" } })
export declare class M3ButtonGroupView extends View {
  public constructor();

  labels: string[];
  /** Optional Material Rounded glyph codepoints parallel to labels. */
  icons: string[];
  selectedIndex: number;
  scrollable: boolean;
  setOnSelectionChange(listener?: (index: number) => void): void;
}
