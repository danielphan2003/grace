import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/GraceGlassScopeView";

@Android({ language: "kotlin", implementation: { className: "HybridGraceGlassScopeView" } })
export declare class GraceGlassScopeView extends View {
  public constructor();

  includeParent: boolean;
}
