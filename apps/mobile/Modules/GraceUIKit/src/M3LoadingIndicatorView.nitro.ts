import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3LoadingIndicatorView";

@Android({ language: "kotlin", implementation: { className: "HybridM3LoadingIndicatorView" } })
export declare class M3LoadingIndicatorView extends View {
  public constructor();

  indicatorSize: number;
  contentDescription: string;
}
