import {
  ChevronDown,
  ChevronUp,
  Heart,
  ListMusic,
  MicVocal,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useState } from "react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import { cn } from "../lib/cn.ts";
import { formatDuration } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { Button } from "./ui/Button.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

export interface PlayerBarProps {
  readonly state: GracePlayerState;
  readonly nowPlayingOpen: boolean;
  readonly onOpenNowPlaying: (withLyrics?: boolean) => void;
  readonly onToggleNowPlaying: () => void;
  readonly onOpenQueue: () => void;
  readonly onOpenAudioDsp: () => void;
  readonly onPlayPrevious: () => void;
  readonly onTogglePlay: () => void;
  readonly onAdvanceNext: () => void;
  readonly onSeekTo: (positionMs: number) => void;
  readonly onSetVolume: (volume: number) => void;
  readonly onToggleShuffle: () => void;
  readonly onCycleRepeat: () => void;
  readonly onToggleFavorite: () => void;
  readonly onCoverImageLoad: (image: HTMLImageElement) => void;
}

export function PlayerBar({
  state,
  nowPlayingOpen,
  onOpenNowPlaying,
  onToggleNowPlaying,
  onOpenQueue,
  onOpenAudioDsp,
  onPlayPrevious,
  onTogglePlay,
  onAdvanceNext,
  onSeekTo,
  onSetVolume,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onCoverImageLoad,
}: PlayerBarProps) {
  const [preMuteVolume, setPreMuteVolume] = useState(0.85);
  const currentTrack = state.currentTrack;
  const isFavorite = currentTrack !== null && state.favoriteIds.has(currentTrack.id);
  const isMuted = state.audio.volume <= 0.001;
  const isCached = currentTrack !== null && state.cachedTrackIds.has(currentTrack.id);
  const canNext =
    currentTrack !== null &&
    (state.repeatMode !== "off" || state.queueIndex < state.queue.length - 1);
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
      {/* Mobile Symfonium Full-Bleed Tonal-Progress Mini-Player */}
      <div className="relative shrink-0 overflow-hidden border-t border-white/[0.08] bg-[#131418] pb-[env(safe-area-inset-bottom)] md:hidden">
        {/* Background itself fills smoothly left-to-right as playback progresses (Symfonium signature) */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 transition-[width] duration-150"
          style={{
            width: `${progressPct}%`,
            backgroundColor: "rgba(var(--grace-accent-rgb), 0.22)",
          }}
        />
        {/* Crisp top accent hairline so progress is unmistakable at a glance */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 h-[2px] transition-[width] duration-150"
          style={{
            width: `${progressPct}%`,
            backgroundColor: "rgb(var(--grace-accent-rgb))",
          }}
        />

        <div className="relative z-10 flex h-[64px] items-center gap-0.5 px-3">
          <button
            type="button"
            onClick={() => onOpenNowPlaying(false)}
            disabled={currentTrack === null}
            aria-label={
              currentTrack !== null ? `Open now playing for ${currentTrack.title}` : "Now playing"
            }
            className="flex min-h-[48px] min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-left disabled:cursor-default disabled:opacity-60"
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
              <span className="block truncate text-sm font-semibold text-white">
                {currentTrack !== null ? currentTrack.title : "Nothing playing"}
              </span>
              <span className="block truncate text-xs text-white/65">
                {currentTrack !== null ? currentTrack.artist : "Tap any song to play"}
              </span>
            </span>
          </button>

          {currentTrack !== null ? (
            <Button
              variant="icon"
              size="icon-lg"
              aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
              onClick={onToggleFavorite}
              className={
                isFavorite
                  ? "text-[rgb(var(--grace-accent-rgb))] hover:text-[rgb(var(--grace-accent-rgb))]"
                  : "text-white/65"
              }
            >
              <Heart className={cn("h-4.5 w-4.5", isFavorite && "fill-current")} />
            </Button>
          ) : null}

          <Button
            variant="icon"
            size="icon-lg"
            aria-label={state.audio.isPlaying ? "Pause" : "Play"}
            onClick={onTogglePlay}
            disabled={state.tracks.length === 0}
            className="text-white"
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
            className="text-white/85"
          >
            <SkipForward className="h-4.5 w-4.5" />
          </Button>
        </div>
      </div>

      {/* Desktop Spotify / Symfonium Docked Player Bar */}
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
        className={cn(
          "relative z-40 hidden h-[84px] shrink-0 grid-cols-[minmax(220px,1fr)_minmax(380px,1.5fr)_minmax(240px,1fr)] items-center gap-6 border-t px-5 transition-colors duration-300 md:grid",
          nowPlayingOpen ? "border-white/[0.06] backdrop-blur-2xl" : "border-white/[0.08] bg-deck",
        )}
      >
        {/* Left: Cover + Title/Artist + Favorite Heart */}
        <div className="flex min-w-0 items-center gap-1">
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
            className="group flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border-0 bg-transparent p-1 pr-2 text-left transition-colors hover:bg-white/[0.06] disabled:cursor-default disabled:hover:bg-transparent"
          >
            <span className="relative h-[52px] w-[52px] shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.1]">
              <CoverArt
                coverHash={currentTrack?.coverHash}
                seedText={currentTrack?.album ?? currentTrack?.title ?? "Grace"}
                sizes={52}
                className="text-base"
                onImageLoad={onCoverImageLoad}
              />
              {currentTrack !== null ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-0 flex items-center justify-center bg-black/55 text-white opacity-0 transition-opacity group-hover:opacity-100"
                >
                  {nowPlayingOpen ? (
                    <ChevronDown className="h-4.5 w-4.5" />
                  ) : (
                    <ChevronUp className="h-4.5 w-4.5" />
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

          {currentTrack !== null ? (
            <Button
              variant="icon"
              size="icon-sm"
              aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
              aria-pressed={isFavorite}
              onClick={onToggleFavorite}
              className={
                isFavorite
                  ? "shrink-0 text-[rgb(var(--grace-accent-rgb))] hover:text-[rgb(var(--grace-accent-rgb))]"
                  : "shrink-0 text-zinc-400 hover:text-white"
              }
            >
              <Heart className={cn("h-4 w-4", isFavorite && "fill-current")} />
            </Button>
          ) : null}
        </div>

        {/* Center: Shuffle, Prev, Tonal Play/Pause, Next, Repeat + Scrubber */}
        <div className="flex flex-col items-center justify-center gap-1">
          <div className="flex items-center gap-2">
            <Button
              variant="icon"
              size="icon-sm"
              aria-label={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
              aria-pressed={state.shuffle}
              onClick={onToggleShuffle}
              className={
                state.shuffle
                  ? "text-[rgb(var(--grace-accent-rgb))]"
                  : "text-zinc-400 hover:text-white"
              }
            >
              <Shuffle className="h-4 w-4" />
            </Button>

            <Button
              variant="icon"
              size="icon-sm"
              className="text-white/90 hover:text-white"
              aria-label="Previous track"
              onClick={onPlayPrevious}
              disabled={currentTrack === null}
            >
              <SkipBack className="h-4 w-4" />
            </Button>

            <button
              type="button"
              aria-label={state.audio.isPlaying ? "Pause" : "Play"}
              disabled={state.tracks.length === 0}
              onClick={onTogglePlay}
              style={{ backgroundColor: "rgb(var(--grace-accent-rgb))" }}
              className="mx-1 flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border-0 text-[#09090b] shadow-md transition-transform hover:scale-105 active:scale-95 disabled:opacity-40"
            >
              {state.audio.isPlaying ? (
                <Pause className="h-4 w-4 fill-current" />
              ) : (
                <Play className="h-4 w-4 translate-x-[1px] fill-current" />
              )}
            </button>

            <Button
              variant="icon"
              size="icon-sm"
              className="text-white/90 hover:text-white"
              aria-label="Next track"
              onClick={onAdvanceNext}
              disabled={!canNext}
            >
              <SkipForward className="h-4 w-4" />
            </Button>

            <Button
              variant="icon"
              size="icon-sm"
              aria-label={`Repeat: ${state.repeatMode}`}
              onClick={onCycleRepeat}
              className={
                state.repeatMode !== "off"
                  ? "text-[rgb(var(--grace-accent-rgb))]"
                  : "text-zinc-400 hover:text-white"
              }
            >
              {state.repeatMode === "one" ? (
                <Repeat1 className="h-4 w-4" />
              ) : (
                <Repeat className="h-4 w-4" />
              )}
            </Button>
          </div>

          <div className="flex w-full max-w-[580px] items-center gap-3">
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
              className="h-5"
            />
            <span className="w-10 text-xs tabular-nums text-zinc-400">
              {formatDuration(state.audio.durationMs)}
            </span>
          </div>
        </div>

        {/* Right: Lyrics, Queue, Audio/DSP (no cryptic RG jargon), Volume, Expand */}
        <div className="flex items-center justify-end gap-1.5">
          <Button
            variant="icon"
            size="icon"
            disabled={currentTrack === null}
            aria-label="Lyrics"
            title="Lyrics"
            onClick={() => (nowPlayingOpen ? onToggleNowPlaying() : onOpenNowPlaying(true))}
            className={
              nowPlayingOpen
                ? "bg-white/[0.12] text-[rgb(var(--grace-accent-rgb))]"
                : "text-zinc-300 hover:text-white"
            }
          >
            <MicVocal className="h-4 w-4" />
          </Button>

          <Button
            variant="icon"
            size="icon"
            disabled={state.queue.length === 0}
            aria-label="Up Next queue"
            title="Up Next queue"
            onClick={onOpenQueue}
            className="text-zinc-300 hover:text-white"
          >
            <ListMusic className="h-4 w-4" />
          </Button>

          <Button
            variant="icon"
            size="icon"
            aria-label="Audio and DSP settings"
            title="Audio, ReplayGain & Speed"
            onClick={onOpenAudioDsp}
            className="text-zinc-300 hover:text-white"
          >
            <SlidersHorizontal className="h-4 w-4" />
          </Button>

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
