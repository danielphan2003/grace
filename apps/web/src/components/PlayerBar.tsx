import {
  ChevronDown,
  ChevronUp,
  Gauge,
  ListMusic,
  MicVocal,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useState } from "react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import type { ReplayGainMode } from "../audio/WebAudioEngine.ts";
import { formatDuration } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import type { NowPlayingTab } from "./NowPlayingView.tsx";
import { Button } from "./ui/Button.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

export interface PlayerBarProps {
  readonly state: GracePlayerState;
  readonly nowPlayingOpen: boolean;
  readonly activeDesktopTab: NowPlayingTab;
  readonly onOpenNowPlaying: (tab?: NowPlayingTab) => void;
  readonly onToggleNowPlaying: () => void;
  readonly onPlayPrevious: () => void;
  readonly onTogglePlay: () => void;
  readonly onAdvanceNext: () => void;
  readonly onSeekTo: (positionMs: number) => void;
  readonly onSetVolume: (volume: number) => void;
  readonly onToggleShuffle: () => void;
  readonly onCycleRepeat: () => void;
  readonly onCycleReplayGain: () => void;
  readonly onCoverImageLoad: (image: HTMLImageElement) => void;
}

const formatRgShort = (mode: ReplayGainMode): string => {
  if (mode === "track") return "Track";
  if (mode === "album") return "Album";
  return "Off";
};

