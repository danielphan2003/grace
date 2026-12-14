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
import { useRef, useSyncExternalStore } from "react";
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
function Sheet({ state, track, layer, back, onGroup, clearQueue }: Props) {
  const drag = useRef<{ y: number; time: number } | null>(null);
  return (
    <section
      className="sheet"
      aria-label={layer ?? undefined}
      onPointerDown={(e) => {
        if (
          !e.isPrimary ||
          e.button !== 0 ||
          !(e.target instanceof Element) ||
          e.target.closest(".scroll,.overlay")
        )
          return;
        drag.current = { y: e.clientY, time: e.timeStamp };
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const offset = e.clientY - drag.current.y;
        if (offset < 5 && !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.style.transition = "none";
        e.currentTarget.style.transform = "translateY(" + Math.max(0, offset) + "px)";
      }}
      onPointerCancel={(e) => {
        drag.current = null;
        e.currentTarget.style.cssText = "";
      }}
      onPointerUp={(e) => {
        const start = drag.current;
        if (!start) return;
        drag.current = null;
        const delta = e.clientY - start.y;
        const dismiss =
          delta > e.currentTarget.clientHeight * 0.38 ||
          (delta > 32 && delta / (e.timeStamp - start.time) > 0.5);
        const sheet = e.currentTarget;
        sheet.style.transition = "";
        sheet.style.transform = "";
        if (dismiss) back();
      }}
    >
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
    if (!forward) player.playPrevious();
    else if (canNext) {
      if (state.currentTrack) player.advanceNext();
      else void player.playFromList(state.tracks, 1);
    }
  };
  const queue = () => onLayer("Up next");
  const events = usePlayerMotion(mobile, full, expand, back, queue, skip);
  const mini = mobile && !full;
  const artwork = (
    <div className="artwork" inert={mini || !!layer} aria-hidden={mini || !!layer}>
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
      <div className="skin glass">
        <div className="haze" />
      </div>
      {mobile && (
        <div className="mini" inert={!mini} aria-hidden={!mini}>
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
              <ChevronDown size={26} />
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
