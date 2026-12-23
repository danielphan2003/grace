import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/M3ButtonView";

@Android({ language: "kotlin", implementation: { className: "HybridM3ButtonView" } })
export declare class M3ButtonView extends View {
  public constructor();

  /** filled | tonal | outlined | text | icon | iconFilled | iconTonal | iconOutlined */
  variant: string;
  label: string;
  /** Material Rounded glyph codepoint (e.g. "\ue037"), or empty for text-only. */
  icon: string;
  iconSize: number;
  checkable: boolean;
  checked: boolean;
  disabled: boolean;
  contentDescription: string;
  setOnPress(listener?: () => void): void;
  setOnLongPress(listener?: () => void): void;
}
