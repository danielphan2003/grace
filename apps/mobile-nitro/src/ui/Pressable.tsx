import { type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import { Platform } from "nitro-ui-core";
import {
  GestureRecognizerState,
  LongPressGestureRecognizer,
  TapGestureRecognizer,
  View,
  type ViewProps,
} from "nitro-ui-renderer";

const LONG_PRESS_SECONDS = 0.45;

interface PressHandlers {
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
  readonly enabled: boolean;
}

export function Pressable(
  props: Omit<ViewProps, "gestureRecognizers"> & {
    readonly onPress?: () => void;
    readonly onLongPress?: () => void;
    readonly disabled?: boolean;
    readonly children?: ReactNode;
  },
) {
  const { onPress, onLongPress, disabled, ...viewProps } = props;
  const enabled = disabled !== true;
  const handlers = useRef<PressHandlers>({ onPress, onLongPress, enabled });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps native gesture recognizer callbacks synchronized with latest props
  useLayoutEffect(() => {
    handlers.current = { onPress, onLongPress, enabled };
  });

  const observesLongPress = onLongPress !== undefined;
  const recognizersEnabled = Platform.OS !== "android" || enabled;

  const gestureRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.isEnabled = recognizersEnabled;
    tap.onTap = () => {
      if (handlers.current.enabled) handlers.current.onPress?.();
    };
    if (!observesLongPress) return [tap];
    const longPress = new LongPressGestureRecognizer();
    longPress.isEnabled = recognizersEnabled;
    longPress.minimumPressDuration = LONG_PRESS_SECONDS;
    longPress.onLongPress = (recognizer) => {
      if (recognizer.state === GestureRecognizerState.Began && handlers.current.enabled) {
        handlers.current.onLongPress?.();
      }
    };
    return [tap, longPress];
  }, [observesLongPress, recognizersEnabled]);

  return <View {...viewProps} gestureRecognizers={gestureRecognizers} />;
}
