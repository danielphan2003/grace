import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3SliderView";

@Android({ language: "kotlin", implementation: { className: "HybridM3SliderView" } })
export declare class M3SliderView extends View {
  public constructor();

  value: number;
  valueFrom: number;
  valueTo: number;
  stepSize: number;
  enabled: boolean;
  showLabel: boolean;
  contentDescription: string;
  /** "clock" formats millisecond values as m:ss for TalkBack & thumb labels; otherwise numeric. */
  valueFormat: string;
  setOnValueChange(listener?: (value: number) => void): void;
  setOnSlidingStart(listener?: () => void): void;
  setOnSlidingEnd(listener?: (value: number) => void): void;
}
