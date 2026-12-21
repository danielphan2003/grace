import { useEffect, useRef } from "react";
import { View } from "nitro-ui-renderer";
import { M3Button } from "./M3Button.tsx";
import { colorWithAlpha } from "./materialYou.logic.ts";
import { M3E_MOTION, type NativeViewHandle, runSpring } from "./Motion.ts";
import { useTheme } from "./theme.ts";

/**
 * OG Grace heart button backed by a native M3 icon MaterialButton (48dp touch
 * target + TalkBack semantics + M3E ripple) with a soft artwork-tinted halo
 * pill and spring pop when favorited.
 */
export function FavoriteHeartButton(props: {
  readonly favorite: boolean;
  readonly label: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const haloRef = useRef<NativeViewHandle | null>(null);
  const prevFavRef = useRef(props.favorite);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- triggers a short spring pop when toggling into the favorited state
  useEffect(() => {
    const becameFavorite = props.favorite && !prevFavRef.current;
    prevFavRef.current = props.favorite;
    if (!becameFavorite) return;
    const view = haloRef.current;
    if (!view) return;
    view.setScale(0.76, 0.76, 1);
    runSpring(
      view,
      () => {
        view.setScale(1, 1, 1);
      },
      M3E_MOTION.fastSpatial,
    );
  }, [props.favorite]);

  return (
    <View
      layout={{
        width: 48,
        height: 48,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        ref={haloRef}
        isUserInteractionEnabled={false}
        layout={{
          position: "absolute",
          width: 36,
          height: 36,
        }}
        style={{
          background: props.favorite
            ? colorWithAlpha(theme.primary, theme.dark ? 0.18 : 0.14)
            : undefined,
          cornerRadius: 18,
        }}
      />
      <M3Button
        variant="icon"
        icon={props.favorite ? "favorite" : "favorite_border"}
        checked={props.favorite}
        checkable
        iconSize={20}
        contentDescription={props.label}
        onPress={props.onPress}
      />
    </View>
  );
}
