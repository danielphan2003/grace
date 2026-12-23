// @effect-diagnostics globalTimers:off globalDate:off -- coordinates post-spring visibility settling, gesture velocity sampling, and tap deduplication.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isOnDemandTrackId, LOCAL_ENVIRONMENT_ID } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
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
  useGraceClock,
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
import {
  computePlayerNavBarWidth,
  PLAYER_NAV_BAR_HEIGHT,
  PlayerNavBar,
  type PlayerNavBarItem,
} from "../../ui/PlayerNavBar.tsx";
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
  computeCarouselSlotTransforms,
  computeCoverSize,
  computeCrossStyleSlideFrame,
  computeHeroArtworkFrame,
  computeImmersiveFadeStops,
  computeLyricSettingsTargetHeight,
  computeMiniExpandProgress,
  computePredictiveBackTransform,
  computeSheetMorphFrame,
  computeSubSurfaceTransitionFrame,
  createGestureVelocityTracker,
  describeRepeatMode,
  type EffectiveArtworkStyle,
  formatClock,
  formatCodecBadge,
  type HeroArtworkRect,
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
const MINI_PEEK_GAP = 10;
const PEEK_GAP = 20;
const TAP_SEEK_STEP_SEC = 10;
const TAP_SEEK_DISMISS_MS = 1200;

