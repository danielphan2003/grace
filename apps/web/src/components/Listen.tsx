import {
  clampUnit,
  computeImmersiveFadeStops,
  COVER_SWIPE_GAP_PX,
  createGestureVelocityTracker,
  formatCodecBadge,
  formatDuration,
  MINI_PEEK_GAP,
  resolveAdjacentQueueTracks,
  resolveCoverHorizontalCommit,
  resolveCoverHorizontalOffset,
  resolveEffectiveArtworkStyle,
  resolveMiniHorizontalCommit,
  resolveMiniHorizontalOffset,
  type SeekbarStylePref,
} from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Ellipsis,
  Heart,
  MessageSquareText,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Sparkles,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
} from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";
import { resolveEnvApiUrl, resolveRemoteApiUrl } from "../audio/webAuth.ts";
import {
  getWebPlayerPrefsSnapshot,
  subscribeCoverUrls,
  subscribeWebPlayerPrefs,
} from "../audio/webHost.ts";
import { copyToClipboard, createLongPressHandlers } from "../lib/longPress.ts";
import { CoverArt } from "./CoverArt.tsx";
import { KaraokeLyrics } from "./KaraokeLyrics.tsx";
import { formatTrackArtist, trackArtists } from "./Library.tsx";
import { useMaterialGlassFilter } from "./MaterialGlass.tsx";
import { Menu, type MenuAnchor } from "./Menu.tsx";
import { Queue } from "./Queue.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";
import { usePlayerMotion } from "./usePlayerMotion.ts";

export type Layer = "Lyrics" | "Up next" | null;
interface Props {
  state: GracePlayerState;
  track: Track;
  mobile: boolean;
  full: boolean;
  layer: Layer;
  back: () => void;
  expand: () => void;
  clearQueue: () => void;
  onLayer: (layer: Layer) => void;
  onGroup: (kind: "album" | "artist", track: Track, artist?: string) => void;
  onSong: (track: Track, anchor: MenuAnchor) => void;
}
const currentDuration = (state: GracePlayerState, track: Track) =>
  (state.currentTrack && state.audio.durationMs) || track.durationMs;
