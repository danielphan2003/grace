// @effect-diagnostics globalTimers:off globalDate:off -- coordinates post-spring visibility settling, gesture velocity sampling, and tap deduplication.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isOnDemandTrackId } from "@grace/client-runtime";
import {
  type Animator,
  GestureRecognizerState,
  Image,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  TapGestureRecognizer,
  Text,
  View,
} from "nitro-ui-renderer";
import type { PlayerTab } from "../../navigation/routes.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import {
  getGraceStore,
  useActiveBlurredCover,
  useGraceState,
  useSleepTimer,
} from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { FavoriteHeartButton } from "../../ui/FavoriteHeartButton.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3MiniProgress } from "../../ui/M3MiniProgress.tsx";
import { M3TransportControls } from "../../ui/M3TransportControls.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import {
  M3E_MOTION,
  type NativeViewHandle,
  runSpring,
  useEntranceSpring,
} from "../../ui/Motion.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { CONTENT_GUTTER, useSafeAreaInsets, useTheme, useWindowSize } from "../../ui/theme.ts";
import {
  areAnimatorsEnabled,
  setBackGestureHandler,
  startNativeSpring,
  triggerHaptic,
} from "../../ui/uikit.ts";
import { buildTrackMenuActions } from "../library/libraryList.logic.ts";
import { LyricSettingsPanel } from "./LyricSettingsPanel.tsx";
import {
  clampUnit,
  computeCoverSize,
  computeMiniExpandProgress,
  computeSheetMorphFrame,
  createGestureVelocityTracker,
  describeRepeatMode,
  formatClock,
  formatCodecBadge,
  resolveAdjacentMiniTracks,
  resolveAdjacentQueueTracks,
  resolveCoverHorizontalCommit,
  resolveCoverHorizontalOffset,
  resolveEffectiveArtworkStyle,
  resolveExpansionSettle,
  resolveMiniHorizontalCommit,
  resolveMiniHorizontalOffset,
  resolveMiniPanAxis,
  rubberBand,
} from "./playerMotion.logic.ts";
import { PlayerLyricsView, PlayerQueueList, PlayerSeekBar } from "./PlayerPanels.tsx";

const MINI_INSET = 12;
const MINI_HEIGHT = 64;
const MINI_THUMB_SIZE = 50;
const MINI_THUMB_PAD_LEFT = 8;
const MINI_THUMB_PAD_TOP = 7;
const PEEK_GAP = 20;
const TAP_SEEK_STEP_SEC = 10;
const TAP_SEEK_DISMISS_MS = 1200;

const SWIPE_COMMIT_SPRING = { duration: 0.32, dampingRatio: 0.92 } as const;
const SWIPE_SNAP_SPRING = { duration: 0.28, dampingRatio: 0.86 } as const;

function MiniProgressOverlay(props: {
  readonly trackId: string;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly playbackSpeed: number;
  readonly active: boolean;
}) {
  const theme = useTheme();
  if (props.durationMs <= 0) return null;
  return (
    <M3MiniProgress
      trackId={props.trackId}
      positionMs={props.positionMs}
      durationMs={props.durationMs}
      isPlaying={props.isPlaying}
      playbackSpeed={props.playbackSpeed}
      active={props.active}
      fillColor={colorWithAlpha(theme.primary, theme.dark ? 0.19 : 0.15)}
      barColor={colorWithAlpha(theme.primary, theme.dark ? 0.78 : 0.72)}
      layout={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
      }}
    />
  );
}

interface ExpandablePlayerProps {
  readonly miniHidden: boolean;
  readonly onOpaqueCoverChange?: (opaque: boolean) => void;
  readonly onNavigateAlbum: (album: string, artist: string, seedTrackId: string) => void;
  readonly onNavigateArtist: (artist: string) => void;
  readonly onOpenPlaybackSettings: () => void;
  readonly onOpenSaveMemory: (trackId: string) => void;
  readonly onOpenAudioSource: (trackId: string) => void;
}

interface PlayerGeometry {
  readonly winW: number;
  readonly winH: number;
  readonly miniTop: number;
  readonly miniWidth: number;
  readonly miniBottom: number;
  readonly coverSize: number;
  readonly isCompact: boolean;
  readonly isUltraShort: boolean;
}

