import { ContextMenuView, type GraceMenuItem } from "app-graceuikit";
import { type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";
import { materialIconGlyph } from "./MaterialIcon.tsx";
import type { NativeMenuAction } from "./uikit.ts";

interface NativeProps extends SharedViewProps {
  items?: GraceMenuItem[];
  menuTitle?: string;
  opensOnTap?: boolean;
  menuGravity?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    ContextMenuView: { view: ContextMenuView; props: NativeProps };
  }
}

const NativeContextMenu = registerView("ContextMenuView", () => new ContextMenuView(), {
  ...viewPropsSetters,
  items: (view, value) => {
    view.items = value ?? [];
  },
  menuTitle: (view, value) => {
    view.menuTitle = value ?? "";
  },
  opensOnTap: (view, value) => {
    view.opensOnTap = value ?? false;
  },
  menuGravity: (view, value) => {
    view.menuGravity = value ?? "start";
  },
});

function toNativeMenuItems(actions: ReadonlyArray<NativeMenuAction>): GraceMenuItem[] {
  return actions.map((action) => ({
    id: action.id,
    title: action.title,
    subtitle: action.subtitle ?? "",
    icon: materialIconGlyph(action.icon),
    checked: action.checked ?? false,
    destructive: action.destructive ?? false,
    disabled: action.disabled ?? false,
    section: action.section ?? "",
  }));
}

/**
 * Anchored native context menu over its children. Long-press opens by default while taps pass
 * through; set `opensOnTap` to use the wrapped view as a direct tap trigger.
 */
export function ContextMenu(
  props: Omit<SharedViewProps, "children"> & {
    readonly items: ReadonlyArray<NativeMenuAction> | (() => ReadonlyArray<NativeMenuAction>);
    readonly title?: string;
    readonly opensOnTap?: boolean;
    readonly menuGravity?: "start" | "end";
    readonly onSelect: (id: string) => void;
    readonly children?: ReactNode;
  },
) {
  const { items, title, opensOnTap, menuGravity, onSelect, ...viewProps } = props;
  const handler = useRef(onSelect);
  const provider = useRef(items);
  const lazy = typeof items === "function";
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps native menu callback refs current without recreating ref callback
  useLayoutEffect(() => {
    handler.current = onSelect;
    provider.current = items;
  });
  const ref = useCallback(
    (view: ContextMenuView | null) => {
      if (view === null) return;
      view.setOnSelect((id) => handler.current(id));
      if (lazy) {
        view.setItemProvider(() => {
          const current = provider.current;
          return toNativeMenuItems(typeof current === "function" ? current() : current);
        });
      }
      return () => {
        if (lazy) view.setItemProvider(undefined);
        view.setOnSelect(undefined);
      };
    },
    [lazy],
  );
  return (
    <NativeContextMenu
      {...viewProps}
      {...(lazy ? {} : { items: toNativeMenuItems(items) })}
      menuTitle={title ?? ""}
      opensOnTap={opensOnTap ?? false}
      menuGravity={menuGravity ?? (opensOnTap ? "end" : "start")}
      ref={ref}
    />
  );
}
