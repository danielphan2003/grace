import type { ReactNode } from "react";
import { Image, View, type ViewProps } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { MaterialIcon, type MaterialIconName } from "./MaterialIcon.tsx";
import { Pressable } from "./Pressable.tsx";
import { CONTROL_SIZE, type GracePalette } from "./theme.ts";

/**
 * Exact Jetpack Compose `Glass` surface from Theme.kt:
 * secondaryContainer (or primaryContainer when `primary`), diagonal white sheen,
 * bright rim highlight border, and soft elevation shadow.
 */
export function Glass({
  palette,
  radius = 22,
  primary = false,
  strong = false,
  elevated = true,
  layout,
  style,
  children,
}: {
  readonly palette: GracePalette;
  readonly radius?: number;
  readonly primary?: boolean;
  readonly strong?: boolean;
  readonly elevated?: boolean;
  readonly layout?: ViewProps["layout"];
  readonly style?: ViewProps["style"];
  readonly children?: ReactNode;
}) {
  const fill = primary ? palette.tint : strong ? palette.glassStrong : palette.glass;
  return (
    <View
      layout={{
        overflow: "hidden",
        borderWidth: 1,
        ...layout,
      }}
      style={{
        background: fill,
        cornerRadius: radius,
        cornerCurve: "continuous",
        borderColor: primary ? "#FFFFFF45" : palette.glassRim,
        ...(elevated
          ? {
              boxShadow: [
                {
                  offsetX: 0,
                  offsetY: 5,
                  blurRadius: 16,
                  spreadDistance: 0,
                  color: palette.glassShadow,
                },
              ],
            }
          : {}),
        ...style,
      }}
    >
      {/* Subtle diagonal glass sheen matching Theme.kt Glass */}
      <View
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        style={{
          background: {
            type: "linear-gradient",
            colors: [palette.glassSheenStart, "#FFFFFF00", palette.glassSheenEnd],
            locations: [0, 0.55, 1],
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
          },
        }}
      />
      {children}
    </View>
  );
}

/**
 * Exact Jetpack Compose `Haze(strong)` backdrop from Theme.kt:
 * base surface + blurred active artwork + top-left diagonal & bottom-right warm tint washes.
 */
export function Haze({
  palette,
  blurredCover,
  strong = false,
}: {
  readonly palette: GracePalette;
  readonly blurredCover: ImageLoader | null;
  readonly strong?: boolean;
}) {
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      style={{ background: palette.base }}
    >
      {blurredCover !== null ? (
        <Image
          image={blurredCover}
          resizeMode="cover"
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          style={{ opacity: strong ? 0.18 : 0.075 }}
        />
      ) : null}

      {/* Top-left diagonal primaryContainer wash (richer bloom when no blurredCover, matching Welcome) */}
      <View
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        style={{
          background: {
            type: "linear-gradient",
            colors: [
              strong
                ? palette.hazeStrongTop
                : blurredCover === null
                  ? palette.hazeStrongTop
                  : palette.hazeTop,
              "#00000000",
            ],
            locations: [0, blurredCover === null ? 0.58 : 0.62],
            start: { x: blurredCover === null ? 0.5 : 0.08, y: 0 },
            end: { x: blurredCover === null ? 0.5 : 0.72, y: 0.7 },
          },
        }}
      />

      {/* Lower-right ambient glow wash */}
      <View
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        style={{
          background: {
            type: "linear-gradient",
            colors: ["#00000000", strong ? palette.hazeStrongBottom : palette.hazeBottom],
            locations: [0.35, 1],
            start: { x: 0.1, y: 0.2 },
            end: { x: 0.9, y: 0.95 },
          },
        }}
      />
    </View>
  );
}

export function GlyphButton({
  icon,
  color,
  size = CONTROL_SIZE,
  iconSize = 22,
  background,
  disabled = false,
  onPress,
}: {
  readonly icon: MaterialIconName;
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
        opacity: disabled ? 0.35 : 1,
      }}
    >
      <MaterialIcon name={icon} size={iconSize} color={color} />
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
  const pillSize = prominent ? 40 : 36;
  const bg = prominent
    ? favorite
      ? palette.primarySoft
      : palette.panelSoft
    : favorite
      ? palette.primarySoft
      : undefined;
  const tint = favorite ? palette.accent : palette.quiet;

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
          cornerRadius: pillSize / 2,
        }}
      >
        <MaterialIcon
          name={favorite ? "favorite" : "favorite_border"}
          size={prominent ? 21 : 19}
          color={tint}
        />
      </View>
    </Pressable>
  );
}

export function SheetHandle({ palette }: { readonly palette: GracePalette }) {
  return (
    <View
      layout={{
        width: "100%",
        height: 16,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        layout={{ width: 36, height: 4 }}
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
