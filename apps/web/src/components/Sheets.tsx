import { Dialog } from "@base-ui/react/dialog";
import type { Track } from "@grace/contracts";
import {
  ArrowDown,
  ArrowUp,
  CheckSquare,
  Disc3,
  Gauge,
  HardDrive,
  Heart,
  ListEnd,
  ListStart,
  MicVocal,
  Moon,
  Radio,
  RefreshCw,
  Repeat,
  Repeat1,
  Search,
  Shuffle,
  SlidersHorizontal,
  Trash2,
  User,
  X,
} from "lucide-react";
import { useState } from "react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import type { ReplayGainMode } from "../audio/WebAudioEngine.ts";
import { cn } from "../lib/cn.ts";
import { formatBytes, formatDuration, formatSampleRate } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { Button } from "./ui/Button.tsx";

const formatTotalTime = (ms: number): string => {
  const totalSec = Math.max(0, Math.floor(ms / 1_000));
  const hrs = Math.floor(totalSec / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
};

export interface QueueSheetProps {
  readonly state: GracePlayerState;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onPlayQueueAt: (index: number) => void;
  readonly onMoveItem: (from: number, to: number) => void;
  readonly onRemoveItem: (index: number) => void;
  readonly onClearQueue: () => void;
  readonly onToggleShuffle: () => void;
  readonly onCycleRepeat: () => void;
}

export function QueueSheet({
  state,
  open,
  onClose,
  onPlayQueueAt,
  onMoveItem,
  onRemoveItem,
  onClearQueue,
  onToggleShuffle,
  onCycleRepeat,
}: QueueSheetProps) {
  const [filterText, setFilterText] = useState("");
  const totalMs = state.queue.reduce((acc, t) => acc + t.durationMs, 0);
  const remainingMs = state.queue
    .slice(Math.max(0, state.queueIndex))
    .reduce((acc, t) => acc + t.durationMs, 0);

  const q = filterText.trim().toLowerCase();
  const indexedQueue = state.queue
    .map((track, index) => ({ track, index }))
    .filter(
      ({ track }) =>
        q.length === 0 ||
        track.title.toLowerCase().includes(q) ||
        track.artist.toLowerCase().includes(q),
    );

  return (
    <Dialog.Root open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs" />
        <Dialog.Popup className="fixed inset-x-0 bottom-0 z-50 mx-auto flex h-[86dvh] w-full max-w-2xl flex-col rounded-t-3xl border border-white/[0.1] bg-[#121316] text-ink shadow-2xl outline-none md:inset-y-8 md:h-auto md:rounded-3xl">
          {/* Header matching Symfonium Up Next */}
          <div className="flex shrink-0 items-center justify-between border-b border-white/[0.08] px-5 py-4">
            <div className="min-w-0">
              <Dialog.Title className="m-0 text-base font-bold text-ink">Up next</Dialog.Title>
              <p className="m-0 mt-0.5 text-xs tabular-nums text-ink-secondary">
                {state.queue.length > 0
                  ? `${Math.max(1, state.queueIndex + 1)} of ${state.queue.length} · ${formatTotalTime(totalMs)} (${formatTotalTime(remainingMs)} left)`
                  : "Queue is empty"}
              </p>
            </div>

            <div className="flex items-center gap-1">
              <Button
                variant="icon"
                size="icon"
                aria-label={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
                onClick={onToggleShuffle}
                className={
                  state.shuffle ? "text-[rgb(var(--grace-accent-rgb))]" : "text-ink-secondary"
                }
              >
                <Shuffle className="h-4 w-4" />
              </Button>
              <Button
                variant="icon"
                size="icon"
                aria-label={`Repeat: ${state.repeatMode}`}
                onClick={onCycleRepeat}
                className={
                  state.repeatMode !== "off"
                    ? "text-[rgb(var(--grace-accent-rgb))]"
                    : "text-ink-secondary"
                }
              >
                {state.repeatMode === "one" ? (
                  <Repeat1 className="h-4 w-4" />
                ) : (
                  <Repeat className="h-4 w-4" />
                )}
              </Button>
              <Button
                variant="icon"
                size="icon"
                aria-label="Clear queue"
                title="Clear queue"
                disabled={state.queue.length === 0}
                onClick={onClearQueue}
                className="text-ink-secondary hover:text-red-400"
              >
                <Trash2 className="h-4 w-4" />
              </Button>
              <Button variant="icon" size="icon" aria-label="Close up next" onClick={onClose}>
                <X className="h-5 w-5" />
              </Button>
            </div>
          </div>

          {/* Source pill + Queue search */}
          <div className="flex shrink-0 items-center gap-2 px-5 py-3">
            <span className="shrink-0 rounded-full border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-ink-secondary">
              {state.queueSourceLabel}
            </span>
            <label className="relative flex flex-1 items-center" aria-label="Filter queue">
              <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-ink-muted" />
              <input
                type="search"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="Filter queue"
                className="h-9 w-full rounded-full border border-white/[0.08] bg-surface pl-8 pr-3 text-xs text-ink placeholder:text-ink-muted focus:border-white/25 focus:outline-none"
              />
            </label>
          </div>

          {/* Queue items with reorder & remove */}
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-6">
            {indexedQueue.length === 0 ? (
              <p className="py-12 text-center text-sm text-ink-muted">No songs in queue.</p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {indexedQueue.map(({ track, index }) => {
                  const isActive = index === state.queueIndex;
                  return (
                    <li
                      key={`${track.id}-${index}`}
                      className={cn(
                        "flex min-h-[56px] items-center gap-2 rounded-xl px-2 py-1.5",
                        isActive ? "bg-white/[0.09]" : "hover:bg-white/[0.04]",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => onPlayQueueAt(index)}
                        className="flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-left"
                      >
                        <span className="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-elevated">
                          <CoverArt
                            coverHash={track.coverHash}
                            seedText={track.album || track.title}
                            sizes={40}
                          />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span
                            className={cn(
                              "block truncate text-sm",
                              isActive ? "font-semibold text-white" : "font-medium text-ink",
                            )}
                          >
                            {track.title}
                          </span>
                          <span className="block truncate text-xs text-ink-secondary">
                            {track.artist} · {formatDuration(track.durationMs)}
                          </span>
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center">
                        <Button
                          variant="icon"
                          size="icon-sm"
                          aria-label={`Move ${track.title} up`}
                          disabled={index === 0}
                          onClick={() => onMoveItem(index, index - 1)}
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="icon"
                          size="icon-sm"
                          aria-label={`Move ${track.title} down`}
                          disabled={index === state.queue.length - 1}
                          onClick={() => onMoveItem(index, index + 1)}
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="icon"
                          size="icon-sm"
                          aria-label={`Remove ${track.title} from queue`}
                          onClick={() => onRemoveItem(index)}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface AudioDspSheetProps {
  readonly state: GracePlayerState;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onSetReplayGainMode: (mode: ReplayGainMode) => void;
  readonly onSetPlaybackRate: (rate: number) => void;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;

export function AudioDspSheet({
  state,
  open,
  onClose,
  onSetReplayGainMode,
  onSetPlaybackRate,
}: AudioDspSheetProps) {
  const track = state.currentTrack;
  const sampleRate = formatSampleRate(track?.sampleRateHz);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs" />
        <Dialog.Popup className="fixed inset-x-0 bottom-0 z-50 mx-auto w-full max-w-md rounded-t-3xl border border-white/[0.1] bg-[#141518] p-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-ink shadow-2xl outline-none md:inset-y-auto md:top-1/2 md:-translate-y-1/2 md:rounded-3xl">
          <div className="mb-4 flex items-center justify-between">
            <Dialog.Title className="m-0 flex items-center gap-2 text-base font-bold text-ink">
              <SlidersHorizontal className="h-4.5 w-4.5 text-[rgb(var(--grace-accent-rgb))]" />
              Audio &amp; DSP
            </Dialog.Title>
            <Button variant="icon" size="icon" aria-label="Close audio settings" onClick={onClose}>
              <X className="h-5 w-5" />
            </Button>
          </div>

          <div className="space-y-5">
            {/* ReplayGain 2.0 */}
            <div>
              <div className="mb-2 flex items-baseline justify-between">
                <span className="text-xs font-semibold uppercase tracking-[0.08em] text-ink-secondary">
                  ReplayGain 2.0 (-18 LUFS)
                </span>
                <span className="text-xs tabular-nums text-ink-muted">
                  {state.audio.replayGainMode === "off"
                    ? "Off"
                    : `${state.audio.appliedGainDb >= 0 ? "+" : ""}${state.audio.appliedGainDb.toFixed(1)} dB`}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(["track", "album", "off"] as const).map((mode) => {
                  const active = state.audio.replayGainMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      aria-label={`ReplayGain: ${mode}`}
                      onClick={() => onSetReplayGainMode(mode)}
                      className={cn(
                        "h-11 cursor-pointer rounded-xl border text-sm font-medium capitalize transition-colors",
                        active
                          ? "border-transparent bg-[rgb(var(--grace-accent-rgb))] font-semibold text-black"
                          : "border-white/[0.08] bg-surface text-ink-secondary hover:bg-elevated hover:text-ink",
                      )}
                    >
                      {mode}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Playback Speed */}
            <div>
              <div className="mb-2 flex items-baseline justify-between">
                <span className="text-xs font-semibold uppercase tracking-[0.08em] text-ink-secondary">
                  Playback speed
                </span>
                <span className="text-xs tabular-nums text-ink-muted">
                  {state.audio.playbackRate.toFixed(2).replace(/\.00$/u, "")}x
                </span>
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {SPEED_OPTIONS.map((rate) => {
                  const active = Math.abs(state.audio.playbackRate - rate) < 0.01;
                  return (
                    <button
                      key={rate}
                      type="button"
                      onClick={() => onSetPlaybackRate(rate)}
                      className={cn(
                        "h-11 cursor-pointer rounded-xl border text-xs font-semibold tabular-nums transition-colors",
                        active
                          ? "border-transparent bg-[rgb(var(--grace-accent-rgb))] text-black"
                          : "border-white/[0.08] bg-surface text-ink-secondary hover:bg-elevated hover:text-ink",
                      )}
                    >
                      {rate}x
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Output Stream Info */}
            {track !== null ? (
              <dl className="m-0 divide-y divide-white/[0.07] rounded-2xl bg-surface px-4 text-xs">
                <div className="flex justify-between py-2.5">
                  <dt className="text-ink-secondary">Source format</dt>
                  <dd className="m-0 font-medium tabular-nums text-ink">
                    {track.codec.toUpperCase()}
                    {sampleRate !== null ? ` · ${sampleRate}` : ""}
                  </dd>
                </div>
                <div className="flex justify-between py-2.5">
                  <dt className="text-ink-secondary">Cache state</dt>
                  <dd className="m-0 font-medium text-ink">
                    {state.cachedTrackIds.has(track.id) ? "Cached on device" : "Streaming"}
                  </dd>
                </div>
              </dl>
            ) : null}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface SleepTimerSheetProps {
  readonly state: GracePlayerState;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onSetSleepTimer: (setting: number | "end-of-track" | null) => void;
}

export function SleepTimerSheet({ state, open, onClose, onSetSleepTimer }: SleepTimerSheetProps) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs" />
        <Dialog.Popup className="fixed inset-x-0 bottom-0 z-50 mx-auto w-full max-w-sm rounded-t-3xl border border-white/[0.1] bg-[#141518] p-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-ink shadow-2xl outline-none md:inset-y-auto md:top-1/2 md:-translate-y-1/2 md:rounded-3xl">
          <div className="mb-4 flex items-center justify-between">
            <Dialog.Title className="m-0 flex items-center gap-2 text-base font-bold text-ink">
              <Moon className="h-4.5 w-4.5 text-[rgb(var(--grace-accent-rgb))]" />
              Sleep timer
            </Dialog.Title>
            <Button variant="icon" size="icon" aria-label="Close sleep timer" onClick={onClose}>
              <X className="h-5 w-5" />
            </Button>
          </div>

          {state.sleepTimerMode !== "off" ? (
            <div className="mb-4 flex items-center justify-between rounded-xl bg-white/[0.06] px-3.5 py-2.5 text-xs">
              <span className="font-medium text-white">
                {state.sleepTimerMode === "end-of-track"
                  ? "Pausing after current track"
                  : `Pausing in ${formatTotalTime(state.sleepTimerRemainingMs ?? 0)}`}
              </span>
              <button
                type="button"
                onClick={() => onSetSleepTimer(null)}
                className="cursor-pointer border-0 bg-transparent text-xs font-semibold text-[rgb(var(--grace-accent-rgb))]"
              >
                Cancel
              </button>
            </div>
          ) : null}

          <div className="grid grid-cols-3 gap-2">
            {[5, 15, 30, 45, 60].map((mins) => (
              <button
                key={mins}
                type="button"
                onClick={() => {
                  onSetSleepTimer(mins);
                  onClose();
                }}
                className="h-11 cursor-pointer rounded-xl border border-white/[0.08] bg-surface text-sm font-medium text-ink transition-colors hover:bg-elevated"
              >
                {mins} min
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                onSetSleepTimer("end-of-track");
                onClose();
              }}
              className={cn(
                "h-11 cursor-pointer rounded-xl border text-xs font-semibold transition-colors",
                state.sleepTimerMode === "end-of-track"
                  ? "border-transparent bg-[rgb(var(--grace-accent-rgb))] text-black"
                  : "border-white/[0.08] bg-surface text-ink-secondary hover:bg-elevated hover:text-ink",
              )}
            >
              End of song
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface TrackActionSheetProps {
  readonly track: Track | null;
  readonly isFavorite: boolean;
  readonly onClose: () => void;
  readonly onPlayNext: (track: Track) => void;
  readonly onAddToQueue: (track: Track) => void;
  readonly onToggleFavorite: (track: Track) => void;
  readonly onGoToAlbum: (album: string, artist: string) => void;
  readonly onGoToArtist: (artist: string) => void;
  readonly onOpenAudioDsp: () => void;
  readonly onOpenSleepTimer: () => void;
  readonly onOpenFullLyrics?: (() => void) | undefined;
  readonly onSelectMultiple?: ((track: Track) => void) | undefined;
}

export function TrackActionSheet({
  track,
  isFavorite,
  onClose,
  onPlayNext,
  onAddToQueue,
  onToggleFavorite,
  onGoToAlbum,
  onGoToArtist,
  onOpenAudioDsp,
  onOpenSleepTimer,
  onOpenFullLyrics,
  onSelectMultiple,
}: TrackActionSheetProps) {
  if (track === null) return null;

  const actions = [
    {
      icon: ListStart,
      label: "Play next",
      onClick: () => {
        onPlayNext(track);
        onClose();
      },
    },
    {
      icon: ListEnd,
      label: "Add to queue",
      onClick: () => {
        onAddToQueue(track);
        onClose();
      },
    },
    {
      icon: Heart,
      label: isFavorite ? "Remove from favorites" : "Add to favorites",
      onClick: () => {
        onToggleFavorite(track);
        onClose();
      },
    },
    {
      icon: Disc3,
      label: `Go to album: ${track.album}`,
      onClick: () => {
        onGoToAlbum(track.album, track.artist);
        onClose();
      },
    },
    {
      icon: User,
      label: `Go to artist: ${track.artist}`,
      onClick: () => {
        onGoToArtist(track.artist);
        onClose();
      },
    },
    ...(onOpenFullLyrics !== undefined
      ? [
          {
            icon: MicVocal,
            label: "Full-screen lyrics",
            onClick: () => {
              onClose();
              onOpenFullLyrics();
            },
          },
        ]
      : []),
    {
      icon: Gauge,
      label: "Audio, ReplayGain & speed",
      onClick: () => {
        onClose();
        onOpenAudioDsp();
      },
    },
    {
      icon: Moon,
      label: "Sleep timer",
      onClick: () => {
        onClose();
        onOpenSleepTimer();
      },
    },
    ...(onSelectMultiple !== undefined
      ? [
          {
            icon: CheckSquare,
            label: "Select multiple tracks",
            onClick: () => {
              onSelectMultiple(track);
              onClose();
            },
          },
        ]
      : []),
  ];

  return (
    <Dialog.Root open onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs" />
        <Dialog.Popup className="fixed inset-x-0 bottom-0 z-50 mx-auto w-full max-w-md rounded-t-3xl border border-white/[0.1] bg-[#141518] p-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] text-ink shadow-2xl outline-none md:inset-y-auto md:top-1/2 md:-translate-y-1/2 md:rounded-3xl">
          <div className="mb-3 flex items-center gap-3 border-b border-white/[0.08] pb-3">
            <div className="h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-elevated">
              <CoverArt
                coverHash={track.coverHash}
                seedText={track.album || track.title}
                sizes={44}
              />
            </div>
            <div className="min-w-0 flex-1">
              <Dialog.Title className="m-0 truncate text-sm font-semibold text-ink">
                {track.title}
              </Dialog.Title>
              <p className="m-0 truncate text-xs text-ink-secondary">
                {track.artist} · {track.album}
              </p>
            </div>
            <Button variant="icon" size="icon" aria-label="Close actions" onClick={onClose}>
              <X className="h-4.5 w-4.5" />
            </Button>
          </div>

          <div className="flex flex-col gap-1">
            {actions.map((action) => {
              const Icon = action.icon;
              return (
                <button
                  key={action.label}
                  type="button"
                  onClick={action.onClick}
                  className="flex h-12 w-full cursor-pointer items-center gap-3.5 rounded-xl bg-surface/65 px-3.5 text-left text-sm font-medium text-ink transition-colors hover:bg-elevated"
                >
                  <Icon className="h-4.5 w-4.5 shrink-0 text-ink-secondary" />
                  <span className="truncate">{action.label}</span>
                </button>
              );
            })}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface LibrarySettingsSheetProps {
  readonly state: GracePlayerState;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onTriggerScan: () => void;
}

export function LibrarySettingsSheet({
  state,
  open,
  onClose,
  onTriggerScan,
}: LibrarySettingsSheetProps) {
  const isLive = state.wsStatus === "live";
  const storageLabel = state.cacheStorageMode === "opfs" ? "On this device" : "Session memory";

  return (
    <Dialog.Root open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs" />
        <Dialog.Popup className="fixed inset-x-0 bottom-0 z-50 mx-auto w-full max-w-md rounded-t-3xl border border-white/[0.1] bg-[#141518] p-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-ink shadow-2xl outline-none md:inset-y-auto md:top-1/2 md:-translate-y-1/2 md:rounded-3xl">
          <div className="mb-4 flex items-center justify-between">
            <Dialog.Title className="m-0 text-base font-bold text-ink">
              Library &amp; Sync
            </Dialog.Title>
            <Button
              variant="icon"
              size="icon"
              aria-label="Close library settings"
              onClick={onClose}
            >
              <X className="h-5 w-5" />
            </Button>
          </div>

          <dl className="m-0 divide-y divide-white/[0.07] rounded-2xl bg-surface px-4 text-xs">
            <div className="flex items-center justify-between py-3">
              <dt className="inline-flex items-center gap-1.5 text-ink-secondary">
                <Radio className="h-3.5 w-3.5" />
                Server sync
              </dt>
              <dd className={cn("m-0 font-semibold", isLive ? "text-live" : "text-ink-secondary")}>
                {isLive ? "Live sync" : "Offline cache"}
              </dd>
            </div>
            <div className="flex items-center justify-between py-3">
              <dt className="inline-flex items-center gap-1.5 text-ink-secondary">
                <HardDrive className="h-3.5 w-3.5" />
                Offline cache
              </dt>
              <dd className="m-0 font-medium tabular-nums text-ink">
                {state.cachedTrackCount} cached ({formatBytes(state.cachedBytes)})
              </dd>
            </div>
            <div className="flex items-center justify-between py-3">
              <dt className="text-ink-secondary">Storage</dt>
              <dd className="m-0 text-ink-muted">{storageLabel}</dd>
            </div>
            {state.stats !== null ? (
              <div className="flex items-center justify-between py-3">
                <dt className="text-ink-secondary">Indexed library</dt>
                <dd className="m-0 tabular-nums text-ink">
                  {state.stats.trackCount} songs · {state.stats.albumCount} albums
                </dd>
              </div>
            ) : null}
          </dl>

          <Button
            variant="primary"
            size="md"
            className="mt-4 h-11 w-full rounded-xl"
            disabled={state.isScanning}
            onClick={onTriggerScan}
          >
            <RefreshCw className={cn("h-4 w-4", state.isScanning && "animate-spin")} />
            {state.isScanning ? "Scanning library..." : "Scan library"}
          </Button>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
