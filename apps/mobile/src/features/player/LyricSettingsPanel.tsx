import { type RefObject, useLayoutEffect, useMemo, useRef } from "react";
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
} from "nitro-ui-renderer";
import { GraceListHost } from "../../ui/GraceListHost.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import type { NativeViewHandle } from "../../ui/Motion.ts";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import { LyricsSettingsContent } from "../settings/LyricsSettingsContent.tsx";

export function LyricSettingsPanel(props: {
  readonly onClose: () => void;
  readonly onRefetchLyrics?: () => void;
  readonly onDragDismissProgress?: (deltaY: number) => void;
  readonly onDragDismissEnd?: (deltaY: number, velocityY: number, cancelled: boolean) => void;
  readonly gestureHostRef?: RefObject<NativeViewHandle | null>;
  readonly bottomInset?: number;
}) {
  const theme = useTheme();
  const callbacksRef = useRef({
    onClose: props.onClose,
    onDragDismissProgress: props.onDragDismissProgress,
    onDragDismissEnd: props.onDragDismissEnd,
    gestureHostRef: props.gestureHostRef,
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps native pan gesture callbacks current without recreating recognizer
  useLayoutEffect(() => {
    callbacksRef.current = {
      onClose: props.onClose,
      onDragDismissProgress: props.onDragDismissProgress,
      onDragDismissEnd: props.onDragDismissEnd,
      gestureHostRef: props.gestureHostRef,
    };
  });

  const headerPanRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      const refView = callbacksRef.current.gestureHostRef?.current ?? view;
      const t = recognizer.translation(refView);
      return t.y > 0 && Math.abs(t.y) >= Math.abs(t.x) * 0.8;
    };
    pan.onPan = (recognizer, view) => {
      const refView = callbacksRef.current.gestureHostRef?.current ?? view;
      const t = recognizer.translation(refView);
      const dy = Math.max(0, t.y);

      if (
        recognizer.state === GestureRecognizerState.Began ||
        recognizer.state === GestureRecognizerState.Changed
      ) {
        callbacksRef.current.onDragDismissProgress?.(dy);
        return;
      }

      if (
        recognizer.state === GestureRecognizerState.Ended ||
        recognizer.state === GestureRecognizerState.Cancelled ||
        recognizer.state === GestureRecognizerState.Failed
      ) {
        const cancelled = recognizer.state !== GestureRecognizerState.Ended;
        const v = recognizer.velocity(refView);
        if (callbacksRef.current.onDragDismissEnd) {
          callbacksRef.current.onDragDismissEnd(dy, v.y, cancelled);
        } else if (!cancelled && (dy > 44 || v.y > 500)) {
          triggerHaptic("selection");
          callbacksRef.current.onClose();
        }
      }
    };
    return [pan];
  }, []);

  return (
    <View
      layout={{
        flex: 1,
        marginHorizontal: 12,
        overflow: "hidden",
        borderWidth: 1,
      }}
      style={{
        background: colorWithAlpha(theme.surfaceContainer, theme.dark ? 0.95 : 0.98),
        cornerRadius: 24,
        borderColor: colorWithAlpha(theme.outlineVariant, theme.dark ? 0.55 : 0.7),
      }}
    >
      <View
        gestureRecognizers={headerPanRecognizers}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingLeft: 20,
          paddingRight: 8,
          paddingTop: 8,
          paddingBottom: 4,
          minHeight: 52,
        }}
      >
        <Text fontSize={17} fontWeight="bold" color={theme.foreground}>
          Lyrics settings
        </Text>
        <M3Button
          variant="icon"
          icon="close"
          contentDescription="Close lyrics settings"
          onPress={() => {
            triggerHaptic("selection");
            props.onClose();
          }}
        />
      </View>

      <View layout={{ height: 1, marginHorizontal: 16 }} style={{ background: theme.separator }} />

      <GraceListHost showScrollBar={false} disableOverscroll layout={{ flex: 1 }}>
        <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
          <ScrollViewContent
            layout={{
              paddingHorizontal: 20,
              paddingTop: 12,
              paddingBottom: (props.bottomInset ?? 8) + 8,
            }}
          >
            <LyricsSettingsContent compact onRefetchLyrics={props.onRefetchLyrics} />
          </ScrollViewContent>
        </ScrollView>
      </GraceListHost>
    </View>
  );
}
