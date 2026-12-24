import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/GracePressView";

@Android({ language: "kotlin", implementation: { className: "HybridGracePressView" } })
export declare class GracePressView extends View {
  public constructor();

  pressScale: number;
}
