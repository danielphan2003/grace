import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  type GraceMenuItem,
  type GraceNavAction,
  type GraceNavFilter,
  NavigationBarItems,
} from "app-graceuikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";
import { materialIconGlyph, type MaterialIconName } from "./MaterialIcon.tsx";

interface NativeNavBarProps extends SharedViewProps {
  readonly leadingTitle?: string;
  readonly leadingSubtitle?: string;
  readonly searchPlaceholder?: string;
  readonly filters?: GraceNavFilter[];
  readonly filterTitle?: string;
  readonly actions?: GraceNavAction[];
  readonly menuItems?: GraceMenuItem[];
  readonly menuTitle?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    NavigationBarItems: { view: NavigationBarItems; props: NativeNavBarProps };
  }
}

function sameArray<T>(
  prev: ReadonlyArray<T> | undefined,
  next: ReadonlyArray<T>,
  equal: (a: T, b: T) => boolean,
): boolean {
  if (prev === undefined || prev.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    if (!equal(prev[i]!, next[i]!)) return false;
  }
  return true;
}

function sameFilter(a: GraceNavFilter, b: GraceNavFilter): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.group === b.group &&
    a.on === b.on &&
    a.subtitle === b.subtitle &&
    a.glyph === b.glyph
  );
}

function sameAction(a: GraceNavAction, b: GraceNavAction): boolean {
  return a.id === b.id && a.title === b.title && a.glyph === b.glyph;
}

function sameMenuItem(a: GraceMenuItem, b: GraceMenuItem): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.subtitle === b.subtitle &&
    a.icon === b.icon &&
    a.destructive === b.destructive &&
    a.checked === b.checked &&
    a.disabled === b.disabled &&
    a.section === b.section
  );
}

const lastFilters = new WeakMap<NavigationBarItems, ReadonlyArray<GraceNavFilter>>();
const lastActions = new WeakMap<NavigationBarItems, ReadonlyArray<GraceNavAction>>();
const lastMenuItems = new WeakMap<NavigationBarItems, ReadonlyArray<GraceMenuItem>>();

const NativeNavigationBarItems = registerView(
  "NavigationBarItems",
  () => new NavigationBarItems(),
  {
    ...viewPropsSetters,
    leadingTitle: (view, value) => {
      view.leadingTitle = value;
    },
    leadingSubtitle: (view, value) => {
      view.leadingSubtitle = value;
    },
    searchPlaceholder: (view, value) => {
      view.searchPlaceholder = value;
    },
    filters: (view, value) => {
      const next = value ?? [];
      if (sameArray(lastFilters.get(view), next, sameFilter)) return;
      lastFilters.set(view, next);
      view.filters = next;
    },
    filterTitle: (view, value) => {
      view.filterTitle = value;
    },
    actions: (view, value) => {
      const next = value ?? [];
      if (sameArray(lastActions.get(view), next, sameAction)) return;
      lastActions.set(view, next);
      view.actions = next;
    },
    menuItems: (view, value) => {
      const next = value ?? [];
      if (sameArray(lastMenuItems.get(view), next, sameMenuItem)) return;
      lastMenuItems.set(view, next);
      view.menuItems = next;
    },
    menuTitle: (view, value) => {
      view.menuTitle = value;
    },
  },
);

const BAR_LAYOUT = { position: "absolute", width: 0, height: 0 } as const;

export interface NavBarFilterItem {
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly on: boolean;
  readonly subtitle?: string;
  readonly icon?: MaterialIconName;
}

export interface NavBarActionItem {
  readonly id: string;
  readonly title: string;
  readonly icon?: MaterialIconName;
  readonly onPress: () => void;
}

export interface NavBarMenuItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly icon?: MaterialIconName;
  readonly destructive?: boolean;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}

/**
 * Configures the native Android Toolbar for the current screen with T3 Code Nitro-style
 * connected M3E split buttons and animated expanding inline search.
 */
export function NavigationBar(props: {
  readonly title?: string;
  readonly subtitle?: string;
  readonly search?: {
    readonly placeholder: string;
    readonly onChange: (text: string) => void;
    readonly onActiveChange?: (active: boolean) => void;
    readonly onSubmit?: (text: string) => void;
  };
  readonly filters?: {
    readonly title?: string;
    readonly items: ReadonlyArray<NavBarFilterItem>;
    readonly onSelect: (id: string) => void;
  };
  readonly actions?: ReadonlyArray<NavBarActionItem>;
  readonly menu?: {
    readonly title?: string;
    readonly items: ReadonlyArray<NavBarMenuItem>;
  };
}) {
  const ref = useRef<NavigationBarItems | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  const nativeFilters = useMemo<GraceNavFilter[]>(
    () =>
      (props.filters?.items ?? []).map((item) => {
        const mapped: GraceNavFilter = {
          id: item.id,
          title: item.title,
          group: item.group,
          on: item.on,
          subtitle: item.subtitle,
          glyph: item.icon ? materialIconGlyph(item.icon) : undefined,
        };
        return mapped;
      }),
    [props.filters?.items],
  );

  const nativeActions = useMemo<GraceNavAction[]>(
    () =>
      (props.actions ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        glyph: item.icon ? materialIconGlyph(item.icon) : "",
      })),
    [props.actions],
  );

  const nativeMenuItems = useMemo<GraceMenuItem[]>(
    () =>
      (props.menu?.items ?? []).map((item) => {
        const mapped: GraceMenuItem = {
          id: item.id,
          title: item.title,
          subtitle: item.subtitle ?? "",
          icon: item.icon ? materialIconGlyph(item.icon) : "",
          destructive: item.destructive === true,
          checked: item.checked === true,
          disabled: item.disabled === true,
          section: "",
        };
        return mapped;
      }),
    [props.menu?.items],
  );

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- binds imperative native toolbar search callbacks once per mount
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view) return;
    view.setOnSearchTextChanged((text) => {
      propsRef.current.search?.onChange(text);
    });
    view.setOnSearchActiveChanged((active) => {
      propsRef.current.search?.onActiveChange?.(active);
    });
    view.setOnSearchSubmitted((text) => {
      propsRef.current.search?.onSubmit?.(text);
    });
    view.setOnFilterSelected((id) => {
      propsRef.current.filters?.onSelect(id);
    });
    view.setOnActionSelected((id) => {
      const action = propsRef.current.actions?.find((item) => item.id === id);
      if (action) {
        action.onPress();
        return;
      }
      const menuItem = propsRef.current.menu?.items.find((item) => item.id === id);
      menuItem?.onPress();
    });
    return () => {
      view.setOnSearchTextChanged(undefined);
      view.setOnSearchActiveChanged(undefined);
      view.setOnSearchSubmitted(undefined);
      view.setOnFilterSelected(undefined);
      view.setOnActionSelected(undefined);
    };
  }, []);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- closes native toolbar search cleanly on unmount
  useEffect(() => {
    return () => {
      ref.current?.dismissSearch();
    };
  }, []);

  return (
    <NativeNavigationBarItems
      ref={ref}
      layout={BAR_LAYOUT}
      leadingTitle={props.title}
      leadingSubtitle={props.subtitle}
      searchPlaceholder={props.search?.placeholder}
      filters={nativeFilters}
      filterTitle={props.filters?.title}
      actions={nativeActions}
      menuItems={nativeMenuItems}
      menuTitle={props.menu?.title}
    />
  );
}
