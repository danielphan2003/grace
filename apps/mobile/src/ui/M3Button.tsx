import { M3ButtonView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";
import { materialIconGlyph, type MaterialIconName } from "./MaterialIcon.tsx";

export type M3ButtonVariant =
  | "filled"
  | "tonal"
  | "outlined"
  | "text"
  | "icon"
  | "iconFilled"
  | "iconTonal"
  | "iconOutlined";

interface NativeM3ButtonProps extends SharedViewProps {
  readonly variant: M3ButtonVariant;
  readonly label: string;
  readonly icon: string;
  readonly iconSize: number;
  readonly checked: boolean;
  readonly checkable: boolean;
  readonly disabled: boolean;
  readonly contentDescription: string;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3ButtonView: { view: M3ButtonView; props: NativeM3ButtonProps };
  }
}

const NativeM3Button = registerView("M3ButtonView", () => new M3ButtonView(), {
  ...viewPropsSetters,
  variant: (view, variant) => {
    view.variant = variant;
  },
  label: (view, label) => {
    view.label = label;
  },
  icon: (view, icon) => {
    view.icon = icon;
  },
  iconSize: (view, iconSize) => {
    view.iconSize = iconSize;
  },
  checked: (view, checked) => {
    view.checked = checked;
  },
  checkable: (view, checkable) => {
    view.checkable = checkable;
  },
  disabled: (view, disabled) => {
    view.disabled = disabled;
  },
  contentDescription: (view, contentDescription) => {
    view.contentDescription = contentDescription;
  },
  onPress: (view, onPress) => {
    view.setOnPress(onPress);
  },
  onLongPress: (view, onLongPress) => {
    view.setOnLongPress(onLongPress);
  },
});

const DEFAULT_HEIGHT_BY_VARIANT: Record<M3ButtonVariant, number> = {
  filled: 48,
  tonal: 48,
  outlined: 48,
  text: 48,
  icon: 48,
  iconFilled: 48,
  iconTonal: 48,
  iconOutlined: 48,
};

/**
 * Stock Material 3 Expressive MaterialButton (filled, tonal, outlined, text, and icon variants).
 * Uses Material 1.14.0 theme styles directly without overriding colors, ripples, or touch targets.
 */
export function M3Button(props: {
  readonly variant?: M3ButtonVariant;
  readonly label?: string;
  readonly icon?: MaterialIconName;
  readonly iconSize?: number;
  readonly checked?: boolean;
  readonly checkable?: boolean;
  readonly enabled?: boolean;
  readonly contentDescription?: string;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
  readonly layout?: ViewProps["layout"];
}) {
  const variant = props.variant ?? "filled";
  const isIconOnly =
    variant === "icon" ||
    variant === "iconFilled" ||
    variant === "iconTonal" ||
    variant === "iconOutlined";
  const defaultHeight = DEFAULT_HEIGHT_BY_VARIANT[variant];
  return (
    <NativeM3Button
      variant={variant}
      label={props.label ?? ""}
      icon={materialIconGlyph(props.icon)}
      iconSize={props.iconSize ?? (isIconOnly ? 22 : 18)}
      checked={props.checked ?? false}
      checkable={props.checkable ?? props.checked !== undefined}
      disabled={props.enabled === false}
      contentDescription={props.contentDescription ?? props.label ?? ""}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      layout={{
        minHeight: defaultHeight,
        flexShrink: 0,
        ...(isIconOnly ? { width: defaultHeight, height: defaultHeight } : {}),
        ...props.layout,
      }}
    />
  );
}
