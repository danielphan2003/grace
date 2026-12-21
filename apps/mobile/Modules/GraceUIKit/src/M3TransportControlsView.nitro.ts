import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3TransportControlsView";

@Android({ language: "kotlin", implementation: { className: "HybridM3TransportControlsView" } })
export declare class M3TransportControlsView extends View {
  public constructor();

  isPlaying: boolean;
  isBuffering: boolean;
  canPrevious: boolean;
  canNext: boolean;
  compact: boolean;
  setOnPrevious(listener?: () => void): void;
  setOnPlayPause(listener?: () => void): void;
  setOnNext(listener?: () => void): void;
}
