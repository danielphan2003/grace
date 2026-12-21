import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  GestureRecognizerState,
  PanGestureRecognizer,
  TapGestureRecognizer,
  Text,
  View,
} from "nitro-ui-renderer";
import { getGraceStore, useGraceClock, useGraceState } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import {
  M3E_MOTION,
  type NativeViewHandle,
  runSpring,
  useEntranceSpring,
} from "../../ui/Motion.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import {
  clampMiniSwipeOffset,
  computeProgressFraction,
  resolveMiniSwipeAction,
} from "./playerMotion.logic.ts";

export function MiniPlayerBar(props: {
  readonly onOpenPlayer: () => void;
  readonly hidden?: boolean;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const clock = useGraceClock("timeline");
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const containerRef = useRef<NativeViewHandle | null>(null);
  const contentRef = useRef<NativeViewHandle | null>(null);

  const track = state.currentTrack;
  const isHidden = props.hidden === true;
  const openPlayerRef = useRef(props.onOpenPlayer);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps native Tap/Pan recognizer callback ref current without recreating recognizers
  useLayoutEffect(() => {
    openPlayerRef.current = props.onOpenPlayer;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- hides native mini-player subtree when a full-screen player or sheet is open without unmounting
  useEffect(() => {
    containerRef.current?.setHidden(isHidden);
  }, [isHidden, track?.id]);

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

  const panRecognizers = useMemo(() => {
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
    return [pan];
  }, [store]);

  const tapRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.onTap = () => {
      openPlayerRef.current();
    };
    return [tap];
  }, []);

  if (!track) return null;

  const durationMs = state.audio.durationMs > 0 ? state.audio.durationMs : track.durationMs;
  const progress = computeProgressFraction(clock.positionMs, durationMs);
  const progressPercent = `${Math.round(progress * 1000) / 10}%` as `${number}%`;
  const authHeader = store.api.getAuthHeader();
  const coverUrl = store.getTrackCoverUrl(track, 128);
  const hasNext = state.queueIndex + 1 < state.queue.length || state.repeatMode === "all";
  const bottomOffset = Math.max(insets.bottom + 8, 12);

  return (
    <View
      ref={containerRef}
      isUserInteractionEnabled={!isHidden}
      gestureRecognizers={isHidden ? undefined : panRecognizers}
      layout={{
        position: "absolute",
        left: 12,
        right: 12,
        bottom: bottomOffset,
        overflow: "hidden",
        borderWidth: 1,
      }}
      style={{
        background: colorWithAlpha(theme.secondaryContainer, theme.dark ? 0.94 : 0.96),
        cornerRadius: 22,
        borderColor: colorWithAlpha("#FFFFFF", theme.dark ? 0.22 : 0.72),
        opacity: isHidden ? 0 : 1,
      }}
    >
      {/* OG Grace full-pill translucent progress sweep behind content */}
      {progress > 0 ? (
        <View
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            width: progressPercent,
          }}
          style={{
            background: colorWithAlpha(theme.primary, theme.dark ? 0.19 : 0.15),
          }}
        />
      ) : null}

      {/* Razor-thin bottom progress accent edge (no chunky track or stop dot) */}
      {progress > 0 ? (
        <View
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            bottom: 0,
            left: 0,
            height: 2,
            width: progressPercent,
          }}
          style={{
            background: colorWithAlpha(theme.primary, theme.dark ? 0.78 : 0.72),
          }}
        />
      ) : null}

      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 8,
          paddingRight: 4,
          paddingTop: 7,
          paddingBottom: 7,
          gap: 6,
        }}
      >
        <View
          ref={contentRef}
          gestureRecognizers={isHidden ? undefined : tapRecognizers}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            minHeight: 50,
          }}
        >
          <RemoteImage
            url={coverUrl}
            authHeader={authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={50}
            cornerRadius={13}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={16}
              fontWeight="bold"
              color={theme.onSecondaryContainer}
              numberOfLines={1}
            >
              {track.title}
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {track.artist}
            </Text>
          </View>
        </View>

        <View layout={{ flexDirection: "row", alignItems: "center", gap: 0 }}>
          {state.audio.isBuffering ? (
            <Pressable
              onPress={() => {
                triggerHaptic("impact");
                store.togglePlayPause();
              }}
              layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
              style={{ cornerRadius: 24 }}
            >
              <M3LoadingIndicator size={26} contentDescription="Buffering, tap to pause" />
            </Pressable>
          ) : (
            <M3Button
              variant="icon"
              icon={state.audio.isPlaying ? "pause" : "play_arrow"}
              iconSize={26}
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
            iconSize={26}
            enabled={hasNext}
            contentDescription="Next track"
            onPress={() => {
              triggerHaptic("selection");
              store.next();
            }}
          />
        </View>
      </View>
    </View>
  );
}
