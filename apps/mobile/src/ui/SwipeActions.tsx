import { type GraceSwipeAction, SwipeActionsView } from "app-graceuikit";
import { type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";
import { materialIconGlyph, type MaterialIconName } from "./MaterialIcon.tsx";
import type { GraceTheme } from "./materialYou.logic.ts";
import { useTheme } from "./theme.ts";

interface NativeProps extends SharedViewProps {
  actions?: GraceSwipeAction[];
  hasActions?: boolean;
  compact?: boolean;
  resetKey?: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    SwipeActionsView: { view: SwipeActionsView; props: NativeProps };
  }
}

const NativeSwipeActions = registerView("SwipeActionsView", () => new SwipeActionsView(), {
  ...viewPropsSetters,
  actions: (view, value) => {
    view.actions = value ?? [];
  },
  hasActions: (view, value) => {
    view.hasActions = value ?? false;
  },
  compact: (view, value) => {
    view.compact = value ?? false;
  },
  resetKey: (view, value) => {
    view.resetKey = value ?? "";
  },
});

export type SwipeActionSpec = {
  readonly id: string;
  readonly title: string;
  readonly accessibilityLabel: string;
  readonly icon: MaterialIconName;
  readonly tone: "primary" | "secondary" | "tertiary" | "danger";
  readonly fullSwipe?: "dismiss" | "close" | "none";
};

function toneColors(theme: GraceTheme, tone: SwipeActionSpec["tone"]) {
  switch (tone) {
    case "primary":
      return { fill: theme.primary, iconColor: theme.onPrimary };
    case "secondary":
      return { fill: theme.secondaryContainer, iconColor: theme.onSecondaryContainer };
    case "tertiary":
      return { fill: theme.tertiaryContainer, iconColor: theme.onTertiaryContainer };
    case "danger":
      return { fill: theme.danger, iconColor: theme.onPrimary };
  }
}

function toNativeActions(
  actions: ReadonlyArray<SwipeActionSpec>,
  theme: GraceTheme,
): GraceSwipeAction[] {
  return actions.map((action) => ({
    id: action.id,
    title: action.title,
    accessibilityLabel: action.accessibilityLabel,
    iconGlyph: materialIconGlyph(action.icon),
    ...toneColors(theme, action.tone),
    fullSwipe: action.fullSwipe ?? "dismiss",
  }));
}

/**
 * Gmail-style row swipe: index 0 runs on left swipe, index 1 on right swipe.
 * An `onAction` returning a Promise that resolves false (or rejects) springs the row back.
 */
export function SwipeActions(
  props: Pick<SharedViewProps, "layout" | "style"> & {
    readonly actions: ReadonlyArray<SwipeActionSpec> | (() => ReadonlyArray<SwipeActionSpec>);
    readonly hasActions?: boolean;
    readonly compact?: boolean;
    readonly resetKey: string;
    readonly onAction: (id: string) => void | Promise<boolean>;
    readonly children?: ReactNode;
  },
) {
  const theme = useTheme();
  const lazy = typeof props.actions === "function";
  const stateRef = useRef({ onAction: props.onAction, actions: props.actions, theme });
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps native swipe callback refs current without recreating ref callback
  useLayoutEffect(() => {
    stateRef.current = { onAction: props.onAction, actions: props.actions, theme };
  });
  const ref = useCallback(
    (view: SwipeActionsView | null) => {
      if (view === null) return;
      view.setOnAction((id) => {
        const result = stateRef.current.onAction(id);
        if (!(result instanceof Promise)) return;
        result.then(
          (succeeded) => {
            if (!succeeded) view.close();
          },
          () => view.close(),
        );
      });
      if (lazy) {
        view.setActionProvider(() => {
          const { actions, theme: currentTheme } = stateRef.current;
          return toNativeActions(typeof actions === "function" ? actions() : actions, currentTheme);
        });
      }
      return () => {
        if (lazy) view.setActionProvider(undefined);
        view.setOnAction(undefined);
      };
    },
    [lazy],
  );
  return (
    <NativeSwipeActions
      {...(props.layout === undefined ? {} : { layout: props.layout })}
      {...(props.style === undefined ? {} : { style: props.style })}
      {...(lazy
        ? { hasActions: props.hasActions ?? true }
        : { actions: toNativeActions(props.actions as ReadonlyArray<SwipeActionSpec>, theme) })}
      compact={props.compact ?? false}
      resetKey={props.resetKey}
      ref={ref}
    >
      {props.children}
    </NativeSwipeActions>
  );
}
