import { Gauge, Pause, Play, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react";
import { useState } from "react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import type { ReplayGainMode } from "../audio/WebAudioEngine.ts";
import { cn } from "../lib/cn.ts";
import { formatDuration } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { Button } from "./ui/Button.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

export interface TransportDeckProps {
  readonly state: GracePlayerState;
  readonly onPlayPrevious: () => void;
  readonly onTogglePlay: () => void;
  readonly onAdvanceNext: () => void;
  readonly onSeekTo: (positionMs: number) => void;
  readonly onSetVolume: (volume: number) => void;
  readonly onCycleReplayGain: () => void;
}

const formatReplayGainLabel = (mode: ReplayGainMode): string => {
  if (mode === "track") return "Track";
  if (mode === "album") return "Album";
  return "Off";
};

export function TransportDeck({
  state,
  onPlayPrevious,
  onTogglePlay,
  onAdvanceNext,
  onSeekTo,
  onSetVolume,
  onCycleReplayGain,
}: TransportDeckProps) {
  const [preMuteVolume, setPreMuteVolume] = useState(0.85);
  const currentTrack = state.currentTrack;
  const isMuted = state.audio.volume <= 0.001;
  const isCached = currentTrack !== null && state.cachedTrackIds.has(currentTrack.id);
  const canNext = currentTrack !== null && state.currentIndex < state.tracks.length - 1;

  const toggleMute = () => {
    if (isMuted) {
      onSetVolume(preMuteVolume > 0.05 ? preMuteVolume : 0.8);
    } else {
      setPreMuteVolume(state.audio.volume);
      onSetVolume(0);
    }
  };

  return (
    <footer
      aria-label="Playback controls"
      className="grace-chrome-surface hidden h-[92px] shrink-0 grid-cols-[minmax(220px,1fr)_minmax(360px,1.55fr)_minmax(220px,1fr)] items-center gap-6 border-t border-white/[0.09] px-5 md:grid"
    >
      {/* Left: Active track summary */}
      <div className="flex min-w-0 items-center gap-3.5">
        <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.12] shadow-[0_6px_18px_rgba(0,0,0,0.45)]">
          <CoverArt
            coverHash={currentTrack?.coverHash}
            seedText={currentTrack?.album ?? currentTrack?.title ?? "Grace"}
            sizes={48}
            className="text-lg"
          />
        </div>
        {currentTrack !== null ? (
          <div className="min-w-0">
            <p className="m-0 truncate text-sm font-medium text-ink">{currentTrack.title}</p>
            <p className="m-0 mt-0.5 truncate text-xs text-ink-secondary">{currentTrack.artist}</p>
          </div>
        ) : (
          <div className="min-w-0">
            <p className="m-0 text-sm font-medium text-ink-muted">Nothing playing</p>
            <p className="m-0 mt-0.5 text-xs text-ink-muted/70">Select a track to start</p>
          </div>
        )}
      </div>

      {/* Center: Balanced Transport + Tactile Scrubber */}
      <div className="flex flex-col items-center justify-center">
        <div className="flex items-center gap-2.5">
          <Button
            variant="icon"
            size="icon"
            className="h-11 w-11 text-ink/80 hover:text-ink"
            aria-label="Previous track"
            onClick={onPlayPrevious}
            disabled={currentTrack === null}
          >
            <SkipBack className="h-5 w-5 fill-current" />
          </Button>
          <Button
            variant="play"
            size="play-lg"
            className="h-11 w-11"
            aria-label={state.audio.isPlaying ? "Pause" : "Play"}
            onClick={onTogglePlay}
            disabled={state.tracks.length === 0}
          >
            {state.audio.isPlaying ? (
              <Pause className="h-5 w-5 fill-current" />
            ) : (
              <Play className="h-5 w-5 translate-x-[1px] fill-current" />
            )}
          </Button>
          <Button
            variant="icon"
            size="icon"
            className="h-11 w-11 text-ink/80 hover:text-ink"
            aria-label="Next track"
            onClick={onAdvanceNext}
            disabled={!canNext}
          >
            <SkipForward className="h-5 w-5 fill-current" />
          </Button>
        </div>

        <div className="-mt-1.5 flex w-full max-w-xl items-center gap-3">
          <span className="w-10 text-right text-xs tabular-nums text-ink-secondary">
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
            valueText={`${formatDuration(state.audio.positionMs)} of ${formatDuration(state.audio.durationMs)}`}
            formatTooltip={formatDuration}
            onChange={onSeekTo}
          />
          <span className="w-10 text-xs tabular-nums text-ink-muted">
            {formatDuration(state.audio.durationMs)}
          </span>
        </div>
      </div>

      {/* Right: Quiet ReplayGain control + Volume */}
      <div className="flex items-center justify-end gap-3">
        <button
          type="button"
          onClick={onCycleReplayGain}
          aria-label={`ReplayGain: ${state.audio.replayGainMode}`}
          title="Cycle ReplayGain mode (Track, Album, Off)"
          className={cn(
            "inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-2xs font-medium transition-colors active:scale-[0.97]",
            state.audio.replayGainMode === "off"
              ? "text-ink-muted hover:bg-white/[0.05] hover:text-ink-secondary"
              : "text-ink-secondary hover:bg-white/[0.06] hover:text-ink",
          )}
        >
          <Gauge className="h-3.5 w-3.5 text-ink-muted" />
          <span>RG {formatReplayGainLabel(state.audio.replayGainMode)}</span>
          {state.audio.replayGainMode !== "off" ? (
            <span className="tabular-nums text-ink-muted">
              {state.audio.appliedGainDb >= 0 ? "+" : ""}
              {state.audio.appliedGainDb.toFixed(1)} dB
            </span>
          ) : null}
        </button>

        <div className="flex w-28 items-center gap-1">
          <Button
            variant="icon"
            size="icon-sm"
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
            valueText={`${Math.round(state.audio.volume * 100)}%`}
            formatTooltip={(v) => `${Math.round(v * 100)}%`}
            onChange={onSetVolume}
          />
        </div>
      </div>
    </footer>
  );
}
