import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";
import type { GraceMenuItem } from "./GraceUIKit.nitro";

export * from "#nitro/ContextMenuView";

/**
 * Anchored native context menu container. By default, long-press opens the menu while taps pass
 * through to children. Set `opensOnTap` to true for dedicated menu trigger buttons.
 */
@Android({ language: "kotlin", implementation: { className: "HybridContextMenuView" } })
export declare class ContextMenuView extends View {
  public constructor();

  items: GraceMenuItem[];
  menuTitle: string;
  opensOnTap: boolean;
  menuGravity: string;
  setItemProvider(provider: (() => GraceMenuItem[]) | undefined): void;
  setOnSelect(listener: ((id: string) => void) | undefined): void;
}
