import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3LyricLineView";

@Android({ language: "kotlin", implementation: { className: "HybridM3LyricLineView" } })
export declare class M3LyricLineView extends View {
  public constructor();

  /** Plain line fallback when wordsJson is empty. */
  text: string;
  /** Compact JSON array of { t, s, e, sp?, p?: { t, s, e }[] }. */
  wordsJson: string;
  active: boolean;
  playing: boolean;
  /** Current effective playback position in ms, used as the Choreographer interpolation anchor. */
  positionMs: number;
  syllableSync: boolean;
  reducedMotion: boolean;
  fontSizeSp: number;
  /** "start" | "center" | "end" */
  alignment: string;
  backgroundVoice: boolean;
  activeColor: string;
  inactiveColor: string;
  accentColor: string;
  setOnWordTap(listener?: (startMs: number) => void): void;
}
