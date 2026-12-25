import { type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import { GracePressView } from "app-graceuikit";
import { Platform } from "nitro-ui-core";
import {
  GestureRecognizerState,
  LongPressGestureRecognizer,
  registerView,
  type SharedViewProps,
  TapGestureRecognizer,
  viewPropsSetters,
} from "nitro-ui-renderer";

const ANDROID_LONG_PRESS_SECONDS = 0.4;

interface NativeGracePressProps extends SharedViewProps {
  readonly pressScale?: number;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    GracePressView: { view: GracePressView; props: NativeGracePressProps };
  }
}

const NativeGracePress = registerView("GracePressView", () => new GracePressView(), {
  ...viewPropsSetters,
  pressScale: (view, value) => {
    view.pressScale = value ?? 0.98;
  },
});

interface PressHandlers {
  readonly onPress: () => void;
  readonly onLongPress?: () => void;
  readonly enabled: boolean;
}

/**
 * T3-style Pressable backed by native Android PressRipple on enabled recognizers.
 */
export function Pressable(
  props: Omit<SharedViewProps, "children" | "gestureRecognizers"> & {
    readonly onPress: () => void;
    readonly onLongPress?: () => void;
    readonly disabled?: boolean;
    readonly children?: ReactNode;
  },
) {
  const { onPress, onLongPress, disabled, ...viewProps } = props;
  const enabled = disabled !== true;
  const handlers = useRef<PressHandlers>({
    onPress,
    onLongPress,
    enabled,
  });
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps native gesture recognizer callback refs current without recreating recognizers
  useLayoutEffect(() => {
    handlers.current = { onPress, onLongPress, enabled };
  });
  const observesLongPress = onLongPress !== undefined;
  const recognizersEnabled = Platform.OS !== "android" || enabled;
  const gestureRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.isEnabled = recognizersEnabled;
    tap.onTap = () => {
      if (handlers.current.enabled) handlers.current.onPress();
    };
    if (observesLongPress) {
      const longPress = new LongPressGestureRecognizer();
      longPress.isEnabled = recognizersEnabled;
      // Match Android's system ViewConfiguration.getLongPressTimeout() (400ms)
      // instead of nitro-ui-renderer's 500ms default so there is no extra delay.
      if (Platform.OS === "android") {
        longPress.minimumPressDuration = ANDROID_LONG_PRESS_SECONDS;
      }
      longPress.onLongPress = (recognizer) => {
        if (recognizer.state === GestureRecognizerState.Began && handlers.current.enabled) {
          handlers.current.onLongPress?.();
        }
      };
      return [tap, longPress];
    }
    return [tap];
  }, [observesLongPress, recognizersEnabled]);

  return (
    <NativeGracePress
      {...viewProps}
      gestureRecognizers={enabled ? gestureRecognizers : undefined}
    />
  );
}