function MiniProgressOverlayActive(props: {
  readonly trackId: string;
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly playbackSpeed: number;
}) {
  const theme = useTheme();
  const clock = useGraceClock("mini");
  return (
    <M3MiniProgress
      trackId={props.trackId}
      positionMs={clock.positionMs}
      durationMs={props.durationMs}
      isPlaying={props.isPlaying}
      playbackSpeed={props.playbackSpeed}
      active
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

function MiniProgressOverlay(props: {
  readonly trackId: string;
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly playbackSpeed: number;
  readonly active: boolean;
}) {
  if (props.durationMs <= 0 || !props.active) return null;
  return (
    <MiniProgressOverlayActive
      trackId={props.trackId}
      durationMs={props.durationMs}
      isPlaying={props.isPlaying}
      playbackSpeed={props.playbackSpeed}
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

interface FrozenCarouselSnapshot {
  readonly prev: Track | null;
  readonly current: Track;
  readonly next: Track | null;
  readonly targetTrackId: string;
  readonly targetTrack: Track;
  readonly crossStyleMorph: boolean;
  readonly settled: boolean;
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
  const [renderedSubTab, setRenderedSubTab] = useState<"queue" | "lyrics" | null>(null);
  const [lyricSettingsOpen, setLyricSettingsOpen] = useState(false);
  const [lyricSettingsHeight, setLyricSettingsHeight] = useState(0);
  const [tapSeekFeedback, setTapSeekFeedback] = useState<{
    readonly deltaSec: number;
    readonly targetMs: number;
  } | null>(null);
  const [frozenCarousel, setFrozenCarousel] = useState<FrozenCarouselSnapshot | null>(null);

  const track = state.currentTrack;
  const coverUrl = track ? store.getCoverUrlForTrack(track, 1024) : null;
  const trackAuthHeader = track ? store.getAuthHeaderForTrack(track) : null;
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

  const normalizedArtworkStyle: "normal" | "immersive" | "auto" =
    artworkStyle === "normal" || artworkStyle === "immersive" ? artworkStyle : "auto";
  const targetArtworkStyle = resolveEffectiveArtworkStyle(normalizedArtworkStyle, {
    album: track?.album ?? "",
    artist: track?.artist ?? "",
    title: track?.title ?? "",
    hasArtwork: Boolean(coverUrl),
  });
  const [displayedArtworkStyle, setDisplayedArtworkStyle] = useState<EffectiveArtworkStyle>(
    () => targetArtworkStyle,
  );
  const isImmersive =
    displayedArtworkStyle === "immersive" && tab === "cover" && !geom.isUltraShort;

  const overlayRootRef = useRef<NativeViewHandle | null>(null);
  const predictiveScrimRef = useRef<NativeViewHandle | null>(null);
  const playerCardRef = useRef<NativeViewHandle | null>(null);
  const expandedBgRef = useRef<NativeViewHandle | null>(null);
  const coverBlurredBgRef = useRef<NativeViewHandle | null>(null);
  const immersiveGroupRef = useRef<NativeViewHandle | null>(null);
  const immersiveArtRef = useRef<NativeViewHandle | null>(null);
  const artworkMorphHeroRef = useRef<NativeViewHandle | null>(null);
  const artworkMorphImageRef = useRef<NativeViewHandle | null>(null);
  const immersiveBlendVeilRef = useRef<NativeViewHandle | null>(null);
  const immersiveCarouselRef = useRef<NativeViewHandle | null>(null);
  const immersivePrevSlotRef = useRef<NativeViewHandle | null>(null);
  const immersiveCurrentSlotRef = useRef<NativeViewHandle | null>(null);
  const immersiveNextSlotRef = useRef<NativeViewHandle | null>(null);
  const expandedChromeRef = useRef<NativeViewHandle | null>(null);
  const coverLayerRef = useRef<NativeViewHandle | null>(null);
  const subBackScrimRef = useRef<NativeViewHandle | null>(null);
  const subSurfaceRef = useRef<NativeViewHandle | null>(null);
  const subBackCardBgRef = useRef<NativeViewHandle | null>(null);
  const subHeaderThumbRef = useRef<NativeViewHandle | null>(null);
  const miniPillRef = useRef<NativeViewHandle | null>(null);
  const miniThumbRef = useRef<NativeViewHandle | null>(null);
  const heroArtRef = useRef<NativeViewHandle | null>(null);
  const heroArtImageRef = useRef<NativeViewHandle | null>(null);
  const miniSideViewportRef = useRef<NativeViewHandle | null>(null);
  const miniSideTrackRef = useRef<NativeViewHandle | null>(null);
  const normalArtViewportRef = useRef<NativeViewHandle | null>(null);
  const coverArtStageRef = useRef<NativeViewHandle | null>(null);
  const normalPrevSlotRef = useRef<NativeViewHandle | null>(null);
  const normalCurrentSlotRef = useRef<NativeViewHandle | null>(null);
  const normalNextSlotRef = useRef<NativeViewHandle | null>(null);
  const tabBodyRef = useRef<NativeViewHandle | null>(null);
  const lyricSettingsWrapperRef = useRef<NativeViewHandle | null>(null);
  const lyricSettingsCardRef = useRef<NativeViewHandle | null>(null);

  const progressRef = useRef(0);
  const subSurfaceProgressRef = useRef(0);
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
  const frozenCarouselRef = useRef<FrozenCarouselSnapshot | null>(null);
  const pendingCarouselResetRef = useRef(false);
  const carouselSafetyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentTrackIdRef = useRef<string | null>(track?.id ?? null);
  const carouselTracksRef = useRef<{
    readonly prev: Track | null;
    readonly current: Track | null;
    readonly next: Track | null;
  }>({
    prev: adjacent.prevTrack,
    current: track,
    next: adjacent.nextTrack,
  });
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
  const stopSubSurfaceSpringRef = useRef<(() => void) | null>(null);
  const stopPlayerBackSpringRef = useRef<(() => void) | null>(null);

  const displayedArtworkStyleRef = useRef<EffectiveArtworkStyle>(displayedArtworkStyle);
  const normalizedArtworkStyleRef = useRef<"normal" | "immersive" | "auto">(normalizedArtworkStyle);
  const targetArtworkStyleRef = useRef<EffectiveArtworkStyle>(targetArtworkStyle);
  const immersiveBlendRef = useRef<number>(displayedArtworkStyle === "immersive" ? 1 : 0);

  const opaqueCallbackRef = useRef(props.onOpaqueCoverChange);
  const geomRef = useRef(geom);
  const isImmersiveRef = useRef(isImmersive);
  const tapSeekEnabledRef = useRef(tapArtworkSideToSeek);
  const durationMsRef = useRef(durationMs);
  const themeDarkRef = useRef(theme.dark);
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
    normalizedArtworkStyleRef.current = normalizedArtworkStyle;
    targetArtworkStyleRef.current = targetArtworkStyle;
    tapSeekEnabledRef.current = tapArtworkSideToSeek;
    durationMsRef.current = durationMs;
    themeDarkRef.current = theme.dark;
    insetsTopRef.current = insets.top;
    insetsBottomRef.current = insets.bottom;
    currentTrackIdRef.current = track?.id ?? null;
    carouselTracksRef.current = {
      prev: adjacent.prevTrack,
      current: track,
      next: adjacent.nextTrack,
    };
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

  const applyMiniHorizontalOffset = useCallback((nextOffset: number, showNeighbors = true) => {
    miniTrackOffsetRef.current = nextOffset;
    const mini = miniPillRef.current;
    if (mini) {
      mini.setTranslation(nextOffset, 0, 0);
    }
    const sideTrack = miniSideTrackRef.current;
    if (sideTrack) {
      sideTrack.setTranslation(nextOffset, 0, 0);
    }
    const sideViewport = miniSideViewportRef.current;
    if (sideViewport) {
      const visible = showNeighbors && Math.abs(nextOffset) >= 0.5;
      sideViewport.setHidden(!visible);
      sideViewport.opacity = visible ? 1 : 0;
    }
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

  const clearCarouselSafetyTimer = useCallback(() => {
    if (carouselSafetyTimerRef.current !== null) {
      clearTimeout(carouselSafetyTimerRef.current);
      carouselSafetyTimerRef.current = null;
    }
  }, []);

  const applyCarouselVisuals = useCallback((offset: number, stride: number, immersive: boolean) => {
    const safeStride = Math.max(1, stride);
    const unit = offset / safeStride;
    const slots = computeCarouselSlotTransforms(unit, immersive);
    if (immersive) {
      immersiveCarouselRef.current?.setTranslation(offset, 0, 0);
      const prev = immersivePrevSlotRef.current;
      if (prev) {
        prev.setScale(slots.prev.scale, slots.prev.scale, 1);
        prev.opacity = slots.prev.opacity;
      }
      const curr = immersiveCurrentSlotRef.current;
      if (curr) {
        curr.setScale(slots.current.scale, slots.current.scale, 1);
        curr.opacity = slots.current.opacity;
      }
      const next = immersiveNextSlotRef.current;
      if (next) {
        next.setScale(slots.next.scale, slots.next.scale, 1);
        next.opacity = slots.next.opacity;
      }
    } else {
      coverArtStageRef.current?.setTranslation(offset, 0, 0);
      const prev = normalPrevSlotRef.current;
      if (prev) {
        prev.setScale(slots.prev.scale, slots.prev.scale, 1);
        prev.setTranslation(0, slots.prev.translateY, 0);
        prev.opacity = slots.prev.opacity;
      }
      const curr = normalCurrentSlotRef.current;
      if (curr) {
        curr.setScale(slots.current.scale, slots.current.scale, 1);
        curr.setTranslation(0, slots.current.translateY, 0);
        curr.opacity = slots.current.opacity;
      }
      const next = normalNextSlotRef.current;
      if (next) {
        next.setScale(slots.next.scale, slots.next.scale, 1);
        next.setTranslation(0, slots.next.translateY, 0);
        next.opacity = slots.next.opacity;
      }
    }
  }, []);

  const resetCarouselVisuals = useCallback(() => {
    applyCarouselVisuals(0, 1, false);
    applyCarouselVisuals(0, 1, true);
  }, [applyCarouselVisuals]);

  const stopCoverSpring = useCallback(() => {
    if (stopCoverSpringRef.current !== null) {
      stopCoverSpringRef.current();
      stopCoverSpringRef.current = null;
    }
    clearCarouselSafetyTimer();
    pendingCarouselResetRef.current = false;
    horizontalSwipeInFlightRef.current = false;
    if (frozenCarouselRef.current !== null) {
      frozenCarouselRef.current = null;
      setFrozenCarousel(null);
    }
    resetCarouselVisuals();
  }, [clearCarouselSafetyTimer, resetCarouselVisuals]);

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

  const stopSubSurfaceSpring = useCallback(() => {
    if (stopSubSurfaceSpringRef.current !== null) {
      stopSubSurfaceSpringRef.current();
      stopSubSurfaceSpringRef.current = null;
    }
  }, []);

  const stopPlayerBackSpring = useCallback(() => {
    if (stopPlayerBackSpringRef.current !== null) {
      stopPlayerBackSpringRef.current();
      stopPlayerBackSpringRef.current = null;
    }
  }, []);

  const resetPlayerCardTransform = useCallback(() => {
    const card = playerCardRef.current;
    if (card) {
      card.setScale(1, 1, 1);
      card.setTranslation(0, 0, 0);
      card.cornerRadius = 0;
      card.opacity = 1;
    }
    const scrim = predictiveScrimRef.current;
    if (scrim) {
      scrim.opacity = 0;
      scrim.setHidden(true);
    }
  }, []);

  const resetSubSurfaceTransform = useCallback(() => {
    const sub = subSurfaceRef.current;
    if (sub) {
      sub.setScale(1, 1, 1);
      sub.setTranslation(0, 0, 0);
      sub.cornerRadius = 0;
      sub.opacity = 1;
    }
    const cardBg = subBackCardBgRef.current;
    if (cardBg) {
      cardBg.opacity = 0;
      cardBg.setHidden(true);
    }
    const scrim = subBackScrimRef.current;
    if (scrim) {
      scrim.opacity = 0;
      scrim.setHidden(true);
    }
  }, []);

  const getHeroRects = useCallback((): {
    readonly miniThumbRect: HeroArtworkRect;
    readonly normalCoverRect: HeroArtworkRect;
    readonly immersiveCoverRect: HeroArtworkRect;
    readonly subHeaderThumbRect: HeroArtworkRect;
    readonly useImmersiveHero: boolean;
  } => {
    const g = geomRef.current;
    const topInset = Math.max(insetsTopRef.current, 0);
    const useImmersiveHero = displayedArtworkStyleRef.current === "immersive" && !g.isUltraShort;
    const immersiveH = Math.min(Math.round(g.winH * 0.64), Math.round(g.winW * 1.7));
    const coverArtTop = topInset + 12 + (g.isUltraShort ? 4 : g.isCompact ? 2 : 6);
    const miniThumbRect: HeroArtworkRect = {
      x: MINI_INSET + MINI_THUMB_PAD_LEFT + 1,
      y: g.miniTop + MINI_THUMB_PAD_TOP + 1,
      width: MINI_THUMB_SIZE,
      height: MINI_THUMB_SIZE,
      cornerRadius: 13,
    };
    const normalCoverRect: HeroArtworkRect = {
      x: Math.round((g.winW - g.coverSize) / 2),
      y: coverArtTop,
      width: g.coverSize,
      height: g.coverSize,
      cornerRadius: 22,
    };
    const immersiveCoverRect: HeroArtworkRect = {
      x: 0,
      y: 0,
      width: g.winW,
      height: immersiveH,
      cornerRadius: 0,
    };
    const subHeaderThumbRect: HeroArtworkRect = {
      x: 60,
      y: topInset + 18,
      width: 42,
      height: 42,
      cornerRadius: 9,
    };
    return {
      miniThumbRect,
      normalCoverRect,
      immersiveCoverRect,
      subHeaderThumbRect,
      useImmersiveHero,
    };
  }, []);

  const hideHeroArtwork = useCallback(() => {
    const hero = heroArtRef.current;
    if (hero) {
      hero.opacity = 0;
      hero.setHidden(true);
      hero.setTranslation(0, 0, 0);
      hero.setScale(1, 1, 1);
    }
    heroArtImageRef.current?.setScale(1, 1, 1);
    if (miniThumbRef.current) {
      miniThumbRef.current.opacity = 1;
    }
    if (subHeaderThumbRef.current) {
      subHeaderThumbRef.current.opacity = 1;
    }
  }, []);

  const applyHeroArtworkFlight = useCallback(
    (mode: "expand" | "sub", progress: number) => {
      const hero = heroArtRef.current;
      const p = clampUnit(progress);
      const active = !backGestureActiveRef.current && p > 0.002 && p < 0.998;
      if (!hero || !active) {
        hideHeroArtwork();
        return { active: false, immersiveYield: 1 };
      }

      const { miniThumbRect, normalCoverRect, subHeaderThumbRect, useImmersiveHero } =
        getHeroRects();
      // In Immersive mode the artwork is a full-bleed dissolved backdrop inside Layer 1, not a
      // floating card. Flying an un-dissolved Layer 4 rectangle over the chrome pops and covers
      // the title/controls; instead keep the dissolved immersive sheet cohesive on expand/collapse
      // and optically cross-dissolve the composited group into blurred glass for Queue/Lyrics.
      if (useImmersiveHero) {
        hideHeroArtwork();
        const expandFade =
          mode === "expand"
            ? computeSheetMorphFrame(p, geomRef.current.miniTop).immersiveExpandAlpha
            : 1;
        return { active: false, immersiveYield: expandFade };
      }

      const frame =
        mode === "expand"
          ? computeHeroArtworkFrame(p, miniThumbRect, normalCoverRect)
          : computeHeroArtworkFrame(1 - p, subHeaderThumbRect, normalCoverRect);

      if (!frame.visible) {
        hideHeroArtwork();
        return { active: false, immersiveYield: 1 };
      }

      hero.setHidden(false);
      hero.setTranslation(frame.translateX, frame.translateY, 0);
      hero.setScale(frame.scaleX, frame.scaleY, 1);
      hero.cornerRadius = frame.cornerRadius;
      heroArtImageRef.current?.setScale(frame.imageScaleX, frame.imageScaleY, 1);
      hero.opacity = 1;

      if (mode === "expand") {
        if (miniThumbRef.current) miniThumbRef.current.opacity = 0;
        if (subHeaderThumbRef.current) subHeaderThumbRef.current.opacity = 1;
        return { active: true, immersiveYield: 0 };
      }

      // mode === "sub": Normal Cover <-> Queue/Lyrics shared-element card flight
      if (miniThumbRef.current) miniThumbRef.current.opacity = 1;
      if (subHeaderThumbRef.current) subHeaderThumbRef.current.opacity = 0;
      return { active: true, immersiveYield: 0 };
    },
    [getHeroRects, hideHeroArtwork],
  );

  const applyArtworkMorph = useCallback(
    (
      blend: number,
      heroOverride?: { readonly active: boolean; readonly immersiveYield: number },
      crossSlideOverride?: {
        readonly fromStyle: EffectiveArtworkStyle;
        readonly incomingSlideX: number;
        readonly outgoingOpacity: number;
      },
    ) => {
      const b = clampUnit(blend);
      immersiveBlendRef.current = b;
      const baseBlurOpacity = themeDarkRef.current ? 0.44 : 0.3;
      const subP = subSurfaceProgressRef.current;
      const subFrame = computeSubSurfaceTransitionFrame(subP);
      const { normalCoverRect, immersiveCoverRect } = getHeroRects();
      const frame = computeArtworkMorphFrame(
        b,
        baseBlurOpacity,
        normalCoverRect,
        immersiveCoverRect,
      );
      const heroSuppressesNormal =
        heroOverride?.active === true && displayedArtworkStyleRef.current !== "immersive";
      const isCrossSliding = crossSlideOverride !== undefined;
      const morphHeroActive =
        heroOverride?.active !== true &&
        !backGestureActiveRef.current &&
        (isCrossSliding || frame.morphHeroVisible) &&
        !geomRef.current.isUltraShort;

      const expandYield = heroOverride?.immersiveYield ?? 1;
      const groupOpacity =
        heroOverride?.active === true ? expandYield : subFrame.immersiveMaskOpacity * expandYield;
      const groupHasVisibleContent =
        isCrossSliding ||
        morphHeroActive ||
        frame.immersiveOpacity > 0.001 ||
        frame.veilOpacity > 0.001;
      const immersiveGroup = immersiveGroupRef.current;
      if (immersiveGroup) {
        const showGroup = groupOpacity > 0.001 && groupHasVisibleContent;
        immersiveGroup.setHidden(!showGroup);
        immersiveGroup.opacity = showGroup ? groupOpacity : 0;
      }

      const morphHero = artworkMorphHeroRef.current;
      const morphImage = artworkMorphImageRef.current;
      if (morphHero) {
        if (morphHeroActive) {
          morphHero.setHidden(false);
          morphHero.opacity = 1;
          morphHero.setTranslation(
            frame.boxTranslateX + (crossSlideOverride?.incomingSlideX ?? 0),
            frame.boxTranslateY,
            0,
          );
          morphHero.setScale(frame.boxScaleX, frame.boxScaleY, 1);
          morphHero.cornerRadius = frame.cornerRadius;
          morphImage?.setScale(frame.imageScaleX, frame.imageScaleY, 1);
        } else {
          morphHero.setHidden(true);
          morphHero.opacity = 0;
          morphHero.setTranslation(0, 0, 0);
          morphHero.setScale(1, 1, 1);
          morphHero.cornerRadius = 0;
          morphImage?.setScale(1, 1, 1);
        }
      }

      const normalViewport = normalArtViewportRef.current;
      if (normalViewport) {
        const normalOpacity = isCrossSliding
          ? crossSlideOverride.fromStyle === "normal"
            ? crossSlideOverride.outgoingOpacity
            : 0
          : heroSuppressesNormal || morphHeroActive
            ? 0
            : frame.normalOpacity;
        normalViewport.setHidden(normalOpacity <= 0.001);
        normalViewport.opacity = normalOpacity;
        normalViewport.setScale(1, 1, 1);
      }

      const effectiveImmersiveOpacity = isCrossSliding
        ? crossSlideOverride.fromStyle === "immersive"
          ? crossSlideOverride.outgoingOpacity
          : 0
        : morphHeroActive
          ? 0
          : frame.immersiveOpacity;
      const immersiveArt = immersiveArtRef.current;
      if (immersiveArt) {
        immersiveArt.setHidden(effectiveImmersiveOpacity <= 0.001);
        immersiveArt.opacity = effectiveImmersiveOpacity;
        immersiveArt.setScale(1, 1, 1);
      }
      const effectiveVeilOpacity = frame.veilOpacity;
      const immersiveVeil = immersiveBlendVeilRef.current;
      if (immersiveVeil) {
        immersiveVeil.setHidden(effectiveVeilOpacity <= 0.001);
        immersiveVeil.opacity = effectiveVeilOpacity;
      }
      const blurBg = coverBlurredBgRef.current;
      if (blurBg) {
        // Bring blurred artwork glass up behind the dissolving immersive group during both
        // Immersive <-> Queue/Lyrics and the bottom dock phase of Immersive <-> Mini-Player.
        const subBoostBlur = baseBlurOpacity * clampUnit(subP * 5);
        const expandBoostBlur = baseBlurOpacity * clampUnit((1 - expandYield) * 3);
        const effectiveBlurOpacity = Math.max(frame.blurOpacity, subBoostBlur, expandBoostBlur);
        blurBg.setHidden(effectiveBlurOpacity <= 0.001);
        blurBg.opacity = effectiveBlurOpacity;
      }
    },
    [getHeroRects],
  );

  const applySubSurfaceTransition = useCallback(
    (progress: number) => {
      const p = clampUnit(progress);
      subSurfaceProgressRef.current = p;
      const frame = computeSubSurfaceTransitionFrame(p);
      const sub = subSurfaceRef.current;
      if (sub) {
        sub.setTranslation(0, frame.subTranslateY, 0);
        sub.setScale(frame.subScale, frame.subScale, 1);
        sub.cornerRadius = 0;
        sub.opacity = frame.subOpacity;
      }
      const cover = coverLayerRef.current;
      if (cover) {
        cover.opacity = frame.coverOpacity;
        cover.setScale(frame.coverScale, frame.coverScale, 1);
      }
      const heroState =
        progressRef.current >= 0.998 && !backGestureActiveRef.current
          ? applyHeroArtworkFlight("sub", p)
          : { active: false, immersiveYield: 1 };
      applyArtworkMorph(immersiveBlendRef.current, heroState.active ? heroState : undefined);
    },
    [applyHeroArtworkFlight, applyArtworkMorph],
  );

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

      // Engage the single-artwork FLIP hero immediately on frame 0 before React commits the new
      // displayed style so there is zero 1-frame flash between resting artwork and spring frame 1.
      const startBlend = fromBlend <= 0.001 ? 0.002 : fromBlend >= 0.999 ? 0.998 : fromBlend;
      applyArtworkMorph(startBlend);

      stopArtworkMorphRef.current = startNativeSpring({
        from: fromBlend,
        to: targetBlend,
        stiffness: 250,
        dampingRatio: 0.94,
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

  const switchPlayerTab = useCallback(
    (nextTab: PlayerTab, animate = true) => {
      stopSubSurfaceSpring();
      if (stopArtworkMorphRef.current !== null) {
        stopArtworkMorph();
        applyArtworkMorph(displayedArtworkStyleRef.current === "immersive" ? 1 : 0);
      }
      if (nextTab !== "lyrics") {
        closeLyricSettingsImmediate();
      }
      if (nextTab === "cover") {
        const from = subSurfaceProgressRef.current;
        tabRef.current = "cover";
        setTab("cover");
        if (!animate || !areAnimatorsEnabled() || from <= 0.01) {
          applySubSurfaceTransition(0);
          setRenderedSubTab(null);
          return;
        }
        stopSubSurfaceSpringRef.current = startNativeSpring({
          from,
          to: 0,
          stiffness: 400,
          dampingRatio: 0.94,
          onFrame: (val) => {
            applySubSurfaceTransition(val);
          },
          onComplete: () => {
            stopSubSurfaceSpringRef.current = null;
            applySubSurfaceTransition(0);
            if (tabRef.current === "cover") {
              setRenderedSubTab(null);
            }
          },
        });
        return;
      }

      const from = subSurfaceProgressRef.current;
      tabRef.current = nextTab;
      setTab(nextTab);
      setRenderedSubTab(nextTab);
      if (!animate || !areAnimatorsEnabled() || from >= 0.99) {
        applySubSurfaceTransition(1);
        return;
      }
      stopSubSurfaceSpringRef.current = startNativeSpring({
        from,
        to: 1,
        stiffness: 380,
        dampingRatio: 0.88,
        onFrame: (val) => {
          applySubSurfaceTransition(val);
        },
        onComplete: () => {
          stopSubSurfaceSpringRef.current = null;
          applySubSurfaceTransition(1);
        },
      });
    },
    [
      stopSubSurfaceSpring,
      stopArtworkMorph,
      applyArtworkMorph,
      closeLyricSettingsImmediate,
      applySubSurfaceTransition,
    ],
  );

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

  const applyProgress = useCallback(
    (rawProgress: number) => {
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
      if (p > 0.001) {
        const sideViewport = miniSideViewportRef.current;
        if (sideViewport) {
          sideViewport.opacity = 0;
          sideViewport.setHidden(true);
        }
      }
      const heroState = applyHeroArtworkFlight("expand", p);
      applyArtworkMorph(
        immersiveBlendRef.current,
        heroState.active || heroState.immersiveYield < 0.999 ? heroState : undefined,
      );
    },
    [applyHeroArtworkFlight, applyArtworkMorph],
  );

  const syncRestingVisibility = useCallback(
    (isOpen: boolean) => {
      const miniShouldHide = isOpen || props.miniHidden;
      playerCardRef.current?.setHidden(!isOpen);
      expandedBgRef.current?.setHidden(!isOpen);
      expandedChromeRef.current?.setHidden(!isOpen);
      miniPillRef.current?.setHidden(miniShouldHide);
      hideHeroArtwork();
      applyArtworkMorph(immersiveBlendRef.current);
      if (isOpen || props.miniHidden || Math.abs(miniTrackOffsetRef.current) < 0.5) {
        const sideViewport = miniSideViewportRef.current;
        if (sideViewport) {
          sideViewport.opacity = 0;
          sideViewport.setHidden(true);
        }
      }
      if (!backGestureActiveRef.current) {
        resetPlayerCardTransform();
        resetSubSurfaceTransform();
      }
      opaqueCallbackRef.current?.(isOpen);
    },
    [
      props.miniHidden,
      hideHeroArtwork,
      applyArtworkMorph,
      resetPlayerCardTransform,
      resetSubSurfaceTransform,
    ],
  );

  const animateToExpanded = useCallback(
    (open: boolean, releaseVelocityY = 0) => {
      stopExpansionAnimator();
      stopPlayerBackSpring();
      stopCoverSpring();
      if (stopArtworkMorphRef.current !== null) {
        stopArtworkMorph();
        applyArtworkMorph(displayedArtworkStyleRef.current === "immersive" ? 1 : 0);
      }
      stopMiniTrackSpring();
      stopSubSurfaceSpring();
      applyMiniHorizontalOffset(0);
      resetPlayerCardTransform();
      targetOpenRef.current = open;

      if (open) {
        resetSubSurfaceTransform();
      } else {
        clearTapSeekFeedback();
        opaqueCallbackRef.current?.(false);
      }

      playerCardRef.current?.setHidden(false);
      expandedBgRef.current?.setHidden(false);
      expandedChromeRef.current?.setHidden(false);
      if (!props.miniHidden || !open) {
        miniPillRef.current?.setHidden(false);
      }

      if (!open) {
        closeLyricSettingsImmediate();
        subSurfaceProgressRef.current = 0;
        tabRef.current = "cover";
        setTab("cover");
        setRenderedSubTab(null);
        applySubSurfaceTransition(0);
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
      stopPlayerBackSpring,
      stopCoverSpring,
      stopArtworkMorph,
      applyArtworkMorph,
      stopMiniTrackSpring,
      stopSubSurfaceSpring,
      applyMiniHorizontalOffset,
      resetPlayerCardTransform,
      resetSubSurfaceTransform,
      clearTapSeekFeedback,
      props.miniHidden,
      closeLyricSettingsImmediate,
      applySubSurfaceTransition,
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

  const triggerDeferredArtworkMorphIfNeeded = useCallback(() => {
    if (horizontalSwipeInFlightRef.current || geomRef.current.isUltraShort) return;
    const decision = resolveDeferredArtworkStyle(
      displayedArtworkStyleRef.current,
      targetArtworkStyleRef.current,
      false,
    );
    if (decision.shouldMorph) {
      syncArtworkStyleNow(
        decision.nextDisplayedStyle,
        expandedRef.current && tabRef.current === "cover",
      );
    }
  }, [syncArtworkStyleNow]);

  const unfreezeCarousel = useCallback(() => {
    clearCarouselSafetyTimer();
    const hadFrozen = frozenCarouselRef.current !== null;
    frozenCarouselRef.current = null;
    horizontalSwipeInFlightRef.current = false;
    if (hadFrozen) {
      pendingCarouselResetRef.current = true;
      setFrozenCarousel(null);
    } else {
      resetCarouselVisuals();
      triggerDeferredArtworkMorphIfNeeded();
    }
  }, [clearCarouselSafetyTimer, resetCarouselVisuals, triggerDeferredArtworkMorphIfNeeded]);

  // Smooth pixel-continuous 3-slot slide shared by swipe commits and Next/Previous button taps.
  const animateCarouselSlide = useCallback(
    (direction: "next" | "previous", fromOffset: number, releaseVelocity: number) => {
      const tracks = carouselTracksRef.current;
      const current = tracks.current;
      const targetTrack = direction === "next" ? tracks.next : tracks.prev;
      const g = geomRef.current;
      const useImmersiveCarousel = isImmersiveRef.current;
      const stride = Math.max(1, useImmersiveCarousel ? g.winW : g.coverSize + PEEK_GAP);
      const carousel = useImmersiveCarousel
        ? immersiveCarouselRef.current
        : coverArtStageRef.current;

      if (!current || !targetTrack || !carousel || !areAnimatorsEnabled()) {
        stopCoverSpring();
        switchTrackDirection(direction);
        return;
      }

      const hadCrossStyleSlide = frozenCarouselRef.current?.crossStyleMorph === true;
      if (stopCoverSpringRef.current !== null) {
        stopCoverSpringRef.current();
        stopCoverSpringRef.current = null;
      }
      clearCarouselSafetyTimer();
      if (stopArtworkMorphRef.current !== null || hadCrossStyleSlide) {
        stopArtworkMorph();
        applyArtworkMorph(displayedArtworkStyleRef.current === "immersive" ? 1 : 0);
      }

      const fromStyle = displayedArtworkStyleRef.current;
      const targetStyleForSlide = g.isUltraShort
        ? "normal"
        : resolveEffectiveArtworkStyle(normalizedArtworkStyleRef.current, {
            album: targetTrack.album,
            artist: targetTrack.artist,
            title: targetTrack.title,
            hasArtwork: Boolean(store.getCoverUrlForTrack(targetTrack, 1024)),
          });
      const willMorphStyle = targetStyleForSlide !== fromStyle;

      const snapshot: FrozenCarouselSnapshot = {
        prev: tracks.prev,
        current,
        next: tracks.next,
        targetTrackId: targetTrack.id,
        targetTrack,
        crossStyleMorph: willMorphStyle,
        settled: false,
      };
      frozenCarouselRef.current = snapshot;
      horizontalSwipeInFlightRef.current = true;
      pendingCarouselResetRef.current = false;
      setFrozenCarousel(snapshot);

      // Switch audio immediately so playback responds with zero delay while the frozen carousel glides.
      switchTrackDirection(direction);

      const targetUnit = direction === "next" ? -1 : 1;
      const targetOffset = targetUnit * stride;
      const fromUnit = fromOffset / stride;
      const initialVelocityUnit = releaseVelocity / stride;

      const finishSlide = () => {
        stopCoverSpringRef.current = null;
        applyCarouselVisuals(targetOffset, stride, useImmersiveCarousel);
        if (willMorphStyle) {
          // Hold `artworkMorphHeroRef` cleanly at the settled target rect until `unfreezeCarousel`
          // commits `carouselCurrent = targetTrack` in `useLayoutEffect` (zero 1-frame old-track flash).
          displayedArtworkStyleRef.current = targetStyleForSlide;
          setDisplayedArtworkStyle(targetStyleForSlide);
          applyArtworkMorph(targetStyleForSlide === "immersive" ? 1 : 0, undefined, {
            fromStyle,
            incomingSlideX: 0,
            outgoingOpacity: 0,
          });
        }
        const active = frozenCarouselRef.current;
        if (!active || active !== snapshot) return;
        const liveId = currentTrackIdRef.current;
        const arrived =
          liveId === snapshot.targetTrackId || (liveId !== null && liveId !== snapshot.current.id);
        if (arrived) {
          unfreezeCarousel();
        } else {
          const parked: FrozenCarouselSnapshot = { ...snapshot, settled: true };
          frozenCarouselRef.current = parked;
          setFrozenCarousel(parked);
          clearCarouselSafetyTimer();
          carouselSafetyTimerRef.current = setTimeout(() => {
            carouselSafetyTimerRef.current = null;
            unfreezeCarousel();
          }, 1_200);
        }
      };

      if (willMorphStyle) {
        // Unified single-spring cross-style choreography: outgoing track glides off in `fromStyle`
        // while the single-artwork FLIP hero brings in `targetTrack` and morphs its frame into
        // `targetStyleForSlide` simultaneously (zero pause between slide and morph).
        const unitDelta = targetUnit - fromUnit;
        const pVelocity =
          Math.abs(unitDelta) > 0.01 ? Math.max(0, initialVelocityUnit / unitDelta) : 0;

        const applyCrossFrame = (p: number) => {
          const cross = computeCrossStyleSlideFrame(p, fromStyle, targetStyleForSlide);
          const curUnit = fromUnit + unitDelta * p;
          applyCarouselVisuals(curUnit * stride, stride, useImmersiveCarousel);
          // Hide neighbor slots in the outgoing carousel so the incoming artwork renders only once
          // inside `artworkMorphHeroRef` (zero double vision).
          if (useImmersiveCarousel) {
            if (immersivePrevSlotRef.current) immersivePrevSlotRef.current.opacity = 0;
            if (immersiveNextSlotRef.current) immersiveNextSlotRef.current.opacity = 0;
          } else {
            if (normalPrevSlotRef.current) normalPrevSlotRef.current.opacity = 0;
            if (normalNextSlotRef.current) normalNextSlotRef.current.opacity = 0;
          }
          const incomingSlideX = (curUnit - targetUnit) * stride;
          applyArtworkMorph(cross.blend, undefined, {
            fromStyle,
            incomingSlideX,
            outgoingOpacity: cross.outgoingOpacity,
          });
        };

        applyCarouselVisuals(fromOffset, stride, useImmersiveCarousel);
        stopCoverSpringRef.current = startNativeSpring({
          from: 0,
          to: 1,
          initialVelocity: pVelocity,
          stiffness: 245,
          dampingRatio: 0.94,
          onFrame: (p) => {
            applyCrossFrame(p);
          },
          onComplete: finishSlide,
        });
        return;
      }

      applyCarouselVisuals(fromOffset, stride, useImmersiveCarousel);
      stopCoverSpringRef.current = startNativeSpring({
        from: fromUnit,
        to: targetUnit,
        initialVelocity: initialVelocityUnit,
        stiffness: 290,
        dampingRatio: 0.94,
        onFrame: (unit) => {
          applyCarouselVisuals(unit * stride, stride, useImmersiveCarousel);
        },
        onComplete: finishSlide,
      });
    },
    [
      store,
      stopCoverSpring,
      clearCarouselSafetyTimer,
      stopArtworkMorph,
      applyArtworkMorph,
      switchTrackDirection,
      applyCarouselVisuals,
      unfreezeCarousel,
    ],
  );

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- atomically zeroes carousel translation and hero slot transforms on the exact frame unfrozen slot 1 replaces the settled off-center slot
  useLayoutEffect(() => {
    if (frozenCarousel !== null) {
      if (
        frozenCarousel.settled &&
        track !== null &&
        (track.id === frozenCarousel.targetTrackId || track.id !== frozenCarousel.current.id)
      ) {
        unfreezeCarousel();
      }
      return;
    }
    if (pendingCarouselResetRef.current) {
      pendingCarouselResetRef.current = false;
      resetCarouselVisuals();
      applyArtworkMorph(displayedArtworkStyleRef.current === "immersive" ? 1 : 0);
      triggerDeferredArtworkMorphIfNeeded();
    }
  }, [
    frozenCarousel,
    track?.id,
    unfreezeCarousel,
    resetCarouselVisuals,
    applyArtworkMorph,
    triggerDeferredArtworkMorphIfNeeded,
  ]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- initializes hero slot resting transforms on mount or geometry/track changes when no swipe is running
  useLayoutEffect(() => {
    if (!track || horizontalSwipeInFlightRef.current || frozenCarouselRef.current !== null) return;
    resetCarouselVisuals();
  }, [track?.id, geom, isImmersive, resetCarouselVisuals]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- applies current sub-surface spring frame before first paint when Queue/Lyrics mounts
  useLayoutEffect(() => {
    if (renderedSubTab !== null && !backGestureActiveRef.current) {
      resetSubSurfaceTransform();
      applySubSurfaceTransition(subSurfaceProgressRef.current);
    }
  }, [renderedSubTab, resetSubSurfaceTransform, applySubSurfaceTransition]);

  // Deferred smooth artwork morph between normal <-> immersive when not mid-swipe.
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- defers normal/immersive layout morph until horizontal track swipe finishes
  useEffect(() => {
    if (!track) return;
    if (horizontalSwipeInFlightRef.current) return;
    if (geom.isUltraShort) {
      if (displayedArtworkStyleRef.current !== "normal") {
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
      syncArtworkStyleNow(decision.nextDisplayedStyle, expanded && tab === "cover");
    }
  }, [track?.id, targetArtworkStyle, expanded, tab, geom.isUltraShort, syncArtworkStyleNow]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- snaps native hero transforms and resting visibility on geometry, artwork mode, tab, or track presence changes
  useLayoutEffect(() => {
    if (!track) {
      stopExpansionAnimator();
      stopPlayerBackSpring();
      stopCoverSpring();
      stopArtworkMorph();
      stopLyricSettingsSpring();
      stopSubSurfaceSpring();
      stopMiniTrackSpring();
      applyMiniHorizontalOffset(0);
      clearTapSeekFeedback();
      backGestureActiveRef.current = false;
      targetOpenRef.current = false;
      progressRef.current = 0;
      subSurfaceProgressRef.current = 0;
      resetPlayerCardTransform();
      resetSubSurfaceTransform();
      if (lyricSettingsOpenRef.current || lyricSettingsHeightRef.current > 0) {
        closeLyricSettingsImmediate();
      }
      if (expandedRef.current) setExpanded(false);
      if (tabRef.current !== "cover") setTab("cover");
      setRenderedSubTab(null);
      return;
    }

    if (
      !geom.isUltraShort &&
      stopArtworkMorphRef.current === null &&
      !horizontalSwipeInFlightRef.current
    ) {
      applyArtworkMorph(displayedArtworkStyleRef.current === "immersive" ? 1 : 0);
    }
    if (
      coverLayerRef.current &&
      !backGestureActiveRef.current &&
      stopSubSurfaceSpringRef.current === null
    ) {
      const subFrame = computeSubSurfaceTransitionFrame(subSurfaceProgressRef.current);
      coverLayerRef.current.opacity = subFrame.coverOpacity;
      coverLayerRef.current.setScale(subFrame.coverScale, subFrame.coverScale, 1);
    }
    if (tab === "lyrics" && stopLyricSettingsSpringRef.current === null) {
      lyricSettingsWrapperRef.current?.setHidden(lyricSettingsHeightRef.current <= 0);
    }

    if (
      draggingAxisRef.current !== null ||
      horizontalSwipeInFlightRef.current ||
      stopSpringRef.current !== null ||
      stopArtworkMorphRef.current !== null ||
      stopSubSurfaceSpringRef.current !== null ||
      stopPlayerBackSpringRef.current !== null ||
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
    stopPlayerBackSpring,
    stopCoverSpring,
    stopArtworkMorph,
    stopLyricSettingsSpring,
    stopSubSurfaceSpring,
    stopMiniTrackSpring,
    applyMiniHorizontalOffset,
    clearTapSeekFeedback,
    resetPlayerCardTransform,
    resetSubSurfaceTransform,
    closeLyricSettingsImmediate,
  ]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clears tap-seek overlay when track changes or user leaves cover tab
  useEffect(() => {
    clearTapSeekFeedback();
  }, [track?.id, tab, clearTapSeekFeedback]);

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
        const applySubBackCoverReveal = (eased: number) => {
          const cardBg = subBackCardBgRef.current;
          if (cardBg) {
            const bgAlpha = clampUnit(eased * 5);
            cardBg.setHidden(bgAlpha <= 0.001);
            cardBg.opacity = bgAlpha;
          }
          const scrim = subBackScrimRef.current;
          if (scrim) {
            const scrimAlpha = eased > 0.001 ? 0.34 * (1 - eased * 0.65) : 0;
            scrim.setHidden(scrimAlpha <= 0.001);
            scrim.opacity = scrimAlpha;
          }
          if (coverLayerRef.current) {
            coverLayerRef.current.opacity = eased > 0.001 ? 1 : 0;
            const coverScale = 0.96 + 0.04 * eased;
            coverLayerRef.current.setScale(coverScale, coverScale, 1);
          }
          // Reveal composited immersive Cover backdrop cleanly behind the solid detaching Queue/Lyrics card.
          const hasImmersive = immersiveBlendRef.current > 0.001;
          const immersiveReveal = immersiveBlendRef.current * clampUnit(eased * 4);
          if (immersiveGroupRef.current) {
            immersiveGroupRef.current.setHidden(immersiveReveal <= 0.001);
            immersiveGroupRef.current.opacity = immersiveReveal;
          }
          if (immersiveArtRef.current) {
            immersiveArtRef.current.setHidden(!hasImmersive);
            immersiveArtRef.current.opacity = hasImmersive ? 1 : 0;
          }
          if (immersiveBlendVeilRef.current) {
            immersiveBlendVeilRef.current.setHidden(!hasImmersive);
            immersiveBlendVeilRef.current.opacity = hasImmersive ? 1 : 0;
          }
        };

        if (event.phase === "start" || event.phase === "progress") {
          backGestureActiveRef.current = true;
          backLastEventRef.current = event;
          stopSubSurfaceSpring();
          hideHeroArtwork();
          const tf = computePredictiveBackTransform(
            event.progress,
            event.swipeEdge,
            event.touchOffsetY,
            g.winW,
            g.winH,
          );
          applySubBackCoverReveal(tf.easedProgress);
          const sub = subSurfaceRef.current;
          if (sub) {
            sub.setScale(tf.scale, tf.scale, 1);
            sub.setTranslation(tf.translateX, tf.translateY, 0);
            sub.cornerRadius = tf.cornerRadius;
            sub.opacity = 1;
          }
          return;
        }
        backGestureActiveRef.current = false;
        if (event.phase === "commit") {
          const last = backLastEventRef.current ?? event;
          backLastEventRef.current = null;
          stopSubSurfaceSpring();
          hideHeroArtwork();
          triggerHaptic("selection");
          closeLyricSettingsImmediate();
          const sub = subSurfaceRef.current;
          tabRef.current = "cover";
          setTab("cover");
          if (!sub || !areAnimatorsEnabled()) {
            resetSubSurfaceTransform();
            applySubSurfaceTransition(0);
            setRenderedSubTab(null);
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
            from: 0,
            to: 1,
            stiffness: 380,
            dampingRatio: 0.94,
            onFrame: (t) => {
              const p = clampUnit(t);
              subSurfaceProgressRef.current = 1 - p;
              const s = startTf.scale - 0.05 * p;
              sub.setScale(s, s, 1);
              sub.setTranslation(startTf.translateX, startTf.translateY + 38 * p, 0);
              sub.cornerRadius = Math.max(20, startTf.cornerRadius);
              sub.opacity = 1 - p;
              if (subBackCardBgRef.current) {
                subBackCardBgRef.current.setHidden(false);
                subBackCardBgRef.current.opacity = 1;
              }
              if (subBackScrimRef.current) {
                const startScrim = 0.34 * (1 - startTf.easedProgress * 0.65);
                subBackScrimRef.current.opacity = startScrim * (1 - p);
              }
              if (coverLayerRef.current) {
                coverLayerRef.current.opacity = 1;
                const cs = 0.96 + 0.04 * (startTf.easedProgress + (1 - startTf.easedProgress) * p);
                coverLayerRef.current.setScale(cs, cs, 1);
              }
              const hasImmersive = immersiveBlendRef.current > 0.001;
              if (immersiveGroupRef.current) {
                immersiveGroupRef.current.setHidden(!hasImmersive);
                immersiveGroupRef.current.opacity = hasImmersive ? 1 : 0;
              }
              if (immersiveArtRef.current) {
                immersiveArtRef.current.setHidden(!hasImmersive);
                immersiveArtRef.current.opacity = hasImmersive ? 1 : 0;
              }
              if (immersiveBlendVeilRef.current) {
                immersiveBlendVeilRef.current.setHidden(!hasImmersive);
                immersiveBlendVeilRef.current.opacity = hasImmersive ? 1 : 0;
              }
            },
            onComplete: () => {
              stopSubSurfaceSpringRef.current = null;
              resetSubSurfaceTransform();
              applySubSurfaceTransition(0);
              if (tabRef.current === "cover") {
                setRenderedSubTab(null);
              }
            },
          });
        } else if (event.phase === "cancel") {
          const last = backLastEventRef.current ?? event;
          backLastEventRef.current = null;
          const sub = subSurfaceRef.current;
          if (!sub || !areAnimatorsEnabled()) {
            resetSubSurfaceTransform();
            applySubSurfaceTransition(1);
            return;
          }
          stopSubSurfaceSpringRef.current = startNativeSpring({
            from: last.progress,
            to: 0,
            stiffness: 420,
            dampingRatio: 0.96,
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
              sub.opacity = 1;
              applySubBackCoverReveal(tf.easedProgress);
            },
            onComplete: () => {
              stopSubSurfaceSpringRef.current = null;
              resetSubSurfaceTransform();
              applySubSurfaceTransition(1);
            },
          });
        }
        return;
      }

      // Case 4: Cover tab (Material 3 predictive back zoom-out card revealing Library behind,
      // matching Android 17 / X.com / T3 Code without ever snapping back on prolonged holds).
      if (event.phase === "start" || event.phase === "progress") {
        backGestureActiveRef.current = true;
        backLastEventRef.current = event;
        stopExpansionAnimator();
        stopPlayerBackSpring();
        hideHeroArtwork();
        opaqueCallbackRef.current?.(false);
        playerCardRef.current?.setHidden(false);
        expandedBgRef.current?.setHidden(false);
        expandedChromeRef.current?.setHidden(false);
        const tf = computePredictiveBackTransform(
          event.progress,
          event.swipeEdge,
          event.touchOffsetY,
          g.winW,
          g.winH,
        );
        const scrim = predictiveScrimRef.current;
        if (scrim) {
          scrim.setHidden(false);
          scrim.opacity = tf.scrimAlpha;
        }
        const card = playerCardRef.current;
        if (card) {
          card.setScale(tf.scale, tf.scale, 1);
          card.setTranslation(tf.translateX, tf.translateY, 0);
          card.cornerRadius = tf.cornerRadius;
          card.opacity = 1;
        }
        return;
      }

      backGestureActiveRef.current = false;
      const last = backLastEventRef.current ?? event;
      backLastEventRef.current = null;

      if (event.phase === "commit") {
        stopExpansionAnimator();
        stopPlayerBackSpring();
        stopCoverSpring();
        stopMiniTrackSpring();
        stopSubSurfaceSpring();
        clearTapSeekFeedback();
        closeLyricSettingsImmediate();
        targetOpenRef.current = false;
        tabRef.current = "cover";
        setTab("cover");
        setRenderedSubTab(null);
        setExpanded(false);

        const card = playerCardRef.current;
        const scrim = predictiveScrimRef.current;
        const mini = miniPillRef.current;
        const startTf = computePredictiveBackTransform(
          last.progress,
          last.swipeEdge,
          last.touchOffsetY,
          g.winW,
          g.winH,
        );

        if (!card || !areAnimatorsEnabled()) {
          progressRef.current = 0;
          resetPlayerCardTransform();
          applyProgress(0);
          syncRestingVisibility(false);
          return;
        }

        if (!props.miniHidden && mini) {
          mini.setHidden(false);
          mini.opacity = 0;
          mini.setTranslation(0, 18, 0);
        }

        stopPlayerBackSpringRef.current = startNativeSpring({
          from: 0,
          to: 1,
          stiffness: 340,
          dampingRatio: 0.95,
          onFrame: (raw) => {
            const t = clampUnit(raw);
            const s = startTf.scale - 0.08 * t;
            card.setScale(s, s, 1);
            card.setTranslation(startTf.translateX, startTf.translateY + 44 * t, 0);
            card.cornerRadius = Math.max(24, startTf.cornerRadius);
            card.opacity = 1 - t;
            if (scrim) {
              scrim.opacity = startTf.scrimAlpha * (1 - t);
            }
            if (!props.miniHidden && mini) {
              mini.opacity = t;
              mini.setTranslation(0, 18 * (1 - t), 0);
            }
          },
          onComplete: () => {
            stopPlayerBackSpringRef.current = null;
            if (!targetOpenRef.current && !backGestureActiveRef.current) {
              progressRef.current = 0;
              resetPlayerCardTransform();
              applyProgress(0);
              syncRestingVisibility(false);
            }
          },
        });
      } else if (event.phase === "cancel") {
        const card = playerCardRef.current;
        const scrim = predictiveScrimRef.current;
        if (!card || !areAnimatorsEnabled() || last.progress <= 0.005) {
          resetPlayerCardTransform();
          if (targetOpenRef.current) {
            opaqueCallbackRef.current?.(true);
          }
          return;
        }
        stopPlayerBackSpringRef.current = startNativeSpring({
          from: last.progress,
          to: 0,
          stiffness: 420,
          dampingRatio: 0.96,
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
            card.opacity = 1;
            if (scrim) {
              scrim.opacity = tf.scrimAlpha;
            }
          },
          onComplete: () => {
            stopPlayerBackSpringRef.current = null;
            resetPlayerCardTransform();
            if (targetOpenRef.current && !backGestureActiveRef.current) {
              opaqueCallbackRef.current?.(true);
            }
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
      stopPlayerBackSpring();
      stopCoverSpring();
      stopArtworkMorph();
      stopLyricSettingsSpring();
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
    stopPlayerBackSpring,
    stopCoverSpring,
    stopArtworkMorph,
    stopLyricSettingsSpring,
    stopSubSurfaceSpring,
    stopMiniTrackSpring,
  ]);

  useEntranceSpring(tabBodyRef, {
    triggerKey: tab,
    fromY: 16,
    fromScale: 0.985,
    duration: 0.22,
    dampingRatio: 0.92,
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
          applyMiniHorizontalOffset(0);
          resetPlayerCardTransform();
          playerCardRef.current?.setHidden(false);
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
            applyMiniHorizontalOffset(offset);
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
            if (!areAnimatorsEnabled()) {
              applyMiniHorizontalOffset(0, false);
            } else {
              const settleStart = action === "next" ? 120 : -120;
              applyMiniHorizontalOffset(settleStart, false);
              stopMiniTrackSpringRef.current = startNativeSpring({
                from: settleStart,
                to: 0,
                stiffness: 480,
                dampingRatio: 1.0,
                onFrame: (val) => {
                  applyMiniHorizontalOffset(val, false);
                },
                onComplete: () => {
                  stopMiniTrackSpringRef.current = null;
                  applyMiniHorizontalOffset(0, false);
                },
              });
            }
          } else {
            const startOffset = miniTrackOffsetRef.current;
            if (!areAnimatorsEnabled() || Math.abs(startOffset) < 0.5) {
              applyMiniHorizontalOffset(0);
            } else {
              stopMiniTrackSpringRef.current = startNativeSpring({
                from: startOffset,
                to: 0,
                stiffness: 520,
                dampingRatio: 1.0,
                onFrame: (val) => {
                  applyMiniHorizontalOffset(val);
                },
                onComplete: () => {
                  stopMiniTrackSpringRef.current = null;
                  applyMiniHorizontalOffset(0);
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
    applyMiniHorizontalOffset,
    resetPlayerCardTransform,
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
        const hadCrossStyleSlide = frozenCarouselRef.current?.crossStyleMorph === true;
        stopExpansionAnimator();
        stopCoverSpring();
        if (stopArtworkMorphRef.current !== null || hadCrossStyleSlide) {
          stopArtworkMorph();
          applyArtworkMorph(displayedArtworkStyleRef.current === "immersive" ? 1 : 0);
        }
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
          applyCarouselVisuals(swipe.offset, swipe.stride, true);
        } else {
          const swipe = resolveCoverHorizontalOffset(t.x, g.coverSize, allowNext, allowPrev);
          applyCarouselVisuals(swipe.offset, swipe.stride, false);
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
          ? { action: "none" as const, targetOffset: 0, releaseVelocity: 0 }
          : resolveCoverHorizontalCommit(t.x, v.vx, spanSize, allowNext, allowPrev, gap);
        const carousel = useImmersiveCarousel
          ? immersiveCarouselRef.current
          : coverArtStageRef.current;

        const finishCancel = () => {
          stopCoverSpringRef.current = null;
          horizontalSwipeInFlightRef.current = false;
          applyCarouselVisuals(0, swipe.stride, useImmersiveCarousel);
          triggerDeferredArtworkMorphIfNeeded();
        };

        if (result.action !== "none") {
          animateCarouselSlide(result.action, swipe.offset, result.releaseVelocity);
        } else {
          if (!carousel || !areAnimatorsEnabled() || Math.abs(swipe.offset) < 0.5) {
            finishCancel();
            return;
          }
          const stride = Math.max(1, swipe.stride);
          stopCoverSpringRef.current = startNativeSpring({
            from: swipe.offset / stride,
            to: 0,
            initialVelocity: result.releaseVelocity / stride,
            stiffness: 290,
            dampingRatio: 0.92,
            onFrame: (unit) => {
              applyCarouselVisuals(unit * stride, stride, useImmersiveCarousel);
            },
            onComplete: finishCancel,
          });
        }
      }
    };
    return [pan];
  }, [
    stopExpansionAnimator,
    stopCoverSpring,
    stopArtworkMorph,
    applyArtworkMorph,
    applyCarouselVisuals,
    animateCarouselSlide,
    triggerDeferredArtworkMorphIfNeeded,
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
          switchPlayerTab("queue");
        } else {
          if (!open) triggerHaptic("selection");
          animateToExpanded(open, cancelled ? 0 : v.vy);
        }
      }
    };
    return [pan];
  }, [stopExpansionAnimator, stopCoverSpring, applyProgress, animateToExpanded, switchPlayerTab]);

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
          switchPlayerTab("cover");
        }
      }
    };
    return [pan];
  }, [switchPlayerTab]);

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
      {
        id: "playback",
        label: "Playback",
        icon: "headphones",
        accessibilityLabel:
          sleepMinutes !== 0 ? "Playback settings, sleep timer active" : "Playback settings",
      },
    ],
    [tab, lyricSettingsOpen, sleepMinutes],
  );

  if (!track) return null;

  const mountAdjacentCarouselSlots = expanded || frozenCarousel !== null;
  const carouselPrev = mountAdjacentCarouselSlots
    ? frozenCarousel
      ? frozenCarousel.prev
      : adjacent.prevTrack
    : null;
  const carouselCurrent = frozenCarousel ? frozenCarousel.current : track;
  const carouselNext = mountAdjacentCarouselSlots
    ? frozenCarousel
      ? frozenCarousel.next
      : adjacent.nextTrack
    : null;
  const carouselPrevCoverUrl = carouselPrev ? store.getCoverUrlForTrack(carouselPrev, 1024) : null;
  const carouselPrevAuthHeader = carouselPrev ? store.getAuthHeaderForTrack(carouselPrev) : null;
  const carouselCurrentCoverUrl = store.getCoverUrlForTrack(carouselCurrent, 1024);
  const carouselCurrentAuthHeader = store.getAuthHeaderForTrack(carouselCurrent);
  const carouselNextCoverUrl = carouselNext ? store.getCoverUrlForTrack(carouselNext, 1024) : null;
  const carouselNextAuthHeader = carouselNext ? store.getAuthHeaderForTrack(carouselNext) : null;
  const morphHeroTrack = frozenCarousel?.crossStyleMorph ? frozenCarousel.targetTrack : track;
  const morphHeroCoverUrl = store.getCoverUrlForTrack(morphHeroTrack, 1024);
  const morphHeroAuthHeader = store.getAuthHeaderForTrack(morphHeroTrack);
  const isLocalTrack = store.getTrackOrigin(track.id).environmentId === LOCAL_ENVIRONMENT_ID;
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
    isLocal: isLocalTrack,
    canRadio: state.effectiveCapabilities.sonicRadio,
    canMemory: state.connected,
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

  const transportHeight = geom.isCompact ? 62 : 74;
  const coverBorderColor = colorWithAlpha(theme.foreground, theme.dark ? 0.12 : 0.14);
  const immersiveHeight = Math.min(Math.round(geom.winH * 0.64), Math.round(geom.winW * 1.7));
  const immersiveFadeStops = computeImmersiveFadeStops(immersiveHeight, geom.winH);
  const navBottom = Math.max(insets.bottom + 8, 14);
  const navBarWidth = computePlayerNavBarWidth(playerNavItems.length);
  const navBarLeft = Math.round((geom.winW - navBarWidth) / 2);
  const navFloatingClearance = navBottom + PLAYER_NAV_BAR_HEIGHT + 24;
  const heroBaseLeft = Math.round((geom.winW - geom.coverSize) / 2);
  const heroBaseTop =
    Math.max(insets.top, 0) + 12 + (geom.isUltraShort ? 4 : geom.isCompact ? 2 : 6);
  const heroBaseWidth = geom.coverSize;
  const heroBaseHeight = geom.coverSize;
  const heroSquareSize = geom.coverSize;
  const heroImageLeft = 0;
  const heroImageTop = 0;
  const morphSquareSize = Math.max(geom.winW, immersiveHeight);
  const morphImageLeft = Math.round((geom.winW - morphSquareSize) / 2);
  const morphImageTop = Math.round((immersiveHeight - morphSquareSize) / 2);

  const peekStride = geom.coverSize + PEEK_GAP;
  const stageRestLeft = Math.round((geom.winW - geom.coverSize) / 2) - peekStride;

  const coverBody = (
    <>
      <View
        gestureRecognizers={expanded && tab === "cover" ? coverPanRecognizers : undefined}
        layout={{
          width: geom.winW,
          height: geom.coverSize,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          ref={normalArtViewportRef}
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            width: geom.winW,
            height: geom.coverSize,
            overflow: "hidden",
          }}
        >
          <View
            ref={coverArtStageRef}
            layout={{
              position: "absolute",
              top: 0,
              left: stageRestLeft,
              width: peekStride * 3,
              height: geom.coverSize,
            }}
          >
            {carouselPrev ? (
              <View
                ref={normalPrevSlotRef}
                isUserInteractionEnabled={false}
                layout={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: geom.coverSize,
                  height: geom.coverSize,
                }}
              >
                <RemoteImage
                  eager
                  url={carouselPrevCoverUrl}
                  authHeader={carouselPrevAuthHeader}
                  album={carouselPrev.album}
                  artist={carouselPrev.artist}
                  title={carouselPrev.title}
                  size={geom.coverSize}
                  cornerRadius={22}
                  borderColor={coverBorderColor}
                />
              </View>
            ) : null}

            <View
              ref={normalCurrentSlotRef}
              layout={{
                position: "absolute",
                top: 0,
                left: peekStride,
                width: geom.coverSize,
                height: geom.coverSize,
              }}
            >
              <RemoteImage
                eager
                url={carouselCurrentCoverUrl}
                authHeader={carouselCurrentAuthHeader}
                album={carouselCurrent.album}
                artist={carouselCurrent.artist}
                title={carouselCurrent.title}
                size={geom.coverSize}
                cornerRadius={22}
                borderColor={coverBorderColor}
              />
            </View>

            {carouselNext ? (
              <View
                ref={normalNextSlotRef}
                isUserInteractionEnabled={false}
                layout={{
                  position: "absolute",
                  top: 0,
                  left: peekStride * 2,
                  width: geom.coverSize,
                  height: geom.coverSize,
                }}
              >
                <RemoteImage
                  eager
                  url={carouselNextCoverUrl}
                  authHeader={carouselNextAuthHeader}
                  album={carouselNext.album}
                  artist={carouselNext.artist}
                  title={carouselNext.title}
                  size={geom.coverSize}
                  cornerRadius={22}
                  borderColor={coverBorderColor}
                />
              </View>
            ) : null}
          </View>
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
          height: 78,
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: CONTENT_GUTTER,
          gap: 4,
        }}
      >
        <View
          layout={{
            flex: 1,
            height: 78,
            justifyContent: "center",
            gap: 2,
            paddingRight: 4,
          }}
        >
          <Text fontSize={21} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
            {track.title}
          </Text>
          <Pressable
            disabled={!track.artist.trim()}
            onPress={() => {
              triggerHaptic("selection");
              navigateAfterCollapse(() => props.onNavigateArtist(track.artist));
            }}
            layout={{ justifyContent: "center" }}
            style={{ cornerRadius: 8 }}
          >
            <Text fontSize={15} color={theme.muted} numberOfLines={1}>
              {track.artist}
            </Text>
          </Pressable>
          {track.album.trim() ? (
            <Pressable
              onPress={() => {
                triggerHaptic("selection");
                navigateAfterCollapse(() =>
                  props.onNavigateAlbum(track.album, track.artist, track.id),
                );
              }}
              layout={{ justifyContent: "center" }}
              style={{ cornerRadius: 8 }}
            >
              <Text fontSize={13} color={theme.tertiaryText} numberOfLines={1}>
                {track.album}
              </Text>
            </Pressable>
          ) : (
            <View layout={{ height: 18 }} />
          )}
        </View>
        <View layout={{ flexDirection: "row", alignItems: "center" }}>
          <FavoriteHeartButton
            favorite={isFavorite}
            label={isFavorite ? "Remove from favorites" : "Add to favorites"}
            onPress={() => {
              triggerHaptic("impact");
              void store.toggleFavorite(track.id);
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
      </View>

      <View layout={{ width: "100%", paddingHorizontal: CONTENT_GUTTER }}>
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
          paddingHorizontal: CONTENT_GUTTER,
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
            if (canPrevious && store.getClockSnapshot().positionMs <= 3_000) {
              animateCarouselSlide("previous", 0, 0);
            } else {
              triggerHaptic("selection");
              store.seek(0);
            }
          }}
          onPlayPause={() => {
            triggerHaptic("impact");
            store.togglePlayPause();
          }}
          onNext={() => {
            if (canNext) {
              animateCarouselSlide("next", 0, 0);
            } else {
              triggerHaptic("selection");
              store.next();
            }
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
    </>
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
            switchPlayerTab("cover");
          }}
        />
        <Pressable
          onPress={() => {
            triggerHaptic("selection");
            switchPlayerTab("cover");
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
          <View ref={subHeaderThumbRef} layout={{ width: 42, height: 42 }}>
            <RemoteImage
              eager
              url={store.getCoverUrlForTrack(track, 128)}
              authHeader={trackAuthHeader}
              album={track.album}
              artist={track.artist}
              title={track.title}
              size={42}
              cornerRadius={9}
            />
          </View>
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

  const miniPrevTrack = adjacentMini.prev ?? track;
  const miniStride = geom.miniWidth + MINI_PEEK_GAP;
  const miniTrackRestLeft = MINI_INSET - miniStride;

  return (
    <View
      ref={overlayRootRef}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
    >
      {/* Predictive back backdrop scrim revealed behind the zoomed Now Playing card */}
      <View
        ref={predictiveScrimRef}
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        style={{ background: "#000000" }}
      />

      {/* Unified Now Playing card surface (scales/rounds cohesively during M3 predictive back) */}
      <View
        ref={playerCardRef}
        isUserInteractionEnabled={expanded}
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          overflow: "hidden",
        }}
      >
        {/* Layer 1: Symfonium-colored glassy backdrop shared across Cover, Queue, and Lyrics */}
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
          {!geom.isUltraShort ? (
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

              {/* Symfonium multi-stop artwork color harmony wash */}
              <View
                isUserInteractionEnabled={false}
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                style={{
                  background: {
                    type: "linear-gradient",
                    colors: theme.dark
                      ? [
                          colorWithAlpha(theme.primaryContainer, 0.26),
                          colorWithAlpha(theme.secondaryContainer, 0.24),
                          colorWithAlpha(theme.surfaceContainerLow, 0.56),
                          colorWithAlpha(theme.screen, 0.9),
                        ]
                      : [
                          colorWithAlpha(theme.primaryContainer, 0.28),
                          colorWithAlpha(theme.secondaryContainer, 0.22),
                          colorWithAlpha(theme.surfaceContainerLow, 0.52),
                          colorWithAlpha(theme.screen, 0.86),
                        ],
                    locations: [0, 0.34, 0.72, 1],
                    start: { x: 0.12, y: 0 },
                    end: { x: 0.88, y: 1 },
                  },
                }}
              />

              {/* Subtle top glassy specular highlight sheen */}
              <View
                isUserInteractionEnabled={false}
                layout={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  height: Math.round(geom.winH * 0.42),
                }}
                style={{
                  background: {
                    type: "linear-gradient",
                    colors: theme.dark
                      ? ["rgba(255,255,255,0.08)", "rgba(255,255,255,0.025)", "rgba(255,255,255,0)"]
                      : ["rgba(255,255,255,0.44)", "rgba(255,255,255,0.14)", "rgba(255,255,255,0)"],
                    locations: [0, 0.45, 1],
                    start: { x: 0, y: 0 },
                    end: { x: 0, y: 1 },
                  },
                }}
              />

              {/* Unified Immersive layer group so sub-surface cross-dissolves composite artwork + veil together with zero bottom-edge seam */}
              <View
                ref={immersiveGroupRef}
                isUserInteractionEnabled={false}
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              >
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
                      left: -geom.winW,
                      width: geom.winW * 3,
                      height: immersiveHeight,
                    }}
                  >
                    {carouselPrev ? (
                      <View
                        ref={immersivePrevSlotRef}
                        layout={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: geom.winW,
                          height: immersiveHeight,
                        }}
                      >
                        <RemoteImage
                          eager
                          url={carouselPrevCoverUrl}
                          authHeader={carouselPrevAuthHeader}
                          album={carouselPrev.album}
                          artist={carouselPrev.artist}
                          title={carouselPrev.title}
                          size={geom.winW}
                          cornerRadius={0}
                          layout={{ width: "100%", height: "100%" }}
                        />
                      </View>
                    ) : null}

                    <View
                      ref={immersiveCurrentSlotRef}
                      layout={{
                        position: "absolute",
                        top: 0,
                        left: geom.winW,
                        width: geom.winW,
                        height: immersiveHeight,
                      }}
                    >
                      <RemoteImage
                        eager
                        url={carouselCurrentCoverUrl}
                        authHeader={carouselCurrentAuthHeader}
                        album={carouselCurrent.album}
                        artist={carouselCurrent.artist}
                        title={carouselCurrent.title}
                        size={geom.winW}
                        cornerRadius={0}
                        layout={{ width: "100%", height: "100%" }}
                      />
                    </View>

                    {carouselNext ? (
                      <View
                        ref={immersiveNextSlotRef}
                        layout={{
                          position: "absolute",
                          top: 0,
                          left: geom.winW * 2,
                          width: geom.winW,
                          height: immersiveHeight,
                        }}
                      >
                        <RemoteImage
                          eager
                          url={carouselNextCoverUrl}
                          authHeader={carouselNextAuthHeader}
                          album={carouselNext.album}
                          artist={carouselNext.artist}
                          title={carouselNext.title}
                          size={geom.winW}
                          cornerRadius={0}
                          layout={{ width: "100%", height: "100%" }}
                        />
                      </View>
                    ) : null}
                  </View>
                </View>

                {/* Single-artwork FLIP hero layer for Normal <-> Immersive transitions in auto mode (sits behind chrome so controls stay unobstructed) */}
                <View
                  ref={artworkMorphHeroRef}
                  isUserInteractionEnabled={false}
                  layout={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: geom.winW,
                    height: immersiveHeight,
                    overflow: "hidden",
                  }}
                >
                  <View
                    ref={artworkMorphImageRef}
                    isUserInteractionEnabled={false}
                    layout={{
                      position: "absolute",
                      left: morphImageLeft,
                      top: morphImageTop,
                      width: morphSquareSize,
                      height: morphSquareSize,
                    }}
                  >
                    <RemoteImage
                      eager
                      url={morphHeroCoverUrl}
                      authHeader={morphHeroAuthHeader}
                      album={morphHeroTrack.album}
                      artist={morphHeroTrack.artist}
                      title={morphHeroTrack.title}
                      size={morphSquareSize}
                      cornerRadius={0}
                      layout={{ width: "100%", height: "100%" }}
                    />
                  </View>
                </View>

                {/* Full-viewport seamless cubic S-curve blend + status bar scrim so Immersive artwork dissolves cleanly into the lower backdrop with zero horizontal seam */}
                <View
                  ref={immersiveBlendVeilRef}
                  isUserInteractionEnabled={false}
                  layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                >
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
                    layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                    style={{
                      background: {
                        type: "linear-gradient",
                        colors: immersiveFadeStops.map((stop) =>
                          colorWithAlpha(theme.screen, stop.alpha),
                        ),
                        locations: immersiveFadeStops.map((stop) => stop.location),
                        start: { x: 0, y: 0 },
                        end: { x: 0, y: 1 },
                      },
                    }}
                  />
                  <View
                    isUserInteractionEnabled={false}
                    layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                    style={{
                      background: {
                        type: "linear-gradient",
                        colors: theme.dark
                          ? [
                              "rgba(0,0,0,0)",
                              "rgba(0,0,0,0)",
                              colorWithAlpha(theme.primaryContainer, 0.14),
                              colorWithAlpha(theme.surfaceContainerLow, 0.24),
                            ]
                          : [
                              "rgba(255,255,255,0)",
                              "rgba(255,255,255,0)",
                              colorWithAlpha(theme.primaryContainer, 0.16),
                              colorWithAlpha(theme.surfaceContainerLow, 0.22),
                            ],
                        locations: [0, 0.42, 0.74, 1],
                        start: { x: 0, y: 0 },
                        end: { x: 0, y: 1 },
                      },
                    }}
                  />
                </View>
              </View>
            </>
          ) : blurredCover ? (
            <Image
              image={blurredCover}
              resizeMode="cover"
              isUserInteractionEnabled={false}
              layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              style={{ opacity: theme.dark ? 0.36 : 0.24 }}
            />
          ) : null}
        </View>

        {/* Layer 2: Expanded Now Playing chrome (permanently mounted Cover + animated glassy Queue/Lyrics + persistent bottom PlayerNavBar) */}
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
          }}
        >
          <View layout={{ flex: 1, minHeight: 0 }}>
            <View
              ref={coverLayerRef}
              isUserInteractionEnabled={expanded && tab === "cover"}
              layout={{
                flex: 1,
                paddingTop: Math.max(insets.top, 0) + 12,
                paddingBottom: navBottom + PLAYER_NAV_BAR_HEIGHT + 10,
              }}
            >
              {geom.isUltraShort ? (
                <GraceListHost showScrollBar={false} disableOverscroll layout={{ flex: 1 }}>
                  <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
                    <ScrollViewContent
                      layout={{
                        paddingTop: 4,
                        paddingBottom: 12,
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
                    paddingTop: geom.isCompact ? 2 : 6,
                    paddingBottom: geom.isCompact ? 4 : 8,
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  {coverBody}
                </View>
              )}
            </View>

            {/* Dimming scrim between Cover and detaching Queue/Lyrics predictive back card */}
            <View
              ref={subBackScrimRef}
              isUserInteractionEnabled={false}
              layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              style={{ background: "#000000" }}
            />

            {renderedSubTab !== null ? (
              <View
                ref={subSurfaceRef}
                isUserInteractionEnabled={expanded && tab !== "cover"}
                layout={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: 0,
                  paddingTop: Math.max(insets.top, 0) + 14,
                  overflow: "hidden",
                }}
              >
                {/* Opaque harmonized card backing shown only during Queue/Lyrics predictive back so Cover never bleeds through */}
                <View
                  ref={subBackCardBgRef}
                  isUserInteractionEnabled={false}
                  layout={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    borderWidth: 1,
                  }}
                  style={{
                    background: theme.surfaceContainerLow,
                    borderColor: colorWithAlpha(theme.foreground, theme.dark ? 0.14 : 0.1),
                  }}
                />
                {/* Delicate translucent frosted veil over the shared Layer 1 glassy backdrop */}
                <View
                  isUserInteractionEnabled={false}
                  layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                  style={{
                    background: colorWithAlpha(theme.screen, theme.dark ? 0.22 : 0.28),
                  }}
                />
                {subHeader}
                <View ref={tabBodyRef} layout={{ flex: 1, minHeight: 0 }}>
                  {renderedSubTab === "queue" ? (
                    <PlayerQueueList
                      upcoming={upcoming}
                      queueIndex={state.queueIndex}
                      queueLength={state.queue.length}
                      bottomPadding={navFloatingClearance}
                    />
                  ) : (
                    <View layout={{ flex: 1 }}>
                      <View layout={{ flex: 1, minHeight: 0 }}>
                        <PlayerLyricsView
                          track={track}
                          bottomPadding={lyricSettingsOpen ? 16 : navFloatingClearance}
                          compact={lyricSettingsOpen}
                        />
                      </View>
                      <View
                        ref={lyricSettingsWrapperRef}
                        isUserInteractionEnabled={lyricSettingsOpen}
                        layout={{
                          height: lyricSettingsHeight,
                          marginBottom:
                            lyricSettingsHeight > 0 ? navBottom + PLAYER_NAV_BAR_HEIGHT + 10 : 0,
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

                {/* Soft bottom feather behind the floating pill toolbar so scrolling Queue/Lyrics content dissolves smoothly */}
                <View
                  isUserInteractionEnabled={false}
                  layout={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: navBottom + PLAYER_NAV_BAR_HEIGHT + 28,
                  }}
                  style={{
                    background: {
                      type: "linear-gradient",
                      colors: [
                        colorWithAlpha(theme.screen, 0),
                        colorWithAlpha(theme.screen, theme.dark ? 0.56 : 0.62),
                        colorWithAlpha(theme.screen, theme.dark ? 0.88 : 0.9),
                      ],
                      locations: [0, 0.55, 1],
                      start: { x: 0, y: 0 },
                      end: { x: 0, y: 1 },
                    },
                  }}
                />
              </View>
            ) : null}
          </View>

          {/* Compact M3E floating pill toolbar positioned cleanly above Cover, Queue, and Lyrics content */}
          <PlayerNavBar
            items={playerNavItems}
            selectedIndex={tab === "queue" ? 0 : tab === "lyrics" ? 1 : -1}
            onSelect={(index) => {
              triggerHaptic("selection");
              if (index === 0) {
                switchPlayerTab("queue");
              } else if (index === 1) {
                switchPlayerTab("lyrics");
                void store.loadLyricsForTrack(track);
              } else if (index === 2) {
                props.onOpenPlaybackSettings();
              }
            }}
            onReselect={(index) => {
              triggerHaptic("selection");
              if (index === 0) {
                switchPlayerTab("cover");
              } else if (index === 1) {
                animateLyricSettings(!lyricSettingsOpenRef.current);
              }
            }}
            layout={{
              position: "absolute",
              bottom: navBottom,
              left: navBarLeft,
              width: navBarWidth,
              height: PLAYER_NAV_BAR_HEIGHT,
            }}
          />
        </View>
      </View>

      {/* Layer 3a: Side-by-side prev/next mini player peek cards (zero overlap with active pill) */}
      <View
        ref={miniSideViewportRef}
        isUserInteractionEnabled={false}
        layout={{
          position: "absolute",
          left: 0,
          right: 0,
          top: geom.miniTop,
          height: MINI_HEIGHT,
          overflow: "hidden",
        }}
      >
        <View
          ref={miniSideTrackRef}
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            top: 0,
            left: miniTrackRestLeft,
            width: miniStride * 3,
            height: MINI_HEIGHT,
          }}
        >
          <View
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: 0,
              width: geom.miniWidth,
              height: MINI_HEIGHT,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "flex-end",
              paddingLeft: 16,
              paddingRight: MINI_THUMB_PAD_LEFT,
              gap: 12,
              overflow: "hidden",
              borderWidth: 1,
            }}
            style={{
              background: colorWithAlpha(theme.surfaceContainerHigh, theme.dark ? 0.94 : 0.96),
              cornerRadius: 22,
              borderColor: colorWithAlpha("#FFFFFF", theme.dark ? 0.18 : 0.65),
            }}
          >
            <View layout={{ flex: 1, alignItems: "flex-end", gap: 2 }}>
              <Text
                fontSize={16}
                fontWeight="bold"
                color={theme.foreground}
                textAlign="end"
                numberOfLines={1}
              >
                {miniPrevTrack.title}
              </Text>
              <Text fontSize={13} color={theme.muted} textAlign="end" numberOfLines={1}>
                {miniPrevTrack.artist}
              </Text>
            </View>
            <RemoteImage
              eager
              url={store.getCoverUrlForTrack(miniPrevTrack, 128)}
              authHeader={store.getAuthHeaderForTrack(miniPrevTrack)}
              album={miniPrevTrack.album}
              artist={miniPrevTrack.artist}
              title={miniPrevTrack.title}
              size={MINI_THUMB_SIZE}
              cornerRadius={13}
            />
          </View>

          {adjacentMini.next ? (
            <View
              isUserInteractionEnabled={false}
              layout={{
                position: "absolute",
                top: 0,
                left: miniStride * 2,
                width: geom.miniWidth,
                height: MINI_HEIGHT,
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: MINI_THUMB_PAD_LEFT,
                paddingRight: 16,
                gap: 12,
                overflow: "hidden",
                borderWidth: 1,
              }}
              style={{
                background: colorWithAlpha(theme.surfaceContainerHigh, theme.dark ? 0.94 : 0.96),
                cornerRadius: 22,
                borderColor: colorWithAlpha("#FFFFFF", theme.dark ? 0.18 : 0.65),
              }}
            >
              <RemoteImage
                eager
                url={store.getCoverUrlForTrack(adjacentMini.next, 128)}
                authHeader={store.getAuthHeaderForTrack(adjacentMini.next)}
                album={adjacentMini.next.album}
                artist={adjacentMini.next.artist}
                title={adjacentMini.next.title}
                size={MINI_THUMB_SIZE}
                cornerRadius={13}
              />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={16} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                  {adjacentMini.next.title}
                </Text>
                <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                  {adjacentMini.next.artist}
                </Text>
              </View>
            </View>
          ) : null}
        </View>
      </View>

      {/* Layer 3b: Floating glass Mini Player pill (slides as one cohesive card) */}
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
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
            }}
          >
            <View ref={miniThumbRef} layout={{ width: MINI_THUMB_SIZE, height: MINI_THUMB_SIZE }}>
              <RemoteImage
                eager
                url={store.getCoverUrlForTrack(track, 128)}
                authHeader={trackAuthHeader}
                album={track.album}
                artist={track.artist}
                title={track.title}
                size={MINI_THUMB_SIZE}
                cornerRadius={13}
              />
            </View>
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
          </View>
        </View>
      </View>

      {/* Layer 4: Shared-element Hero Artwork flight layer (Mini <-> Expanded and Cover <-> Queue/Lyrics) */}
      <View
        ref={heroArtRef}
        isUserInteractionEnabled={false}
        layout={{
          position: "absolute",
          left: heroBaseLeft,
          top: heroBaseTop,
          width: heroBaseWidth,
          height: heroBaseHeight,
          overflow: "hidden",
        }}
      >
        <View
          ref={heroArtImageRef}
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            left: heroImageLeft,
            top: heroImageTop,
            width: heroSquareSize,
            height: heroSquareSize,
          }}
        >
          <RemoteImage
            eager
            url={coverUrl}
            authHeader={trackAuthHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={heroSquareSize}
            cornerRadius={0}
            layout={{ width: "100%", height: "100%" }}
          />
        </View>
      </View>
    </View>
  );
}
