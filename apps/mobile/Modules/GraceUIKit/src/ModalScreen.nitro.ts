import { Android } from "nitro-core";
import type { View, ViewController } from "nitro-ui-renderer/hybrids";

export * from "#nitro/ModalScreen";

@Android({ language: "kotlin", implementation: { className: "HybridModalScreen" } })
export declare class ModalScreen extends View {
  public constructor();

  readonly viewController: ViewController;
  /** formSheet | pageSheet | fullScreenModal */
  presentation: string;
  detents: number[];
  setOnDismiss(listener?: () => void): void;
  dismiss(): void;
}
