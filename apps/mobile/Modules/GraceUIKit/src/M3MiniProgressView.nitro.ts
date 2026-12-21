import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3MiniProgressView";

@Android({ language: "kotlin", implementation: { className: "HybridM3MiniProgressView" } })
export declare class M3MiniProgressView extends View {
  public constructor();

  trackId: string;
  positionMs: number;
  durationMs: number;
  isPlaying: boolean;
  playbackSpeed: number;
  active: boolean;
  fillColor: string;
  barColor: string;
}
