import type { Track } from "@grace/contracts";
import {
  ArrowLeft,
  CheckCircle2,
  Download,
  Heart,
  ListMusic,
  MessageSquareText,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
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
  const pinned = state.pinned.has(track.id);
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
            pinned ? "Pinned" : null,
            track.codec === "flac" ? "FLAC" : track.codec.toUpperCase(),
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
  mobile,
  onFull,
  page,
  onAlbum,
  onArtist,
}: Surface & {
  full: boolean;
  mobile: boolean;
  onFull: (value: boolean) => void;
  page: Page | null;
  onAlbum: (track: Track) => void;
  onArtist: (track: Track) => void;
}) {
  const origin = useRef<number | null>(null);
  const swiped = useRef(false);
  const track = state.currentTrack ?? state.tracks[0];
  const nextIndex = state.queueIndex + 1;
  const upcoming = state.currentTrack
    ? state.queue.slice(nextIndex, nextIndex + 2)
    : state.tracks.slice(1, 3);
  const next = upcoming[0];
  const skipTo = (offset: number) =>
    state.currentTrack
      ? void player.playQueueAt(nextIndex + offset)
      : void player.playFromList(state.tracks, 1 + offset);
  const favorite = track && state.favoriteIds.has(track.id);
  const calmMobileListen = mobile && !full;
  const speed = state.audio.playbackRate;
  const speedLabel = Number.isInteger(speed) ? `${speed}×` : `${speed}×`;

  return (
    <section className="listen" aria-label="Listening sleeve">
      <div className="record">
        {full && (
          <div className="spread full-bar">
            <button className="back" onClick={() => onFull(false)}>
              <ArrowLeft />
              Now Playing
            </button>
            <div className="full-bar-actions">
              <button aria-label="Lyrics" onClick={() => open("Lyrics")}>
                <MessageSquareText />
              </button>
              <button aria-label="Playback settings" onClick={() => open("Playback settings")}>
                <SlidersHorizontal />
              </button>
            </div>
          </div>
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
              if (dx < 0 && next) skipTo(0);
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
            <button
              className="peek"
              aria-label={"Play next: " + next.title}
              onClick={() => skipTo(0)}
            >
              <CoverArt track={next} large />
            </button>
          )}
        </div>
        {track ? (
          <>
            <div className="spread titleline">
              <div className="min-w-0">
                <button
                  className="song"
                  onClick={() => (calmMobileListen ? onFull(true) : onAlbum(track))}
                >
                  {track.title}
                </button>
                <button className="artist" onClick={() => onArtist(track)}>
                  {track.artist}
                </button>
              </div>
              {calmMobileListen ? (
                <PlayButton state={state} />
              ) : (
                <button
                  aria-label={favorite ? "Remove from favorites" : "Add to favorites"}
                  aria-pressed={favorite}
                  onClick={() => void player.toggleFavorite(track.id)}
                >
                  <Heart fill={favorite ? "currentColor" : "none"} />
                </button>
              )}
            </div>
            <Timeline track={track} state={state} />
            {!calmMobileListen && (
              <>
                <div className="spread transport">
                  <Pin state={state} track={track} />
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
                    onClick={() => (state.currentTrack ? player.advanceNext() : skipTo(0))}
                  >
                    <SkipForward fill="currentColor" />
                  </button>
                  <button
                    aria-label="Playback settings"
                    title="Playback settings"
                    aria-current={page === "Playback settings" ? "page" : undefined}
                    onClick={() => open("Playback settings")}
                  >
                    <SlidersHorizontal />
                  </button>
                </div>
                {!mobile && (
                  <nav className="pill-nav" aria-label="Player destinations">
                    <button
                      aria-current={page === "Lyrics" ? "page" : undefined}
                      onClick={() => open("Lyrics")}
                    >
                      <MessageSquareText />
                      Lyrics
                    </button>
                    <button
                      aria-current={page === "Queue" ? "page" : undefined}
                      onClick={() => open("Queue")}
                    >
                      <ListMusic />
                      Queue
                    </button>
                    <button
                      aria-label={`Playback speed ${speedLabel}`}
                      onClick={() => open("Playback settings")}
                    >
                      {speedLabel}
                    </button>
                  </nav>
                )}
              </>
            )}
          </>
        ) : (
          <h2>Your library is quiet</h2>
        )}
        {mobile && (
          <div className="upnext-block">
            <div className="spread upnext-head">
              <h2>Up next</h2>
              <button className="iris" onClick={() => open("Queue")}>
                Queue
              </button>
            </div>
            {upcoming.length === 0 ? (
              <p className="quiet">End of queue</p>
            ) : (
              upcoming.map((item, idx) => (
                <button key={item.id + idx} className="upnext-item" onClick={() => skipTo(idx)}>
                  <CoverArt track={item} />
                  <span className="details">
                    <strong>{item.title}</strong>
                    <small>{item.artist}</small>
                  </span>
                  <time>{formatDuration(item.durationMs)}</time>
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}
