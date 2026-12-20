import type { ReactNode } from "react";
import { Text, View, type ViewProps } from "nitro-ui-renderer";
import { Pressable } from "./Pressable.tsx";
import { CONTROL_SIZE, type GracePalette } from "./theme.ts";

export function Glass({
  palette,
  radius = 22,
  primary = false,
  strong = false,
  layout,
  style,
  children,
}: {
  readonly palette: GracePalette;
  readonly radius?: number;
  readonly primary?: boolean;
  readonly strong?: boolean;
  readonly layout?: ViewProps["layout"];
  readonly style?: ViewProps["style"];
  readonly children?: ReactNode;
}) {
  return (
    <View
      layout={{ overflow: "hidden", borderWidth: primary ? 0 : 1, ...layout }}
      style={{
        background: primary ? palette.tint : strong ? palette.glassStrong : palette.glass,
        cornerRadius: radius,
        cornerCurve: "continuous",
        borderColor: primary ? undefined : palette.glassBorder,
        ...style,
      }}
    >
      {children}
    </View>
  );
}

export function GlyphButton({
  icon,
  color,
  size = CONTROL_SIZE,
  iconSize = 20,
  background,
  disabled = false,
  onPress,
}: {
  readonly icon: string;
  readonly color: string;
  readonly size?: number;
  readonly iconSize?: number;
  readonly background?: string | undefined;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      layout={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{
        background,
        cornerRadius: size / 2,
        opacity: disabled ? 0.38 : 1,
      }}
    >
      <Text fontSize={iconSize} fontWeight="semibold" color={color} textAlign="center">
        {icon}
      </Text>
    </Pressable>
  );
}

export function FavoriteHeartButton({
  favorite,
  palette,
  prominent = false,
  onPress,
}: {
  readonly favorite: boolean;
  readonly palette: GracePalette;
  readonly prominent?: boolean;
  readonly onPress: () => void;
}) {
  const pillSize = prominent ? 42 : 36;
  // M3E expressive toggle morph: circle when inactive -> rounded square when favorited
  const radius = favorite ? Math.round(pillSize * 0.34) : Math.round(pillSize / 2);
  const bg = prominent
    ? favorite
      ? palette.tint
      : palette.panel
    : favorite
      ? palette.secondaryContainer
      : undefined;
  const tint = prominent
    ? favorite
      ? palette.onPrimary
      : palette.ink
    : favorite
      ? palette.accent
      : palette.quiet;

  return (
    <Pressable
      onPress={onPress}
      layout={{
        width: 44,
        height: 44,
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
        <Text fontSize={prominent ? 20 : 18} color={tint} textAlign="center">
          {favorite ? "♥" : "♡"}
        </Text>
      </View>
    </Pressable>
  );
}

export function SheetHandle({ palette }: { readonly palette: GracePalette }) {
  return (
    <View
      layout={{
        width: "100%",
        alignItems: "center",
        paddingTop: 10,
        paddingBottom: 6,
      }}
    >
      <View
        layout={{ width: 38, height: 4 }}
        style={{ background: palette.outline, cornerRadius: 2 }}
      />
    </View>
  );
}

export function Hairline({
  palette,
  marginHorizontal = 0,
  marginVertical = 0,
}: {
  readonly palette: GracePalette;
  readonly marginHorizontal?: number;
  readonly marginVertical?: number;
}) {
  return (
    <View
      layout={{
        height: 1,
        marginHorizontal,
        marginVertical,
      }}
      style={{ background: palette.hairline }}
    />
  );
}
