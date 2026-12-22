// @effect-diagnostics globalTimers:off globalDate:off -- coordinates post-spring visibility settling, gesture velocity sampling, and tap deduplication.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isOnDemandTrackId } from "@grace/client-runtime";
import {
  GestureRecognizerState,
  Image,
  PanGestureRecognizer,
  processColor,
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
import { GraceListHost } from "../../ui/GraceListHost.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3MiniProgress } from "../../ui/M3MiniProgress.tsx";
import { M3TransportControls } from "../../ui/M3TransportControls.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { type NativeViewHandle, useEntranceSpring } from "../../ui/Motion.ts";
import { PlayerNavBar, type PlayerNavBarItem } from "../../ui/PlayerNavBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { SilentTapZone } from "../../ui/SilentTapZone.tsx";
import { CONTENT_GUTTER, useSafeAreaInsets, useTheme, useWindowSize } from "../../ui/theme.ts";
import {
  areAnimatorsEnabled,
  type BackGestureEvent,
  setBackGestureHandler,
  startNativeSpring,
  triggerHaptic,
} from "../../ui/uikit.ts";
import { buildTrackMenuActions } from "../library/libraryList.logic.ts";
import { LyricSettingsPanel } from "./LyricSettingsPanel.tsx";
import {
  clampUnit,
  computeArtworkMorphFrame,
  computeCoverSize,
  computeLyricSettingsTargetHeight,
  computeMiniExpandProgress,
  computePredictiveBackTransform,
  computeSheetMorphFrame,
  createGestureVelocityTracker,
  describeRepeatMode,
  type EffectiveArtworkStyle,
  formatClock,
  formatCodecBadge,
  resolveAdjacentMiniTracks,
  resolveAdjacentQueueTracks,
  resolveCoverHorizontalCommit,
  resolveCoverHorizontalOffset,
  resolveDeferredArtworkStyle,
  resolveEffectiveArtworkStyle,
  resolveExpansionSettle,
  resolveMiniHorizontalCommit,
  resolveMiniHorizontalOffset,
  resolveMiniPanAxis,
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
  const [lyricSettingsHeight, setLyricSettingsHeight] = useState(0);
  const [miniTrackOffsetX, setMiniTrackOffsetX] = useState(0);
  const [sessionSalt] = useState(() => Date.now() & 0x7fffffff);
  const [tapSeekFeedback, setTapSeekFeedback] = useState<{
    readonly deltaSec: number;
    readonly targetMs: number;
  } | null>(null);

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

  const targetArtworkStyle = resolveEffectiveArtworkStyle(
    artworkStyle,
    track?.id ?? "",
    sessionSalt,
  );
  const [displayedArtworkStyle, setDisplayedArtworkStyle] = useState<EffectiveArtworkStyle>(
    () => targetArtworkStyle,
  );
  const isImmersive =
    displayedArtworkStyle === "immersive" && tab === "cover" && !geom.isUltraShort;

  const overlayRootRef = useRef<NativeViewHandle | null>(null);
  const backScrimRef = useRef<NativeViewHandle | null>(null);
  const expandedCardRef = useRef<NativeViewHandle | null>(null);
  const expandedBgRef = useRef<NativeViewHandle | null>(null);
  const coverBlurredBgRef = useRef<NativeViewHandle | null>(null);
  const immersiveArtRef = useRef<NativeViewHandle | null>(null);
  const immersiveCarouselRef = useRef<NativeViewHandle | null>(null);
  const expandedChromeRef = useRef<NativeViewHandle | null>(null);
  const subSurfaceRef = useRef<NativeViewHandle | null>(null);
  const miniPillRef = useRef<NativeViewHandle | null>(null);
  const coverArtStageRef = useRef<NativeViewHandle | null>(null);
  const normalArtCardRef = useRef<NativeViewHandle | null>(null);
  const prevPeekRef = useRef<NativeViewHandle | null>(null);
  const nextPeekRef = useRef<NativeViewHandle | null>(null);
  const tabBodyRef = useRef<NativeViewHandle | null>(null);
  const lyricSettingsWrapperRef = useRef<NativeViewHandle | null>(null);
  const lyricSettingsCardRef = useRef<NativeViewHandle | null>(null);

  const progressRef = useRef(0);
  const targetOpenRef = useRef(false);
  const expandedRef = useRef(false);
  const tabRef = useRef<PlayerTab>("cover");
  const lyricSettingsOpenRef = useRef(false);
  const lyricSettingsHeightRef = useRef(0);
  const backLyricStartHeightRef = useRef(0);
  const backGestureActiveRef = useRef(false);
  const backLastEventRef = useRef<BackGestureEvent | null>(null);
  const miniTrackOffsetRef = useRef(0);
  const draggingAxisRef = useRef<"vertical" | "horizontal" | null>(null);
  const horizontalSwipeInFlightRef = useRef(false);
  const scrubActiveRef = useRef(false);
  const suppressMiniTapRef = useRef(false);
  const suppressTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressCoverTapRef = useRef(false);
  const suppressCoverTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapSeekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tapSeekAccumRef = useRef<{ deltaSec: number; targetMs: number } | null>(null);

  const stopSpringRef = useRef<(() => void) | null>(null);
  const stopMiniTrackSpringRef = useRef<(() => void) | null>(null);
  const stopCoverSpringRef = useRef<(() => void) | null>(null);
  const stopArtworkMorphRef = useRef<(() => void) | null>(null);
  const stopLyricSettingsSpringRef = useRef<(() => void) | null>(null);
  const stopBackCardSpringRef = useRef<(() => void) | null>(null);
  const stopSubSurfaceSpringRef = useRef<(() => void) | null>(null);

  const displayedArtworkStyleRef = useRef<EffectiveArtworkStyle>(displayedArtworkStyle);
  const targetArtworkStyleRef = useRef<EffectiveArtworkStyle>(targetArtworkStyle);
  const immersiveBlendRef = useRef<number>(displayedArtworkStyle === "immersive" ? 1 : 0);

  const opaqueCallbackRef = useRef(props.onOpaqueCoverChange);
  const geomRef = useRef(geom);
  const isImmersiveRef = useRef(isImmersive);
  const tapSeekEnabledRef = useRef(tapArtworkSideToSeek);
  const durationMsRef = useRef(durationMs);
  const themeDarkRef = useRef(theme.dark);
  const themeScreenRef = useRef(theme.screen);
  const insetsTopRef = useRef(insets.top);
  const insetsBottomRef = useRef(insets.bottom);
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
    targetArtworkStyleRef.current = targetArtworkStyle;
    tapSeekEnabledRef.current = tapArtworkSideToSeek;
    durationMsRef.current = durationMs;
    themeDarkRef.current = theme.dark;
    themeScreenRef.current = theme.screen;
    insetsTopRef.current = insets.top;
    insetsBottomRef.current = insets.bottom;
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

  const stopCoverSpring = useCallback(() => {
    if (stopCoverSpringRef.current !== null) {
      stopCoverSpringRef.current();
      stopCoverSpringRef.current = null;
    }
    horizontalSwipeInFlightRef.current = false;
  }, []);

  const stopArtworkMorph = useCallback(() => {
    if (stopArtworkMorphRef.current !== null) {
      stopArtworkMorphRef.current();
      stopArtworkMorphRef.current = null;
    }
  }, []);

  const stopLyricSettingsSpring = useCallback(() => {
    if (stopLyricSettingsSpringRef.current !== null) {
      stopLyricSettingsSpringRef.current();
      stopLyricSettingsSpringRef.current = null;
    }
  }, []);

  const stopBackCardSpring = useCallback(() => {
    if (stopBackCardSpringRef.current !== null) {
      stopBackCardSpringRef.current();
      stopBackCardSpringRef.current = null;
    }
  }, []);

  const stopSubSurfaceSpring = useCallback(() => {
    if (stopSubSurfaceSpringRef.current !== null) {
      stopSubSurfaceSpringRef.current();
      stopSubSurfaceSpringRef.current = null;
    }
  }, []);

  const resetExpandedCardTransform = useCallback(() => {
    const scrim = backScrimRef.current;
    if (scrim) {
      scrim.opacity = 0;
      scrim.setHidden(true);
    }
    const card = expandedCardRef.current;
    if (card) {
      card.setScale(1, 1, 1);
      card.setTranslation(0, 0, 0);
      card.cornerRadius = 0;
    }
  }, []);

  const resetSubSurfaceTransform = useCallback(() => {
    const sub = subSurfaceRef.current;
    if (sub) {
      sub.setScale(1, 1, 1);
      sub.setTranslation(0, 0, 0);
      sub.cornerRadius = 0;
      sub.opacity = 1;
      sub.setBackgroundColor(undefined);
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

  const applyArtworkMorph = useCallback((blend: number) => {
    const b = clampUnit(blend);
    immersiveBlendRef.current = b;
    const baseBlurOpacity = themeDarkRef.current ? 0.26 : 0.16;
    const frame = computeArtworkMorphFrame(b, baseBlurOpacity);

    const normalCard = normalArtCardRef.current;
    if (normalCard) {
      normalCard.setHidden(b >= 0.999);
      normalCard.opacity = frame.normalOpacity;
      normalCard.setScale(frame.normalScale, frame.normalScale, 1);
    }
    const immersiveArt = immersiveArtRef.current;
    if (immersiveArt) {
      immersiveArt.setHidden(b <= 0.001);
      immersiveArt.opacity = frame.immersiveOpacity;
      immersiveArt.setScale(frame.immersiveScale, frame.immersiveScale, 1);
    }
    const blurBg = coverBlurredBgRef.current;
    if (blurBg) {
      blurBg.setHidden(b >= 0.999);
      blurBg.opacity = frame.blurOpacity;
    }
  }, []);

  const syncArtworkStyleNow = useCallback(
    (nextStyle: EffectiveArtworkStyle, animate: boolean) => {
      stopArtworkMorph();
      const targetBlend: 0 | 1 = nextStyle === "immersive" ? 1 : 0;
      const fromBlend = immersiveBlendRef.current;
      displayedArtworkStyleRef.current = nextStyle;
      setDisplayedArtworkStyle(nextStyle);

      if (!animate || !areAnimatorsEnabled() || Math.abs(targetBlend - fromBlend) < 0.005) {
        applyArtworkMorph(targetBlend);
        return;
      }

      normalArtCardRef.current?.setHidden(false);
      immersiveArtRef.current?.setHidden(false);
      coverBlurredBgRef.current?.setHidden(false);

      stopArtworkMorphRef.current = startNativeSpring({
        from: fromBlend,
        to: targetBlend,
        stiffness: 260,
        dampingRatio: 1.0,
        onFrame: (val) => {
          applyArtworkMorph(val);
        },
        onComplete: () => {
          stopArtworkMorphRef.current = null;
          applyArtworkMorph(targetBlend);
        },
      });
    },
    [stopArtworkMorph, applyArtworkMorph],
  );

  const getLyricSettingsTargetHeight = useCallback(() => {
    const measured = tabBodyRef.current?.getFrame().height ?? 0;
    const g = geomRef.current;
    const fallbackSubBody = Math.max(
      240,
      g.winH -
        (Math.max(insetsTopRef.current, 0) + 14 + 63) -
        (Math.max(insetsBottomRef.current + 4, 12) + 72),
    );
    const subBodyHeight = measured > 0 ? measured : fallbackSubBody;
    return computeLyricSettingsTargetHeight(subBodyHeight);
  }, []);

  const applyLyricSettingsVisuals = useCallback((height: number, targetHeight: number) => {
    const clamped = Math.max(0, Math.round(height));
    const wrapper = lyricSettingsWrapperRef.current;
    if (wrapper) {
      wrapper.setHidden(clamped <= 0);
    }
    const card = lyricSettingsCardRef.current;
    if (card) {
      const denom = Math.max(1, Math.min(96, targetHeight));
      card.opacity = clampUnit(clamped / denom);
      const slideY = Math.max(0, targetHeight - clamped) * 0.14;
      card.setTranslation(0, slideY, 0);
    }
    if (clamped !== lyricSettingsHeightRef.current) {
      lyricSettingsHeightRef.current = clamped;
      setLyricSettingsHeight(clamped);
    }
  }, []);

  const closeLyricSettingsImmediate = useCallback(() => {
    stopLyricSettingsSpring();
    lyricSettingsOpenRef.current = false;
    setLyricSettingsOpen(false);
    applyLyricSettingsVisuals(0, 240);
  }, [stopLyricSettingsSpring, applyLyricSettingsVisuals]);

  const animateLyricSettings = useCallback(
    (open: boolean, initialVelocity = 0) => {
      stopLyricSettingsSpring();
      lyricSettingsOpenRef.current = open;
      setLyricSettingsOpen(open);
      const referenceTarget = getLyricSettingsTargetHeight();
      const target = open ? referenceTarget : 0;
      const from = lyricSettingsHeightRef.current;

      if (!areAnimatorsEnabled() || Math.abs(target - from) < 1) {
        applyLyricSettingsVisuals(target, referenceTarget);
        return;
      }

      lyricSettingsWrapperRef.current?.setHidden(false);
      stopLyricSettingsSpringRef.current = startNativeSpring({
        from,
        to: target,
        initialVelocity,
        stiffness: 420,
        dampingRatio: 1.0,
        onFrame: (val) => {
          applyLyricSettingsVisuals(val, referenceTarget);
        },
        onComplete: () => {
          stopLyricSettingsSpringRef.current = null;
          applyLyricSettingsVisuals(target, referenceTarget);
        },
      });
    },
    [stopLyricSettingsSpring, getLyricSettingsTargetHeight, applyLyricSettingsVisuals],
  );

  const handleLyricSettingsDragProgress = useCallback(
    (deltaY: number) => {
      stopLyricSettingsSpring();
      const target = getLyricSettingsTargetHeight();
      const nextH = Math.max(0, target - Math.max(0, deltaY));
      lyricSettingsWrapperRef.current?.setHidden(nextH <= 0);
      applyLyricSettingsVisuals(nextH, target);
    },
    [stopLyricSettingsSpring, getLyricSettingsTargetHeight, applyLyricSettingsVisuals],
  );

  const handleLyricSettingsDragEnd = useCallback(
    (deltaY: number, velocityY: number, cancelled: boolean) => {
      const target = getLyricSettingsTargetHeight();
      const shouldClose =
        !cancelled && (deltaY > Math.min(84, target * 0.3) || (velocityY > 480 && deltaY > 12));
      if (shouldClose) {
        triggerHaptic("selection");
        animateLyricSettings(false, -velocityY);
      } else {
        animateLyricSettings(true, -velocityY);
      }
    },
    [getLyricSettingsTargetHeight, animateLyricSettings],
  );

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
      if (!isOpen) {
        hidePeekCovers();
        resetExpandedCardTransform();
        resetSubSurfaceTransform();
      }
      opaqueCallbackRef.current?.(isOpen);
    },
    [props.miniHidden, hidePeekCovers, resetExpandedCardTransform, resetSubSurfaceTransform],
  );

  const animateToExpanded = useCallback(
    (open: boolean, releaseVelocityY = 0) => {
      stopExpansionAnimator();
      stopCoverSpring();
      stopMiniTrackSpring();
      stopBackCardSpring();
      stopSubSurfaceSpring();
      updateMiniTrackOffset(0);
      hidePeekCovers();
      targetOpenRef.current = open;

      if (open) {
        resetExpandedCardTransform();
        resetSubSurfaceTransform();
      } else {
        clearTapSeekFeedback();
        opaqueCallbackRef.current?.(false);
        const scrim = backScrimRef.current;
        if (scrim) {
          scrim.opacity = 0;
          scrim.setHidden(true);
        }
        const card = expandedCardRef.current;
        if (card) {
          const currentScale = card.scale.x;
          if (Math.abs(1 - currentScale) > 0.002 && areAnimatorsEnabled()) {
            const startTx = card.translation.x;
            const startTy = card.translation.y;
            const startR = card.cornerRadius;
            stopBackCardSpringRef.current = startNativeSpring({
              from: 0,
              to: 1,
              stiffness: 420,
              dampingRatio: 1.0,
              onFrame: (t) => {
                const k = 1 - clampUnit(t);
                const s = 1 - (1 - currentScale) * k;
                card.setScale(s, s, 1);
                card.setTranslation(startTx * k, startTy * k, 0);
                card.cornerRadius = Math.round(startR * k);
              },
              onComplete: () => {
                stopBackCardSpringRef.current = null;
                resetExpandedCardTransform();
              },
            });
          } else {
            resetExpandedCardTransform();
          }
        }
      }

      expandedBgRef.current?.setHidden(false);
      expandedChromeRef.current?.setHidden(false);
      if (!props.miniHidden || !open) {
        miniPillRef.current?.setHidden(false);
      }

      if (!open) {
        closeLyricSettingsImmediate();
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
          if (
            draggingAxisRef.current === null &&
            targetOpenRef.current === open &&
            !backGestureActiveRef.current
          ) {
            progressRef.current = to;
            applyProgress(to);
            syncRestingVisibility(open);
          }
        },
      });
    },
    [
      stopExpansionAnimator,
      stopCoverSpring,
      stopMiniTrackSpring,
      stopBackCardSpring,
      stopSubSurfaceSpring,
      updateMiniTrackOffset,
      hidePeekCovers,
      resetExpandedCardTransform,
      resetSubSurfaceTransform,
      clearTapSeekFeedback,
      props.miniHidden,
      closeLyricSettingsImmediate,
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

  const handleSeekBackward10 = useCallback(() => {
    triggerTapSideSeek(-TAP_SEEK_STEP_SEC);
  }, [triggerTapSideSeek]);

  const handleSeekForward10 = useCallback(() => {
    triggerTapSideSeek(TAP_SEEK_STEP_SEC);
  }, [triggerTapSideSeek]);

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

  // Deferred smooth artwork morph between normal <-> immersive when not mid-swipe.
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- defers normal/immersive layout morph until horizontal track swipe finishes
  useEffect(() => {
    if (!track) return;
    if (horizontalSwipeInFlightRef.current) return;
    if (tab !== "cover" || geom.isUltraShort) {
      if (displayedArtworkStyleRef.current !== "normal" && geom.isUltraShort) {
        syncArtworkStyleNow("normal", false);
      }
      return;
    }
    const decision = resolveDeferredArtworkStyle(
      displayedArtworkStyleRef.current,
      targetArtworkStyle,
      false,
    );
    if (decision.shouldMorph) {
      syncArtworkStyleNow(decision.nextDisplayedStyle, expanded);
    }
  }, [track?.id, targetArtworkStyle, expanded, tab, geom.isUltraShort, syncArtworkStyleNow]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- snaps native hero transforms and resting visibility on geometry, artwork mode, tab, or track presence changes
  useLayoutEffect(() => {
    if (!track) {
      stopExpansionAnimator();
      stopCoverSpring();
      stopArtworkMorph();
      stopLyricSettingsSpring();
      stopBackCardSpring();
      stopSubSurfaceSpring();
      stopMiniTrackSpring();
      updateMiniTrackOffset(0);
      clearTapSeekFeedback();
      backGestureActiveRef.current = false;
      targetOpenRef.current = false;
      progressRef.current = 0;
      resetExpandedCardTransform();
      resetSubSurfaceTransform();
      if (lyricSettingsOpenRef.current || lyricSettingsHeightRef.current > 0) {
        closeLyricSettingsImmediate();
      }
      if (expandedRef.current) setExpanded(false);
      if (tabRef.current !== "cover") setTab("cover");
      return;
    }

    if (tab === "cover" && !geom.isUltraShort && stopArtworkMorphRef.current === null) {
      applyArtworkMorph(displayedArtworkStyleRef.current === "immersive" ? 1 : 0);
    }
    if (tab === "lyrics" && stopLyricSettingsSpringRef.current === null) {
      lyricSettingsWrapperRef.current?.setHidden(lyricSettingsHeightRef.current <= 0);
    }

    if (
      draggingAxisRef.current !== null ||
      stopSpringRef.current !== null ||
      backGestureActiveRef.current
    ) {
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
    theme.dark,
    props.miniHidden,
    applyArtworkMorph,
    applyProgress,
    syncRestingVisibility,
    stopExpansionAnimator,
    stopCoverSpring,
    stopArtworkMorph,
    stopLyricSettingsSpring,
    stopBackCardSpring,
    stopSubSurfaceSpring,
    stopMiniTrackSpring,
    updateMiniTrackOffset,
    clearTapSeekFeedback,
    resetExpandedCardTransform,
    resetSubSurfaceTransform,
    closeLyricSettingsImmediate,
  ]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clears tap-seek overlay when track changes or user leaves cover tab
  useEffect(() => {
    clearTapSeekFeedback();
  }, [track?.id, tab, clearTapSeekFeedback]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps adjacent peek covers hidden until horizontal cover swipe starts
  useLayoutEffect(() => {
    if (draggingAxisRef.current !== "horizontal" && !horizontalSwipeInFlightRef.current) {
      hidePeekCovers();
    }
  }, [adjacent.prevTrack?.id, adjacent.nextTrack?.id, expanded, tab, hidePeekCovers]);

  const backHandlerRef = useRef<(event: BackGestureEvent) => void>(() => {});
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keeps predictive back handler synced with latest player refs without re-registering native callback
  useLayoutEffect(() => {
    backHandlerRef.current = (event: BackGestureEvent) => {
      const g = geomRef.current;

      // Case 1: Inline Lyric Settings is open on Lyrics
      if (tabRef.current === "lyrics" && lyricSettingsOpenRef.current) {
        if (event.phase === "start") {
          backGestureActiveRef.current = true;
          stopLyricSettingsSpring();
          backLyricStartHeightRef.current = Math.max(
            lyricSettingsHeightRef.current,
            getLyricSettingsTargetHeight(),
          );
          lyricSettingsWrapperRef.current?.setHidden(false);
          return;
        }
        if (event.phase === "progress") {
          backGestureActiveRef.current = true;
          stopLyricSettingsSpring();
          const startH =
            backLyricStartHeightRef.current > 0
              ? backLyricStartHeightRef.current
              : getLyricSettingsTargetHeight();
          backLyricStartHeightRef.current = startH;
          const nextH = startH * (1 - clampUnit(event.progress));
          applyLyricSettingsVisuals(nextH, startH);
          return;
        }
        backGestureActiveRef.current = false;
        backLyricStartHeightRef.current = 0;
        if (event.phase === "commit") {
          triggerHaptic("selection");
          animateLyricSettings(false);
        } else if (event.phase === "cancel") {
          animateLyricSettings(true);
        }
        return;
      }

      // Case 2 & 3: Queue or Lyrics sub-view (when Lyric Settings is closed)
      if (tabRef.current !== "cover") {
        if (event.phase === "start" || event.phase === "progress") {
          backGestureActiveRef.current = true;
          backLastEventRef.current = event;
          stopSubSurfaceSpring();
          const sub = subSurfaceRef.current;
          if (sub) {
            const tf = computePredictiveBackTransform(
              event.progress,
              event.swipeEdge,
              event.touchOffsetY,
              g.winW,
              g.winH,
            );
            sub.setScale(tf.scale, tf.scale, 1);
            sub.setTranslation(tf.translateX, tf.translateY, 0);
            sub.cornerRadius = tf.cornerRadius;
            sub.opacity = 1 - 0.14 * tf.progress;
            sub.setBackgroundColor(
              processColor(colorWithAlpha(themeScreenRef.current, 0.92 * tf.progress)),
            );
          }
          return;
        }
        backGestureActiveRef.current = false;
        if (event.phase === "commit") {
          stopSubSurfaceSpring();
          backLastEventRef.current = null;
          resetSubSurfaceTransform();
          const chrome = expandedChromeRef.current;
          if (chrome) {
            chrome.opacity = 1;
            chrome.setTranslation(0, 0, 0);
            chrome.setHidden(false);
          }
          if (tabBodyRef.current) {
            tabBodyRef.current.opacity = 1;
          }
          triggerHaptic("selection");
          closeLyricSettingsImmediate();
          setTab("cover");
        } else if (event.phase === "cancel") {
          const last = backLastEventRef.current ?? event;
          backLastEventRef.current = null;
          const sub = subSurfaceRef.current;
          if (!sub || !areAnimatorsEnabled()) {
            resetSubSurfaceTransform();
            return;
          }
          const startTf = computePredictiveBackTransform(
            last.progress,
            last.swipeEdge,
            last.touchOffsetY,
            g.winW,
            g.winH,
          );
          stopSubSurfaceSpringRef.current = startNativeSpring({
            from: startTf.progress,
            to: 0,
            stiffness: 420,
            dampingRatio: 1.0,
            onFrame: (p) => {
              const tf = computePredictiveBackTransform(
                p,
                last.swipeEdge,
                last.touchOffsetY,
                g.winW,
                g.winH,
              );
              sub.setScale(tf.scale, tf.scale, 1);
              sub.setTranslation(tf.translateX, tf.translateY, 0);
              sub.cornerRadius = tf.cornerRadius;
              sub.opacity = 1 - 0.14 * tf.progress;
              sub.setBackgroundColor(
                processColor(colorWithAlpha(themeScreenRef.current, 0.92 * tf.progress)),
              );
            },
            onComplete: () => {
              stopSubSurfaceSpringRef.current = null;
              resetSubSurfaceTransform();
            },
          });
        }
        return;
      }

      // Case 4: Cover tab
      if (event.phase === "start" || event.phase === "progress") {
        backGestureActiveRef.current = true;
        backLastEventRef.current = event;
        stopExpansionAnimator();
        stopBackCardSpring();
        opaqueCallbackRef.current?.(false);
        const tf = computePredictiveBackTransform(
          event.progress,
          event.swipeEdge,
          event.touchOffsetY,
          g.winW,
          g.winH,
        );
        const scrim = backScrimRef.current;
        if (scrim) {
          scrim.setHidden(false);
          scrim.opacity = tf.scrimAlpha;
        }
        const card = expandedCardRef.current;
        if (card) {
          card.setScale(tf.scale, tf.scale, 1);
          card.setTranslation(tf.translateX, tf.translateY, 0);
          card.cornerRadius = tf.cornerRadius;
        }
        return;
      }

      backGestureActiveRef.current = false;
      if (event.phase === "commit") {
        backLastEventRef.current = null;
        animateToExpanded(false);
      } else if (event.phase === "cancel") {
        const last = backLastEventRef.current ?? event;
        backLastEventRef.current = null;
        const card = expandedCardRef.current;
        const scrim = backScrimRef.current;
        if (!card || !areAnimatorsEnabled()) {
          resetExpandedCardTransform();
          syncRestingVisibility(true);
          return;
        }
        const startTf = computePredictiveBackTransform(
          last.progress,
          last.swipeEdge,
          last.touchOffsetY,
          g.winW,
          g.winH,
        );
        stopBackCardSpringRef.current = startNativeSpring({
          from: startTf.progress,
          to: 0,
          stiffness: 420,
          dampingRatio: 1.0,
          onFrame: (p) => {
            const tf = computePredictiveBackTransform(
              p,
              last.swipeEdge,
              last.touchOffsetY,
              g.winW,
              g.winH,
            );
            card.setScale(tf.scale, tf.scale, 1);
            card.setTranslation(tf.translateX, tf.translateY, 0);
            card.cornerRadius = tf.cornerRadius;
            if (scrim) {
              scrim.opacity = tf.scrimAlpha;
            }
          },
          onComplete: () => {
            stopBackCardSpringRef.current = null;
            resetExpandedCardTransform();
            syncRestingVisibility(true);
          },
        });
      }
    };
  });

  // Only depends on primitive booleans (`hasTrack`, `expanded`) so track changes or clock ticks never unregister predictive back mid-hold.
  const hasTrack = track !== null;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- integrates Android predictive back and system back presses with expanded player collapse
  useEffect(() => {
    if (!hasTrack || !expanded) {
      backGestureActiveRef.current = false;
      setBackGestureHandler(false);
      return;
    }
    setBackGestureHandler(true, (event) => {
      backHandlerRef.current(event);
    });
    return () => {
      backGestureActiveRef.current = false;
      setBackGestureHandler(false);
    };
  }, [hasTrack, expanded]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clears pending native timers and animators on unmount
  useEffect(() => {
    return () => {
      stopExpansionAnimator();
      stopCoverSpring();
      stopArtworkMorph();
      stopLyricSettingsSpring();
      stopBackCardSpring();
      stopSubSurfaceSpring();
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
  }, [
    stopExpansionAnimator,
    stopCoverSpring,
    stopArtworkMorph,
    stopLyricSettingsSpring,
    stopBackCardSpring,
    stopSubSurfaceSpring,
    stopMiniTrackSpring,
  ]);

  useEntranceSpring(tabBodyRef, {
    triggerKey: tab,
    fromY: 0,
    fromScale: 1,
    duration: 0.2,
    dampingRatio: 1.0,
  });

  // Mini player gestures: vertical swipe up morphs 1:1 into Now Playing; horizontal swipe switches track.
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
        stopCoverSpring();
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
                dampingRatio: 1.0,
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
    stopCoverSpring,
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

  // Expanded artwork horizontal gesture: real 3-slot carousel in BOTH normal and immersive modes.
  const coverPanRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    const velocityTracker = createGestureVelocityTracker();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      if (!expandedRef.current || tabRef.current !== "cover") return false;
      if (draggingAxisRef.current !== null || backGestureActiveRef.current) return false;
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
        stopCoverSpring();
        stopArtworkMorph();
        draggingAxisRef.current = "horizontal";
        horizontalSwipeInFlightRef.current = true;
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
        if (isImmersiveRef.current) {
          const swipe = resolveCoverHorizontalOffset(t.x, g.winW, allowNext, allowPrev, 0);
          immersiveCarouselRef.current?.setTranslation(swipe.offset, 0, 0);
          hidePeekCovers();
        } else {
          const swipe = resolveCoverHorizontalOffset(t.x, g.coverSize, allowNext, allowPrev);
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

        const useImmersiveCarousel = isImmersiveRef.current;
        const spanSize = useImmersiveCarousel ? g.winW : g.coverSize;
        const gap = useImmersiveCarousel ? 0 : PEEK_GAP;
        const { canNext: allowNext, canPrevious: allowPrev } = queueNavRef.current;
        const swipe = resolveCoverHorizontalOffset(t.x, spanSize, allowNext, allowPrev, gap);
        const result = cancelled
          ? { action: "none" as const, settleStart: 0 }
          : resolveCoverHorizontalCommit(t.x, v.vx, spanSize, allowNext, allowPrev, gap);
        const carousel = useImmersiveCarousel
          ? immersiveCarouselRef.current
          : coverArtStageRef.current;

        const finishSwipe = () => {
          stopCoverSpringRef.current = null;
          horizontalSwipeInFlightRef.current = false;
          carousel?.setTranslation(0, 0, 0);
          if (!useImmersiveCarousel) {
            hidePeekCovers();
          }
          const decision = resolveDeferredArtworkStyle(
            displayedArtworkStyleRef.current,
            targetArtworkStyleRef.current,
            false,
          );
          if (decision.shouldMorph) {
            syncArtworkStyleNow(decision.nextDisplayedStyle, expandedRef.current);
          }
        };

        if (result.action !== "none") {
          if (!useImmersiveCarousel) {
            hidePeekCovers();
          }
          switchTrackDirection(result.action);
          if (!carousel || !areAnimatorsEnabled()) {
            finishSwipe();
            return;
          }
          carousel.setTranslation(result.settleStart, 0, 0);
          stopCoverSpringRef.current = startNativeSpring({
            from: result.settleStart,
            to: 0,
            stiffness: 420,
            dampingRatio: 1.0,
            onFrame: (val) => {
              carousel.setTranslation(val, 0, 0);
            },
            onComplete: finishSwipe,
          });
        } else {
          if (!carousel || !areAnimatorsEnabled() || Math.abs(swipe.offset) < 0.5) {
            finishSwipe();
            return;
          }
          const startOffset = swipe.offset;
          stopCoverSpringRef.current = startNativeSpring({
            from: startOffset,
            to: 0,
            stiffness: 420,
            dampingRatio: 1.0,
            onFrame: (val) => {
              carousel.setTranslation(val, 0, 0);
              if (!useImmersiveCarousel && Math.abs(startOffset) > 0.5) {
                const frac = clampUnit(Math.abs(val) / Math.abs(startOffset));
                if (prevPeekRef.current && startOffset > 0) {
                  prevPeekRef.current.opacity = 0.55 * frac;
                  const s = 0.9 + 0.1 * frac * swipe.reveal;
                  prevPeekRef.current.setScale(s, s, 1);
                }
                if (nextPeekRef.current && startOffset < 0) {
                  nextPeekRef.current.opacity = 0.55 * frac;
                  const s = 0.9 + 0.1 * frac * swipe.reveal;
                  nextPeekRef.current.setScale(s, s, 1);
                }
              }
            },
            onComplete: finishSwipe,
          });
        }
      }
    };
    return [pan];
  }, [
    stopExpansionAnimator,
    stopCoverSpring,
    stopArtworkMorph,
    hidePeekCovers,
    switchTrackDirection,
    syncArtworkStyleNow,
  ]);

  // Vertical minimize / swipe-up-to-queue anywhere on the expanded Cover chrome (skipped while scrubbing the seekbar).
  const expandedVerticalPanRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    const velocityTracker = createGestureVelocityTracker();
    pan.gestureRecognizerShouldBegin = (recognizer, view) => {
      if (!expandedRef.current || tabRef.current !== "cover") return false;
      if (
        scrubActiveRef.current ||
        draggingAxisRef.current !== null ||
        backGestureActiveRef.current
      )
        return false;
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
        stopCoverSpring();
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
          expandedChromeRef.current?.setTranslation(0, 0, 0);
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
  }, [stopExpansionAnimator, stopCoverSpring, hidePeekCovers, applyProgress, animateToExpanded]);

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
          closeLyricSettingsImmediate();
          setTab("cover");
        }
      }
    };
    return [pan];
  }, [closeLyricSettingsImmediate]);

  const playerNavItems = useMemo(
    (): ReadonlyArray<PlayerNavBarItem> => [
      {
        id: "queue",
        label: "Up next",
        icon: "playlist_play",
        accessibilityLabel: "Up next",
      },
      {
        id: "lyrics",
        label: "Lyrics",
        icon: "lyrics",
        activeBadgeIcon: "tune",
        accessibilityLabel:
          tab === "lyrics"
            ? lyricSettingsOpen
              ? "Close lyrics settings"
              : "Lyrics settings"
            : "Lyrics",
      },
    ],
    [tab, lyricSettingsOpen],
  );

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
        gestureRecognizers={expanded && tab === "cover" ? coverPanRecognizers : undefined}
        layout={{
          width: isImmersive ? geom.winW : geom.coverSize,
          height: geom.coverSize,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          ref={coverArtStageRef}
          layout={{
            width: geom.coverSize,
            height: geom.coverSize,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {adjacent.prevTrack ? (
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

          <View
            ref={normalArtCardRef}
            layout={{
              width: geom.coverSize,
              height: geom.coverSize,
            }}
          >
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
          </View>

          {adjacent.nextTrack ? (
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
        </View>

        <SilentTapZone
          enabled={expanded && tab === "cover" && tapArtworkSideToSeek}
          sideFraction={0.35}
          onLeftTap={handleSeekBackward10}
          onRightTap={handleSeekForward10}
          layout={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        />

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
            closeLyricSettingsImmediate();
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
          closeLyricSettingsImmediate();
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

  const coverTopBar = (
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
          navigateAfterCollapse(() => props.onNavigateAlbum(track.album, track.artist, track.id));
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
      <View layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}>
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
  );

  const subHeader = (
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
            closeLyricSettingsImmediate();
            setTab("cover");
          }}
        />
        <Pressable
          onPress={() => {
            triggerHaptic("selection");
            closeLyricSettingsImmediate();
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
  );

  return (
    <View
      ref={overlayRootRef}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
    >
      {/* Dimmed backdrop revealed during Cover predictive back over the Library */}
      <View
        ref={backScrimRef}
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        style={{ background: "#000000", opacity: 0 }}
      />

      {/* Predictive back card wrapper around expanded backdrop and chrome */}
      <View
        ref={expandedCardRef}
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          overflow: "hidden",
        }}
      >
        {/* Layer 1: Full-bleed edge-to-edge Now Playing backdrop + immersive 3-slot carousel or blurred haze */}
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
          {tab === "cover" && !geom.isUltraShort ? (
            <>
              {blurredCover ? (
                <View
                  ref={coverBlurredBgRef}
                  isUserInteractionEnabled={false}
                  layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                >
                  <Image
                    image={blurredCover}
                    resizeMode="cover"
                    isUserInteractionEnabled={false}
                    layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                    style={{ opacity: 1 }}
                  />
                </View>
              ) : null}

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
                <View
                  ref={immersiveCarouselRef}
                  isUserInteractionEnabled={false}
                  layout={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                  }}
                >
                  {adjacent.prevTrack ? (
                    <View
                      layout={{
                        position: "absolute",
                        top: 0,
                        left: -geom.winW,
                        width: geom.winW,
                        height: immersiveHeight,
                      }}
                    >
                      <RemoteImage
                        url={prevCoverUrl}
                        authHeader={authHeader}
                        album={adjacent.prevTrack.album}
                        artist={adjacent.prevTrack.artist}
                        title={adjacent.prevTrack.title}
                        size={geom.winW}
                        cornerRadius={0}
                        layout={{ width: "100%", height: "100%" }}
                      />
                    </View>
                  ) : null}

                  <View
                    layout={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: geom.winW,
                      height: immersiveHeight,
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
                  </View>

                  {adjacent.nextTrack ? (
                    <View
                      layout={{
                        position: "absolute",
                        top: 0,
                        left: geom.winW,
                        width: geom.winW,
                        height: immersiveHeight,
                      }}
                    >
                      <RemoteImage
                        url={nextCoverUrl}
                        authHeader={authHeader}
                        album={adjacent.nextTrack.album}
                        artist={adjacent.nextTrack.artist}
                        title={adjacent.nextTrack.title}
                        size={geom.winW}
                        cornerRadius={0}
                        layout={{ width: "100%", height: "100%" }}
                      />
                    </View>
                  ) : null}
                </View>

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
                        ? [
                            "rgba(0,0,0,0.78)",
                            "rgba(0,0,0,0.52)",
                            "rgba(0,0,0,0.18)",
                            "rgba(0,0,0,0)",
                          ]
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
            </>
          ) : blurredCover ? (
            <>
              <Image
                image={blurredCover}
                resizeMode="cover"
                isUserInteractionEnabled={false}
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                style={{ opacity: theme.dark ? 0.26 : 0.16 }}
              />
              {tab !== "cover" ? (
                <View
                  isUserInteractionEnabled={false}
                  layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                  style={{
                    background: colorWithAlpha(theme.screen, theme.dark ? 0.16 : 0.22),
                  }}
                />
              ) : null}
            </>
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
            <>
              {coverTopBar}
              <View ref={tabBodyRef} layout={{ flex: 1 }}>
                {geom.isUltraShort ? (
                  <GraceListHost showScrollBar={false} disableOverscroll layout={{ flex: 1 }}>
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
                  </GraceListHost>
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
                )}
              </View>
            </>
          ) : (
            <View ref={subSurfaceRef} layout={{ flex: 1, overflow: "hidden" }}>
              {subHeader}
              <View ref={tabBodyRef} layout={{ flex: 1, minHeight: 0 }}>
                {tab === "queue" ? (
                  <PlayerQueueList
                    upcoming={upcoming}
                    queueIndex={state.queueIndex}
                    queueLength={state.queue.length}
                    authHeader={authHeader}
                    bottomPadding={16}
                  />
                ) : (
                  <View layout={{ flex: 1 }}>
                    <View layout={{ flex: 1, minHeight: 0 }}>
                      <PlayerLyricsView
                        track={track}
                        bottomPadding={16}
                        compact={lyricSettingsOpen}
                      />
                    </View>
                    <View
                      ref={lyricSettingsWrapperRef}
                      isUserInteractionEnabled={lyricSettingsOpen}
                      layout={{
                        height: lyricSettingsHeight,
                        overflow: "hidden",
                      }}
                    >
                      <View ref={lyricSettingsCardRef} layout={{ flex: 1 }}>
                        <LyricSettingsPanel
                          onClose={() => {
                            animateLyricSettings(false);
                          }}
                          onDragDismissProgress={handleLyricSettingsDragProgress}
                          onDragDismissEnd={handleLyricSettingsDragEnd}
                          gestureHostRef={overlayRootRef}
                          bottomInset={8}
                        />
                      </View>
                    </View>
                  </View>
                )}
              </View>
              <View
                layout={{
                  paddingHorizontal: 20,
                  paddingTop: 6,
                  paddingBottom: Math.max(insets.bottom + 4, 12),
                }}
              >
                <PlayerNavBar
                  items={playerNavItems}
                  selectedIndex={tab === "queue" ? 0 : tab === "lyrics" ? 1 : -1}
                  onSelect={(index) => {
                    triggerHaptic("selection");
                    closeLyricSettingsImmediate();
                    if (index === 0) {
                      setTab("queue");
                    } else if (index === 1) {
                      setTab("lyrics");
                      void store.loadLyricsForTrack(track);
                    }
                  }}
                  onReselect={(index) => {
                    if (index === 0) {
                      closeLyricSettingsImmediate();
                      setTab("cover");
                    } else if (index === 1) {
                      animateLyricSettings(!lyricSettingsOpenRef.current);
                    }
                  }}
                />
              </View>
            </View>
          )}
        </View>
      </View>

      {/* Layer 3: Floating glass Mini Player pill */}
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
