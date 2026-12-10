import { Disc3, Search, X } from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { gracePlayerStore } from "./audio/GracePlayerStore.ts";
import type { ReplayGainMode } from "./audio/WebAudioEngine.ts";
import { KaraokeStage } from "./components/KaraokeStage.tsx";
import { MobileStageSheet } from "./components/MobileStageSheet.tsx";
import { TrackRow } from "./components/TrackRow.tsx";
import { TransportDeck } from "./components/TransportDeck.tsx";
import { Button } from "./components/ui/Button.tsx";
import { StatusPopover } from "./components/ui/StatusPopover.tsx";
import { cn } from "./lib/cn.ts";
import { DEFAULT_STAGE_TINT } from "./lib/coverTint.ts";

const REPLAY_GAIN_CYCLE: ReadonlyArray<ReplayGainMode> = ["track", "album", "off"];

export function App() {
  const state = useSyncExternalStore(gracePlayerStore.subscribe, gracePlayerStore.getSnapshot);
  const [stageFocused, setStageFocused] = useState(false);
  const [mobileStageOpen, setMobileStageOpen] = useState(false);
  const [tintByCover, setTintByCover] = useState<{
    readonly hash: string;
    readonly tint: string;
  } | null>(null);
  const desktopSearchRef = useRef<HTMLInputElement | null>(null);

  const currentTrack = state.currentTrack;
  const activeStageTint =
    currentTrack?.coverHash !== undefined && tintByCover?.hash === currentTrack.coverHash
      ? tintByCover.tint
      : DEFAULT_STAGE_TINT;

  const cycleReplayGain = () => {
    const idx = REPLAY_GAIN_CYCLE.indexOf(state.audio.replayGainMode);
    const next = REPLAY_GAIN_CYCLE[(idx + 1) % REPLAY_GAIN_CYCLE.length] ?? "track";
    gracePlayerStore.setReplayGainMode(next);
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- attaches and cleans up global window keyboard shortcuts while mounted
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        desktopSearchRef.current?.focus();
        return;
      }

      if (event.key === "/" && !isEditable) {
        event.preventDefault();
        desktopSearchRef.current?.focus();
        return;
      }

      if (event.key === " " && !isEditable && target?.tagName !== "BUTTON") {
        event.preventDefault();
        gracePlayerStore.togglePlay();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const trackCountLabel =
    state.stats !== null
      ? `${state.stats.trackCount} ${state.stats.trackCount === 1 ? "track" : "tracks"}`
      : `${state.tracks.length} ${state.tracks.length === 1 ? "track" : "tracks"}`;

  const albumCountLabel =
    state.stats !== null && state.stats.albumCount > 0
      ? ` · ${state.stats.albumCount} ${state.stats.albumCount === 1 ? "album" : "albums"}`
      : "";

  return (
    <div
      style={{ "--grace-stage-tint": activeStageTint } as CSSProperties}
      className="flex h-dvh w-full flex-col overflow-hidden bg-canvas text-ink"
    >
      {/* Topbar */}
      <header className="grace-chrome-surface shrink-0 border-b border-white/[0.08] px-4 md:px-5">
        <div className="flex h-14 items-center justify-between gap-3">
          <div className="flex shrink-0 items-center gap-2.5">
            <span
              aria-hidden="true"
              className="flex h-7 w-7 items-center justify-center rounded-full bg-amber-accent text-amber-ink shadow-[0_0_16px_rgba(236,169,68,0.38)]"
            >
              <Disc3 className="h-4 w-4" />
            </span>
            <span className="font-serif text-[1.28rem] font-medium tracking-[-0.02em] text-ink">
              Grace
            </span>
          </div>

          {/* Desktop centered search */}
          <label
            className="relative hidden w-full max-w-md items-center md:flex"
            aria-label="Search library"
          >
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3.5 h-4 w-4 text-ink-muted"
            />
            <input
              ref={desktopSearchRef}
              type="search"
              value={state.query}
              onChange={(event) => void gracePlayerStore.refreshLibrary(event.target.value)}
              placeholder="Search tracks, artists, albums"
              className="h-9 w-full rounded-full border border-white/[0.1] bg-surface/90 pl-10 pr-12 text-sm text-ink placeholder:text-ink-muted transition-colors focus:border-amber-accent/55 focus:bg-elevated focus:outline-none"
            />
            {state.query.length > 0 ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => void gracePlayerStore.refreshLibrary("")}
                className="absolute right-2 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-ink-muted hover:bg-white/[0.08] hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : (
              <kbd className="pointer-events-none absolute right-3 rounded border border-white/[0.11] bg-white/[0.04] px-1.5 py-0.5 font-sans text-3xs font-medium text-ink-muted">
                /
              </kbd>
            )}
          </label>

          <div className="flex shrink-0 items-center gap-2">
            <StatusPopover
              state={state}
              onTriggerScan={() => void gracePlayerStore.triggerScan()}
            />
          </div>
        </div>

        {/* Mobile dedicated full-width search bar (never clips placeholder) */}
        <div className="pb-3 md:hidden">
          <label className="relative flex w-full items-center" aria-label="Search library">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3.5 h-4 w-4 text-ink-muted"
            />
            <input
              type="search"
              value={state.query}
              onChange={(event) => void gracePlayerStore.refreshLibrary(event.target.value)}
              placeholder="Search tracks, artists, albums"
              className="h-10 w-full rounded-full border border-white/[0.1] bg-surface/95 pl-10 pr-10 text-sm text-ink placeholder:text-ink-muted transition-colors focus:border-amber-accent/55 focus:bg-elevated focus:outline-none"
            />
            {state.query.length > 0 ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => void gracePlayerStore.refreshLibrary("")}
                className="absolute right-1.5 flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-ink-muted hover:bg-white/[0.08] hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            ) : null}
          </label>
        </div>
      </header>

      {/* Main split workspace */}
      <main
        className={cn(
          "min-h-0 flex-1 overflow-hidden",
          stageFocused
            ? "grid grid-cols-1"
            : "grid grid-cols-1 md:grid-cols-[minmax(360px,0.98fr)_minmax(440px,1.08fr)]",
        )}
      >
        {/* Library pane */}
        <section
          aria-label="Library"
          className={cn(
            "grace-library-backdrop flex min-h-0 flex-col overflow-hidden",
            stageFocused ? "hidden" : "flex",
          )}
        >
          <div className="flex shrink-0 items-baseline justify-between px-5 pt-4 pb-2.5 md:px-6 md:pt-5">
            <h1 className="m-0 font-serif text-[1.45rem] font-medium tracking-[-0.02em] text-ink">
              Library
            </h1>
            <span className="text-xs tabular-nums text-ink-muted">
              {trackCountLabel}
              {albumCountLabel}
            </span>
          </div>

          {state.statusMessage !== null ? (
            <div className="px-5 pb-2 md:px-6">
              <p
                role="status"
                className="m-0 rounded-xl border border-amber-accent/25 bg-amber-accent/[0.09] px-3.5 py-2 text-xs text-ink"
              >
                {state.statusMessage}
              </p>
            </div>
          ) : null}

          <div className="grace-scroll-fade min-h-0 flex-1 overflow-y-auto px-3 pb-6 pt-1 md:px-4">
            {state.tracks.length === 0 ? (
              <div className="mx-2 mt-4 flex flex-col items-center justify-center rounded-2xl border border-dashed border-white/[0.11] bg-surface/45 px-6 py-12 text-center">
                <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-xl bg-elevated text-amber-accent">
                  <Disc3 className="h-6 w-6" />
                </div>
                <p className="m-0 text-sm font-medium text-ink">
                  {state.query.length > 0 ? "No matching tracks" : "Your library is empty"}
                </p>
                <p className="mt-1 max-w-xs text-xs leading-relaxed text-ink-secondary">
                  {state.query.length > 0
                    ? "Try searching another title, artist, or album."
                    : "Scan your music folder to index lossless audio, embedded covers, and synced lyrics."}
                </p>
                {state.query.length === 0 ? (
                  <Button
                    variant="primary"
                    size="md"
                    className="mt-5"
                    disabled={state.isScanning}
                    onClick={() => void gracePlayerStore.triggerScan()}
                  >
                    {state.isScanning ? "Scanning..." : "Scan music folder"}
                  </Button>
                ) : null}
              </div>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {state.tracks.map((track, idx) => {
                  const isActive = currentTrack?.id === track.id;
                  return (
                    <li key={track.id}>
                      <TrackRow
                        track={track}
                        isActive={isActive}
                        isPlaying={state.audio.isPlaying}
                        isCached={state.cachedTrackIds.has(track.id)}
                        onSelect={() => void gracePlayerStore.playTrackAt(idx)}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>

        {/* Desktop Listening Stage */}
        <aside
          aria-label="Now playing and karaoke"
          className={cn(
            "min-h-0 overflow-hidden border-l border-white/[0.08]",
            stageFocused ? "block" : "hidden md:block",
          )}
        >
          <KaraokeStage
            track={currentTrack}
            lyrics={state.lyrics}
            activeLyric={state.activeLyric}
            isCached={currentTrack !== null && state.cachedTrackIds.has(currentTrack.id)}
            stageTint={activeStageTint}
            onCoverTintExtracted={(hash, tint) => setTintByCover({ hash, tint })}
            isFocused={stageFocused}
            onToggleFocus={() => setStageFocused((prev) => !prev)}
            onSeekToMs={(ms) => gracePlayerStore.seekTo(ms)}
          />
        </aside>
      </main>

      {/* Mobile floating Mini-Player + expandable Listening Stage sheet */}
      <MobileStageSheet
        state={state}
        open={mobileStageOpen}
        onOpenChange={setMobileStageOpen}
        onPlayPrevious={() => gracePlayerStore.playPrevious()}
        onTogglePlay={() => gracePlayerStore.togglePlay()}
        onAdvanceNext={() => gracePlayerStore.advanceNext()}
        onSeekTo={(ms) => gracePlayerStore.seekTo(ms)}
        onCycleReplayGain={cycleReplayGain}
      />

      {/* Desktop bottom Transport Deck */}
      <TransportDeck
        state={state}
        onPlayPrevious={() => gracePlayerStore.playPrevious()}
        onTogglePlay={() => gracePlayerStore.togglePlay()}
        onAdvanceNext={() => gracePlayerStore.advanceNext()}
        onSeekTo={(ms) => gracePlayerStore.seekTo(ms)}
        onSetVolume={(vol) => gracePlayerStore.setVolume(vol)}
        onCycleReplayGain={cycleReplayGain}
      />
    </div>
  );
}
