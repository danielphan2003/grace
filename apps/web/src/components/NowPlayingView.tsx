import { Dialog } from "@base-ui/react/dialog";
import {
  ChevronDown,
  Gauge,
  Heart,
  ListMusic,
  Maximize2,
  MicVocal,
  Minus,
  Moon,
  MoreVertical,
  Pause,
  Play,
  Plus,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
} from "lucide-react";
import { useSyncExternalStore } from "react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import { cn } from "../lib/cn.ts";
import { formatDuration, formatSampleRate } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { KaraokeLyrics } from "./KaraokeLyrics.tsx";
import { Button } from "./ui/Button.tsx";
import { WaveformScrubber } from "./ui/WaveformScrubber.tsx";

export interface NowPlayingViewProps {
  readonly state: GracePlayerState;
  readonly open: boolean;
  readonly inlineLyricsOpen: boolean;
  readonly onToggleInlineLyrics: () => void;
  readonly onOpenFullLyrics: () => void;
  readonly onOpenQueue: () => void;
  readonly onOpenAudioDsp: () => void;
  readonly onOpenSleepTimer: () => void;
  readonly onOpenMoreActions: () => void;
  readonly onClose: () => void;
  readonly onPlayPrevious: () => void;
  readonly onTogglePlay: () => void;
  readonly onAdvanceNext: () => void;
  readonly onSeekTo: (positionMs: number) => void;
  readonly onToggleShuffle: () => void;
  readonly onCycleRepeat: () => void;
  readonly onToggleFavorite: () => void;
  readonly onAdjustLyricsOffset: (deltaMs: number) => void;
  readonly onCoverImageLoad: (image: HTMLImageElement) => void;
}

const MOBILE_QUERY = "(max-width: 767px)";

const subscribeMobileViewport = (onChange: () => void): (() => void) => {
  if (typeof window === "undefined") return () => {};
  const mql = window.matchMedia(MOBILE_QUERY);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
};

const getMobileViewportSnapshot = (): boolean =>
  typeof window !== "undefined" ? window.matchMedia(MOBILE_QUERY).matches : false;

