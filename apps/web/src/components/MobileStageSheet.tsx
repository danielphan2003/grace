import { Dialog } from "@base-ui/react/dialog";
import { ChevronDown, ChevronUp, Gauge, Pause, Play, SkipBack, SkipForward } from "lucide-react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import { cn } from "../lib/cn.ts";
import { formatDuration } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { KaraokeStage } from "./KaraokeStage.tsx";
import { Button } from "./ui/Button.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

export interface MobileStageSheetProps {
  readonly state: GracePlayerState;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPlayPrevious: () => void;
  readonly onTogglePlay: () => void;
  readonly onAdvanceNext: () => void;
  readonly onSeekTo: (positionMs: number) => void;
  readonly onCycleReplayGain: () => void;
}

export function MobileStageSheet({
  state,
  open,
  onOpenChange,
  onPlayPrevious,
  onTogglePlay,
  onAdvanceNext,
  onSeekTo,
  onCycleReplayGain,
}: MobileStageSheetProps) {
  const currentTrack = state.currentTrack;
  const progressPct =
    state.audio.durationMs > 0
      ? Math.min(100, Math.max(0, (state.audio.positionMs / state.audio.durationMs) * 100))
      : 0;
  const isCached = currentTrack !== null && state.cachedTrackIds.has(currentTrack.id);
  const canNext = currentTrack !== null && state.currentIndex < state.tracks.length - 1;

  return (
    <div className="shrink-0 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-1 md:hidden">
      <div className="grace-glass-surface relative overflow-hidden rounded-2xl border border-white/[0.12]">
        {/* Crisp 3px amber progress hairline along top edge */}
        <div className="h-[3px] w-full bg-white/[0.09]" aria-hidden="true">
          <div
            className="h-full bg-amber-accent shadow-[0_0_10px_rgba(236,169,68,0.55)]"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        <div className="flex items-center gap-2 p-2">
          <button
            type="button"
            onClick={() => onOpenChange(true)}
            disabled={currentTrack === null}
            aria-label={
              currentTrack !== null
                ? `Open listening stage for ${currentTrack.title}`
                : "Listening stage"
            }
            className="flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl px-1.5 text-left transition-colors hover:bg-white/[0.05] disabled:cursor-default disabled:opacity-60"
          >
            <span className="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.12]">
              <CoverArt
                coverHash={currentTrack?.coverHash}
                seedText={currentTrack?.album ?? currentTrack?.title ?? "Grace"}
                sizes={40}
                className="text-base"
              />
            </span>

            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-ink">
                {currentTrack !== null ? currentTrack.title : "Nothing playing"}
              </span>
              <span className="block truncate text-xs text-ink-secondary">
                {currentTrack !== null ? currentTrack.artist : "Tap any track to play"}
              </span>
            </span>

            {currentTrack !== null ? (
              <ChevronUp aria-hidden="true" className="h-4 w-4 shrink-0 text-ink-muted" />
            ) : null}
          </button>

          <Button
            variant="play"
            size="play"
            className="h-11 w-11 shrink-0"
            aria-label={state.audio.isPlaying ? "Pause" : "Play"}
            onClick={onTogglePlay}
            disabled={state.tracks.length === 0}
          >
            {state.audio.isPlaying ? (
              <Pause className="h-4 w-4 fill-current" />
            ) : (
              <Play className="h-4 w-4 translate-x-[1px] fill-current" />
            )}
          </Button>
        </div>
      </div>

      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/80 backdrop-blur-sm md:hidden" />
          <Dialog.Popup className="fixed inset-0 z-50 grid h-dvh w-full grid-rows-[auto_minmax(0,1fr)_auto] bg-canvas text-ink outline-none md:hidden">
            <div className="grid grid-cols-[1fr_auto_1fr] items-center px-4 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))]">
              <div className="justify-self-start">
                <Button
                  variant="icon"
                  size="icon"
                  className="h-11 w-11"
                  aria-label="Close listening stage"
                  onClick={() => onOpenChange(false)}
                >
                  <ChevronDown className="h-5 w-5" />
                </Button>
              </div>

              <Dialog.Title className="text-2xs font-semibold uppercase tracking-[0.14em] text-ink-muted">
                Now Playing
              </Dialog.Title>

              <div className="justify-self-end">
                <button
                  type="button"
                  onClick={onCycleReplayGain}
                  aria-label={`ReplayGain: ${state.audio.replayGainMode}`}
                  className={cn(
                    "inline-flex h-11 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors",
                    state.audio.replayGainMode === "off"
                      ? "text-ink-muted hover:text-ink-secondary"
                      : "text-ink-secondary hover:bg-white/[0.06] hover:text-ink",
                  )}
                >
                  <Gauge className="h-3.5 w-3.5 text-ink-muted" />
                  <span className="capitalize">RG {state.audio.replayGainMode}</span>
                </button>
              </div>
            </div>

            <div className="min-h-0 overflow-hidden">
              <KaraokeStage
                track={currentTrack}
                lyrics={state.lyrics}
                activeLyric={state.activeLyric}
                isCached={isCached}
                onSeekToMs={onSeekTo}
                compact
              />
            </div>

            <div className="grace-chrome-surface border-t border-white/[0.09] px-5 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
              <div className="flex items-center gap-3">
                <span className="w-9 text-right text-2xs tabular-nums text-ink-secondary">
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
                  onChange={onSeekTo}
                />
                <span className="w-9 text-2xs tabular-nums text-ink-muted">
                  {formatDuration(state.audio.durationMs)}
                </span>
              </div>

              <div className="mt-1 flex items-center justify-center gap-6">
                <Button
                  variant="icon"
                  size="icon"
                  className="h-12 w-12 text-ink/85"
                  aria-label="Previous track"
                  onClick={onPlayPrevious}
                  disabled={currentTrack === null}
                >
                  <SkipBack className="h-5 w-5 fill-current" />
                </Button>
                <Button
                  variant="play"
                  size="play-lg"
                  className="h-14 w-14"
                  aria-label={state.audio.isPlaying ? "Pause" : "Play"}
                  onClick={onTogglePlay}
                  disabled={state.tracks.length === 0}
                >
                  {state.audio.isPlaying ? (
                    <Pause className="h-6 w-6 fill-current" />
                  ) : (
                    <Play className="h-6 w-6 translate-x-[1px] fill-current" />
                  )}
                </Button>
                <Button
                  variant="icon"
                  size="icon"
                  className="h-12 w-12 text-ink/85"
                  aria-label="Next track"
                  onClick={onAdvanceNext}
                  disabled={!canNext}
                >
                  <SkipForward className="h-5 w-5 fill-current" />
                </Button>
              </div>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
