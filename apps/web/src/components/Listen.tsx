import type { Track } from "@grace/contracts";
import {
  AudioLines,
  ChevronDown,
  ChevronUp,
  Disc3,
  Ellipsis,
  Headphones,
  Heart,
  MessageSquareText,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
} from "lucide-react";
import { useLayoutEffect, useRef, useSyncExternalStore, type PointerEvent } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";
import { formatDuration } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { KaraokeLyrics } from "./KaraokeLyrics.tsx";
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
  onGroup: (kind: "album" | "artist", track: Track) => void;
  onSong: (track: Track, anchor: HTMLElement) => void;
  onSettings: (anchor: HTMLElement) => void;
}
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
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- interpolate the low-frequency mini clock on the compositor, resyncing after a seek or rate change
  useLayoutEffect(() => {
    if (
      !isPlaying ||
      !duration ||
      fraction >= 1 ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const progress = fill.current!.animate(
      [{ transform: "scaleX(" + fraction + ")" }, { transform: "scaleX(1)" }],
      { duration: (duration - positionMs) / playbackRate, fill: "forwards" },
    );
    return () => progress.cancel();
  }, [isPlaying, duration, fraction, positionMs, playbackRate]);
  return (
    <span className="mini-progress" aria-hidden="true">
      <span ref={fill} style={{ transform: "scaleX(" + fraction + ")" }} />
    </span>
  );
}
function Timeline({ state, track }: { state: GracePlayerState; track: Track }) {
  const clock = useSyncExternalStore(player.timeline, player.getClockSnapshot);
  const duration = (state.currentTrack && state.audio.durationMs) || track.durationMs;
  const position = state.currentTrack ? clock.positionMs : 0;
  return (
    <div className={state.audio.isPlaying ? "timeline playing" : "timeline"}>
      <Scrubber
        label="Seek"
        max={duration}
        value={position}
        disabled={!state.currentTrack || !duration}
        alwaysShowThumb
        step={1000}
        valueText={duration ? formatDuration(position) : "--:--"}
        formatTooltip={formatDuration}
        onChange={(ms) => player.seekTo(ms)}
      />
      <div className="times">
        <time>{formatDuration(position)}</time>
        <time>{duration ? formatDuration(duration) : "--:--"}</time>
      </div>
    </div>
  );
}
// Use the independent translate property so horizontal movement composes with
// the player's existing cover scale and vertical expansion transform.
function swipeSurface(node: HTMLElement, sheet: boolean) {
  const target = node.classList.contains("mini") ? node.closest<HTMLElement>(".player")! : node;
  const extent = sheet ? node.offsetHeight : node.offsetWidth;
  const origin = sheet
    ? node.getBoundingClientRect().top - node.parentElement!.getBoundingClientRect().top
    : parseFloat(target.style.translate) || 0;
  if (sheet) target.style.transition = "none";
  return {
    target,
    extent,
    origin,
    draw(value: number) {
      target.style.translate = sheet ? "0 " + value + "px" : value + "px";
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
    | { dismiss: () => void }
    | { skip: (forward: boolean) => void; canNext: boolean; canPrevious: boolean },
) {
  const sheet = "dismiss" in action;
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
    const flick = distance > 32 && Math.abs(velocity) > (sheet ? 500 : 900);
    const commit =
      !cancel &&
      (!sheet || delta > 0) &&
      (flick ? velocity * delta > 0 : distance >= d.surface.extent * (sheet ? 0.36 : 0.21));
    if (!sheet && commit) action.skip(delta < 0);
    stop.current = settleSwipe(
      d.surface,
      d.position,
      velocity,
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
        const surface = swipeSurface(event.currentTarget, sheet);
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
        d.surface = swipeSurface(event.currentTarget, sheet);
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      event.stopPropagation();
      const dt = event.timeStamp - d.time;
      if (dt > 0) d.velocity = 0.3 * d.velocity + (700 * (delta - d.last)) / dt;
      d.last = delta;
      d.time = event.timeStamp;
      const offset = d.surface.origin + delta;
      const blocked = sheet ? offset < 0 : offset < 0 ? !action.canNext : !action.canPrevious;
      d.position = blocked ? offset / (1 + Math.abs(offset) / 32) : offset;
      d.surface.draw(d.position);
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event, false),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
    onLostPointerCapture(event: PointerEvent<HTMLElement>) {
      if (event.target === event.currentTarget) finish(event, true);
    },
  };
}

function Sheet({ state, track, layer, back, onGroup, clearQueue }: Props) {
  const swipe = useSwipe({ dismiss: back });
  return (
    <section {...swipe} className="sheet" aria-label={layer ?? undefined}>
      <div className="track-head">
        <button className="icon" aria-label="Back to cover" onClick={back}>
          <ChevronDown />
        </button>
        <button className="entry" onClick={back}>
          <CoverArt track={track} />
          <span className="meta">
            <strong>{track.title}</strong>
            <small>{track.artist}</small>
          </span>
        </button>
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
      {layer === "Lyrics" ? (
        <KaraokeLyrics key={track.id} state={state} />
      ) : (
        <Queue state={state} clearQueue={clearQueue} onAlbum={(t) => onGroup("album", t)} />
      )}
    </section>
  );
}
export function Listen(props: Props) {
  const { state, track, mobile, full, layer, back, expand, onGroup, onLayer, onSong, onSettings } =
    props;
  const favorite = state.favoriteIds.has(track.id);
  const canNext = state.currentTrack
    ? state.queueIndex < state.queue.length - 1 || state.repeatMode === "all"
    : state.tracks.length > 1;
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
  const tracks = { skip, canNext, canPrevious: !!state.currentTrack };
  const coverSwipe = useSwipe(tracks);
  const miniSwipe = useSwipe(tracks);
  const mini = mobile && !full;
  const artwork = (
    <div {...coverSwipe} className="artwork" inert={mini || !!layer} aria-hidden={mini || !!layer}>
      <CoverArt track={track} large />
      <button
        className="heart glass primary"
        aria-label={favorite ? "Remove from favorites" : "Add to favorites"}
        aria-pressed={favorite}
        onClick={() => void player.toggleFavorite(track.id)}
      >
        <Heart fill={favorite ? "currentColor" : "none"} />
      </button>
    </div>
  );
  const info = (
    <span className="meta">
      <strong>{track.title}</strong>
      <small>{track.artist}</small>
    </span>
  );
  return (
    <section
      {...events}
      className={"player" + (mini ? " minimized" : "")}
      aria-label={mini ? "Mini player" : "Now Playing"}
    >
      <div className="skin glass" inert={!!layer}>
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
        <div className="player-head">
          {mobile ? (
            <button className="icon" aria-label="Minimize player" onClick={back}>
              <ChevronDown />
            </button>
          ) : (
            <span className="icon" />
          )}
          <button
            className="album-link"
            title={track.album}
            aria-label={"View " + track.album}
            onClick={() => onGroup("album", track)}
          >
            <Disc3 />
            <span className="truncate">{track.album}</span>
          </button>
          <button
            className="icon"
            aria-label="Audio and playback"
            aria-haspopup="dialog"
            onClick={(e) => onSettings(e.currentTarget)}
          >
            <Headphones />
          </button>
        </div>
        <div className="main-part">
          <div className="spot">{!mobile && artwork}</div>
          <div className="title-row">
            <div className="meta">
              <strong
                className={track.title.length > 12 ? "song-text long" : "song-text"}
                title={track.title}
              >
                {track.title}
              </strong>
              <div className="byline">
                <button className="artist" onClick={() => onGroup("artist", track)}>
                  <span className="truncate">{track.artist}</span>
                </button>
                <button
                  className="format"
                  aria-label="Source quality and playback"
                  onClick={(e) => onSettings(e.currentTarget)}
                >
                  <AudioLines />
                  {track.codec.toUpperCase()}
                </button>
              </div>
            </div>
            <button className="icon words" aria-label="Lyrics" onClick={() => onLayer("Lyrics")}>
              <MessageSquareText />
            </button>
            <button
              className="glass fab"
              aria-label="Track actions"
              aria-haspopup="dialog"
              onClick={(e) => onSong(track, e.currentTarget)}
            >
              <Ellipsis />
            </button>
          </div>
        </div>
        {mini ? <div className="timeline" /> : <Timeline state={state} track={track} />}
        <div className="transport">
          <button
            className="icon"
            aria-label="Shuffle"
            aria-pressed={state.shuffle}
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
