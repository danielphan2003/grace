import type { ReactNode } from "react";
import { Text, View, type Corner, type ViewProps } from "nitro-ui-renderer";
import { Pressable } from "./Pressable.tsx";
import type { GracePalette } from "./theme.ts";

export type M3EButtonVariant = "filled" | "tonal" | "outlined" | "text";

/**
 * Material 3 Expressive pill / squircle button with continuous corners.
 */
export function M3EButton({
  palette,
  label,
  icon,
  variant = "filled",
  size = "medium",
  selected = false,
  disabled = false,
  layout,
  onPress,
}: {
  readonly palette: GracePalette;
  readonly label?: string;
  readonly icon?: string;
  readonly variant?: M3EButtonVariant;
  readonly size?: "small" | "medium" | "large";
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly layout?: ViewProps["layout"];
  readonly onPress: () => void;
}) {
  const height = size === "large" ? 54 : size === "small" ? 40 : 48;
  const radius = selected ? 14 : height / 2;
  const bg =
    variant === "filled"
      ? palette.tint
      : variant === "tonal"
        ? palette.secondaryContainer
        : variant === "outlined"
          ? palette.base
          : undefined;
  const fg =
    variant === "filled"
      ? palette.onPrimary
      : variant === "tonal"
        ? palette.onSecondaryContainer
        : palette.ink;

  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      layout={{
        height,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: label ? (size === "small" ? 14 : 20) : 0,
        minWidth: height,
        gap: 8,
        borderWidth: variant === "outlined" ? 1 : 0,
        ...layout,
      }}
      style={{
        background: bg,
        cornerRadius: radius,
        cornerCurve: "continuous",
        borderColor: variant === "outlined" ? palette.outline : undefined,
        opacity: disabled ? 0.45 : 1,
      }}
    >
      {icon ? (
        <Text fontSize={size === "large" ? 18 : 16} fontWeight="bold" color={fg}>
          {icon}
        </Text>
      ) : null}
      {label ? (
        <Text
          fontSize={size === "large" ? 16 : size === "small" ? 13 : 15}
          fontWeight="bold"
          color={fg}
          numberOfLines={1}
        >
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

/**
 * Material 3 Expressive toggle icon button:
 * morphs between a full circle when unselected and a rounded square (14dp) in tonal container when selected.
 */
export function M3EToggleIconButton({
  palette,
  icon,
  selected,
  size = 44,
  iconSize = 19,
  prominent = false,
  onPress,
}: {
  readonly palette: GracePalette;
  readonly icon: string;
  readonly selected: boolean;
  readonly size?: number;
  readonly iconSize?: number;
  readonly prominent?: boolean;
  readonly onPress: () => void;
}) {
  const pillSize = prominent ? size : Math.max(36, size - 6);
  const radius = selected ? Math.round(pillSize * 0.34) : Math.round(pillSize / 2);
  const bg = selected
    ? prominent
      ? palette.tint
      : palette.secondaryContainer
    : prominent
      ? palette.panel
      : undefined;
  const fg = selected
    ? prominent
      ? palette.onPrimary
      : palette.accent
    : prominent
      ? palette.ink
      : palette.quiet;

  return (
    <Pressable
      onPress={onPress}
      layout={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        layout={{
          width: pillSize,
          height: pillSize,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{
          background: bg,
          cornerRadius: radius,
          cornerCurve: "continuous",
        }}
      >
        <Text fontSize={iconSize} fontWeight="bold" color={fg} textAlign="center">
          {icon}
        </Text>
      </View>
    </Pressable>
  );
}

export interface M3EConnectedOption<T extends string> {
  readonly id: T;
  readonly label: string;
  readonly icon?: string;
}

/**
 * Material 3 Expressive connected button group:
 * outer caps have full pill radius while inner joints stay tight (6dp) and morph to full pill when selected.
 */
export function M3EConnectedButtonGroup<T extends string>({
  palette,
  options,
  selected,
  size = "medium",
  onSelect,
}: {
  readonly palette: GracePalette;
  readonly options: ReadonlyArray<M3EConnectedOption<T>>;
  readonly selected: T;
  readonly size?: "small" | "medium";
  readonly onSelect: (id: T) => void;
}) {
  const height = size === "small" ? 40 : 44;
  return (
    <View layout={{ flexDirection: "row", gap: 3 }}>
      {options.map((opt, idx) => {
        const active = opt.id === selected;
        const isFirst = idx === 0;
        const isLast = idx === options.length - 1;
        const maskedCorners: Corner[] | undefined = active
          ? undefined
          : isFirst && !isLast
            ? ["topLeft", "bottomLeft"]
            : isLast && !isFirst
              ? ["topRight", "bottomRight"]
              : !isFirst && !isLast
                ? []
                : undefined;

        return (
          <Pressable
            key={opt.id}
            onPress={() => onSelect(opt.id)}
            layout={{
              flex: 1,
              height,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 10,
              gap: 5,
            }}
            style={{
              background: active ? palette.tint : palette.panel,
              cornerRadius: active ? height / 2 : isFirst || isLast ? height / 2 : 6,
              cornerCurve: "continuous",
              ...(maskedCorners ? { maskedCorners } : {}),
            }}
          >
            {opt.icon ? (
              <Text
                fontSize={14}
                fontWeight="bold"
                color={active ? palette.onPrimary : palette.quiet}
              >
                {opt.icon}
              </Text>
            ) : null}
            <Text
              fontSize={size === "small" ? 13 : 14}
              fontWeight={active ? "bold" : "semibold"}
              color={active ? palette.onPrimary : palette.ink}
              numberOfLines={1}
            >
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Material 3 Expressive Floating Toolbar container (pill-shaped tonal elevated dock).
 */
export function M3EFloatingToolbar({
  palette,
  radius = 26,
  layout,
  children,
}: {
  readonly palette: GracePalette;
  readonly radius?: number;
  readonly layout?: ViewProps["layout"];
  readonly children: ReactNode;
}) {
  return (
    <View
      layout={{ overflow: "hidden", borderWidth: 1, ...layout }}
      style={{
        background: palette.glassStrong,
        cornerRadius: radius,
        cornerCurve: "continuous",
        borderColor: palette.glassBorder,
      }}
    >
      {children}
    </View>
  );
}

/**
 * Material 3 Expressive squircle FAB.
 */
export function M3EFab({
  palette,
  icon,
  size = 48,
  iconSize = 20,
  radius = 16,
  onPress,
}: {
  readonly palette: GracePalette;
  readonly icon: string;
  readonly size?: number;
  readonly iconSize?: number;
  readonly radius?: number;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      layout={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{
        background: palette.tint,
        cornerRadius: radius,
        cornerCurve: "continuous",
      }}
    >
      <Text fontSize={iconSize} fontWeight="bold" color={palette.onPrimary} textAlign="center">
        {icon}
      </Text>
    </Pressable>
  );
}

/**
 * Material 3 Expressive grouped card item (segmented vertical stack with rounded outer caps and tight inner joints).
 */
export function M3EGroupedCard({
  palette,
  position,
  selected = false,
  layout,
  children,
}: {
  readonly palette: GracePalette;
  readonly position: "single" | "first" | "middle" | "last";
  readonly selected?: boolean;
  readonly layout?: ViewProps["layout"];
  readonly children: ReactNode;
}) {
  const maskedCorners: Corner[] | undefined =
    position === "first"
      ? ["topLeft", "topRight"]
      : position === "last"
        ? ["bottomLeft", "bottomRight"]
        : position === "middle"
          ? []
          : undefined;

  return (
    <View
      layout={{ overflow: "hidden", ...layout }}
      style={{
        background: selected ? palette.secondaryContainerSoft : palette.base,
        cornerRadius: position === "middle" ? 6 : 18,
        cornerCurve: "continuous",
        ...(maskedCorners ? { maskedCorners } : {}),
      }}
    >
      {children}
    </View>
  );
}
