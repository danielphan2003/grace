import { Android } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";
import type { GraceMenuItem } from "./GraceUIKit.nitro";

export * from "#nitro/NavigationBarItems";

export interface GraceNavFilter {
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly on: boolean;
  readonly subtitle?: string;
  readonly glyph?: string;
}

export interface GraceNavAction {
  readonly id: string;
  readonly title: string;
  readonly glyph: string;
}

@Android({ language: "kotlin", implementation: { className: "HybridNavigationBarItems" } })
export declare class NavigationBarItems extends View {
  public constructor();
  leadingTitle: string | undefined;
  leadingSubtitle: string | undefined;
  searchPlaceholder: string | undefined;
  filters: GraceNavFilter[];
  filterTitle: string | undefined;
  actions: GraceNavAction[];
  menuItems: GraceMenuItem[];
  menuTitle: string | undefined;
  setOnSearchTextChanged(listener: ((text: string) => void) | undefined): void;
  setOnSearchActiveChanged(listener: ((active: boolean) => void) | undefined): void;
  setOnSearchSubmitted(listener: ((text: string) => void) | undefined): void;
  setSearchText(text: string): void;
  dismissSearch(): void;
  setOnFilterSelected(listener: ((id: string) => void) | undefined): void;
  setOnActionSelected(listener: ((id: string) => void) | undefined): void;
}
