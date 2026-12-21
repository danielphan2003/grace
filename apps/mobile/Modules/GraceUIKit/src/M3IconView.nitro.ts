import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3IconView";

@Android({ language: "kotlin", implementation: { className: "HybridM3IconView" } })
export declare class M3IconView extends View {
  public constructor();

  glyph: string;
  iconSize: number;
  color: string;
  contentDescription: string;
}
