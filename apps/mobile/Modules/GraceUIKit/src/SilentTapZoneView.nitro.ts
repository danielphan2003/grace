import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/SilentTapZoneView";

@Android({ language: "kotlin", implementation: { className: "HybridSilentTapZoneView" } })
export declare class SilentTapZoneView extends View {
  public constructor();

  enabled: boolean;
  sideFraction: number;
  setOnLeftTap(listener: (() => void) | undefined): void;
  setOnRightTap(listener: (() => void) | undefined): void;
}