export function PlayerBar({
  state,
  nowPlayingOpen,
  activeDesktopTab,
  onOpenNowPlaying,
  onToggleNowPlaying,
  onPlayPrevious,
  onTogglePlay,
  onAdvanceNext,
  onSeekTo,
  onSetVolume,
  onToggleShuffle,
  onCycleRepeat,
  onCycleReplayGain,
  onCoverImageLoad,
}: PlayerBarProps) {
  const [preMuteVolume, setPreMuteVolume] = useState(0.85);
  const currentTrack = state.currentTrack;
  const isMuted = state.audio.volume <= 0.001;
  const isCached = currentTrack !== null && state.cachedTrackIds.has(currentTrack.id);
  const canNext =
    currentTrack !== null &&
    (state.shuffle || state.repeatMode !== "off" || state.currentIndex < state.tracks.length - 1);
  const progressPct =
    state.audio.durationMs > 0
      ? Math.min(100, Math.max(0, (state.audio.positionMs / state.audio.durationMs) * 100))
      : 0;

  const toggleMute = () => {
    if (isMuted) {
      onSetVolume(preMuteVolume > 0.05 ? preMuteVolume : 0.8);
    } else {
      setPreMuteVolume(state.audio.volume);
      onSetVolume(0);
    }
  };

  return (
    <>
      {/* Mobile Metrolist / Symfonium Floating Mini-Player */}
      <div className="shrink-0 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-1 md:hidden">
        <div className="overflow-hidden rounded-2xl border border-white/[0.1] bg-[#18181d] shadow-[0_14px_40px_rgba(0,0,0,0.65)]">
          <div className="flex items-center gap-1.5 px-2.5 py-2">
            <button
              type="button"
              onClick={() => onOpenNowPlaying()}
              disabled={currentTrack === null}
              aria-label={
                currentTrack !== null ? `Open now playing for ${currentTrack.title}` : "Now playing"
              }
              className="flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-1 text-left transition-colors hover:bg-white/[0.05] disabled:cursor-default disabled:opacity-60"
            >
              <span className="h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.1]">
                <CoverArt
                  coverHash={currentTrack?.coverHash}
                  seedText={currentTrack?.album ?? currentTrack?.title ?? "Grace"}
                  sizes={44}
                  onImageLoad={onCoverImageLoad}
                />
              </span>

              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold text-ink">
                  {currentTrack !== null ? currentTrack.title : "Nothing playing"}
                </span>
                <span className="block truncate text-xs text-ink-secondary">
                  {currentTrack !== null ? currentTrack.artist : "Tap any song to listen"}
                </span>
              </span>
            </button>

            <Button
              variant="icon"
              size="icon-lg"
              aria-label={state.audio.isPlaying ? "Pause" : "Play"}
              onClick={onTogglePlay}
              disabled={state.tracks.length === 0}
              className="text-white hover:bg-white/[0.1]"
            >
              {state.audio.isPlaying ? (
                <Pause className="h-5 w-5 fill-current" />
              ) : (
                <Play className="h-5 w-5 translate-x-[1px] fill-current" />
              )}
            </Button>

            <Button
              variant="icon"
              size="icon-lg"
              aria-label="Next track"
              onClick={onAdvanceNext}
              disabled={!canNext}
              className="text-white/80 hover:text-white"
            >
              <SkipForward className="h-5 w-5 fill-current" />
            </Button>
          </div>

          {/* Inset bottom progress track (crisp 3px, never clips rounded corners) */}
          <div className="px-3 pb-1.5" aria-hidden="true">
            <div className="h-[3px] w-full overflow-hidden rounded-full bg-white/[0.14]">
              <div
                className="h-full rounded-full bg-[rgb(var(--grace-accent-rgb))]"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Desktop Spotify / YT Music Bottom Player Bar (blends seamlessly into Now Playing when open) */}
      <footer
        aria-label="Playback controls"
        style={
          nowPlayingOpen
            ? {
                backgroundColor: "rgba(9, 9, 11, 0.56)",
                backgroundImage:
                  "linear-gradient(90deg, rgba(var(--grace-backdrop-rgb), 0.24), rgba(var(--grace-backdrop-rgb), 0.14))",
              }
            : undefined
        }
        className={`relative z-40 hidden h-[84px] shrink-0 grid-cols-[minmax(220px,1fr)_minmax(380px,1.5fr)_minmax(260px,1fr)] items-center gap-6 border-t px-5 transition-colors duration-300 md:grid ${
          nowPlayingOpen ? "border-white/[0.06] backdrop-blur-2xl" : "border-white/[0.08] bg-deck"
        }`}
      >
        {/* Left: Clickable Cover + Track/Artist (opens Now Playing) */}
        <div className="flex min-w-0 items-center">
          <button
            type="button"
            disabled={currentTrack === null}
            onClick={onToggleNowPlaying}
            aria-label={
              nowPlayingOpen
                ? "Collapse now playing"
                : currentTrack !== null
                  ? `Open now playing for ${currentTrack.title}`
                  : "Now playing"
            }
            className="group flex min-w-0 max-w-full cursor-pointer items-center gap-3.5 rounded-xl p-1 pr-3 text-left transition-colors hover:bg-white/[0.06] disabled:cursor-default disabled:hover:bg-transparent"
          >
            <span className="relative h-[52px] w-[52px] shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.1]">
              <CoverArt
                coverHash={currentTrack?.coverHash}
                seedText={currentTrack?.album ?? currentTrack?.title ?? "Grace"}
                sizes={52}
                className="text-lg"
                onImageLoad={onCoverImageLoad}
              />
              {currentTrack !== null ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-0 flex items-center justify-center bg-black/55 text-white opacity-0 transition-opacity group-hover:opacity-100"
                >
                  {nowPlayingOpen ? (
                    <ChevronDown className="h-5 w-5" />
                  ) : (
                    <ChevronUp className="h-5 w-5" />
                  )}
                </span>
              ) : null}
            </span>

            {currentTrack !== null ? (
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold text-ink">
                  {currentTrack.title}
                </span>
                <span className="mt-0.5 block truncate text-xs text-ink-secondary">
                  {currentTrack.artist}
                </span>
              </span>
            ) : (
              <span className="min-w-0">
                <span className="block text-sm font-medium text-ink-muted">Nothing playing</span>
                <span className="mt-0.5 block text-xs text-ink-muted/70">Pick a song to play</span>
              </span>
            )}
          </button>
        </div>

        {/* Center: Shuffle, Prev, White Play/Pause, Next, Repeat + Wide Scrubber */}
        <div className="flex flex-col items-center justify-center">
          <div className="flex items-center gap-2">
            <Button
              variant="icon"
              size="icon"
              aria-label={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
              aria-pressed={state.shuffle}
              onClick={onToggleShuffle}
              className={
                state.shuffle
                  ? "text-[rgb(var(--grace-accent-rgb))]"
                  : "text-zinc-300 hover:text-white"
              }
            >
              <Shuffle className="h-4 w-4" />
            </Button>

            <Button
              variant="icon"
              size="icon"
              className="text-white/90 hover:text-white"
              aria-label="Previous track"
              onClick={onPlayPrevious}
              disabled={currentTrack === null}
            >
              <SkipBack className="h-4.5 w-4.5 fill-current" />
            </Button>

            <Button
              variant="play"
              size="play"
              aria-label={state.audio.isPlaying ? "Pause" : "Play"}
              onClick={onTogglePlay}
              disabled={state.tracks.length === 0}
            >
              {state.audio.isPlaying ? (
                <Pause className="h-4.5 w-4.5 fill-current" />
              ) : (
                <Play className="h-4.5 w-4.5 translate-x-[1px] fill-current" />
              )}
            </Button>

            <Button
              variant="icon"
              size="icon"
              className="text-white/90 hover:text-white"
              aria-label="Next track"
              onClick={onAdvanceNext}
              disabled={!canNext}
            >
              <SkipForward className="h-4.5 w-4.5 fill-current" />
            </Button>

            <Button
              variant="icon"
              size="icon"
              aria-label={`Repeat: ${state.repeatMode}`}
              onClick={onCycleRepeat}
              className={
                state.repeatMode !== "off"
                  ? "text-[rgb(var(--grace-accent-rgb))]"
                  : "text-zinc-300 hover:text-white"
              }
            >
              {state.repeatMode === "one" ? (
                <Repeat1 className="h-4 w-4" />
              ) : (
                <Repeat className="h-4 w-4" />
              )}
            </Button>
          </div>

          <div className="-mt-2 flex w-full max-w-[600px] items-center gap-3">
            <span className="w-10 text-right text-xs tabular-nums text-zinc-300">
              {formatDuration(state.audio.positionMs)}
            </span>
            <Scrubber
              label="Seek playback position"
              min={0}
              max={Math.max(1, state.audio.durationMs)}
              step={250}
              value={state.audio.positionMs}
              disabled={currentTrack === null}
              cached={isCached}
              alwaysShowThumb
              valueText={`${formatDuration(state.audio.positionMs)} of ${formatDuration(state.audio.durationMs)}`}
              formatTooltip={formatDuration}
              onChange={onSeekTo}
            />
            <span className="w-10 text-xs tabular-nums text-zinc-400">
              {formatDuration(state.audio.durationMs)}
            </span>
          </div>
        </div>

        {/* Right: Lyrics, Queue, ReplayGain, Volume, Expand */}
        <div className="flex items-center justify-end gap-1.5">
          <Button
            variant="icon"
            size="icon"
            disabled={currentTrack === null}
            aria-label="Lyrics"
            title="Lyrics"
            onClick={() =>
              nowPlayingOpen && activeDesktopTab === "lyrics"
                ? onToggleNowPlaying()
                : onOpenNowPlaying("lyrics")
            }
            className={
              nowPlayingOpen && activeDesktopTab === "lyrics"
                ? "bg-white/[0.12] text-[rgb(var(--grace-accent-rgb))]"
                : "text-zinc-300 hover:text-white"
            }
          >
            <MicVocal className="h-4 w-4" />
          </Button>

          <Button
            variant="icon"
            size="icon"
            disabled={currentTrack === null}
            aria-label="Up Next queue"
            title="Up Next"
            onClick={() =>
              nowPlayingOpen && activeDesktopTab === "queue"
                ? onToggleNowPlaying()
                : onOpenNowPlaying("queue")
            }
            className={
              nowPlayingOpen && activeDesktopTab === "queue"
                ? "bg-white/[0.12] text-[rgb(var(--grace-accent-rgb))]"
                : "text-zinc-300 hover:text-white"
            }
          >
            <ListMusic className="h-4 w-4" />
          </Button>

          <button
            type="button"
            onClick={onCycleReplayGain}
            aria-label={`ReplayGain: ${state.audio.replayGainMode}`}
            title={`ReplayGain: ${formatRgShort(state.audio.replayGainMode)}`}
            className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-zinc-300 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            <Gauge className="h-3.5 w-3.5 text-zinc-400" />
            <span>RG {formatRgShort(state.audio.replayGainMode)}</span>
          </button>

          <div className="flex w-24 items-center gap-1">
            <Button
              variant="icon"
              size="icon-sm"
              className="text-zinc-300 hover:text-white"
              aria-label={isMuted ? "Unmute volume" : "Mute volume"}
              onClick={toggleMute}
            >
              {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </Button>
            <Scrubber
              label="Volume"
              min={0}
              max={1}
              step={0.01}
              value={state.audio.volume}
              alwaysShowThumb
              valueText={`${Math.round(state.audio.volume * 100)}%`}
              formatTooltip={(v) => `${Math.round(v * 100)}%`}
              onChange={onSetVolume}
            />
          </div>

          <Button
            variant="icon"
            size="icon"
            disabled={currentTrack === null}
            aria-label={nowPlayingOpen ? "Collapse now playing" : "Expand now playing"}
            title={nowPlayingOpen ? "Collapse now playing" : "Expand now playing"}
            onClick={onToggleNowPlaying}
            className="text-zinc-300 hover:text-white"
          >
            {nowPlayingOpen ? (
              <ChevronDown className="h-4 w-4" />
            ) : (
              <ChevronUp className="h-4 w-4" />
            )}
          </Button>
        </div>
      </footer>
    </>
  );
}