export function ExpandablePlayer(props: ExpandablePlayerProps) {
  const store = getGraceStore();
  const state = useGraceState();
  const { speed, artworkStyle, tapArtworkSideToSeek } = useAppPrefs();
  const sleepMinutes = useSleepTimer();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const windowSize = useWindowSize();
  const blurredCover = useActiveBlurredCover();

  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<PlayerTab>("cover");
  const [lyricSettingsOpen, setLyricSettingsOpen] = useState(false);
  const [miniTrackOffsetX, setMiniTrackOffsetX] = useState(0);
  const [sessionSalt] = useState(() => Date.now() & 0x7fffffff);
  const [tapSeekFeedback, setTapSeekFeedback] = useState<{
    readonly deltaSec: number;
    readonly targetMs: number;
  } | null>(null);

  const overlayRootRef = useRef<NativeViewHandle | null>(null);
  const expandedBgRef = useRef<NativeViewHandle | null>(null);
  const immersiveArtRef = useRef<NativeViewHandle | null>(null);
  const expandedChromeRef = useRef<NativeViewHandle | null>(null);
  const miniPillRef = useRef<NativeViewHandle | null>(null);
  const coverArtStageRef = useRef<NativeViewHandle | null>(null);
  const prevPeekRef = useRef<NativeViewHandle | null>(null);
  const nextPeekRef = useRef<NativeViewHandle | null>(null);
  const tabBodyRef = useRef<NativeViewHandle | null>(null);

  const progressRef = useRef(0);
  const targetOpenRef = useRef(false);
  const expandedRef = useRef(false);
  const tabRef = useRef<PlayerTab>("cover");
  const lyricSettingsOpenRef = useRef(false);
  const miniTrackOffsetRef = useRef(0);
  const draggingAxisRef = useRef<"vertical" | "horizontal" | null>(null);
  const scrubActiveRef = useRef(false);
  const suppressMiniTapRef = useRef(false);
  const suppressTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressCoverTapRef = useRef(false);
  const suppressCoverTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapSeekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapSeekAccumRef = useRef<{ deltaSec: number; targetMs: number } | null>(null);
  const stopSpringRef = useRef<(() => void) | null>(null);
  const stopMiniTrackSpringRef = useRef<(() => void) | null>(null);
  const coverAnimatorRef = useRef<Animator | null>(null);
  const peekHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const track = state.currentTrack;
  const durationMs = track
    ? state.audio.durationMs > 0
      ? state.audio.durationMs
      : track.durationMs
    : 0;
  const adjacent = useMemo(
    () => resolveAdjacentQueueTracks(state.queue, state.queueIndex, state.repeatMode),
    [state.queue, state.queueIndex, state.repeatMode],
  );
  const adjacentMini = useMemo(
    () => resolveAdjacentMiniTracks(state.queue, state.queueIndex, state.repeatMode),
    [state.queue, state.queueIndex, state.repeatMode],
  );
  const canNext = adjacent.nextTrack !== null;
  const canPrevious = adjacent.prevTrack !== null;
  const canMiniPrevious = canPrevious || track !== null;

  const geom = useMemo((): PlayerGeometry => {
    const winW = Math.max(320, windowSize.width);
    const winH = Math.max(480, windowSize.height);
    const miniBottom = Math.max(insets.bottom + 8, 12);
    const miniTop = Math.max(1, winH - miniBottom - MINI_HEIGHT);
    const miniWidth = Math.max(1, winW - MINI_INSET * 2);
    const coverSize = computeCoverSize(winW, winH);
    const isCompact = winH < 720;
    const isUltraShort = winH < 520;
    return {
      winW,
      winH,
      miniTop,
      miniWidth,
      miniBottom,
      coverSize,
      isCompact,
      isUltraShort,
    };
  }, [windowSize.width, windowSize.height, insets.bottom]);

  const effectiveArtworkStyle = resolveEffectiveArtworkStyle(
    artworkStyle,
    track?.id ?? "",
    sessionSalt,
  );
  const isImmersive =
    effectiveArtworkStyle === "immersive" && tab === "cover" && !geom.isUltraShort;

  const opaqueCallbackRef = useRef(props.onOpaqueCoverChange);
  const geomRef = useRef(geom);
  const isImmersiveRef = useRef(isImmersive);
  const tapSeekEnabledRef = useRef(tapArtworkSideToSeek);
  const durationMsRef = useRef(durationMs);
  const queueNavRef = useRef({
    canNext,
    canPrevious,
    canMiniPrevious,
    prevIndex: adjacent.prevIndex,
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps native gesture recognizer closures synchronized with latest geometry and queue state
  useLayoutEffect(() => {
    opaqueCallbackRef.current = props.onOpaqueCoverChange;
    geomRef.current = geom;
    expandedRef.current = expanded;
    tabRef.current = tab;
    lyricSettingsOpenRef.current = lyricSettingsOpen;
    isImmersiveRef.current = isImmersive;
    tapSeekEnabledRef.current = tapArtworkSideToSeek;
    durationMsRef.current = durationMs;
    queueNavRef.current = {
      canNext,
      canPrevious,
      canMiniPrevious,
      prevIndex: adjacent.prevIndex,
    };
  });

  const stopMiniTrackSpring = useCallback(() => {
    if (stopMiniTrackSpringRef.current !== null) {
      stopMiniTrackSpringRef.current();
      stopMiniTrackSpringRef.current = null;
    }
  }, []);

  const updateMiniTrackOffset = useCallback((nextOffset: number) => {
    miniTrackOffsetRef.current = nextOffset;
    setMiniTrackOffsetX(nextOffset);
  }, []);

  const clearTapSeekFeedback = useCallback(() => {
    if (tapSeekTimerRef.current !== null) {
      clearTimeout(tapSeekTimerRef.current);
      tapSeekTimerRef.current = null;
    }
    tapSeekAccumRef.current = null;
    setTapSeekFeedback(null);
  }, []);

  const stopExpansionAnimator = useCallback(() => {
    if (stopSpringRef.current !== null) {
      stopSpringRef.current();
      stopSpringRef.current = null;
    }
  }, []);

  const stopCoverAnimator = useCallback(() => {
    if (peekHideTimerRef.current !== null) {
      clearTimeout(peekHideTimerRef.current);
      peekHideTimerRef.current = null;
    }
    if (coverAnimatorRef.current !== null) {
      coverAnimatorRef.current.stopAnimation(true);
      coverAnimatorRef.current = null;
    }
  }, []);

  const hidePeekCovers = useCallback(() => {
    const prev = prevPeekRef.current;
    if (prev) {
      prev.opacity = 0;
      prev.setScale(0.9, 0.9, 1);
      prev.setHidden(true);
    }
    const next = nextPeekRef.current;
    if (next) {
      next.opacity = 0;
      next.setScale(0.9, 0.9, 1);
      next.setHidden(true);
    }
  }, []);

  const applyProgress = useCallback((rawProgress: number) => {
    const p = clampUnit(rawProgress);
    const g = geomRef.current;
    const frame = computeSheetMorphFrame(p, g.miniTop);
    const bg = expandedBgRef.current;
    if (bg) {
      bg.setTranslation(0, frame.sheetTop, 0);
      bg.cornerRadius = frame.sheetCornerRadius;
      bg.opacity = frame.sheetAlpha;
    }
    const chrome = expandedChromeRef.current;
    if (chrome) {
      chrome.setTranslation(0, frame.sheetTop + frame.contentSlideY, 0);
      chrome.opacity = frame.contentAlpha;
    }
    const mini = miniPillRef.current;
    if (mini) {
      mini.setTranslation(0, -g.miniTop * p, 0);
      mini.setScale(1, 1, 1);
      mini.opacity = frame.miniAlpha;
    }
  }, []);

  const syncRestingVisibility = useCallback(
    (isOpen: boolean) => {
      const miniShouldHide = isOpen || props.miniHidden;
      expandedBgRef.current?.setHidden(!isOpen);
      expandedChromeRef.current?.setHidden(!isOpen);
      miniPillRef.current?.setHidden(miniShouldHide);
      if (!isOpen) hidePeekCovers();
      opaqueCallbackRef.current?.(isOpen);
    },
    [props.miniHidden, hidePeekCovers],
  );

  const animateToExpanded = useCallback(
    (open: boolean, releaseVelocityY = 0) => {
      stopExpansionAnimator();
      stopCoverAnimator();
      stopMiniTrackSpring();
      updateMiniTrackOffset(0);
      hidePeekCovers();
      targetOpenRef.current = open;

      if (!open) {
        clearTapSeekFeedback();
        opaqueCallbackRef.current?.(false);
      }

      // Ensure participating surfaces are visible throughout the morph.
      expandedBgRef.current?.setHidden(false);
      expandedChromeRef.current?.setHidden(false);
      if (!props.miniHidden || !open) {
        miniPillRef.current?.setHidden(false);
      }

      if (!open) {
        setLyricSettingsOpen(false);
        setTab("cover");
      }
      setExpanded(open);

      const from = progressRef.current;
      const to = open ? 1 : 0;
      const travel = Math.max(1, geomRef.current.miniTop);
      const initialVelocity = Math.max(-6, Math.min(6, -releaseVelocityY / travel));

      if (
        !areAnimatorsEnabled() ||
        (Math.abs(to - from) < 0.001 && Math.abs(initialVelocity) < 0.05)
      ) {
        progressRef.current = to;
        applyProgress(to);
        syncRestingVisibility(open);
        return;
      }

      stopSpringRef.current = startNativeSpring({
        from,
        to,
        initialVelocity,
        stiffness: 420,
        dampingRatio: 1.0,
        onFrame: (val) => {
          const clamped = clampUnit(val);
          progressRef.current = clamped;
          applyProgress(clamped);
        },
        onComplete: () => {
          stopSpringRef.current = null;
          if (draggingAxisRef.current === null && targetOpenRef.current === open) {
            progressRef.current = to;
            applyProgress(to);
            syncRestingVisibility(open);
          }
        },
      });
    },
    [
      stopExpansionAnimator,
      stopCoverAnimator,
      stopMiniTrackSpring,
      updateMiniTrackOffset,
      hidePeekCovers,
      clearTapSeekFeedback,
      props.miniHidden,
      applyProgress,
      syncRestingVisibility,
    ],
  );

  const triggerTapSideSeek = useCallback(
    (deltaSec: number) => {
      if (!expandedRef.current || tabRef.current !== "cover" || !tapSeekEnabledRef.current) return;
      if (draggingAxisRef.current !== null || suppressCoverTapRef.current) return;
      const duration = durationMsRef.current;
      if (duration <= 0) return;

      const baseMs =
        tapSeekAccumRef.current !== null
          ? tapSeekAccumRef.current.targetMs
          : store.getClockSnapshot().positionMs;
      const targetMs = Math.max(0, Math.min(duration, Math.round(baseMs + deltaSec * 1000)));
      const accumDelta = (tapSeekAccumRef.current?.deltaSec ?? 0) + deltaSec;
      const nextFeedback = { deltaSec: accumDelta, targetMs };
      tapSeekAccumRef.current = nextFeedback;
      setTapSeekFeedback(nextFeedback);
      store.seek(targetMs);
      triggerHaptic("confirm");

      if (tapSeekTimerRef.current !== null) {
        clearTimeout(tapSeekTimerRef.current);
      }
      tapSeekTimerRef.current = setTimeout(() => {
        tapSeekTimerRef.current = null;
        tapSeekAccumRef.current = null;
        setTapSeekFeedback(null);
      }, TAP_SEEK_DISMISS_MS);
    },
    [store],
  );

  const switchTrackDirection = useCallback(
    (direction: "next" | "previous") => {
      clearTapSeekFeedback();
      triggerHaptic("selection");
      if (direction === "next") {
        store.next();
      } else {
        const { prevIndex } = queueNavRef.current;
        if (prevIndex !== null) {
          store.jumpToQueueIndex(prevIndex);
        } else {
          store.previous();
        }
      }
    },
    [store, clearTapSeekFeedback],
  );

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- snaps native hero transforms and resting visibility on geometry, artwork mode, tab, or track presence changes
  useLayoutEffect(() => {
    if (!track) {
      stopExpansionAnimator();
      stopCoverAnimator();
      stopMiniTrackSpring();
      updateMiniTrackOffset(0);
      clearTapSeekFeedback();
      targetOpenRef.current = false;
      progressRef.current = 0;
      if (lyricSettingsOpenRef.current) setLyricSettingsOpen(false);
      if (expandedRef.current) setExpanded(false);
      if (tabRef.current !== "cover") setTab("cover");
      return;
    }
    if (draggingAxisRef.current !== null || stopSpringRef.current !== null) {
      return;
    }
    const isOpen = targetOpenRef.current;
    applyProgress(isOpen ? 1 : 0);
    syncRestingVisibility(isOpen);
  }, [
    track?.id,
    geom,
    tab,
    isImmersive,
    props.miniHidden,
    applyProgress,
    syncRestingVisibility,
    stopExpansionAnimator,
    stopCoverAnimator,
    stopMiniTrackSpring,
    updateMiniTrackOffset,
    clearTapSeekFeedback,
  ]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clears tap-seek overlay when track changes or user leaves cover tab
  useEffect(() => {
    clearTapSeekFeedback();
  }, [track?.id, tab, clearTapSeekFeedback]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps adjacent peek covers hidden and pre-scaled until horizontal cover swipe starts
  useLayoutEffect(() => {
    if (draggingAxisRef.current !== "horizontal") {
      hidePeekCovers();
    }
  }, [adjacent.prevTrack?.id, adjacent.nextTrack?.id, expanded, tab, hidePeekCovers]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- integrates Android predictive back and system back presses with expanded player collapse
  useEffect(() => {
    if (!track || !expanded) {
      setBackGestureHandler(false);
      return;
    }
    setBackGestureHandler(true, (phase, backProgress) => {
      if (tabRef.current !== "cover") {
        if (phase === "commit") {
          triggerHaptic("selection");
          if (lyricSettingsOpenRef.current) {
            setLyricSettingsOpen(false);
          } else {
            setTab("cover");
          }
        }
        return;
      }
      if (phase === "progress") {
        stopExpansionAnimator();
        opaqueCallbackRef.current?.(false);
        miniPillRef.current?.setHidden(false);
        const previewProgress = clampUnit(1 - backProgress * 0.25);
        progressRef.current = previewProgress;
        applyProgress(previewProgress);
      } else if (phase === "commit") {
        animateToExpanded(false);
      } else if (phase === "cancel") {
        animateToExpanded(true);
      }
    });
    return () => {
      setBackGestureHandler(false);
    };
  }, [track, expanded, stopExpansionAnimator, applyProgress, animateToExpanded]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clears pending native timers and animators on unmount
  useEffect(() => {
    return () => {
      stopExpansionAnimator();
      stopCoverAnimator();
      stopMiniTrackSpring();
      if (suppressTapTimerRef.current !== null) {
        clearTimeout(suppressTapTimerRef.current);
        suppressTapTimerRef.current = null;
      }
      if (suppressCoverTapTimerRef.current !== null) {
        clearTimeout(suppressCoverTapTimerRef.current);
        suppressCoverTapTimerRef.current = null;
      }
      if (tapSeekTimerRef.current !== null) {
        clearTimeout(tapSeekTimerRef.current);
        tapSeekTimerRef.current = null;
      }
      setBackGestureHandler(false);
    };
  }, [stopExpansionAnimator, stopCoverAnimator, stopMiniTrackSpring]);

  useEntranceSpring(tabBodyRef, {
    triggerKey: tab,
    fromY: 14,
    fromScale: 0.985,
    duration: M3E_MOTION.fastSpatial.duration,
    dampingRatio: M3E_MOTION.fastSpatial.dampingRatio,
  });

  // Mini player gestures: vertical swipe up morphs 1:1 into Now Playing; horizontal swipe switches track with OG rubber-band.
  const miniPanRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    const velocityTracker = createGestureVelocityTracker();
    pan.gestureRecognizerShouldBegin = () => !expandedRef.current;
    pan.onPan = (recognizer, view) => {
      const refView = overlayRootRef.current ?? view;
      const t = recognizer.translation(refView);
      const nowMs = Date.now();
      const g = geomRef.current;

      if (recognizer.state === GestureRecognizerState.Began) {
        velocityTracker.reset(t.x, t.y, nowMs);
        stopExpansionAnimator();
        stopCoverAnimator();
        stopMiniTrackSpring();
        const nextAxis = resolveMiniPanAxis(t.x, t.y);
        draggingAxisRef.current = nextAxis;
        if (nextAxis === "vertical") {
          updateMiniTrackOffset(0);
          expandedBgRef.current?.setHidden(false);
          expandedChromeRef.current?.setHidden(false);
        }
      } else if (recognizer.state === GestureRecognizerState.Changed) {
        velocityTracker.push(t.x, t.y, nowMs);
      }

      const axis = draggingAxisRef.current;
      if (
        recognizer.state === GestureRecognizerState.Began ||
        recognizer.state === GestureRecognizerState.Changed
      ) {
        if (axis === "vertical") {
          const nextP = computeMiniExpandProgress(t.y, g.miniTop);
          progressRef.current = nextP;
          applyProgress(nextP);
        } else if (axis === "horizontal") {
          const { canNext: allowNext, canMiniPrevious: allowPrev } = queueNavRef.current;
          const offset = resolveMiniHorizontalOffset(t.x, allowNext, allowPrev);
          if (Math.abs(offset - miniTrackOffsetRef.current) >= 0.5) {
            updateMiniTrackOffset(offset);
          }
        }
        return;
      }

      if (
        recognizer.state === GestureRecognizerState.Ended ||
        recognizer.state === GestureRecognizerState.Cancelled ||
        recognizer.state === GestureRecognizerState.Failed
      ) {
        suppressMiniTapRef.current = true;
        if (suppressTapTimerRef.current !== null) clearTimeout(suppressTapTimerRef.current);
        suppressTapTimerRef.current = setTimeout(() => {
          suppressMiniTapRef.current = false;
          suppressTapTimerRef.current = null;
        }, 140);
        draggingAxisRef.current = null;
        const cancelled = recognizer.state !== GestureRecognizerState.Ended;
        velocityTracker.push(t.x, t.y, nowMs);
        const v = velocityTracker.velocity(nowMs);

        if (axis === "vertical") {
          const { open } = cancelled
            ? { open: false }
            : resolveExpansionSettle(progressRef.current, v.vy, false, t.y, g.miniTop);
          if (open) triggerHaptic("selection");
          animateToExpanded(open, cancelled ? 0 : v.vy);
        } else if (axis === "horizontal") {
          const { canNext: allowNext, canMiniPrevious: allowPrev } = queueNavRef.current;
          const action = cancelled
            ? "none"
            : resolveMiniHorizontalCommit(t.x, v.vx, allowNext, allowPrev);
          if (action !== "none") {
            switchTrackDirection(action);
            updateMiniTrackOffset(0);
          } else {
            const startOffset = miniTrackOffsetRef.current;
            if (!areAnimatorsEnabled() || Math.abs(startOffset) < 0.5) {
              updateMiniTrackOffset(0);
            } else {
              stopMiniTrackSpringRef.current = startNativeSpring({
                from: startOffset,
                to: 0,
                stiffness: 520,
                dampingRatio: 0.9,
                onFrame: (val) => {
                  updateMiniTrackOffset(val);
                },
                onComplete: () => {
                  stopMiniTrackSpringRef.current = null;
                  updateMiniTrackOffset(0);
                },
              });
            }
          }
        }
      }
    };
    return [pan];
  }, [
    stopExpansionAnimator,
    stopCoverAnimator,
    stopMiniTrackSpring,
    updateMiniTrackOffset,
    applyProgress,
    animateToExpanded,
    switchTrackDirection,
  ]);

  const miniTapRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.onTap = () => {
      if (suppressMiniTapRef.current) return;
      if (!expandedRef.current) {
        triggerHaptic("selection");
        animateToExpanded(true);
      }
    };
    return [tap];
  }, [animateToExpanded]);

  const leftSeekTapRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.gestureRecognizerShouldBegin = () =>
      expandedRef.current &&
      tabRef.current === "cover" &&
      tapSeekEnabledRef.current &&
      draggingAxisRef.current === null &&
      !suppressCoverTapRef.current;
    tap.onTap = () => {
      triggerTapSideSeek(-TAP_SEEK_STEP_SEC);
    };
    return [tap];
  }, [triggerTapSideSeek]);

  const rightSeekTapRecognizers = useMemo(() => {
    const tap = new TapGestureRecognizer();
    tap.gestureRecognizerShouldBegin = () =>
      expandedRef.current &&
      tabRef.current === "cover" &&
      tapSeekEnabledRef.current &&
      draggingAxisRef.current === null &&
      !suppressCoverTapRef.current;
    tap.onTap = () => {
      triggerTapSideSeek(TAP_SEEK_STEP_SEC);
    };
    return [tap];
  }, [triggerTapSideSeek]);

  // Expanded artwork horizontal gesture: carousel with peeking prev/next covers (vertical dismiss lives on expandedChromeRef).
  const coverPanRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    const velocityTracker = createGestureVelocityTracker();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      if (!expandedRef.current || tabRef.current !== "cover") return false;
      if (draggingAxisRef.current !== null) return false;
      const refView = overlayRootRef.current ?? view;
      const t = recognizer.translation(refView);
      return Math.abs(t.x) > Math.abs(t.y) * 1.25;
    };
    pan.onPan = (recognizer, view) => {
      const refView = overlayRootRef.current ?? view;
      const t = recognizer.translation(refView);
      const nowMs = Date.now();
      const g = geomRef.current;

      if (recognizer.state === GestureRecognizerState.Began) {
        if (draggingAxisRef.current !== null) return;
        velocityTracker.reset(t.x, t.y, nowMs);
        stopExpansionAnimator();
        stopCoverAnimator();
        draggingAxisRef.current = "horizontal";
      } else if (recognizer.state === GestureRecognizerState.Changed) {
        if (draggingAxisRef.current !== "horizontal") return;
        velocityTracker.push(t.x, t.y, nowMs);
      }

      if (
        recognizer.state === GestureRecognizerState.Began ||
        recognizer.state === GestureRecognizerState.Changed
      ) {
        if (draggingAxisRef.current !== "horizontal") return;
        const { canNext: allowNext, canPrevious: allowPrev } = queueNavRef.current;
        const swipe = resolveCoverHorizontalOffset(t.x, g.coverSize, allowNext, allowPrev);
        if (isImmersiveRef.current) {
          immersiveArtRef.current?.setTranslation(swipe.offset * 0.38, 0, 0);
          hidePeekCovers();
        } else {
          coverArtStageRef.current?.setTranslation(swipe.offset, 0, 0);
          const peekScale = 0.9 + 0.1 * swipe.reveal;
          const peekOpacity = 0.55 + 0.45 * swipe.reveal;
          if (swipe.dir === "prev" && prevPeekRef.current) {
            prevPeekRef.current.setHidden(false);
            prevPeekRef.current.opacity = peekOpacity;
            prevPeekRef.current.setScale(peekScale, peekScale, 1);
            nextPeekRef.current?.setHidden(true);
          } else if (swipe.dir === "next" && nextPeekRef.current) {
            nextPeekRef.current.setHidden(false);
            nextPeekRef.current.opacity = peekOpacity;
            nextPeekRef.current.setScale(peekScale, peekScale, 1);
            prevPeekRef.current?.setHidden(true);
          } else {
            hidePeekCovers();
          }
        }
        return;
      }

      if (
        recognizer.state === GestureRecognizerState.Ended ||
        recognizer.state === GestureRecognizerState.Cancelled ||
        recognizer.state === GestureRecognizerState.Failed
      ) {
        if (draggingAxisRef.current !== "horizontal") return;
        suppressCoverTapRef.current = true;
        if (suppressCoverTapTimerRef.current !== null) {
          clearTimeout(suppressCoverTapTimerRef.current);
        }
        suppressCoverTapTimerRef.current = setTimeout(() => {
          suppressCoverTapRef.current = false;
          suppressCoverTapTimerRef.current = null;
        }, 140);
        draggingAxisRef.current = null;
        const cancelled = recognizer.state !== GestureRecognizerState.Ended;
        velocityTracker.push(t.x, t.y, nowMs);
        const v = velocityTracker.velocity(nowMs);

        const { canNext: allowNext, canPrevious: allowPrev } = queueNavRef.current;
        const result = cancelled
          ? { action: "none" as const, settleStart: 0 }
          : resolveCoverHorizontalCommit(t.x, v.vx, g.coverSize, allowNext, allowPrev);

        if (isImmersiveRef.current) {
          const art = immersiveArtRef.current;
          if (result.action !== "none") {
            switchTrackDirection(result.action);
          }
          if (art) {
            coverAnimatorRef.current = runSpring(
              art,
              () => {
                art.setTranslation(0, 0, 0);
              },
              SWIPE_SNAP_SPRING,
            );
          }
          return;
        }

        const stage = coverArtStageRef.current;
        if (result.action !== "none" && stage) {
          hidePeekCovers();
          // Position the newly-active center cover at the exact spot the peeking cover occupied,
          // then spring continuously to center with zero jump.
          stage.setTranslation(result.settleStart, 0, 0);
          switchTrackDirection(result.action);
          coverAnimatorRef.current = runSpring(
            stage,
            () => {
              stage.setTranslation(0, 0, 0);
            },
            SWIPE_COMMIT_SPRING,
          );
        } else if (stage) {
          coverAnimatorRef.current = runSpring(
            stage,
            () => {
              stage.setTranslation(0, 0, 0);
              if (prevPeekRef.current) {
                prevPeekRef.current.opacity = 0;
                prevPeekRef.current.setScale(0.9, 0.9, 1);
              }
              if (nextPeekRef.current) {
                nextPeekRef.current.opacity = 0;
                nextPeekRef.current.setScale(0.9, 0.9, 1);
              }
            },
            SWIPE_SNAP_SPRING,
          );
          peekHideTimerRef.current = setTimeout(() => {
            peekHideTimerRef.current = null;
            if (draggingAxisRef.current === null) hidePeekCovers();
          }, 300);
        }
      }
    };
    return [pan];
  }, [stopExpansionAnimator, stopCoverAnimator, hidePeekCovers, switchTrackDirection]);

  // Vertical minimize / swipe-up-to-queue anywhere on the expanded Cover chrome (skipped while scrubbing the seekbar).
  const expandedVerticalPanRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    const velocityTracker = createGestureVelocityTracker();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      if (!expandedRef.current || tabRef.current !== "cover") return false;
      if (scrubActiveRef.current || draggingAxisRef.current !== null) return false;
      const refView = overlayRootRef.current ?? view;
      const t = recognizer.translation(refView);
      return Math.abs(t.y) >= Math.abs(t.x) * 0.8;
    };
    pan.onPan = (recognizer, view) => {
      const refView = overlayRootRef.current ?? view;
      const t = recognizer.translation(refView);
      const nowMs = Date.now();
      const g = geomRef.current;

      if (recognizer.state === GestureRecognizerState.Began) {
        if (draggingAxisRef.current !== null) return;
        velocityTracker.reset(t.x, t.y, nowMs);
        stopExpansionAnimator();
        stopCoverAnimator();
        hidePeekCovers();
        draggingAxisRef.current = "vertical";
      } else if (recognizer.state === GestureRecognizerState.Changed) {
        if (draggingAxisRef.current !== "vertical") return;
        velocityTracker.push(t.x, t.y, nowMs);
      }

      if (
        recognizer.state === GestureRecognizerState.Began ||
        recognizer.state === GestureRecognizerState.Changed
      ) {
        if (draggingAxisRef.current !== "vertical") return;
        if (t.y >= 0) {
          opaqueCallbackRef.current?.(false);
          miniPillRef.current?.setHidden(false);
          const nextP = clampUnit(1 - t.y / g.miniTop);
          progressRef.current = nextP;
          applyProgress(nextP);
        } else {
          progressRef.current = 1;
          const tug = rubberBand(t.y, 26);
          expandedChromeRef.current?.setTranslation(0, tug, 0);
        }
        return;
      }

      if (
        recognizer.state === GestureRecognizerState.Ended ||
        recognizer.state === GestureRecognizerState.Cancelled ||
        recognizer.state === GestureRecognizerState.Failed
      ) {
        if (draggingAxisRef.current !== "vertical") return;
        suppressCoverTapRef.current = true;
        if (suppressCoverTapTimerRef.current !== null) {
          clearTimeout(suppressCoverTapTimerRef.current);
        }
        suppressCoverTapTimerRef.current = setTimeout(() => {
          suppressCoverTapRef.current = false;
          suppressCoverTapTimerRef.current = null;
        }, 140);
        draggingAxisRef.current = null;
        const cancelled = recognizer.state !== GestureRecognizerState.Ended;
        velocityTracker.push(t.x, t.y, nowMs);
        const v = velocityTracker.velocity(nowMs);
        const { open, openQueue } = cancelled
          ? { open: true, openQueue: false }
          : resolveExpansionSettle(progressRef.current, v.vy, true, t.y, g.miniTop);
        if (openQueue) {
          triggerHaptic("selection");
          animateToExpanded(true, 0);
          setTab("queue");
        } else {
          if (!open) triggerHaptic("selection");
          animateToExpanded(open, cancelled ? 0 : v.vy);
        }
      }
    };
    return [pan];
  }, [stopExpansionAnimator, stopCoverAnimator, hidePeekCovers, applyProgress, animateToExpanded]);

  // Swipe down on the Queue/Lyrics mini header returns to the Cover view.
  const subHeaderPanRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      if (!expandedRef.current || tabRef.current === "cover") return false;
      const refView = overlayRootRef.current ?? view;
      const t = recognizer.translation(refView);
      return t.y > 0 && Math.abs(t.y) > Math.abs(t.x);
    };
    pan.onPan = (recognizer, view) => {
      const refView = overlayRootRef.current ?? view;
      const t = recognizer.translation(refView);
      if (recognizer.state === GestureRecognizerState.Ended) {
        const v = recognizer.velocity(refView);
        if (t.y > 44 || v.y > 500) {
          triggerHaptic("selection");
          setLyricSettingsOpen(false);
          setTab("cover");
        }
      }
    };
    return [pan];
  }, []);

  if (!track) return null;

  const authHeader = store.api.getAuthHeader();
  const coverUrl = store.getTrackCoverUrl(track, 1024);
  const prevCoverUrl = adjacent.prevTrack ? store.getTrackCoverUrl(adjacent.prevTrack, 1024) : null;
  const nextCoverUrl = adjacent.nextTrack ? store.getTrackCoverUrl(adjacent.nextTrack, 1024) : null;
  const onDemandEntry = state.onDemand[track.id];
  const isOnDemand = isOnDemandTrackId(track.id) || onDemandEntry !== undefined;
  const isFavorite =
    state.favoriteIds.has(track.id) ||
    (onDemandEntry?.upgradedTrack ? state.favoriteIds.has(onDemandEntry.upgradedTrack.id) : false);
  const isPinned = state.pinnedTrackIds.has(track.id);
  const codecBadge = isOnDemand
    ? onDemandEntry?.upgradeStatus === "ready" && onDemandEntry.upgradeCodec
      ? `YouTube · ${onDemandEntry.upgradeCodec.toUpperCase()} ready`
      : onDemandEntry?.upgradeStatus === "downloading" ||
          onDemandEntry?.upgradeStatus === "importing"
        ? "YouTube · Upgrading"
        : "YouTube · Source"
    : store.isTrackStreamingOpus(track)
      ? "OPUS · 128 kbps · Cellular"
      : formatCodecBadge(track);
  const upcoming = state.queue.slice(state.queueIndex + 1);
  const bottomPadding = Math.max(insets.bottom + 10, 16);
  const lyricsBgStyle = state.lyricsPrefs.backgroundStyle;
  const miniSlotWidth = Math.max(120, geom.miniWidth - MINI_THUMB_PAD_LEFT - 4 - 6 - 48);

  const navigateAfterCollapse = (fn: () => void) => {
    animateToExpanded(false);
    setTimeout(fn, 60);
  };

  const openAudioSource = () => {
    triggerHaptic("selection");
    void store.loadOnDemandCandidates(track);
    props.onOpenAudioSource(track.id);
  };

  const trackMenuActions = buildTrackMenuActions({
    isFavorite,
    isPinned,
    hasAlbum: track.album.trim().length > 0,
    hasArtist: track.artist.trim().length > 0,
    isOnDemand,
  });

  const handleTrackMenuSelect = (actionId: string) => {
    if (actionId === "favorite") void store.toggleFavorite(track.id);
    else if (actionId === "pin") void store.togglePinTrack(track);
    else if (actionId === "audio_source") openAudioSource();
    else if (actionId === "radio") void store.startSonicRadio(track);
    else if (actionId === "memory") props.onOpenSaveMemory(track.id);
    else if (actionId === "album") {
      navigateAfterCollapse(() => props.onNavigateAlbum(track.album, track.artist, track.id));
    } else if (actionId === "artist") {
      navigateAfterCollapse(() => props.onNavigateArtist(track.artist));
    }
  };

  const titleFontSize = geom.isCompact || track.title.length > 16 ? 21 : 28;
  const transportHeight = geom.isCompact ? 62 : 74;
  const coverBorderColor = colorWithAlpha(theme.foreground, theme.dark ? 0.12 : 0.14);
  const immersiveHeight = Math.min(Math.round(geom.winH * 0.64), Math.round(geom.winW * 1.7));
  const headerFg = isImmersive ? (theme.dark ? "#FFFFFF" : "#111111") : theme.foreground;
  const headerMuted = isImmersive
    ? theme.dark
      ? "rgba(255,255,255,0.82)"
      : "rgba(17,17,17,0.78)"
    : theme.muted;

  const peekStride = geom.coverSize + PEEK_GAP;

  const coverBody = (
    <>
      <View
        ref={coverArtStageRef}
        gestureRecognizers={expanded && tab === "cover" ? coverPanRecognizers : undefined}
        layout={{
          width: geom.coverSize,
          height: geom.coverSize,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {!isImmersive && adjacent.prevTrack ? (
          <View
            ref={prevPeekRef}
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: -peekStride,
              width: geom.coverSize,
              height: geom.coverSize,
            }}
            style={{ opacity: 0 }}
          >
            <RemoteImage
              url={prevCoverUrl}
              authHeader={authHeader}
              album={adjacent.prevTrack.album}
              artist={adjacent.prevTrack.artist}
              title={adjacent.prevTrack.title}
              size={geom.coverSize}
              cornerRadius={22}
              borderColor={coverBorderColor}
            />
          </View>
        ) : null}

        {!isImmersive ? (
          <RemoteImage
            url={coverUrl}
            authHeader={authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={geom.coverSize}
            cornerRadius={22}
            borderColor={coverBorderColor}
          />
        ) : null}

        {!isImmersive && adjacent.nextTrack ? (
          <View
            ref={nextPeekRef}
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: peekStride,
              width: geom.coverSize,
              height: geom.coverSize,
            }}
            style={{ opacity: 0 }}
          >
            <RemoteImage
              url={nextCoverUrl}
              authHeader={authHeader}
              album={adjacent.nextTrack.album}
              artist={adjacent.nextTrack.artist}
              title={adjacent.nextTrack.title}
              size={geom.coverSize}
              cornerRadius={22}
              borderColor={coverBorderColor}
            />
          </View>
        ) : null}

        {expanded && tab === "cover" && tapArtworkSideToSeek ? (
          <>
            <View
              gestureRecognizers={leftSeekTapRecognizers}
              layout={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 0,
                width: "35%",
                overflow: "hidden",
              }}
              style={{ cornerRadius: isImmersive ? 0 : 22 }}
            />
            <View
              gestureRecognizers={rightSeekTapRecognizers}
              layout={{
                position: "absolute",
                top: 0,
                bottom: 0,
                right: 0,
                width: "35%",
                overflow: "hidden",
              }}
              style={{ cornerRadius: isImmersive ? 0 : 22 }}
            />
          </>
        ) : null}

        {tapSeekFeedback !== null ? (
          <View
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 18,
              alignItems: "center",
            }}
          >
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 14,
                paddingVertical: 8,
                gap: 6,
              }}
              style={{
                background: colorWithAlpha("#000000", 0.72),
                cornerRadius: 20,
              }}
            >
              <MaterialIcon
                name={tapSeekFeedback.deltaSec < 0 ? "replay_10" : "forward_10"}
                size={18}
                color="#FFFFFF"
              />
              <Text fontSize={14} fontWeight="bold" color="#FFFFFF">
                {`${formatClock(tapSeekFeedback.targetMs)} (${tapSeekFeedback.deltaSec > 0 ? "+" : ""}${tapSeekFeedback.deltaSec}s)`}
              </Text>
            </View>
          </View>
        ) : null}
      </View>

      <View
        layout={{
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 6,
          gap: 0,
        }}
      >
        <Pressable
          disabled={!track.artist.trim()}
          onPress={() => {
            triggerHaptic("selection");
            navigateAfterCollapse(() => props.onNavigateArtist(track.artist));
          }}
          layout={{
            flex: 1,
            minHeight: 52,
            justifyContent: "center",
            gap: 2,
            paddingRight: 4,
          }}
          style={{ cornerRadius: 12 }}
        >
          <Text
            fontSize={titleFontSize}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={2}
          >
            {track.title}
          </Text>
          <Text fontSize={15} color={theme.muted} numberOfLines={1}>
            {track.artist}
          </Text>
        </Pressable>
        <FavoriteHeartButton
          favorite={isFavorite}
          label={isFavorite ? "Remove from favorites" : "Add to favorites"}
          onPress={() => {
            triggerHaptic("impact");
            void store.toggleFavorite(track.id);
          }}
        />
        <M3Button
          variant="icon"
          icon="lyrics"
          contentDescription="Lyrics"
          onPress={() => {
            triggerHaptic("selection");
            setLyricSettingsOpen(false);
            setTab("lyrics");
            void store.loadLyricsForTrack(track);
          }}
        />
        <ContextMenu
          opensOnTap
          menuGravity="end"
          title={track.title}
          items={trackMenuActions}
          onSelect={handleTrackMenuSelect}
        >
          <M3Button variant="icon" icon="more_horiz" contentDescription="Track options" />
        </ContextMenu>
      </View>

      <View layout={{ width: "100%", paddingHorizontal: 6 }}>
        <PlayerSeekBar
          trackId={track.id}
          durationMs={durationMs}
          isPlaying={state.audio.isPlaying}
          codecBadge={codecBadge}
          onCodecPress={isOnDemand ? openAudioSource : undefined}
          error={state.audio.error}
          onScrubActiveChange={(active) => {
            scrubActiveRef.current = active;
          }}
        />
      </View>

      <View
        layout={{
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 6,
          height: transportHeight,
          gap: geom.isCompact ? 4 : 6,
        }}
      >
        <View layout={{ alignItems: "center" }}>
          <M3Button
            variant="icon"
            icon="shuffle"
            checked={state.shuffle}
            checkable
            contentDescription={state.shuffle ? "Shuffle on" : "Shuffle off"}
            onPress={() => {
              triggerHaptic("selection");
              store.toggleShuffle();
            }}
          />
          <View
            isUserInteractionEnabled={false}
            layout={{ width: 5, height: 5 }}
            style={{
              background: state.shuffle ? theme.primary : undefined,
              cornerRadius: 3,
              opacity: state.shuffle ? 1 : 0,
            }}
          />
        </View>

        <M3TransportControls
          isPlaying={state.audio.isPlaying}
          isBuffering={state.audio.isBuffering}
          canPrevious={true}
          canNext={canNext}
          compact={geom.isCompact}
          onPrevious={() => {
            triggerHaptic("selection");
            store.previous();
          }}
          onPlayPause={() => {
            triggerHaptic("impact");
            store.togglePlayPause();
          }}
          onNext={() => {
            triggerHaptic("selection");
            store.next();
          }}
          layout={{ flex: 1, height: transportHeight }}
        />

        <View layout={{ alignItems: "center" }}>
          <M3Button
            variant="icon"
            icon={state.repeatMode === "one" ? "repeat_one" : "repeat"}
            checked={state.repeatMode !== "off"}
            checkable
            contentDescription={describeRepeatMode(state.repeatMode)}
            onPress={() => {
              triggerHaptic("selection");
              store.cycleRepeatMode();
            }}
          />
          <View
            isUserInteractionEnabled={false}
            layout={{ width: 5, height: 5 }}
            style={{
              background: state.repeatMode !== "off" ? theme.primary : undefined,
              cornerRadius: 3,
              opacity: state.repeatMode !== "off" ? 1 : 0,
            }}
          />
        </View>
      </View>

      <Pressable
        onPress={() => {
          triggerHaptic("selection");
          setTab("queue");
        }}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          minHeight: 48,
          paddingHorizontal: 22,
          gap: 6,
          maxWidth: "100%",
        }}
        style={{ cornerRadius: 24 }}
      >
        <MaterialIcon name="keyboard_arrow_up" size={20} color={theme.muted} />
        <Text fontSize={14} fontWeight="semibold" color={theme.muted} numberOfLines={1}>
          {upcoming.length > 0 ? `Up next · ${upcoming[0]!.title}` : "Up next"}
        </Text>
      </Pressable>
    </>
  );

  return (
    <View
      ref={overlayRootRef}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
    >
      {/* Layer 1: Full-bleed edge-to-edge Now Playing backdrop + immersive artwork or blurred haze */}
      <View
        ref={expandedBgRef}
        isUserInteractionEnabled={expanded}
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          overflow: "hidden",
        }}
        style={{ background: theme.screen }}
      >
        {isImmersive ? (
          <View
            ref={immersiveArtRef}
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              height: immersiveHeight,
              overflow: "hidden",
            }}
          >
            <RemoteImage
              url={coverUrl}
              authHeader={authHeader}
              album={track.album}
              artist={track.artist}
              title={track.title}
              size={geom.winW}
              cornerRadius={0}
              layout={{ width: "100%", height: "100%" }}
            />
            <View
              isUserInteractionEnabled={false}
              layout={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                height: Math.max(insets.top, 0) + 120,
              }}
              style={{
                background: {
                  type: "linear-gradient",
                  colors: theme.dark
                    ? ["rgba(0,0,0,0.78)", "rgba(0,0,0,0.52)", "rgba(0,0,0,0.18)", "rgba(0,0,0,0)"]
                    : [
                        "rgba(255,255,255,0.78)",
                        "rgba(255,255,255,0.52)",
                        "rgba(255,255,255,0.18)",
                        "rgba(255,255,255,0)",
                      ],
                  locations: [0, 0.45, 0.78, 1],
                  start: { x: 0, y: 0 },
                  end: { x: 0, y: 1 },
                },
              }}
            />
            <View
              isUserInteractionEnabled={false}
              layout={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
              }}
              style={{
                background: {
                  type: "linear-gradient",
                  colors: [
                    colorWithAlpha(theme.screen, 0),
                    colorWithAlpha(theme.screen, 0),
                    colorWithAlpha(theme.screen, 0.36),
                    colorWithAlpha(theme.screen, 0.82),
                    theme.screen,
                  ],
                  locations: [0, 0.46, 0.68, 0.88, 1],
                  start: { x: 0, y: 0 },
                  end: { x: 0, y: 1 },
                },
              }}
            />
          </View>
        ) : tab === "lyrics" ? (
          lyricsBgStyle === "solid" ? null : blurredCover ? (
            <>
              <Image
                image={blurredCover}
                resizeMode="cover"
                isUserInteractionEnabled={false}
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                style={{
                  opacity:
                    lyricsBgStyle === "blur"
                      ? theme.dark
                        ? 0.28
                        : 0.18
                      : theme.dark
                        ? 0.12
                        : 0.07,
                }}
              />
              {lyricsBgStyle === "default" ? (
                <View
                  isUserInteractionEnabled={false}
                  layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                  style={{
                    background: colorWithAlpha(theme.surfaceContainerLow, theme.dark ? 0.56 : 0.64),
                  }}
                />
              ) : null}
            </>
          ) : null
        ) : blurredCover ? (
          <Image
            image={blurredCover}
            resizeMode="cover"
            isUserInteractionEnabled={false}
            layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            style={{ opacity: theme.dark ? 0.26 : 0.16 }}
          />
        ) : null}
      </View>

      {/* Layer 2: Expanded Now Playing chrome (top bar, title, waveform, transport, Up next / Lyrics) */}
      <View
        ref={expandedChromeRef}
        isUserInteractionEnabled={expanded}
        gestureRecognizers={
          expanded && tab === "cover" ? expandedVerticalPanRecognizers : undefined
        }
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          paddingTop: Math.max(insets.top, 0) + (tab === "cover" ? 8 : 14),
        }}
      >
        {tab === "cover" ? (
          <View>
            <View layout={{ alignItems: "center", paddingTop: 2, paddingBottom: 4 }}>
              <View
                isUserInteractionEnabled={false}
                layout={{ width: 36, height: 4 }}
                style={{
                  background: colorWithAlpha(headerFg, isImmersive ? 0.36 : 0.22),
                  cornerRadius: 2,
                }}
              />
            </View>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 8,
                height: 48,
                gap: 4,
              }}
            >
              <M3Button
                variant="icon"
                icon="keyboard_arrow_down"
                contentDescription="Minimize player"
                onPress={() => {
                  triggerHaptic("selection");
                  animateToExpanded(false);
                }}
              />
              <Pressable
                disabled={!track.album.trim()}
                onPress={() => {
                  triggerHaptic("selection");
                  navigateAfterCollapse(() =>
                    props.onNavigateAlbum(track.album, track.artist, track.id),
                  );
                }}
                layout={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  minHeight: 48,
                  paddingHorizontal: 8,
                  gap: 7,
                }}
                style={{ cornerRadius: 16 }}
              >
                <MaterialIcon name="album" size={17} color={headerMuted} />
                <Text fontSize={14} fontWeight="semibold" color={headerFg} numberOfLines={1}>
                  {track.album || "Now playing"}
                </Text>
              </Pressable>
              <View
                layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
              >
                <M3Button
                  variant="icon"
                  icon="headphones"
                  contentDescription="Playback settings"
                  onPress={() => {
                    triggerHaptic("selection");
                    props.onOpenPlaybackSettings();
                  }}
                />
                {sleepMinutes !== 0 ? (
                  <View
                    isUserInteractionEnabled={false}
                    layout={{ position: "absolute", top: 10, right: 10, width: 6, height: 6 }}
                    style={{ background: theme.primary, cornerRadius: 3 }}
                  />
                ) : null}
              </View>
            </View>
          </View>
        ) : (
          <View gestureRecognizers={subHeaderPanRecognizers}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 8,
                paddingBottom: 6,
                minHeight: 56,
                gap: 4,
              }}
            >
              <M3Button
                variant="icon"
                icon="keyboard_arrow_down"
                contentDescription="Back to cover"
                onPress={() => {
                  triggerHaptic("selection");
                  setLyricSettingsOpen(false);
                  setTab("cover");
                }}
              />
              <Pressable
                onPress={() => {
                  triggerHaptic("selection");
                  setLyricSettingsOpen(false);
                  setTab("cover");
                }}
                layout={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  minHeight: 48,
                  paddingRight: 4,
                }}
                style={{ cornerRadius: 14 }}
              >
                <RemoteImage
                  url={store.getTrackCoverUrl(track, 128)}
                  authHeader={authHeader}
                  album={track.album}
                  artist={track.artist}
                  title={track.title}
                  size={42}
                  cornerRadius={9}
                />
                <View layout={{ flex: 1, gap: 1 }}>
                  <Text fontSize={15} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                    {track.title}
                  </Text>
                  <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                    {track.artist}
                  </Text>
                </View>
              </Pressable>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 0 }}>
                <M3Button
                  variant="icon"
                  icon="skip_previous"
                  iconSize={24}
                  contentDescription="Previous track"
                  onPress={() => {
                    triggerHaptic("selection");
                    store.previous();
                  }}
                  layout={{ width: 40, height: 44 }}
                />
                {state.audio.isBuffering ? (
                  <Pressable
                    onPress={() => {
                      triggerHaptic("impact");
                      store.togglePlayPause();
                    }}
                    layout={{
                      width: 44,
                      height: 44,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                    style={{ cornerRadius: 22 }}
                  >
                    <M3LoadingIndicator size={24} contentDescription="Buffering, tap to pause" />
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
                    layout={{ width: 44, height: 44 }}
                  />
                )}
                <M3Button
                  variant="icon"
                  icon="skip_next"
                  iconSize={24}
                  enabled={canNext}
                  contentDescription="Next track"
                  onPress={() => {
                    triggerHaptic("selection");
                    store.next();
                  }}
                  layout={{ width: 40, height: 44 }}
                />
              </View>
            </View>
            <View
              layout={{ height: 1, marginHorizontal: CONTENT_GUTTER }}
              style={{ background: theme.separator }}
            />
          </View>
        )}

        <View ref={tabBodyRef} layout={{ flex: 1 }}>
          {tab === "cover" ? (
            geom.isUltraShort ? (
              <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
                <ScrollViewContent
                  layout={{
                    paddingHorizontal: 14,
                    paddingTop: 6,
                    paddingBottom: bottomPadding + 6,
                    gap: 10,
                    alignItems: "center",
                  }}
                >
                  {coverBody}
                </ScrollViewContent>
              </ScrollView>
            ) : (
              <View
                layout={{
                  flex: 1,
                  paddingHorizontal: 14,
                  paddingTop: geom.isCompact ? 4 : 8,
                  paddingBottom: bottomPadding,
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                {coverBody}
              </View>
            )
          ) : tab === "queue" ? (
            <PlayerQueueList
              upcoming={upcoming}
              queueIndex={state.queueIndex}
              queueLength={state.queue.length}
              authHeader={authHeader}
              bottomPadding={16}
            />
          ) : lyricSettingsOpen ? (
            <View layout={{ flex: 1 }}>
              <View layout={{ flex: 1 }}>
                <PlayerLyricsView track={track} bottomPadding={12} compact />
              </View>
              <LyricSettingsPanel
                onClose={() => setLyricSettingsOpen(false)}
                bottomInset={Math.max(insets.bottom, 12)}
              />
            </View>
          ) : (
            <PlayerLyricsView track={track} bottomPadding={16} />
          )}
        </View>

        {tab !== "cover" && !(tab === "lyrics" && lyricSettingsOpen) ? (
          <View
            layout={{
              paddingHorizontal: 20,
              paddingTop: 6,
              paddingBottom: Math.max(insets.bottom + 4, 12),
              alignItems: "center",
            }}
          >
            <View
              layout={{
                width: "100%",
                maxWidth: 360,
                flexDirection: "row",
                alignItems: "center",
                padding: 4,
                gap: 6,
                borderWidth: 1,
              }}
              style={{
                background: colorWithAlpha(theme.surfaceContainerHigh, 0.96),
                cornerRadius: 28,
                borderColor: colorWithAlpha(theme.outlineVariant, theme.dark ? 0.5 : 0.65),
              }}
            >
              <Pressable
                onPress={() => {
                  if (tab === "queue") return;
                  triggerHaptic("selection");
                  setLyricSettingsOpen(false);
                  setTab("queue");
                }}
                layout={{
                  flex: 1,
                  height: 44,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 8,
                }}
                style={{
                  background: tab === "queue" ? theme.secondaryContainer : undefined,
                  cornerRadius: 24,
                }}
              >
                <MaterialIcon
                  name="playlist_play"
                  size={20}
                  color={tab === "queue" ? theme.onSecondaryContainer : theme.muted}
                />
                <Text
                  fontSize={14}
                  fontWeight={tab === "queue" ? "bold" : "semibold"}
                  color={tab === "queue" ? theme.onSecondaryContainer : theme.muted}
                >
                  Queue
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  triggerHaptic("selection");
                  if (tab === "lyrics") {
                    setLyricSettingsOpen(true);
                    return;
                  }
                  setLyricSettingsOpen(false);
                  setTab("lyrics");
                  void store.loadLyricsForTrack(track);
                }}
                layout={{
                  flex: 1,
                  height: 44,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 8,
                }}
                style={{
                  background: tab === "lyrics" ? theme.secondaryContainer : undefined,
                  cornerRadius: 24,
                }}
              >
                <MaterialIcon
                  name="lyrics"
                  size={20}
                  color={tab === "lyrics" ? theme.onSecondaryContainer : theme.muted}
                />
                <Text
                  fontSize={14}
                  fontWeight={tab === "lyrics" ? "bold" : "semibold"}
                  color={tab === "lyrics" ? theme.onSecondaryContainer : theme.muted}
                >
                  Lyrics
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </View>

      {/* Layer 3: Floating glass Mini Player pill (uses a 50x50 slot where the shared hero artwork sits) */}
      <View
        ref={miniPillRef}
        isUserInteractionEnabled={!expanded && !props.miniHidden}
        gestureRecognizers={!expanded && !props.miniHidden ? miniPanRecognizers : undefined}
        layout={{
          position: "absolute",
          left: MINI_INSET,
          right: MINI_INSET,
          top: geom.miniTop,
          height: MINI_HEIGHT,
          overflow: "hidden",
          borderWidth: 1,
        }}
        style={{
          background: colorWithAlpha(theme.secondaryContainer, theme.dark ? 0.94 : 0.96),
          cornerRadius: 22,
          borderColor: colorWithAlpha("#FFFFFF", theme.dark ? 0.22 : 0.72),
        }}
      >
        <MiniProgressOverlay
          trackId={track.id}
          positionMs={state.audio.positionMs}
          durationMs={durationMs}
          isPlaying={state.audio.isPlaying}
          playbackSpeed={speed}
          active={!expanded && !props.miniHidden}
        />

        <View
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: MINI_THUMB_PAD_LEFT,
            paddingRight: 4,
            paddingTop: MINI_THUMB_PAD_TOP,
            paddingBottom: MINI_THUMB_PAD_TOP,
            gap: 6,
          }}
        >
          <View
            gestureRecognizers={!expanded && !props.miniHidden ? miniTapRecognizers : undefined}
            layout={{
              flex: 1,
              height: MINI_THUMB_SIZE,
              overflow: "hidden",
            }}
          >
            <View
              layout={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 0,
                right: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
              }}
              style={miniTrackOffsetX !== 0 ? { translateX: miniTrackOffsetX } : undefined}
            >
              <RemoteImage
                url={store.getTrackCoverUrl(track, 128)}
                authHeader={authHeader}
                album={track.album}
                artist={track.artist}
                title={track.title}
                size={MINI_THUMB_SIZE}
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

            {miniTrackOffsetX < 0 && adjacentMini.next ? (
              <View
                isUserInteractionEnabled={false}
                layout={{
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  left: 0,
                  right: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                }}
                style={{ translateX: miniSlotWidth + miniTrackOffsetX }}
              >
                <RemoteImage
                  url={store.getTrackCoverUrl(adjacentMini.next, 128)}
                  authHeader={authHeader}
                  album={adjacentMini.next.album}
                  artist={adjacentMini.next.artist}
                  title={adjacentMini.next.title}
                  size={MINI_THUMB_SIZE}
                  cornerRadius={13}
                />
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text
                    fontSize={16}
                    fontWeight="bold"
                    color={theme.onSecondaryContainer}
                    numberOfLines={1}
                  >
                    {adjacentMini.next.title}
                  </Text>
                  <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                    {adjacentMini.next.artist}
                  </Text>
                </View>
              </View>
            ) : null}

            {miniTrackOffsetX > 0 && adjacentMini.prev ? (
              <View
                isUserInteractionEnabled={false}
                layout={{
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  left: 0,
                  right: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                }}
                style={{ translateX: -miniSlotWidth + miniTrackOffsetX }}
              >
                <RemoteImage
                  url={store.getTrackCoverUrl(adjacentMini.prev, 128)}
                  authHeader={authHeader}
                  album={adjacentMini.prev.album}
                  artist={adjacentMini.prev.artist}
                  title={adjacentMini.prev.title}
                  size={MINI_THUMB_SIZE}
                  cornerRadius={13}
                />
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text
                    fontSize={16}
                    fontWeight="bold"
                    color={theme.onSecondaryContainer}
                    numberOfLines={1}
                  >
                    {adjacentMini.prev.title}
                  </Text>
                  <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                    {adjacentMini.prev.artist}
                  </Text>
                </View>
              </View>
            ) : null}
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
          </View>
        </View>
      </View>
    </View>
  );
}
