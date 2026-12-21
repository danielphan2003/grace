import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3WavyProgressView";

@Android({ language: "kotlin", implementation: { className: "HybridM3WavyProgressView" } })
export declare class M3WavyProgressView extends View {
  public constructor();

  progress: number;
  indeterminate: boolean;
  animating: boolean;
}
