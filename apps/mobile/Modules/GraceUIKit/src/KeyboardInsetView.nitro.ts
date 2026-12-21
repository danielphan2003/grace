import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/KeyboardInsetView";

@Android({ language: "kotlin", implementation: { className: "HybridKeyboardInsetView" } })
export declare class KeyboardInsetView extends View {
  public constructor();
}
