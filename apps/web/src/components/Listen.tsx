import {
  formatDuration,
  resolveEffectiveArtworkStyle,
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
function formatCodecBadge(track: Track): string {
  const parts: string[] = [];
  const codec = track.codec.trim().toUpperCase();
  if (codec) parts.push(codec);
  if (track.bitDepth && track.bitDepth > 0) parts.push(`${track.bitDepth}-bit`);
  if (track.sampleRateHz && track.sampleRateHz > 0) {
    const khz = track.sampleRateHz / 1000;
    const formatted = Number.isInteger(khz) ? String(khz) : khz.toFixed(1);
    parts.push(`${formatted} kHz`);
  }
  return parts.join(" · ");
}
const currentDuration = (state: GracePlayerState, track: Track) =>
  (state.currentTrack && state.audio.durationMs) || track.durationMs;
function PlayButton({ state, big = false }: { state: GracePlayerState; big?: boolean }) {
  const active = state.audio.isPlaying || state.audio.isLoading;
  const Icon = active ? Pause : Play;
  return (
    <button
      className={big ? "glass primary main-key" + (active ? "" : " paused") : "icon play"}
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
  const running = useRef<{
    anim: Animation;
    trackId: string;
    startPosMs: number;
    startedAt: number;
    rate: number;
    duration: number;
  } | null>(null);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- drive compositor progress smoothly without cancelling on every 1-second clock tick
  useLayoutEffect(() => {
    const el = fill.current;
    if (!el) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!isPlaying || !duration || fraction >= 1 || reduced) {
      running.current?.anim.cancel();
      running.current = null;
      el.style.transform = "scaleX(" + fraction + ")";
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
    current?.anim.cancel();
    const anim = el.animate(
      [{ transform: "scaleX(" + fraction + ")" }, { transform: "scaleX(1)" }],
      {
        duration: Math.max(16, (duration - positionMs) / playbackRate),
        fill: "forwards",
      },
    );
    running.current = {
      anim,
      trackId: track.id,
      startPosMs: positionMs,
      startedAt: performance.now(),
      rate: playbackRate,
      duration,
    };
  }, [track.id, isPlaying, duration, fraction, positionMs, playbackRate]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- cancel the active Web Animation when the mini progress bar unmounts
  useEffect(
    () => () => {
      running.current?.anim.cancel();
      running.current = null;
    },
    [],
  );
  return (
    <span className="mini-progress" aria-hidden="true">
      <span ref={fill} style={{ transform: "scaleX(" + fraction + ")" }} />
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
const COVER_SWIPE_GAP_PX = 20;

function rubberBand(distance: number, maxTravel: number) {
  if (distance === 0 || maxTravel <= 0) return 0;
  const sign = distance >= 0 ? 1 : -1;
  return sign * maxTravel * (1 - Math.exp(-Math.abs(distance) / (maxTravel * 1.15)));
}

// Use the independent translate property so horizontal movement composes with
// the player's existing cover scale and vertical expansion transform.
function swipeSurface(node: HTMLElement, mode: "sheet" | "mini" | "cover") {
  const sheet = mode === "sheet";
  const target = mode === "mini" ? node.closest<HTMLElement>(".player")! : node;
  const extent = sheet ? node.offsetHeight : node.offsetWidth;
  const stride = extent + COVER_SWIPE_GAP_PX;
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
      target.style.translate = sheet ? "0 " + value + "px" : value + "px";
      if (mode === "cover") {
        const reveal = Math.min(1, Math.abs(value) / stride);
        target.style.setProperty("--peek-reveal", String(reveal));
        target.style.setProperty("--peek-dir", value > 1 ? "prev" : value < -1 ? "next" : "none");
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
    else {
      surface.target.style.removeProperty("translate");
      surface.target.style.removeProperty("transition");
      if (surface.mode === "cover") {
        delete surface.target.dataset.swiping;
        surface.target.style.removeProperty("--peek-reveal");
        surface.target.style.removeProperty("--peek-dir");
      }
    }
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
    time: number;
    velocity: number;
    position: number;
    surface?: ReturnType<typeof swipeSurface>;
  } | null>(null);
  const finish = (event: PointerEvent<HTMLElement>, cancel: boolean) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    drag.current = null;
    if (!d.surface) return;
    const velocity = cancel || event.timeStamp - d.time > 90 ? 0 : d.velocity;
    const delta = sheet ? d.position : d.last;
    const distance = Math.abs(delta);
    const flick = distance > 24 && Math.abs(velocity) > (sheet ? 500 : mini ? 600 : 750);
    const threshold = sheet
      ? d.surface.extent * 0.36
      : mini
        ? 44
        : Math.min(96, d.surface.extent * 0.24);
    const allowed = sheet ? delta > 0 : delta < 0 ? action.canNext : action.canPrevious;
    const commit = !cancel && allowed && (flick ? velocity * delta > 0 : distance >= threshold);
    let settleStart = d.position;
    if (!sheet && commit) {
      if (action.mode === "cover") {
        const stride = d.surface.stride;
        settleStart = delta < 0 ? d.position + stride : d.position - stride;
        d.surface.draw(settleStart);
      }
      action.skip(delta < 0);
    }
    stop.current = settleSwipe(
      d.surface,
      settleStart,
      mini ? velocity * 0.25 : velocity,
      sheet && commit ? action.dismiss : undefined,
    );
  };
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
      if (event.target.closest(".scroll,.overlay,button:not(.entry),[role=slider],input")) return;
      drag.current = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        last: 0,
        time: event.timeStamp,
        velocity: 0,
        position: 0,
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
      const dt = event.timeStamp - d.time;
      if (dt > 0) d.velocity = 0.3 * d.velocity + (700 * (delta - d.last)) / dt;
      d.last = delta;
      d.time = event.timeStamp;
      const offset = d.surface.origin + delta;
      const blocked = sheet ? offset < 0 : offset < 0 ? !action.canNext : !action.canPrevious;
      if (mini) {
        d.position = rubberBand(offset, blocked ? 18 : 52);
      } else if (action.mode === "cover") {
        const stride = d.surface.stride;
        d.position = blocked ? rubberBand(offset, 42) : Math.max(-stride, Math.min(stride, offset));
      } else {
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
      <div className="sheet-body">
        {!mobile && (
          <div className="sheet-art" aria-hidden="true">
            <div className="sheet-art-frame">
              <CoverArt track={track} large />
            </div>
            <span className="meta">
              <strong>{track.title}</strong>
              <small>{formatTrackArtist(track)}</small>
            </span>
          </div>
        )}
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
  const [seekFeedback, setSeekFeedback] = useState<"back" | "forward" | null>(null);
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
  const prevTrack = state.currentTrack
    ? state.queueIndex > 0
      ? state.queue[state.queueIndex - 1]
      : state.repeatMode === "all" && state.queue.length > 1
        ? state.queue[state.queue.length - 1]
        : undefined
    : undefined;
  const nextTrack = state.currentTrack
    ? state.queueIndex < state.queue.length - 1
      ? state.queue[state.queueIndex + 1]
      : state.repeatMode === "all" && state.queue.length > 1
        ? state.queue[0]
        : undefined
    : state.tracks[1];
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
  const events = usePlayerMotion(mobile, full, expand, back, queue, skip);
  const coverSwipe = useSwipe({ mode: "cover", skip, canNext, canPrevious });
  const miniSwipe = useSwipe({ mode: "mini", skip, canNext, canPrevious });
  const mini = mobile && !full;
  const immersive = !mini && !layer && effectiveArtworkStyle === "immersive";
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
      aria-hidden={mini || !!layer}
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
      <div className="skin glass" inert={!!layer}>
        {effectiveArtworkStyle === "immersive" && !mini && (
          <div className="immersive-bg" aria-hidden="true">
            <CoverArt track={track} large />
          </div>
        )}
        <div className="haze" />
      </div>
      {mobile && (
        <div {...miniSwipe} className="mini" inert={!mini} aria-hidden={!mini}>
          {mini && <MiniProgress key={track.id} state={state} track={track} />}
          <button
            className="entry open"
            aria-label={"Open Now Playing, " + track.title}
            onClick={expand}
          >
            <span className="mini-space" />
            {info}
          </button>
          <PlayButton state={state} />
          <button className="icon" aria-label="Next" disabled={!canNext} onClick={() => skip(true)}>
            <SkipForward fill="currentColor" />
          </button>
        </div>
      )}
      <div className="expanded" inert={mini || !!layer} aria-hidden={mini || !!layer}>
        <div className="main-part">
          <div className="spot">{!mobile && artwork}</div>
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
            <button
              className="glass"
              aria-label="Previous"
              disabled={!state.currentTrack}
              onClick={() => skip(false)}
            >
              <SkipBack fill="currentColor" />
            </button>
            <PlayButton state={state} big />
            <button
              className="glass"
              aria-label="Next"
              disabled={!canNext}
              onClick={() => skip(true)}
            >
              <SkipForward fill="currentColor" />
            </button>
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