function MaterialGlassButton({
  active,
  className,
  ariaLabel,
  disabled,
  radius,
  darkTintAlpha,
  lightTintAlpha,
  specGain,
  bevelRatio,
  tintEdgeDrop,
  onClick,
  children,
}: {
  active: boolean;
  className: string;
  ariaLabel: string;
  disabled?: boolean;
  radius: number | "pill";
  darkTintAlpha: number;
  lightTintAlpha: number;
  specGain?: number;
  bevelRatio?: number;
  tintEdgeDrop?: number;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const glass = useMaterialGlassFilter(ref, active, radius, {
    darkTintAlpha,
    lightTintAlpha,
    specGain: disabled ? 0.16 : specGain,
    bevelRatio,
    tintEdgeDrop,
  });
  return (
    <>
      <button
        ref={ref}
        className={"mg-btn " + className + (glass.filterUrl ? " has-refraction" : "")}
        aria-label={ariaLabel}
        disabled={disabled}
        style={
          glass.filterUrl
            ? {
                backdropFilter: glass.filterUrl,
                WebkitBackdropFilter: glass.filterUrl,
              }
            : undefined
        }
        onClick={onClick}
      >
        <span
          className="glass-tint"
          style={
            glass.tintMaskUrl
              ? {
                  WebkitMaskImage: `url(${glass.tintMaskUrl})`,
                  maskImage: `url(${glass.tintMaskUrl})`,
                  WebkitMaskSize: "100% 100%",
                  maskSize: "100% 100%",
                }
              : undefined
          }
          aria-hidden="true"
        />
        {glass.specularUrl && (
          <img
            className="glass-specular"
            src={glass.specularUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
          />
        )}
        <span className="mg-content">{children}</span>
      </button>
      {glass.filterDef}
    </>
  );
}
function PlayButton({
  state,
  big = false,
  glassActive = false,
}: {
  state: GracePlayerState;
  big?: boolean;
  glassActive?: boolean;
}) {
  const active = state.audio.isPlaying || state.audio.isLoading;
  const Icon = active ? Pause : Play;
  if (big) {
    return (
      <MaterialGlassButton
        active={glassActive}
        className={"primary main-key" + (active ? "" : " paused")}
        ariaLabel={active ? "Pause" : "Play"}
        radius={active ? 22 : "pill"}
        darkTintAlpha={0.96}
        lightTintAlpha={0.96}
        specGain={0.28}
        bevelRatio={0.12}
        tintEdgeDrop={0.04}
        onClick={() => player.togglePlay()}
      >
        <Icon fill="currentColor" />
      </MaterialGlassButton>
    );
  }
  return (
    <button
      className="icon play"
      aria-label={active ? "Pause" : "Play"}
      onClick={() => player.togglePlay()}
    >
      <Icon fill="currentColor" />
    </button>
  );
}
function MiniProgress({ state, track }: { state: GracePlayerState; track: Track }) {
  const { positionMs } = useSyncExternalStore(player.miniClock, player.getClockSnapshot);
  const { durationMs, isPlaying, playbackRate } = state.audio;
  const duration = durationMs || track.durationMs;
  const fraction = duration > 0 ? Math.min(1, Math.max(0, positionMs / duration)) : 0;
  const fill = useRef<HTMLSpanElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const running = useRef<{
    anims: Animation[];
    trackId: string;
    startPosMs: number;
    startedAt: number;
    rate: number;
    duration: number;
  } | null>(null);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- drive compositor progress smoothly without cancelling on every 1-second clock tick
  useLayoutEffect(() => {
    const el = fill.current;
    const barEl = bar.current;
    if (!el || !barEl) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!isPlaying || !duration || fraction >= 1 || reduced) {
      for (const a of running.current?.anims ?? []) a.cancel();
      running.current = null;
      const t = "scaleX(" + fraction + ")";
      el.style.transform = t;
      barEl.style.transform = t;
      return;
    }
    const current = running.current;
    if (
      current &&
      current.trackId === track.id &&
      current.duration === duration &&
      current.rate === playbackRate
    ) {
      const expectedMs =
        current.startPosMs + (performance.now() - current.startedAt) * current.rate;
      if (Math.abs(positionMs - expectedMs) < 650) return;
    }
    for (const a of current?.anims ?? []) a.cancel();
    const keyframes = [{ transform: "scaleX(" + fraction + ")" }, { transform: "scaleX(1)" }];
    const opts: KeyframeAnimationOptions = {
      duration: Math.max(16, (duration - positionMs) / playbackRate),
      fill: "forwards",
    };
    const anims = [el.animate(keyframes, opts), barEl.animate(keyframes, opts)];
    running.current = {
      anims,
      trackId: track.id,
      startPosMs: positionMs,
      startedAt: performance.now(),
      rate: playbackRate,
      duration,
    };
  }, [track.id, isPlaying, duration, fraction, positionMs, playbackRate]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- cancel the active Web Animations when the mini progress bar unmounts
  useEffect(
    () => () => {
      for (const a of running.current?.anims ?? []) a.cancel();
      running.current = null;
    },
    [],
  );
  return (
    <span className="mini-progress" aria-hidden="true">
      <span
        className="mini-progress-fill"
        ref={fill}
        style={{ transform: "scaleX(" + fraction + ")" }}
      />
      <span
        className="mini-progress-bar"
        ref={bar}
        style={{ transform: "scaleX(" + fraction + ")" }}
      />
    </span>
  );
}
function Timeline({
  state,
  track,
  seekbarStyle,
}: {
  state: GracePlayerState;
  track: Track;
  seekbarStyle: SeekbarStylePref;
}) {
  const clock = useSyncExternalStore(player.timeline, player.getClockSnapshot);
  const [sourceAnchor, setSourceAnchor] = useState<HTMLElement | null>(null);
  const [showRemaining, setShowRemaining] = useState(false);
  const duration = currentDuration(state, track);
  const position = state.currentTrack ? clock.positionMs : 0;
  const remaining = Math.max(0, duration - position);
  const onDemand = state.onDemand[track.id];
  const codec = formatCodecBadge(track);
  const readyTrack = onDemand?.upgradeStatus === "ready" ? onDemand.upgradedTrack : undefined;
  const formatLabel = onDemand
    ? readyTrack
      ? `Switch to ${readyTrack.codec.trim().toUpperCase()}`
      : `YouTube · ${onDemand.streamCodec.trim().toUpperCase()}`
    : codec;

  return (
    <div className={state.audio.isPlaying ? "timeline playing" : "timeline"}>
      <Scrubber
        label="Seek"
        max={duration}
        value={position}
        disabled={!state.currentTrack || !duration}
        waveformSeed={`${track.id}:${duration}`}
        seekbarStyle={seekbarStyle}
        playing={state.audio.isPlaying}
        step={1000}
        valueText={duration ? formatDuration(position) : "--:--"}
        formatTooltip={formatDuration}
        onChange={(ms) => player.seekTo(ms)}
      />
      <div className="times">
        <time>{formatDuration(position)}</time>
        {onDemand ? (
          <button
            type="button"
            className={"format format-button" + (readyTrack ? " ready" : "")}
            aria-expanded={readyTrack ? undefined : sourceAnchor !== null}
            onClick={(event) => {
              if (readyTrack) {
                setSourceAnchor(null);
                void player.switchOnDemandToLibrary(track.id);
                return;
              }
              const target = event.currentTarget;
              setSourceAnchor((current) => (current ? null : target));
            }}
          >
            {readyTrack && <Sparkles size={12} />}
            <span>{formatLabel}</span>
          </button>
        ) : (
          codec && <span className="format">{codec}</span>
        )}
        <button
          type="button"
          className="time-toggle"
          disabled={!duration}
          aria-label={showRemaining ? "Show total duration" : "Show remaining time"}
          onClick={() => setShowRemaining((prev) => !prev)}
        >
          <time>
            {duration
              ? showRemaining
                ? `-${formatDuration(remaining)}`
                : formatDuration(duration)
              : "--:--"}
          </time>
        </button>
      </div>
      {onDemand && sourceAnchor && (
        <Menu title="Audio source" anchor={sourceAnchor} close={() => setSourceAnchor(null)} center>
          <div className="source-menu">
            <h2 className="source-heading">Audio source</h2>
            {readyTrack ? (
              <button
                type="button"
                className="source-switch"
                onClick={() => {
                  setSourceAnchor(null);
                  void player.switchOnDemandToLibrary(track.id);
                }}
              >
                <Sparkles size={15} />
                <span>Switch to {readyTrack.codec.trim().toUpperCase()} in library</span>
              </button>
            ) : (
              <p className="source-status">
                {onDemand.upgradeStatus === "searching"
                  ? "Searching Soulseek for highest-quality match…"
                  : onDemand.upgradeStatus === "downloading"
                    ? `Downloading ${onDemand.upgradeCodec?.toUpperCase() ?? "audio"} from Soulseek…`
                    : onDemand.upgradeStatus === "importing"
                      ? "Applying ReplayGain and importing to library…"
                      : (onDemand.upgradeError ?? "No library upgrade available yet.")}
              </p>
            )}
            {onDemand.youtubeCandidates.length > 0 && (
              <div className="source-candidates">
                <h2 className="source-heading">YouTube match</h2>
                {onDemand.youtubeCandidates.map((candidate) => {
                  const active = candidate.id === onDemand.youtubeVideoId;
                  return (
                    <button
                      type="button"
                      key={candidate.id}
                      className={"menu-item source-candidate" + (active ? " active" : "")}
                      aria-pressed={active}
                      onClick={() => {
                        setSourceAnchor(null);
                        void player.selectOnDemandYoutubeMatch(track.id, candidate.id);
                      }}
                    >
                      {candidate.thumbnailUrl && (
                        <img
                          src={(() => {
                            const coverPath = `/api/discovery/cover?url=${encodeURIComponent(candidate.thumbnailUrl)}`;
                            const acqEnvId = player.getEnvIdForCapability("acquisition");
                            return acqEnvId
                              ? resolveEnvApiUrl(acqEnvId, coverPath)
                              : resolveRemoteApiUrl(coverPath);
                          })()}
                          alt=""
                          loading="lazy"
                        />
                      )}
                      <span className="source-candidate-meta">
                        <strong>{candidate.title}</strong>
                        <small>
                          {candidate.channel}
                          {candidate.durationMs ? ` · ${formatDuration(candidate.durationMs)}` : ""}
                        </small>
                      </span>
                      {active && <Check size={16} className="source-check" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </Menu>
      )}
    </div>
  );
}
const IMMERSIVE_FADE_GRADIENT = `linear-gradient(to bottom, ${computeImmersiveFadeStops(64, 100)
  .map((stop) => {
    const pct = Math.round(stop.alpha * 1000) / 10;
    return `color-mix(in srgb, var(--mist) ${pct}%, transparent) ${Number((stop.location * 100).toFixed(2))}%`;
  })
  .join(", ")})`;

// Use the independent translate property so horizontal movement composes with
// the player's existing cover scale and vertical expansion transform.
function swipeSurface(node: HTMLElement, mode: "sheet" | "mini" | "cover") {
  const sheet = mode === "sheet";
  const mini = mode === "mini";
  const playerRoot = mini ? node.closest<HTMLElement>(".player") : null;
  const miniSkin = playerRoot?.querySelector<HTMLElement>(".mini-skin") ?? null;
  const miniArt = playerRoot?.querySelector<HTMLElement>(".artwork") ?? null;
  const peekViewport = playerRoot?.querySelector<HTMLElement>(".mini-peek-viewport") ?? null;
  const peekTrack = playerRoot?.querySelector<HTMLElement>(".mini-peek-track") ?? null;
  const prevPill = playerRoot?.querySelector<HTMLElement>(".mini-peek-pill.prev") ?? null;
  const nextPill = playerRoot?.querySelector<HTMLElement>(".mini-peek-pill.next") ?? null;
  const target = node;
  const extent = sheet ? node.offsetHeight : node.offsetWidth;
  const stride = extent + (mini ? MINI_PEEK_GAP : COVER_SWIPE_GAP_PX);
  const origin = sheet
    ? node.getBoundingClientRect().top - node.parentElement!.getBoundingClientRect().top
    : parseFloat(target.style.translate) || 0;
  if (sheet) target.style.transition = "none";
  if (mode === "cover") target.dataset.swiping = "true";
  return {
    target,
    mode,
    extent,
    stride,
    origin,
    draw(value: number) {
      if (mini) {
        const px = value + "px 0";
        target.style.translate = px;
        if (miniSkin) miniSkin.style.translate = px;
        if (miniArt) miniArt.style.translate = px;
        if (peekTrack) peekTrack.style.translate = px;
        const dragProgress = clampUnit(Math.abs(value) / Math.max(1, stride));
        const pillOpacity = String(1 - 0.1 * dragProgress);
        target.style.opacity = pillOpacity;
        if (miniSkin) miniSkin.style.opacity = pillOpacity;
        const visible = Math.abs(value) >= 0.5;
        if (peekViewport) {
          peekViewport.style.opacity = visible ? "1" : "0";
          peekViewport.style.visibility = visible ? "visible" : "hidden";
        }
        const incomingScale = 0.94 + 0.06 * dragProgress;
        const incomingOpacity = 0.72 + 0.28 * dragProgress;
        if (prevPill) {
          const activePrev = value > 0;
          prevPill.style.scale = String(activePrev ? incomingScale : 0.94);
          prevPill.style.opacity = String(activePrev ? incomingOpacity : 0.72);
        }
        if (nextPill) {
          const activeNext = value < 0;
          nextPill.style.scale = String(activeNext ? incomingScale : 0.94);
          nextPill.style.opacity = String(activeNext ? incomingOpacity : 0.72);
        }
        return;
      }
      target.style.translate = sheet ? "0 " + value + "px" : value + "px";
      if (mode === "cover") {
        const reveal = clampUnit(Math.abs(value) / Math.max(1, Math.min(stride * 0.48, 184)));
        target.style.setProperty("--peek-reveal", String(reveal));
        target.style.setProperty("--peek-dir", value > 1 ? "prev" : value < -1 ? "next" : "none");
      }
    },
    clear() {
      target.style.removeProperty("translate");
      target.style.removeProperty("transition");
      if (mini) {
        target.style.removeProperty("opacity");
        if (miniSkin) {
          miniSkin.style.removeProperty("translate");
          miniSkin.style.removeProperty("opacity");
        }
        if (miniArt) miniArt.style.removeProperty("translate");
        if (peekTrack) peekTrack.style.removeProperty("translate");
        if (peekViewport) {
          peekViewport.style.opacity = "0";
          peekViewport.style.visibility = "hidden";
        }
        if (prevPill) {
          prevPill.style.removeProperty("scale");
          prevPill.style.removeProperty("opacity");
        }
        if (nextPill) {
          nextPill.style.removeProperty("scale");
          nextPill.style.removeProperty("opacity");
        }
      }
      if (mode === "cover") {
        delete target.dataset.swiping;
        target.style.removeProperty("--peek-reveal");
        target.style.removeProperty("--peek-dir");
      }
    },
  };
}

function settleSwipe(
  surface: ReturnType<typeof swipeSurface>,
  position: number,
  velocity: number,
  dismiss?: () => void,
) {
  const goal = dismiss ? surface.extent : 0;
  const finish = () => {
    if (dismiss) dismiss();
    else surface.clear();
  };
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    finish();
    return;
  }
  let frame = 0;
  let last = performance.now();
  let speed = Math.max(-2500, Math.min(2500, velocity));
  const tick = (now: number) => {
    if (!surface.target.isConnected) return;
    // Small integration steps keep the release stable across refresh rates.
    let remaining = Math.min(0.048, (now - last) / 1000);
    last = now;
    while (remaining > 0) {
      const dt = Math.min(0.006, remaining);
      speed += ((goal - position) * 625 - speed * (dismiss ? 50 : 41)) * dt;
      position += speed * dt;
      remaining -= dt;
    }
    surface.draw(position);
    if (dismiss ? position >= goal - 1 : Math.abs(position) < 0.5 && Math.abs(speed) < 5) finish();
    else frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frame);
    return !!surface.target.style.translate;
  };
}

function useSwipe(
  action:
    | { mode: "sheet"; dismiss: () => void }
    | {
        mode: "mini" | "cover";
        skip: (forward: boolean) => void;
        canNext: boolean;
        canPrevious: boolean;
      },
) {
  const sheet = action.mode === "sheet";
  const mini = action.mode === "mini";
  const stop = useRef<(() => boolean) | undefined>(undefined);
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    last: number;
    position: number;
    tracker: ReturnType<typeof createGestureVelocityTracker>;
    surface?: ReturnType<typeof swipeSurface>;
  } | null>(null);
  const finish = (event: PointerEvent<HTMLElement>, cancel: boolean) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    drag.current = null;
    if (!d.surface) return;
    const rawVel = cancel ? { vx: 0, vy: 0 } : d.tracker.velocity(event.timeStamp);
    const velocity = sheet ? rawVel.vy : rawVel.vx;
    const delta = sheet ? d.position : d.last;
    if (sheet) {
      const distance = Math.abs(delta);
      const flick = distance > 24 && Math.abs(velocity) > 500;
      const threshold = d.surface.extent * 0.36;
      const commit = !cancel && delta > 0 && (flick ? velocity * delta > 0 : distance >= threshold);
      stop.current = settleSwipe(
        d.surface,
        d.position,
        velocity,
        commit ? action.dismiss : undefined,
      );
      return;
    }
    if (mini) {
      const decision = cancel
        ? "none"
        : resolveMiniHorizontalCommit(delta, velocity, action.canNext, action.canPrevious);
      let settleStart = d.position;
      if (decision !== "none") {
        settleStart =
          decision === "next" ? d.position + d.surface.stride : d.position - d.surface.stride;
        d.surface.draw(settleStart);
        action.skip(decision === "next");
      }
      stop.current = settleSwipe(d.surface, settleStart, velocity * 0.3);
      return;
    }
    const coverResult = cancel
      ? { action: "none" as const, releaseVelocity: 0 }
      : resolveCoverHorizontalCommit(
          delta,
          velocity,
          d.surface.extent,
          action.canNext,
          action.canPrevious,
          COVER_SWIPE_GAP_PX,
        );
    let settleStart = d.position;
    if (coverResult.action !== "none") {
      settleStart =
        coverResult.action === "next"
          ? d.position + d.surface.stride
          : d.position - d.surface.stride;
      d.surface.draw(settleStart);
      action.skip(coverResult.action === "next");
    }
    stop.current = settleSwipe(d.surface, settleStart, coverResult.releaseVelocity);
  };
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
      if (event.target.closest(".scroll,.overlay,button:not(.entry),[role=slider],input")) return;
      const tracker = createGestureVelocityTracker(90);
      tracker.reset(event.clientX, event.clientY, event.timeStamp);
      drag.current = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        last: 0,
        position: 0,
        tracker,
      };
      // Catch a returning cover or closing sheet on contact. Waiting until
      // the first move lets a fast spring slide out from under the pointer.
      if (stop.current?.()) {
        const surface = swipeSurface(event.currentTarget, action.mode);
        drag.current.surface = surface;
        drag.current.position = surface.origin;
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const d = drag.current;
      if (!d || d.id !== event.pointerId) return;
      const dx = event.clientX - d.x;
      const dy = event.clientY - d.y;
      const delta = sheet ? dy : dx;
      if (!d.surface) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 5) return;
        const horizontal = Math.abs(dx) > Math.abs(dy);
        if (horizontal === sheet) {
          // The parent player owns vertical expansion and minimization.
          drag.current = null;
          return;
        }
        d.surface = swipeSurface(event.currentTarget, action.mode);
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      event.stopPropagation();
      d.tracker.push(event.clientX, event.clientY, event.timeStamp);
      d.last = delta;
      const offset = d.surface.origin + delta;
      if (mini) {
        d.position = resolveMiniHorizontalOffset(offset, action.canNext, action.canPrevious);
      } else if (action.mode === "cover") {
        d.position = resolveCoverHorizontalOffset(
          offset,
          d.surface.extent,
          action.canNext,
          action.canPrevious,
          COVER_SWIPE_GAP_PX,
        ).offset;
      } else {
        const blocked = offset < 0;
        d.position = blocked ? offset / (1 + Math.abs(offset) / 32) : offset;
      }
      d.surface.draw(d.position);
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event, false),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
    onLostPointerCapture(event: PointerEvent<HTMLElement>) {
      if (event.target === event.currentTarget) finish(event, true);
    },
  };
}

function Sheet({ state, track, mobile, layer, back, onGroup, clearQueue }: Props) {
  const swipe = useSwipe({ mode: "sheet", dismiss: back });
  const titleLongPress = createLongPressHandlers(() => copyToClipboard(track.title));
  const artistLongPress = createLongPressHandlers(() => copyToClipboard(formatTrackArtist(track)));
  return (
    <section {...swipe} className="sheet" aria-label={layer ?? undefined}>
      <div className="track-head">
        <button className="icon" aria-label="Back to cover" onClick={back}>
          <ChevronDown />
        </button>
        <button className="entry" onClick={back}>
          <CoverArt track={track} />
          <span className="meta">
            <strong {...titleLongPress}>{track.title}</strong>
            <small {...artistLongPress}>{formatTrackArtist(track)}</small>
          </span>
        </button>
        <div className="sheet-controls">
          {mobile && (
            <button
              className="icon"
              aria-label="Previous"
              disabled={!state.currentTrack}
              onClick={() => player.playPrevious()}
            >
              <SkipBack fill="currentColor" />
            </button>
          )}
          <PlayButton state={state} />
          <button
            className="icon"
            aria-label="Next"
            disabled={state.queueIndex >= state.queue.length - 1 && state.repeatMode !== "all"}
            onClick={() => player.advanceNext()}
          >
            <SkipForward fill="currentColor" />
          </button>
        </div>
      </div>
      <div className="sheet-body">
        <div className="sheet-art" aria-hidden="true">
          <div className="sheet-art-frame">
            <CoverArt track={track} large />
          </div>
          <span className="meta">
            <strong>{track.title}</strong>
            <small>{formatTrackArtist(track)}</small>
          </span>
        </div>
        <div className="sheet-panel">
          {layer === "Lyrics" ? (
            <KaraokeLyrics key={track.id} state={state} />
          ) : (
            <Queue state={state} clearQueue={clearQueue} onAlbum={(t) => onGroup("album", t)} />
          )}
        </div>
      </div>
    </section>
  );
}
export function Listen(props: Props) {
  const { state, track, mobile, full, layer, back, expand, onGroup, onLayer, onSong } = props;
  const prefs = useSyncExternalStore(subscribeWebPlayerPrefs, getWebPlayerPrefsSnapshot);
  const tapOrigin = useRef<{ readonly x: number; readonly y: number; readonly id: number } | null>(
    null,
  );
  const lastArtworkTap = useRef<{
    readonly side: "left" | "right";
    readonly timeMs: number;
    readonly x: number;
    readonly y: number;
    readonly comboActive: boolean;
  } | null>(null);
  const seekFeedbackTimer = useRef<number | null>(null);
  const expandedRef = useRef<HTMLDivElement>(null);
  const miniGlassRef = useRef<HTMLDivElement>(null);
  const openMiniRef = useRef<HTMLButtonElement>(null);
  const prevExpandedRef = useRef(mobile && full);
  const [seekFeedback, setSeekFeedback] = useState<"back" | "forward" | null>(null);
  const [motionAnimating, setMotionAnimating] = useState(false);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clear tap-seek indicator timer on unmount
  useEffect(
    () => () => {
      if (seekFeedbackTimer.current !== null) {
        window.clearTimeout(seekFeedbackTimer.current);
      }
    },
    [],
  );
  const favorite = state.favoriteIds.has(track.id);
  const hasArtwork = Boolean(track.coverHash || player.getOnDemandCoverUrl(track.id));
  const effectiveArtworkStyle = resolveEffectiveArtworkStyle(prefs.artworkStyle, {
    album: track.album,
    artist: track.artist,
    title: track.title,
    hasArtwork,
  });
  const adjacent = state.currentTrack
    ? resolveAdjacentQueueTracks(state.queue, state.queueIndex, state.repeatMode)
    : { prevTrack: null, prevIndex: null, nextTrack: state.tracks[1] ?? null, nextIndex: null };
  const prevTrack = adjacent.prevTrack ?? undefined;
  const nextTrack = adjacent.nextTrack ?? undefined;
  const canNext = !!nextTrack;
  const canPrevious = !!prevTrack || !!state.currentTrack;
  const skip = (forward: boolean) => {
    if (!forward) {
      if (state.currentTrack) player.playPrevious();
    } else if (canNext) {
      if (state.currentTrack) player.advanceNext();
      else void player.playFromList(state.tracks, 1);
    }
  };
  const queue = () => onLayer("Up next");
  const events = usePlayerMotion(mobile, full, expand, back, queue, skip, setMotionAnimating);
  const coverSwipe = useSwipe({ mode: "cover", skip, canNext, canPrevious });
  const miniSwipe = useSwipe({ mode: "mini", skip, canNext, canPrevious });
  const mini = mobile && !full;
  const immersive = !mini && !layer && effectiveArtworkStyle === "immersive";
  const miniGlass = useMaterialGlassFilter(miniGlassRef, mini, 24);
  const transportGlassActive = !mini && !layer && !motionAnimating;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize focus when expanding or collapsing the mobile Now Playing surface so assistive tech and Android WebView refresh the active subtree
  useEffect(() => {
    const isExpanded = mobile && full;
    const wasExpanded = prevExpandedRef.current;
    prevExpandedRef.current = isExpanded;
    if (!mobile || isExpanded === wasExpanded) return;
    if (isExpanded && !layer) {
      const frame = window.requestAnimationFrame(() => {
        expandedRef.current
          ?.querySelector<HTMLButtonElement>(".main-key")
          ?.focus({ preventScroll: true });
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (!isExpanded) {
      const active = document.activeElement;
      if (active === document.body || (active && expandedRef.current?.contains(active))) {
        const frame = window.requestAnimationFrame(() => {
          openMiniRef.current?.focus({ preventScroll: true });
        });
        return () => window.cancelAnimationFrame(frame);
      }
    }
  }, [mobile, full, layer]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- refresh Media Session artwork when the mobile mini player expands or minimizes and when cover URLs resolve
  useEffect(() => {
    player.refreshMediaSessionArtwork();
    return subscribeCoverUrls(() => {
      player.refreshMediaSessionArtwork();
    });
  }, [mini, track.id]);
  const handleArtworkPointerDown = (event: PointerEvent<HTMLElement>) => {
    coverSwipe.onPointerDown(event);
    if (!prefs.tapArtworkSideToSeek || !event.isPrimary || event.button !== 0) return;
    tapOrigin.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
  };
  const handleArtworkPointerUp = (event: PointerEvent<HTMLElement>) => {
    coverSwipe.onPointerUp(event);
    const origin = tapOrigin.current;
    tapOrigin.current = null;
    if (!origin || origin.id !== event.pointerId || !prefs.tapArtworkSideToSeek) return;
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >= 8) {
      lastArtworkTap.current = null;
      return;
    }
    const duration = currentDuration(state, track);
    if (!state.currentTrack || duration <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    if (ratio > 0.32 && ratio < 0.68) {
      lastArtworkTap.current = null;
      return;
    }
    const side: "left" | "right" = ratio <= 0.32 ? "left" : "right";
    const nowMs = performance.now();
    const prevTap = lastArtworkTap.current;
    const sameSide = prevTap !== null && prevTap.side === side;
    const elapsedMs = prevTap !== null ? nowMs - prevTap.timeMs : Number.POSITIVE_INFINITY;
    const withinDoubleTapSlop =
      prevTap !== null && Math.hypot(event.clientX - prevTap.x, event.clientY - prevTap.y) <= 64;
    const shouldSeek =
      (sameSide && prevTap.comboActive && elapsedMs >= 0 && elapsedMs <= 650) ||
      (sameSide &&
        !prevTap.comboActive &&
        elapsedMs >= 0 &&
        elapsedMs <= 320 &&
        withinDoubleTapSlop);
    lastArtworkTap.current = {
      side,
      timeMs: nowMs,
      x: event.clientX,
      y: event.clientY,
      comboActive: shouldSeek,
    };
    if (!shouldSeek) return;
    const deltaMs = side === "left" ? -10_000 : 10_000;
    const currentPos = player.getClockSnapshot().positionMs;
    const nextPos = Math.max(0, Math.min(duration, currentPos + deltaMs));
    player.seekTo(nextPos);
    setSeekFeedback(deltaMs < 0 ? "back" : "forward");
    if (seekFeedbackTimer.current !== null) {
      window.clearTimeout(seekFeedbackTimer.current);
    }
    seekFeedbackTimer.current = window.setTimeout(() => {
      seekFeedbackTimer.current = null;
      setSeekFeedback(null);
    }, 650);
  };
  const artwork = (
    <div
      {...coverSwipe}
      onPointerDown={handleArtworkPointerDown}
      onPointerUp={handleArtworkPointerUp}
      className="artwork"
      inert={mini || !!layer}
      aria-hidden={mini || !!layer || undefined}
    >
      {prevTrack && (
        <div className="peek-cover prev" aria-hidden="true">
          <CoverArt track={prevTrack} large defer={mini} />
        </div>
      )}
      <div className="artwork-frame">
        <CoverArt track={track} large={!mini} />
      </div>
      {nextTrack && (
        <div className="peek-cover next" aria-hidden="true">
          <CoverArt track={nextTrack} large defer={mini} />
        </div>
      )}
      {seekFeedback && (
        <span className={"artwork-seek-badge " + seekFeedback} aria-hidden="true">
          {seekFeedback === "back" ? "-10s" : "+10s"}
        </span>
      )}
    </div>
  );
  const titleLongPress = createLongPressHandlers(() => copyToClipboard(track.title));
  const artistLongPress = createLongPressHandlers(() => copyToClipboard(formatTrackArtist(track)));
  const albumLongPress = createLongPressHandlers(() => copyToClipboard(track.album));
  const info = (
    <span className="meta">
      <strong {...titleLongPress}>{track.title}</strong>
      <small {...artistLongPress}>{formatTrackArtist(track)}</small>
    </span>
  );
  return (
    <section
      {...events}
      className={"player" + (mini ? " minimized" : "") + (immersive ? " immersive" : "")}
      aria-label={mini ? "Mini player" : "Now Playing"}
    >
      <div className="sheet-bg" inert={!!layer}>
        {effectiveArtworkStyle === "immersive" && (
          <div className="immersive-bg" aria-hidden="true">
            <CoverArt track={track} large />
            <div className="immersive-scrim-top" />
            <div className="immersive-veil" style={{ background: IMMERSIVE_FADE_GRADIENT }} />
          </div>
        )}
        <div className="haze" />
      </div>
      {mobile && (
        <>
          <div
            ref={miniGlassRef}
            className={"mini-skin" + (mini && miniGlass.filterUrl ? " has-refraction" : "")}
            style={
              mini && miniGlass.filterUrl
                ? {
                    backdropFilter: miniGlass.filterUrl,
                    WebkitBackdropFilter: miniGlass.filterUrl,
                  }
                : undefined
            }
            aria-hidden="true"
          >
            <div
              className="glass-tint"
              style={
                miniGlass.tintMaskUrl
                  ? {
                      WebkitMaskImage: `url(${miniGlass.tintMaskUrl})`,
                      maskImage: `url(${miniGlass.tintMaskUrl})`,
                      WebkitMaskSize: "100% 100%",
                      maskSize: "100% 100%",
                    }
                  : undefined
              }
            />
            {miniGlass.specularUrl && (
              <img
                className="glass-specular"
                src={miniGlass.specularUrl}
                alt=""
                draggable={false}
              />
            )}
          </div>
          {miniGlass.filterDef}
          <div className="mini-peek-viewport" aria-hidden="true">
            <div className="mini-peek-track">
              {prevTrack && (
                <div className="mini-peek-pill prev">
                  <span className="meta">
                    <strong>{prevTrack.title}</strong>
                    <small>{formatTrackArtist(prevTrack)}</small>
                  </span>
                  <span className="mini-peek-art">
                    <CoverArt track={prevTrack} defer={false} />
                  </span>
                </div>
              )}
              {nextTrack && (
                <div className="mini-peek-pill next">
                  <span className="mini-peek-art">
                    <CoverArt track={nextTrack} defer={false} />
                  </span>
                  <span className="meta">
                    <strong>{nextTrack.title}</strong>
                    <small>{formatTrackArtist(nextTrack)}</small>
                  </span>
                </div>
              )}
            </div>
          </div>
        </>
      )}
      {mobile && (
        <div {...miniSwipe} className="mini" inert={!mini} aria-hidden={!mini || undefined}>
          {mini && <MiniProgress key={track.id} state={state} track={track} />}
          <button
            ref={openMiniRef}
            className="entry open"
            aria-label={"Open Now Playing, " + track.title}
            onClick={expand}
          >
            <span className="mini-space" />
            {info}
          </button>
          <PlayButton state={state} />
        </div>
      )}
      <div
        ref={expandedRef}
        className="expanded"
        inert={mini || !!layer}
        aria-hidden={mini || !!layer || undefined}
      >
        <div className="main-part">
          <div className="spot-box">
            <div className="spot">{!mobile && artwork}</div>
          </div>
          <div className="title-row">
            <div className="meta">
              <strong
                className={track.title.length > 12 ? "song-text long" : "song-text"}
                title={track.title}
                {...titleLongPress}
              >
                {track.title}
              </strong>
              <div className="byline">
                <button
                  className="artist"
                  {...artistLongPress}
                  onClick={() => onGroup("artist", track, trackArtists(track)[0])}
                >
                  <span className="truncate">{formatTrackArtist(track)}</span>
                </button>
              </div>
              {track.album.trim() ? (
                <button
                  className="album-link"
                  title={track.album}
                  aria-label={"View " + track.album}
                  {...albumLongPress}
                  onClick={() => onGroup("album", track)}
                >
                  <span className="truncate">{track.album}</span>
                </button>
              ) : (
                <span className="album-link-spacer" aria-hidden="true" />
              )}
            </div>
            <button
              className="heart-btn"
              aria-label={favorite ? "Remove from favorites" : "Add to favorites"}
              aria-pressed={favorite}
              onClick={() => void player.toggleFavorite(track.id)}
            >
              <Heart fill={favorite ? "currentColor" : "none"} />
            </button>
            <button className="icon words" aria-label="Lyrics" onClick={() => onLayer("Lyrics")}>
              <MessageSquareText />
            </button>
            <button
              className="icon"
              aria-label="Track actions"
              aria-haspopup="dialog"
              onClick={(e) => onSong(track, e.currentTarget)}
            >
              <Ellipsis />
            </button>
          </div>
        </div>
        {mini ? (
          <div className="timeline" />
        ) : (
          <Timeline state={state} track={track} seekbarStyle={prefs.seekbarStyle} />
        )}
        <div className="transport">
          <button
            className="icon"
            aria-label={
              state.shuffleBypassedTiering
                ? "Shuffle on without tiering"
                : "Shuffle (hold or right-click to ignore tiering)"
            }
            title="Shuffle (hold or right-click to ignore tiering)"
            aria-pressed={state.shuffle}
            data-bypass-tiering={state.shuffleBypassedTiering ? "true" : undefined}
            {...createLongPressHandlers(() => player.toggleShuffle({ ignoreTiering: true }))}
            onClick={() => player.toggleShuffle()}
          >
            <Shuffle />
          </button>
          <div className="group-keys">
            <MaterialGlassButton
              active={transportGlassActive}
              className="side-key"
              ariaLabel="Previous"
              disabled={!state.currentTrack}
              radius="pill"
              darkTintAlpha={0.9}
              lightTintAlpha={0.92}
              specGain={0.22}
              bevelRatio={0.12}
              tintEdgeDrop={0.04}
              onClick={() => skip(false)}
            >
              <SkipBack fill="currentColor" />
            </MaterialGlassButton>
            <PlayButton state={state} big glassActive={transportGlassActive} />
            <MaterialGlassButton
              active={transportGlassActive}
              className="side-key"
              ariaLabel="Next"
              disabled={!canNext}
              radius="pill"
              darkTintAlpha={0.9}
              lightTintAlpha={0.92}
              specGain={0.22}
              bevelRatio={0.12}
              tintEdgeDrop={0.04}
              onClick={() => skip(true)}
            >
              <SkipForward fill="currentColor" />
            </MaterialGlassButton>
          </div>
          <button
            className="icon"
            aria-label={"Repeat " + state.repeatMode}
            aria-pressed={state.repeatMode !== "off"}
            onClick={() => player.cycleRepeatMode()}
          >
            {state.repeatMode === "one" ? <Repeat1 /> : <Repeat />}
          </button>
        </div>
        <button className="pull" onClick={queue}>
          <ChevronUp />
          Up next
        </button>
      </div>
      {mobile && artwork}
      {layer && <Sheet {...props} />}
    </section>
  );
}
