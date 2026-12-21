import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3SwitchView";

@Android({ language: "kotlin", implementation: { className: "HybridM3SwitchView" } })
export declare class M3SwitchView extends View {
  public constructor();

  checked: boolean;
  enabled: boolean;
  contentDescription: string;
  setOnCheckedChange(listener?: (checked: boolean) => void): void;
}
