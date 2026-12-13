import type { Track } from "@grace/contracts";
import {
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  Download,
  Heart,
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
import { formatDuration, formatSampleRate } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

export type Page = "Collection" | "Lyrics" | "Queue" | "Offline" | "Playback settings" | "Search";
export type Surface = { state: GracePlayerState; open: (page: Page) => void };

export function Pin({ state, track }: { state: GracePlayerState; track: Track }) {
  const pinned = state.pinned.has(track.id);
  const pending = state.pinning.has(track.id);
  const label = pending ? "Updating pin" : pinned ? "Remove offline pin" : "Pin offline";
  return (
    <button
      className={pinned ? "mint" : ""}
      aria-label={label}
      title={label}
      disabled={pending}
      onClick={() => void player.togglePin(track)}
    >
      {pinned ? <CheckCircle2 /> : <Download />}
    </button>
  );
}
export function PlayButton({ state }: { state: GracePlayerState }) {
  const active = state.audio.isPlaying || state.audio.isLoading;
  const Icon = active ? Pause : Play;
  return (
    <button
      className="play"
      aria-label={active ? "Pause" : "Play"}
      onClick={() => player.togglePlay()}
    >
      <Icon fill="currentColor" />
    </button>
  );
}
function Timeline({ track, state }: { track: Track; state: GracePlayerState }) {
  const clock = useSyncExternalStore(player.timeline, player.getClockSnapshot);
  const duration = state.currentTrack
    ? state.audio.durationMs || track.durationMs
    : track.durationMs;
  const position = state.currentTrack ? clock.positionMs : 0;
  return (
    <div className="timeline">
      <Scrubber
        label="Seek"
        max={duration}
        value={position}
        disabled={!state.currentTrack}
        alwaysShowThumb
        step={1000}
        valueText={formatDuration(position)}
        formatTooltip={formatDuration}
        onChange={(ms) => player.seekTo(ms)}
      />
      <div className="spread">
        <time>{formatDuration(position)}</time>
        <span>
          {[
            track.codec === "flac" ? "FLAC lossless" : track.codec.toUpperCase(),
            track.bitDepth && track.bitDepth + " bit",
            formatSampleRate(track.sampleRateHz),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <time>{formatDuration(duration)}</time>
      </div>
    </div>
  );
}
export function Listen({
  state,
  open,
  full,
  onFull,
  page,
  onAlbum,
  onArtist,
}: Surface & {
  full: boolean;
  onFull: (value: boolean) => void;
  page: Page | null;
  onAlbum: (track: Track) => void;
  onArtist: (track: Track) => void;
}) {
  const origin = useRef<number | null>(null);
  const swiped = useRef(false);
  const track = state.currentTrack ?? state.tracks[0];
  const nextIndex = state.queueIndex + 1;
  const next = state.currentTrack ? state.queue[nextIndex] : state.tracks[1];
  const skip = () =>
    state.currentTrack
      ? void player.playQueueAt(nextIndex)
      : void player.playFromList(state.tracks, 1);
  const favorite = track && state.favoriteIds.has(track.id);
  return (
    <section className="listen" aria-label="Listening sleeve">
      <div className="record">
        {full && (
          <button className="back" onClick={() => onFull(false)}>
            <ArrowLeft />
            Now Playing
          </button>
        )}
        <div className="sleeves">
          <button
            disabled={!track}
            aria-label={full ? "Open album" : "Now Playing"}
            onPointerDown={(event) => {
              swiped.current = false;
              origin.current = event.clientX;
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerCancel={() => {
              origin.current = null;
            }}
            onPointerUp={(event) => {
              if (origin.current === null) return;
              const dx = event.clientX - origin.current;
              origin.current = null;
              if (Math.abs(dx) < event.currentTarget.clientWidth * 0.21) return;
              swiped.current = true;
              if (dx < 0 && next) skip();
              if (dx > 0 && state.queueIndex > 0) void player.playQueueAt(state.queueIndex - 1);
            }}
            onClick={(event) => {
              if (event.detail && swiped.current) return;
              if (full && track) onAlbum(track);
              else onFull(true);
            }}
          >
            <CoverArt track={track} large />
          </button>
          {!full && next && (
            <button className="peek" aria-label={"Play next: " + next.title} onClick={skip}>
              <CoverArt track={next} large />
            </button>
          )}
        </div>
        {track ? (
          <>
            <div className="spread titleline">
              <div className="min-w-0">
                <button className="song" onClick={() => onAlbum(track)}>
                  {track.title}
                </button>
                <button className="artist" onClick={() => onArtist(track)}>
                  {track.artist}
                </button>
              </div>
              <button
                aria-label={favorite ? "Remove from favorites" : "Add to favorites"}
                aria-pressed={favorite}
                onClick={() => void player.toggleFavorite(track.id)}
              >
                <Heart fill={favorite ? "currentColor" : "none"} />
              </button>
            </div>
            <Timeline track={track} state={state} />
            <div className="spread transport">
              {full ? (
                <Pin state={state} track={track} />
              ) : (
                <button
                  title="Shuffle"
                  aria-label="Shuffle"
                  aria-pressed={state.shuffle}
                  onClick={() => player.toggleShuffle()}
                >
                  <Shuffle />
                </button>
              )}
              <button
                aria-label="Previous"
                disabled={!state.currentTrack}
                onClick={() => player.playPrevious()}
              >
                <SkipBack fill="currentColor" />
              </button>
              <PlayButton state={state} />
              <button
                aria-label="Next"
                disabled={!next && state.repeatMode !== "all"}
                onClick={() => (state.currentTrack ? player.advanceNext() : skip())}
              >
                <SkipForward fill="currentColor" />
              </button>
              <button
                aria-label={"Repeat: " + state.repeatMode}
                title={"Repeat: " + state.repeatMode}
                aria-pressed={state.repeatMode !== "off"}
                onClick={() => player.cycleRepeatMode()}
              >
                {state.repeatMode === "one" ? <Repeat1 /> : <Repeat />}
              </button>
            </div>
          </>
        ) : (
          <h2>Your library is quiet</h2>
        )}
        <nav className="spread">
          {(["Collection", "Lyrics", "Queue"] as const).map((label) => (
            <button
              key={label}
              aria-current={label === page ? "page" : undefined}
              onClick={() => open(label)}
            >
              {label}
            </button>
          ))}
        </nav>
        {next && (
          <button className="upnext" onClick={() => (state.currentTrack ? open("Queue") : skip())}>
            <small>Up next</small>
            <CoverArt track={next} />
            <span className="details">
              <strong>{next.title}</strong>
              <small>{next.artist}</small>
            </span>
            <ChevronRight />
          </button>
        )}
      </div>
    </section>
  );
}