export function NowPlayingView({
  state,
  open,
  inlineLyricsOpen,
  onToggleInlineLyrics,
  onOpenFullLyrics,
  onOpenQueue,
  onOpenAudioDsp,
  onOpenSleepTimer,
  onOpenMoreActions,
  onClose,
  onPlayPrevious,
  onTogglePlay,
  onAdvanceNext,
  onSeekTo,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onAdjustLyricsOffset,
  onCoverImageLoad,
}: NowPlayingViewProps) {
  const isMobileViewport = useSyncExternalStore(
    subscribeMobileViewport,
    getMobileViewportSnapshot,
    () => false,
  );

  if (!open) return null;

  const track = state.currentTrack;
  const isFavorite = track !== null && state.favoriteIds.has(track.id);
  const sampleRateLabel = formatSampleRate(track?.sampleRateHz);
  const qualityBadge =
    track !== null
      ? track.codec === "flac"
        ? sampleRateLabel !== null
          ? `Lossless · ${sampleRateLabel}`
          : "Lossless"
        : track.codec.toUpperCase()
      : null;

  const canNext =
    track !== null && (state.repeatMode !== "off" || state.queueIndex < state.queue.length - 1);

  const speedLabel = `${state.audio.playbackRate.toFixed(2).replace(/\.00$/u, "").replace(/0$/u, "")}x`;

  if (!isMobileViewport) {
    return (
      /* Desktop Unified Now Playing Overlay seamlessly above the docked Player Bar */
      <div
        role="region"
        aria-label="Now playing"
        className="grace-now-playing-backdrop fixed inset-x-0 top-0 bottom-[80px] z-30 flex flex-col overflow-hidden"
      >
        {track?.coverHash !== undefined ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -inset-16 z-0 bg-cover bg-center opacity-[0.34] blur-[90px] saturate-150 transition-all duration-700"
            style={{ backgroundImage: `url(/api/covers/${track.coverHash})` }}
          />
        ) : null}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 bg-gradient-to-b from-black/30 via-black/45 to-[#09090b]/92"
        />

        {/* Top Bar */}
        <div className="relative z-10 flex h-16 shrink-0 items-center justify-between px-6">
          <button
            type="button"
            onClick={onClose}
            aria-label="Back to library"
            className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border-0 bg-transparent px-3 text-sm font-medium text-white/85 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            <ChevronDown className="h-5 w-5" />
            <span>Back</span>
          </button>

          <div className="flex items-center gap-2">
            {qualityBadge !== null ? (
              <span className="rounded-full bg-white/[0.08] px-3 py-1 text-xs font-medium text-white/80">
                {qualityBadge}
              </span>
            ) : null}
            <Button
              variant="icon"
              size="icon"
              aria-label="Full-screen lyrics"
              title="Full-screen lyrics"
              onClick={onOpenFullLyrics}
              className="text-white/80 hover:text-white"
            >
              <Maximize2 className="h-4 w-4" />
            </Button>
            <Button
              variant="icon"
              size="icon"
              aria-label="Audio and DSP settings"
              title="Audio & DSP"
              onClick={onOpenAudioDsp}
              className="text-white/80 hover:text-white"
            >
              <SlidersHorizontal className="h-4 w-4" />
            </Button>
            <Button
              variant="icon"
              size="icon"
              aria-label="More actions"
              title="More actions"
              onClick={onOpenMoreActions}
              className="text-white/80 hover:text-white"
            >
              <MoreVertical className="h-4.5 w-4.5" />
            </Button>
          </div>
        </div>

        {/* Desktop Split: Left Album Art + Title + Favorite + Waveform, Right Live Synced Lyrics */}
        <div className="relative z-10 mx-auto grid min-h-0 w-full max-w-[1320px] flex-1 grid-cols-[minmax(320px,0.88fr)_minmax(420px,1.15fr)] gap-12 px-10 pb-8 pt-2">
          <div className="flex flex-col items-center justify-center">
            <div className="w-[min(390px,44vh)] max-w-full">
              <div className="relative aspect-square w-full overflow-hidden rounded-2xl bg-elevated ring-1 ring-white/[0.14] shadow-[0_32px_90px_rgba(0,0,0,0.72)]">
                <CoverArt
                  coverHash={track?.coverHash}
                  seedText={track?.album ?? track?.title ?? "Grace"}
                  alt={track !== null ? `${track.album} cover` : ""}
                  loading="eager"
                  className="text-6xl"
                  onImageLoad={onCoverImageLoad}
                />
              </div>

              {track !== null ? (
                <div className="mt-5 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="m-0 truncate text-2xl font-bold tracking-[-0.025em] text-white">
                      {track.title}
                    </h2>
                    <p className="m-0 mt-1 truncate text-sm font-medium text-white/75">
                      {track.artist}
                    </p>
                    <p className="m-0 mt-0.5 truncate text-xs text-white/55">{track.album}</p>
                  </div>

                  <Button
                    variant="icon"
                    size="icon-lg"
                    aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
                    aria-pressed={isFavorite}
                    onClick={onToggleFavorite}
                    className={
                      isFavorite
                        ? "text-[rgb(var(--grace-accent-rgb))]"
                        : "text-white/70 hover:text-white"
                    }
                  >
                    <Heart className={cn("h-5 w-5", isFavorite && "fill-current")} />
                  </Button>
                </div>
              ) : null}
            </div>
          </div>

          {/* Right Live Karaoke Lyrics with Symfonium inline sync offset & Up Next button */}
          <div className="flex min-h-0 flex-col">
            <div className="flex shrink-0 items-center justify-between border-b border-white/[0.1] pb-3">
              <span className="text-xs font-semibold uppercase tracking-[0.12em] text-white/85">
                Synced Lyrics
              </span>

              <div className="flex items-center gap-2">
                <div className="flex items-center rounded-full bg-white/[0.08] p-0.5 text-2xs tabular-nums text-white/80">
                  <button
                    type="button"
                    aria-label="Delay lyrics by 100 ms"
                    onClick={() => onAdjustLyricsOffset(-100)}
                    className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-white/80 hover:bg-white/[0.1]"
                  >
                    <Minus className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    aria-label="Reset lyrics offset"
                    onClick={() => onAdjustLyricsOffset(0)}
                    className="min-w-[48px] cursor-pointer border-0 bg-transparent px-1 text-center text-2xs font-medium text-white/85"
                  >
                    {state.lyricsOffsetMs > 0 ? `+${state.lyricsOffsetMs}` : state.lyricsOffsetMs}{" "}
                    ms
                  </button>
                  <button
                    type="button"
                    aria-label="Advance lyrics by 100 ms"
                    onClick={() => onAdjustLyricsOffset(100)}
                    className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-white/80 hover:bg-white/[0.1]"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                </div>

                <button
                  type="button"
                  onClick={onOpenQueue}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-white/[0.08] px-3 text-xs font-medium text-white/85 transition-colors hover:bg-white/[0.14]"
                >
                  <span>Up next ({state.queue.length})</span>
                </button>
              </div>
            </div>

            <KaraokeLyrics
              trackId={track?.id ?? null}
              lyrics={state.lyrics}
              activeLyric={state.activeLyric}
              prefs={state.lyricsPrefs}
              onSeekToMs={onSeekTo}
            />
          </div>
        </div>
      </div>
    );
  }

  /* Mobile Symfonium Unified Single-Screen Now Playing (in-place Artwork <-> Lyrics swap, zero tab duplication!) */
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/85 md:hidden" />
        <Dialog.Popup className="grace-now-playing-backdrop fixed inset-0 z-50 flex h-dvh w-full flex-col overflow-hidden text-white outline-none md:hidden">
          {track?.coverHash !== undefined ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -inset-12 z-0 bg-cover bg-center opacity-[0.34] blur-[80px] saturate-150"
              style={{ backgroundImage: `url(/api/covers/${track.coverHash})` }}
            />
          ) : null}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-0 bg-gradient-to-b from-black/25 via-black/48 to-[#09090b]/96"
          />

          {/* Top Bar */}
          <div className="relative z-10 flex shrink-0 items-center justify-between px-4 pb-1 pt-[max(0.75rem,env(safe-area-inset-top))]">
            <Button
              variant="icon"
              size="icon-lg"
              aria-label="Close now playing"
              onClick={onClose}
              className="text-white/85"
            >
              <ChevronDown className="h-6 w-6" />
            </Button>

            <Dialog.Title className="m-0 text-3xs font-semibold uppercase tracking-[0.14em] text-white/55">
              {state.queueSourceLabel}
            </Dialog.Title>

            {inlineLyricsOpen ? (
              <Button
                variant="icon"
                size="icon-lg"
                aria-label="Open full-screen lyrics"
                onClick={onOpenFullLyrics}
                className="text-white/85"
              >
                <Maximize2 className="h-4.5 w-4.5" />
              </Button>
            ) : (
              <span className="w-11" aria-hidden="true" />
            )}
          </div>

          {/* Symfonium Hero Slot: Album Artwork OR Live Inline Lyrics (swaps cleanly in place!) */}
          <div className="relative z-10 flex min-h-0 flex-1 flex-col justify-center px-5">
            {inlineLyricsOpen ? (
              <KaraokeLyrics
                trackId={track?.id ?? null}
                lyrics={state.lyrics}
                activeLyric={state.activeLyric}
                prefs={state.lyricsPrefs}
                onSeekToMs={onSeekTo}
                compact
              />
            ) : (
              <div className="flex items-center justify-center py-1">
                <button
                  type="button"
                  onClick={onToggleInlineLyrics}
                  aria-label="Show synced lyrics"
                  className="aspect-square w-[min(352px,88vw)] cursor-pointer overflow-hidden rounded-2xl border-0 bg-elevated p-0 ring-1 ring-white/[0.14] shadow-[0_24px_64px_rgba(0,0,0,0.68)]"
                >
                  <CoverArt
                    coverHash={track?.coverHash}
                    seedText={track?.album ?? track?.title ?? "Grace"}
                    alt={track !== null ? `${track.album} cover` : ""}
                    loading="eager"
                    className="text-5xl"
                    onImageLoad={onCoverImageLoad}
                  />
                </button>
              </div>
            )}
          </div>

          {/* Bottom Unified Symfonium Control Stack (tightens gracefully in inline lyrics mode) */}
          <div
            className={cn(
              "relative z-10 shrink-0 px-5 pb-[max(0.75rem,env(safe-area-inset-bottom))]",
              inlineLyricsOpen ? "pt-1" : "pt-2",
            )}
          >
            {/* Title + Artist + Album + Favorite Heart + More Actions (⋮) */}
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <h2
                  className={cn(
                    "m-0 font-bold tracking-[-0.02em] text-white",
                    inlineLyricsOpen
                      ? "truncate text-base leading-snug"
                      : "line-clamp-2 text-[1.15rem] leading-snug",
                  )}
                >
                  {track?.title ?? "Nothing playing"}
                </h2>
                <p className="m-0 mt-0.5 truncate text-sm text-white/75">
                  {track?.artist ?? "Choose a song"}
                </p>
                {track !== null && !inlineLyricsOpen ? (
                  <p className="m-0 truncate text-xs text-white/50">{track.album}</p>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center">
                <Button
                  variant="icon"
                  size="icon-lg"
                  aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
                  aria-pressed={isFavorite}
                  onClick={onToggleFavorite}
                  className={
                    isFavorite
                      ? "text-[rgb(var(--grace-accent-rgb))] hover:text-[rgb(var(--grace-accent-rgb))]"
                      : "text-white/75 hover:text-white"
                  }
                >
                  <Heart className={cn("h-5 w-5", isFavorite && "fill-current")} />
                </Button>
                <Button
                  variant="icon"
                  size="icon-lg"
                  aria-label="More actions"
                  onClick={onOpenMoreActions}
                  className="text-white/75 hover:text-white"
                >
                  <MoreVertical className="h-5 w-5" />
                </Button>
              </div>
            </div>

            {/* Symfonium Waveform Scrubber + Elapsed / Lossless Pill / Duration */}
            <div className={inlineLyricsOpen ? "mt-1.5" : "mt-2.5"}>
              <WaveformScrubber
                seed={track?.id ?? "grace-idle"}
                value={state.audio.positionMs}
                max={Math.max(1, state.audio.durationMs)}
                disabled={track === null}
                label="Seek playback position"
                valueText={`${formatDuration(state.audio.positionMs)} of ${formatDuration(state.audio.durationMs)}`}
                onChange={onSeekTo}
                className={inlineLyricsOpen ? "h-10" : "h-12"}
              />
              <div className="-mt-0.5 flex items-center justify-between text-2xs tabular-nums text-white/60">
                <span>{formatDuration(state.audio.positionMs)}</span>
                {qualityBadge !== null && !inlineLyricsOpen ? (
                  <span className="rounded-md bg-white/[0.08] px-2 py-0.5 text-3xs font-medium text-white/75">
                    {qualityBadge}
                  </span>
                ) : null}
                <span>{formatDuration(state.audio.durationMs)}</span>
              </div>
            </div>

            {/* Consistent Flat Vector Transport Row (Shuffle / Prev / Tonal Play-Pause / Next / Repeat) */}
            <div
              className={cn(
                "flex items-center justify-between",
                inlineLyricsOpen ? "mt-2" : "mt-3.5",
              )}
            >
              <Button
                variant="icon"
                size="icon-lg"
                aria-label={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
                aria-pressed={state.shuffle}
                onClick={onToggleShuffle}
                className={state.shuffle ? "text-[rgb(var(--grace-accent-rgb))]" : "text-white/65"}
              >
                <Shuffle className="h-5 w-5" />
              </Button>

              <Button
                variant="icon"
                size="icon-lg"
                aria-label="Previous track"
                onClick={onPlayPrevious}
                disabled={track === null}
                className="text-white"
              >
                <SkipBack className="h-6 w-6" />
              </Button>

              <button
                type="button"
                aria-label={state.audio.isPlaying ? "Pause" : "Play"}
                disabled={state.tracks.length === 0}
                onClick={onTogglePlay}
                style={{ backgroundColor: "rgb(var(--grace-accent-rgb))" }}
                className={cn(
                  "flex cursor-pointer items-center justify-center rounded-full border-0 text-[#09090b] shadow-[0_10px_28px_rgba(0,0,0,0.45)] transition-transform active:scale-95 disabled:opacity-40",
                  inlineLyricsOpen ? "h-13 w-13" : "h-16 w-16",
                )}
              >
                {state.audio.isPlaying ? (
                  <Pause className={cn("fill-current", inlineLyricsOpen ? "h-6 w-6" : "h-7 w-7")} />
                ) : (
                  <Play
                    className={cn(
                      "translate-x-[1.5px] fill-current",
                      inlineLyricsOpen ? "h-6 w-6" : "h-7 w-7",
                    )}
                  />
                )}
              </button>

              <Button
                variant="icon"
                size="icon-lg"
                aria-label="Next track"
                onClick={onAdvanceNext}
                disabled={!canNext}
                className="text-white"
              >
                <SkipForward className="h-6 w-6" />
              </Button>

              <Button
                variant="icon"
                size="icon-lg"
                aria-label={`Repeat: ${state.repeatMode}`}
                onClick={onCycleRepeat}
                className={
                  state.repeatMode !== "off"
                    ? "text-[rgb(var(--grace-accent-rgb))]"
                    : "text-white/65"
                }
              >
                {state.repeatMode === "one" ? (
                  <Repeat1 className="h-5 w-5" />
                ) : (
                  <Repeat className="h-5 w-5" />
                )}
              </Button>
            </div>

            {/* Clean Labeled 5-Action Bottom Utility Row */}
            <div
              className={cn(
                "grid grid-cols-5 items-center border-t border-white/[0.08] pt-1.5",
                inlineLyricsOpen ? "mt-2.5" : "mt-3.5",
              )}
            >
              <button
                type="button"
                aria-label="Sleep timer"
                onClick={onOpenSleepTimer}
                className={cn(
                  "flex min-h-[44px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-xl border-0 bg-transparent text-[10px] font-medium transition-colors",
                  state.sleepTimerMode !== "off"
                    ? "text-[rgb(var(--grace-accent-rgb))]"
                    : "text-white/65 hover:text-white",
                )}
              >
                <Moon className="h-4.5 w-4.5" />
                <span>Sleep</span>
              </button>

              <button
                type="button"
                aria-label={`Playback speed ${speedLabel}`}
                onClick={onOpenAudioDsp}
                className={cn(
                  "flex min-h-[44px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-xl border-0 bg-transparent text-[10px] font-medium tabular-nums transition-colors",
                  Math.abs(state.audio.playbackRate - 1) > 0.01
                    ? "text-[rgb(var(--grace-accent-rgb))]"
                    : "text-white/65 hover:text-white",
                )}
              >
                <Gauge className="h-4.5 w-4.5" />
                <span>{speedLabel}</span>
              </button>

              <button
                type="button"
                aria-label="Up next queue"
                onClick={onOpenQueue}
                className="flex min-h-[44px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-xl border-0 bg-transparent text-[10px] font-medium text-white/75 transition-colors hover:text-white"
              >
                <ListMusic className="h-4.5 w-4.5" />
                <span>Queue</span>
              </button>

              <button
                type="button"
                aria-label={inlineLyricsOpen ? "Show album artwork" : "Show synced lyrics"}
                aria-pressed={inlineLyricsOpen}
                onClick={onToggleInlineLyrics}
                className={cn(
                  "flex min-h-[44px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-xl border-0 bg-transparent text-[10px] font-medium transition-colors",
                  inlineLyricsOpen
                    ? "text-[rgb(var(--grace-accent-rgb))]"
                    : "text-white/65 hover:text-white",
                )}
              >
                <MicVocal className="h-4.5 w-4.5" />
                <span>Lyrics</span>
              </button>

              <button
                type="button"
                aria-label="Audio and DSP settings"
                onClick={onOpenAudioDsp}
                className="flex min-h-[44px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-xl border-0 bg-transparent text-[10px] font-medium text-white/65 transition-colors hover:text-white"
              >
                <SlidersHorizontal className="h-4.5 w-4.5" />
                <span>DSP</span>
              </button>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
