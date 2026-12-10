import { Dialog } from "@base-ui/react/dialog";
import {
  CheckCircle2,
  ChevronDown,
  Disc3,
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
} from "lucide-react";
import { useSyncExternalStore } from "react";

import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import type { ReplayGainMode } from "../audio/WebAudioEngine.ts";
import { cn } from "../lib/cn.ts";
import { formatDuration, formatSampleRate } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { KaraokeLyrics } from "./KaraokeLyrics.tsx";
import { TrackRow } from "./TrackRow.tsx";
import { Button } from "./ui/Button.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

export type NowPlayingTab = "lyrics" | "queue" | "details";
export type MobilePlayerTab = "player" | "lyrics" | "queue";

export interface NowPlayingViewProps {
  readonly state: GracePlayerState;
  readonly open: boolean;
  readonly desktopTab: NowPlayingTab;
  readonly mobileTab: MobilePlayerTab;
  readonly onDesktopTabChange: (tab: NowPlayingTab) => void;
  readonly onMobileTabChange: (tab: MobilePlayerTab) => void;
  readonly onClose: () => void;
  readonly onPlayTrackAt: (index: number) => void;
  readonly onPlayPrevious: () => void;
  readonly onTogglePlay: () => void;
  readonly onAdvanceNext: () => void;
  readonly onSeekTo: (positionMs: number) => void;
  readonly onToggleShuffle: () => void;
  readonly onCycleRepeat: () => void;
  readonly onSetReplayGainMode: (mode: ReplayGainMode) => void;
  readonly onCycleReplayGain: () => void;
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
  desktopTab,
  mobileTab,
  onDesktopTabChange,
  onMobileTabChange,
  onClose,
  onPlayTrackAt,
  onPlayPrevious,
  onTogglePlay,
  onAdvanceNext,
  onSeekTo,
  onToggleShuffle,
  onCycleRepeat,
  onSetReplayGainMode,
  onCycleReplayGain,
  onCoverImageLoad,
}: NowPlayingViewProps) {
  const isMobileViewport = useSyncExternalStore(
    subscribeMobileViewport,
    getMobileViewportSnapshot,
    () => false,
  );

  if (!open) return null;

  const track = state.currentTrack;
  const isCached = track !== null && state.cachedTrackIds.has(track.id);
  const sampleRateLabel = formatSampleRate(track?.sampleRateHz);
  const specLabel =
    track !== null
      ? sampleRateLabel !== null
        ? `${track.codec.toUpperCase()} · ${sampleRateLabel}`
        : track.codec.toUpperCase()
      : null;

  const canNext =
    track !== null &&
    (state.shuffle || state.repeatMode !== "off" || state.currentIndex < state.tracks.length - 1);

  if (!isMobileViewport) {
    return (
      /* Desktop YT Music / Metrolist full-immersion overlay docked cleanly above the persistent Player Bar */
      <div
        role="region"
        aria-label="Now playing"
        className="grace-now-playing-backdrop fixed inset-x-0 top-0 bottom-[84px] z-30 flex flex-col overflow-hidden"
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
          className="pointer-events-none absolute inset-0 z-0 bg-gradient-to-b from-black/35 via-black/45 to-[#09090b]/90"
        />

        {/* Top Bar inside Desktop Now Playing */}
        <div className="relative z-10 flex h-16 shrink-0 items-center justify-between px-6">
          <button
            type="button"
            onClick={onClose}
            aria-label="Close now playing"
            className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full px-3 text-sm font-medium text-white/80 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            <ChevronDown className="h-5 w-5" />
            <span>Back to library</span>
          </button>

          {specLabel !== null ? (
            <div className="flex items-center gap-2.5 text-xs font-medium text-white/70">
              <span className="tabular-nums">{specLabel}</span>
              {isCached ? (
                <>
                  <span aria-hidden="true" className="opacity-45">
                    ·
                  </span>
                  <span className="inline-flex items-center gap-1 text-live">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Cached offline
                  </span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Desktop Split: Left Large Album Art Hero, Right Tabbed Up Next / Lyrics / Details */}
        <div className="relative z-10 mx-auto grid min-h-0 w-full max-w-[1320px] flex-1 grid-cols-[minmax(320px,0.9fr)_minmax(420px,1.15fr)] gap-12 px-10 pb-8 pt-2">
          {/* Left Hero Artwork + Metadata */}
          <div className="flex flex-col items-center justify-center">
            <div className="w-[min(400px,46vh)] max-w-full">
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
                <div className="mt-6">
                  <h2 className="m-0 truncate text-2xl font-bold tracking-[-0.025em] text-white">
                    {track.title}
                  </h2>
                  <p className="m-0 mt-1.5 truncate text-sm font-medium text-white/75">
                    {track.artist}
                    <span className="mx-1.5 text-white/40" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-white/55">{track.album}</span>
                  </p>
                </div>
              ) : null}
            </div>
          </div>

          {/* Right Tabbed Panel (YT Music / Metrolist triad) */}
          <div className="flex min-h-0 flex-col">
            <div
              role="tablist"
              aria-label="Now playing views"
              className="flex shrink-0 items-center gap-1 border-b border-white/[0.1]"
            >
              {(
                [
                  { id: "lyrics", label: "Lyrics" },
                  { id: "queue", label: `Up Next (${state.tracks.length})` },
                  { id: "details", label: "Audio" },
                ] as const
              ).map((tab) => {
                const selected = desktopTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => onDesktopTabChange(tab.id)}
                    className={cn(
                      "relative cursor-pointer px-4 py-3 text-xs font-semibold uppercase tracking-[0.1em] transition-colors",
                      selected ? "text-white" : "text-white/50 hover:text-white/80",
                    )}
                  >
                    {tab.label}
                    {selected ? (
                      <span className="absolute inset-x-3 bottom-0 h-[2px] rounded-full bg-white" />
                    ) : null}
                  </button>
                );
              })}
            </div>

            {desktopTab === "lyrics" ? (
              <KaraokeLyrics
                trackId={track?.id ?? null}
                lyrics={state.lyrics}
                activeLyric={state.activeLyric}
                onSeekToMs={onSeekTo}
              />
            ) : desktopTab === "queue" ? (
              <div className="grace-scroll-fade min-h-0 flex-1 overflow-y-auto py-4 pr-1">
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {state.tracks.map((item, idx) => (
                    <li key={item.id}>
                      <TrackRow
                        index={idx}
                        track={item}
                        isActive={track?.id === item.id}
                        isPlaying={state.audio.isPlaying}
                        isCached={state.cachedTrackIds.has(item.id)}
                        showAlbumColumn={false}
                        onSelect={() => onPlayTrackAt(idx)}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto py-6">
                <div className="max-w-md space-y-6">
                  <div>
                    <h3 className="m-0 text-xs font-semibold uppercase tracking-[0.1em] text-white/55">
                      ReplayGain Loudness Normalization
                    </h3>
                    <div className="mt-3 grid grid-cols-3 gap-2">
                      {(["track", "album", "off"] as const).map((mode) => {
                        const active = state.audio.replayGainMode === mode;
                        return (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => onSetReplayGainMode(mode)}
                            className={cn(
                              "h-11 cursor-pointer rounded-xl border text-sm font-medium capitalize transition-colors",
                              active
                                ? "border-white bg-white text-black font-semibold"
                                : "border-white/[0.12] bg-white/[0.05] text-white/80 hover:bg-white/[0.1]",
                            )}
                          >
                            {mode}
                          </button>
                        );
                      })}
                    </div>
                    <p className="mt-2.5 text-xs text-white/60 tabular-nums">
                      Applied gain:{" "}
                      {state.audio.replayGainMode === "off"
                        ? "0.0 dB (bypassed)"
                        : `${state.audio.appliedGainDb >= 0 ? "+" : ""}${state.audio.appliedGainDb.toFixed(1)} dB`}
                    </p>
                  </div>

                  {track !== null ? (
                    <dl className="m-0 divide-y divide-white/[0.08] text-sm">
                      <div className="flex justify-between py-2.5">
                        <dt className="text-white/55">Format</dt>
                        <dd className="m-0 font-medium text-white tabular-nums">
                          {specLabel ?? track.codec.toUpperCase()}
                        </dd>
                      </div>
                      <div className="flex justify-between py-2.5">
                        <dt className="text-white/55">Offline cache</dt>
                        <dd className="m-0 font-medium text-white">
                          {isCached ? "Cached on device" : "Streaming"}
                        </dd>
                      </div>
                      <div className="flex justify-between py-2.5">
                        <dt className="text-white/55">Duration</dt>
                        <dd className="m-0 font-medium text-white tabular-nums">
                          {formatDuration(track.durationMs)}
                        </dd>
                      </div>
                    </dl>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    /* Mobile Metrolist / Symfonium Full-Screen Now Playing Sheet */
    <Dialog.Root open={open} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/80 md:hidden" />
        <Dialog.Popup className="grace-now-playing-backdrop fixed inset-0 z-50 grid h-dvh w-full grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden text-white outline-none md:hidden">
          {track?.coverHash !== undefined ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -inset-12 z-0 bg-cover bg-center opacity-[0.34] blur-[76px] saturate-150"
              style={{ backgroundImage: `url(/api/covers/${track.coverHash})` }}
            />
          ) : null}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-0 bg-gradient-to-b from-black/30 via-black/50 to-[#09090b]/95"
          />

          {/* Mobile Sheet Top Bar */}
          <div className="relative z-10 grid grid-cols-[44px_1fr_auto] items-center gap-2 px-4 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))]">
            <Button
              variant="icon"
              size="icon-lg"
              className="text-white/85 hover:text-white"
              aria-label="Close now playing"
              onClick={onClose}
            >
              <ChevronDown className="h-6 w-6" />
            </Button>

            <div className="min-w-0 text-center">
              <Dialog.Title className="m-0 text-3xs font-semibold uppercase tracking-[0.14em] text-white/55">
                Playing from library
              </Dialog.Title>
              {track !== null ? (
                <p className="m-0 truncate text-xs font-medium text-white/85">{track.album}</p>
              ) : null}
            </div>

            <button
              type="button"
              onClick={onCycleReplayGain}
              aria-label={`ReplayGain: ${state.audio.replayGainMode}`}
              className="inline-flex h-11 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium text-white/80 hover:bg-white/[0.08] hover:text-white"
            >
              <Gauge className="h-4 w-4" />
              <span className="capitalize">RG {state.audio.replayGainMode}</span>
            </button>
          </div>

          {/* Mobile Center Content: Player | Lyrics | Up Next */}
          <div className="relative z-10 flex min-h-0 flex-col overflow-hidden px-5">
            {mobileTab === "player" ? (
              <div className="flex min-h-0 flex-1 flex-col justify-center gap-6 py-2">
                {/* Large crisp centered album art */}
                <div className="flex items-center justify-center">
                  <div className="aspect-square w-[min(340px,84vw)] overflow-hidden rounded-2xl bg-elevated ring-1 ring-white/[0.14] shadow-[0_24px_64px_rgba(0,0,0,0.68)]">
                    <CoverArt
                      coverHash={track?.coverHash}
                      seedText={track?.album ?? track?.title ?? "Grace"}
                      alt={track !== null ? `${track.album} cover` : ""}
                      loading="eager"
                      className="text-5xl"
                      onImageLoad={onCoverImageLoad}
                    />
                  </div>
                </div>

                {/* Tightly grouped metadata + scrubber + transport */}
                <div className="space-y-4">
                  <div>
                    <h2 className="m-0 truncate text-[1.4rem] font-bold tracking-[-0.02em] text-white">
                      {track?.title ?? "Nothing playing"}
                    </h2>
                    <p className="m-0 mt-1 truncate text-sm text-white/75">
                      {track?.artist ?? "Choose a song to play"}
                    </p>
                    {specLabel !== null ? (
                      <p className="m-0 mt-1.5 flex items-center gap-2 text-2xs font-medium text-white/55">
                        <span className="tabular-nums">{specLabel}</span>
                        {isCached ? (
                          <span className="inline-flex items-center gap-1 text-live">
                            · <CheckCircle2 className="h-3 w-3" /> Cached
                          </span>
                        ) : null}
                      </p>
                    ) : null}
                  </div>

                  {/* Full-width tactile scrubber */}
                  <div>
                    <Scrubber
                      label="Seek playback position"
                      min={0}
                      max={Math.max(1, state.audio.durationMs)}
                      step={250}
                      value={state.audio.positionMs}
                      disabled={track === null}
                      cached={isCached}
                      alwaysShowThumb
                      valueText={`${formatDuration(state.audio.positionMs)} of ${formatDuration(state.audio.durationMs)}`}
                      onChange={onSeekTo}
                    />
                    <div className="-mt-2 flex justify-between text-2xs tabular-nums text-white/65">
                      <span>{formatDuration(state.audio.positionMs)}</span>
                      <span>{formatDuration(state.audio.durationMs)}</span>
                    </div>
                  </div>

                  {/* Shuffle / Prev / 56px White Play / Next / Repeat */}
                  <div className="flex items-center justify-between pt-1">
                    <Button
                      variant="icon"
                      size="icon-lg"
                      aria-label={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
                      aria-pressed={state.shuffle}
                      onClick={onToggleShuffle}
                      className={
                        state.shuffle
                          ? "text-[rgb(var(--grace-accent-rgb))]"
                          : "text-white/65 hover:text-white"
                      }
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
                      <SkipBack className="h-6 w-6 fill-current" />
                    </Button>

                    <Button
                      variant="play"
                      size="play-lg"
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
                      size="icon-lg"
                      aria-label="Next track"
                      onClick={onAdvanceNext}
                      disabled={!canNext}
                      className="text-white"
                    >
                      <SkipForward className="h-6 w-6 fill-current" />
                    </Button>

                    <Button
                      variant="icon"
                      size="icon-lg"
                      aria-label={`Repeat: ${state.repeatMode}`}
                      onClick={onCycleRepeat}
                      className={
                        state.repeatMode !== "off"
                          ? "text-[rgb(var(--grace-accent-rgb))]"
                          : "text-white/65 hover:text-white"
                      }
                    >
                      {state.repeatMode === "one" ? (
                        <Repeat1 className="h-5 w-5" />
                      ) : (
                        <Repeat className="h-5 w-5" />
                      )}
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                {/* Compact track mini-strip + Prev/Play/Next + slim Scrubber */}
                {track !== null ? (
                  <div className="shrink-0 border-b border-white/[0.1] pb-2 pt-1">
                    <div className="flex items-center gap-2">
                      <div className="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-elevated ring-1 ring-white/[0.12]">
                        <CoverArt
                          coverHash={track.coverHash}
                          seedText={track.album || track.title}
                          sizes={40}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="m-0 truncate text-sm font-semibold text-white">
                          {track.title}
                        </p>
                        <p className="m-0 truncate text-xs text-white/65">{track.artist}</p>
                      </div>
                      <Button
                        variant="icon"
                        size="icon-lg"
                        className="text-white/85"
                        aria-label="Previous track"
                        onClick={onPlayPrevious}
                      >
                        <SkipBack className="h-4.5 w-4.5 fill-current" />
                      </Button>
                      <Button
                        variant="play"
                        size="icon-lg"
                        className="h-11 w-11 shrink-0"
                        aria-label={state.audio.isPlaying ? "Pause" : "Play"}
                        onClick={onTogglePlay}
                      >
                        {state.audio.isPlaying ? (
                          <Pause className="h-4.5 w-4.5 fill-current" />
                        ) : (
                          <Play className="h-4.5 w-4.5 translate-x-[1px] fill-current" />
                        )}
                      </Button>
                      <Button
                        variant="icon"
                        size="icon-lg"
                        className="text-white/85"
                        aria-label="Next track"
                        onClick={onAdvanceNext}
                        disabled={!canNext}
                      >
                        <SkipForward className="h-4.5 w-4.5 fill-current" />
                      </Button>
                    </div>

                    <div className="-mb-2 mt-0.5 flex items-center gap-2.5">
                      <span className="w-8 text-right text-2xs tabular-nums text-white/60">
                        {formatDuration(state.audio.positionMs)}
                      </span>
                      <Scrubber
                        label="Seek playback position"
                        min={0}
                        max={Math.max(1, state.audio.durationMs)}
                        step={250}
                        value={state.audio.positionMs}
                        cached={isCached}
                        alwaysShowThumb
                        onChange={onSeekTo}
                      />
                      <span className="w-8 text-2xs tabular-nums text-white/55">
                        {formatDuration(state.audio.durationMs)}
                      </span>
                    </div>
                  </div>
                ) : null}

                {mobileTab === "lyrics" ? (
                  <KaraokeLyrics
                    trackId={track?.id ?? null}
                    lyrics={state.lyrics}
                    activeLyric={state.activeLyric}
                    onSeekToMs={onSeekTo}
                    compact
                  />
                ) : (
                  <div className="grace-scroll-fade min-h-0 flex-1 overflow-y-auto py-3">
                    <ul className="m-0 flex list-none flex-col gap-1 p-0">
                      {state.tracks.map((item, idx) => (
                        <li key={item.id}>
                          <TrackRow
                            index={idx}
                            track={item}
                            isActive={track?.id === item.id}
                            isPlaying={state.audio.isPlaying}
                            isCached={state.cachedTrackIds.has(item.id)}
                            showAlbumColumn={false}
                            onSelect={() => onPlayTrackAt(idx)}
                          />
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Metrolist / YT Music Bottom Sheet Tab Bar: Player | Lyrics | Up Next */}
          <div className="relative z-10 border-t border-white/[0.08] bg-black/35 px-4 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <div className="grid grid-cols-3 gap-1">
              {(
                [
                  { id: "player", label: "Player", icon: Disc3 },
                  { id: "lyrics", label: "Lyrics", icon: MicVocal },
                  { id: "queue", label: "Up Next", icon: ListMusic },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const active = mobileTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => onMobileTabChange(tab.id)}
                    className={cn(
                      "flex h-11 cursor-pointer items-center justify-center gap-2 rounded-full text-xs font-semibold transition-colors",
                      active
                        ? "bg-white/[0.15] text-white"
                        : "text-white/55 hover:bg-white/[0.06] hover:text-white/85",
                    )}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
