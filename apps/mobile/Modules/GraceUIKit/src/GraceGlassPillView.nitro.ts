import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/GraceGlassPillView";

@Android({ language: "kotlin", implementation: { className: "HybridGraceGlassPillView" } })
export declare class GraceGlassPillView extends View {
  public constructor();

  seekFeedback: boolean;
}
