import { useLayoutEffect, useMemo, useRef } from "react";
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  TapGestureRecognizer,
  Text,
  View,
} from "nitro-ui-renderer";
import {
  M3E_MOTION,
  type NativeViewHandle,
  runSpring,
  useEntranceSpring,
} from "../../ui/Motion.ts";
import { getGraceStore, useGraceClock, useGraceState } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3WavyProgress } from "../../ui/M3WavyProgress.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { CONTENT_GUTTER, useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import {
  clampMiniSwipeOffset,
  computeProgressFraction,
  resolveMiniSwipeAction,
} from "./playerMotion.logic.ts";

export function MiniPlayerBar(props: { readonly onOpenPlayer: () => void }) {
  const store = getGraceStore();
  const state = useGraceState();
  const clock = useGraceClock("timeline");
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const containerRef = useRef<NativeViewHandle | null>(null);
  const contentRef = useRef<NativeViewHandle | null>(null);

  const track = state.currentTrack;
  const openPlayerRef = useRef(props.onOpenPlayer);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps native Tap/Pan recognizer callback ref current without recreating recognizers
  useLayoutEffect(() => {
    openPlayerRef.current = props.onOpenPlayer;
  });

  useEntranceSpring(containerRef, {
    triggerKey: track ? 1 : 0,
    fromY: 28,
    fromScale: 0.96,
  });

  useEntranceSpring(contentRef, {
    triggerKey: track?.id ?? "",
    fromY: 6,
    fromScale: 0.99,
    duration: M3E_MOTION.fastSpatial.duration,
    dampingRatio: M3E_MOTION.fastSpatial.dampingRatio,
  });

  const gestureRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.onTap = () => {
      openPlayerRef.current();
    };
    const pan = new PanGestureRecognizer();
    pan.onPan = (recognizer, view) => {
      const target = contentRef.current ?? view;
      const t = recognizer.translation(view);
      if (recognizer.state === GestureRecognizerState.Changed) {
        if (Math.abs(t.x) >= Math.abs(t.y)) {
          target.setTranslation(clampMiniSwipeOffset(t.x), 0, 0);
        } else if (t.y < 0) {
          target.setTranslation(0, Math.max(-18, t.y * 0.25), 0);
        }
        return;
      }
      if (
        recognizer.state === GestureRecognizerState.Ended ||
        recognizer.state === GestureRecognizerState.Cancelled ||
        recognizer.state === GestureRecognizerState.Failed
      ) {
        const v = recognizer.velocity(view);
        const action =
          recognizer.state === GestureRecognizerState.Ended
            ? resolveMiniSwipeAction(t.x, t.y, v.x, v.y)
            : "none";
        runSpring(
          target,
          () => {
            target.setTranslation(0, 0, 0);
          },
          M3E_MOTION.fastSpatial,
        );
        if (action === "next") {
          triggerHaptic("selection");
          store.next();
        } else if (action === "previous") {
          triggerHaptic("selection");
          store.previous();
        } else if (action === "expand") {
          triggerHaptic("selection");
          openPlayerRef.current();
        }
      }
    };
    return [tap, pan];
  }, [store]);

  if (!track) return null;

  const durationMs = state.audio.durationMs > 0 ? state.audio.durationMs : track.durationMs;
  const progress = computeProgressFraction(clock.positionMs, durationMs);
  const authHeader = store.api.getAuthHeader();
  const coverUrl = store.getTrackCoverUrl(track, 128);
  const hasNext = state.queueIndex + 1 < state.queue.length || state.repeatMode === "all";
  const bottomOffset = Math.max(insets.bottom + 8, 12);

  return (
    <View
      ref={containerRef}
      layout={{
        position: "absolute",
        left: CONTENT_GUTTER,
        right: CONTENT_GUTTER,
        bottom: bottomOffset,
        overflow: "hidden",
        borderWidth: 1,
      }}
      style={{
        background: theme.surfaceContainerHigh,
        cornerRadius: 24,
        borderColor: theme.separator,
      }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 10,
          paddingRight: 8,
          paddingTop: 10,
          paddingBottom: 6,
          gap: 10,
        }}
      >
        <View
          ref={contentRef}
          gestureRecognizers={gestureRecognizers}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
          }}
        >
          <RemoteImage
            url={coverUrl}
            authHeader={authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={48}
            cornerRadius={14}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={15} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
              {track.title}
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {track.artist}
            </Text>
          </View>
        </View>

        <View layout={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
          {state.audio.isBuffering ? (
            <View
              layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
            >
              <M3LoadingIndicator size={32} />
            </View>
          ) : (
            <M3Button
              variant="iconTonal"
              icon={state.audio.isPlaying ? "pause" : "play_arrow"}
              checked={state.audio.isPlaying}
              checkable
              contentDescription={state.audio.isPlaying ? "Pause" : "Play"}
              onPress={() => {
                triggerHaptic("impact");
                store.togglePlayPause();
              }}
            />
          )}
          <M3Button
            variant="icon"
            icon="skip_next"
            enabled={hasNext}
            contentDescription="Next track"
            onPress={() => {
              triggerHaptic("selection");
              store.next();
            }}
          />
        </View>
      </View>

      <View layout={{ paddingHorizontal: 16, paddingBottom: 6 }}>
        <M3WavyProgress
          progress={progress}
          wavy={state.audio.isPlaying && !state.audio.isBuffering}
          indeterminate={state.audio.isBuffering}
          layout={{ width: "100%", height: 10 }}
        />
      </View>
    </View>
  );
}
