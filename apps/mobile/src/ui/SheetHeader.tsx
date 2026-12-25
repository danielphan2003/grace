import { useLayoutEffect, useMemo, useRef } from "react";
import { GestureRecognizerState, PanGestureRecognizer, Text, View } from "nitro-ui-renderer";
import { M3Button } from "./M3Button.tsx";
import { colorWithAlpha } from "./materialYou.logic.ts";
import { useTheme } from "./theme.ts";
import { triggerHaptic } from "./uikit.ts";

export function SheetHeader(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly onClose?: () => void;
}) {
  const theme = useTheme();
  const onCloseRef = useRef(props.onClose);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps pan recognizer dismissal callback current without recreating recognizer
  useLayoutEffect(() => {
    onCloseRef.current = props.onClose;
  });

  const panRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      if (!onCloseRef.current) return false;
      const t = recognizer.translation(view);
      return t.y > 0 && Math.abs(t.y) >= Math.abs(t.x) * 0.8;
    };
    pan.onPan = (recognizer, view) => {
      if (recognizer.state !== GestureRecognizerState.Ended) return;
      const t = recognizer.translation(view);
      const v = recognizer.velocity(view);
      if (t.y > 40 || (v.y > 420 && t.y > 10)) {
        triggerHaptic("selection");
        onCloseRef.current?.();
      }
    };
    return [pan];
  }, []);

  return (
    <View
      gestureRecognizers={props.onClose ? panRecognizers : undefined}
      layout={{ paddingTop: 8 }}
      style={{ background: theme.surfaceContainerLow }}
    >
      {props.onClose ? (
        <View layout={{ alignItems: "center", paddingBottom: 4 }}>
          <View
            layout={{ width: 36, height: 4 }}
            style={{
              background: colorWithAlpha(theme.muted, 0.38),
              cornerRadius: 999,
            }}
          />
        </View>
      ) : null}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 20,
          paddingRight: 8,
          paddingTop: 4,
          paddingBottom: 6,
          minHeight: 52,
          gap: 8,
        }}
      >
        <View layout={{ flex: 1, gap: 1 }}>
          <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
            {props.title}
          </Text>
          {props.subtitle ? (
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {props.subtitle}
            </Text>
          ) : null}
        </View>
        {props.onClose ? (
          <M3Button
            variant="icon"
            icon="close"
            iconSize={20}
            contentDescription={`Close ${props.title}`}
            onPress={() => {
              triggerHaptic("selection");
              props.onClose?.();
            }}
          />
        ) : null}
      </View>
    </View>
  );
}
