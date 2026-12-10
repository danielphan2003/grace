import { ArrowLeft, Disc3, Play, Search, Shuffle, X } from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { gracePlayerStore } from "./audio/GracePlayerStore.ts";
import type { ReplayGainMode } from "./audio/WebAudioEngine.ts";
import { AlbumCard, type AlbumSummary } from "./components/AlbumCard.tsx";
import { CoverArt } from "./components/CoverArt.tsx";
import {
  type MobilePlayerTab,
  type NowPlayingTab,
  NowPlayingView,
} from "./components/NowPlayingView.tsx";
import { PlayerBar } from "./components/PlayerBar.tsx";
import { TrackRow } from "./components/TrackRow.tsx";
import { Button } from "./components/ui/Button.tsx";
import { StatusPopover } from "./components/ui/StatusPopover.tsx";
import { cn } from "./lib/cn.ts";
import {
  DEFAULT_COVER_PALETTE,
  type DynamicCoverPalette,
  extractCoverPalette,
} from "./lib/coverTint.ts";

const REPLAY_GAIN_CYCLE: ReadonlyArray<ReplayGainMode> = ["track", "album", "off"];

type BrowseFilter = "all" | "songs" | "albums" | "artists" | "offline";

export function App() {
  const state = useSyncExternalStore(gracePlayerStore.subscribe, gracePlayerStore.getSnapshot);
  const [filter, setFilter] = useState<BrowseFilter>("all");
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null);
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const [desktopTab, setDesktopTab] = useState<NowPlayingTab>("lyrics");
  const [mobileTab, setMobileTab] = useState<MobilePlayerTab>("player");
  const [paletteByCover, setPaletteByCover] = useState<{
    readonly hash: string;
    readonly palette: DynamicCoverPalette;
  } | null>(null);
  const desktopSearchRef = useRef<HTMLInputElement | null>(null);

  const currentTrack = state.currentTrack;
  const activePalette =
    currentTrack?.coverHash !== undefined && paletteByCover?.hash === currentTrack.coverHash
      ? paletteByCover.palette
      : DEFAULT_COVER_PALETTE;

  const handleCoverImageLoad = (image: HTMLImageElement) => {
    const hash = currentTrack?.coverHash;
    if (hash === undefined) return;
    if (paletteByCover?.hash === hash) return;
    setPaletteByCover({ hash, palette: extractCoverPalette(image) });
  };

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
        setNowPlayingOpen(false);
        desktopSearchRef.current?.focus();
        return;
      }

      if (event.key === "/" && !isEditable) {
        event.preventDefault();
        setNowPlayingOpen(false);
        desktopSearchRef.current?.focus();
        return;
      }

      if (event.key === "Escape") {
        setNowPlayingOpen(false);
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

  // Derive albums and artists cleanly from the indexed library.
  const albumMap = new Map<string, AlbumSummary>();
  const artistMap = new Map<
    string,
    { readonly artist: string; readonly coverHash?: string | undefined; readonly count: number }
  >();

  state.tracks.forEach((track, idx) => {
    const albumKey = `${track.album}::${track.artist}`;
    const existingAlbum = albumMap.get(albumKey);
    if (existingAlbum === undefined) {
      albumMap.set(albumKey, {
        key: albumKey,
        album: track.album,
        artist: track.artist,
        coverHash: track.coverHash,
        trackCount: 1,
        firstTrackIndex: idx,
      });
    } else {
      albumMap.set(albumKey, { ...existingAlbum, trackCount: existingAlbum.trackCount + 1 });
    }

    const existingArtist = artistMap.get(track.artist);
    if (existingArtist === undefined) {
      artistMap.set(track.artist, {
        artist: track.artist,
        coverHash: track.coverHash,
        count: 1,
      });
    } else {
      artistMap.set(track.artist, { ...existingArtist, count: existingArtist.count + 1 });
    }
  });

  const albums = Array.from(albumMap.values());
  const artists = Array.from(artistMap.values());
  const activeAlbumSummary =
    selectedAlbumKey !== null ? (albumMap.get(selectedAlbumKey) ?? null) : null;

  const visibleTracks = state.tracks.filter((track) => {
    if (activeAlbumSummary !== null) {
      return `${track.album}::${track.artist}` === activeAlbumSummary.key;
    }
    if (selectedArtist !== null) {
      return track.artist === selectedArtist;
    }
    if (filter === "offline") {
      return state.cachedTrackIds.has(track.id);
    }
    return true;
  });

  const clearSubFilter = () => {
    setSelectedAlbumKey(null);
    setSelectedArtist(null);
  };

  const openNowPlayingTo = (tab?: NowPlayingTab) => {
    if (tab !== undefined) {
      setDesktopTab(tab);
      if (tab === "lyrics" || tab === "queue") {
        setMobileTab(tab);
      }
    }
    setNowPlayingOpen(true);
  };

  const rootStyle = {
    "--grace-accent-rgb": activePalette.accentRgb,
    "--grace-backdrop-rgb": activePalette.backdropRgb,
  } as CSSProperties;

  return (
    <div
      style={rootStyle}
      className="flex h-dvh w-full flex-col overflow-hidden bg-canvas text-ink"
    >
      {/* Clean Symfonium / YT Music Top Bar */}
      <header className="shrink-0 border-b border-white/[0.07] bg-canvas/95 px-4 backdrop-blur-md md:px-6">
        <div className="mx-auto flex h-16 max-w-[1360px] items-center justify-between gap-4">
          <button
            type="button"
            onClick={() => {
              setFilter("all");
              clearSubFilter();
              setNowPlayingOpen(false);
            }}
            className="flex min-h-[44px] shrink-0 cursor-pointer items-center gap-2.5 border-0 bg-transparent p-0 text-left"
          >
            <span
              aria-hidden="true"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white text-black"
            >
              <Disc3 className="h-4.5 w-4.5" />
            </span>
            <span className="text-[1.15rem] font-bold tracking-[-0.03em] text-ink">Grace</span>
          </button>

          {/* Desktop Search Pill */}
          <label
            className="relative hidden w-full max-w-lg items-center md:flex"
            aria-label="Search library"
          >
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-4 h-4 w-4 text-ink-muted"
            />
            <input
              ref={desktopSearchRef}
              type="search"
              value={state.query}
              onChange={(event) => void gracePlayerStore.refreshLibrary(event.target.value)}
              placeholder="Search songs, albums, artists"
              className="h-10 w-full rounded-full border border-white/[0.08] bg-surface pl-11 pr-12 text-sm text-ink placeholder:text-ink-muted transition-colors focus:border-white/25 focus:bg-elevated focus:outline-none"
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
              <kbd className="pointer-events-none absolute right-3.5 rounded-md border border-white/[0.1] bg-white/[0.04] px-1.5 py-0.5 font-sans text-3xs font-medium text-ink-muted">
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

        {/* Mobile dedicated full-width search bar */}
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
              placeholder="Search songs, albums, artists"
              className="h-10 w-full rounded-full border border-white/[0.09] bg-surface pl-10 pr-10 text-sm text-ink placeholder:text-ink-muted transition-colors focus:border-white/25 focus:bg-elevated focus:outline-none"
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

      {/* Symfonium Single-Page Browse Canvas (100% full width, calm & airy) */}
      <main aria-label="Library" className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1360px] px-4 pt-3 pb-10 sm:px-6 md:pt-5 lg:px-8">
          {/* Filter Chips + Quick Play/Shuffle Actions */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              role="tablist"
              aria-label="Library sections"
              className="grace-no-scrollbar flex items-center gap-2 overflow-x-auto py-0.5"
            >
              {(
                [
                  { id: "all", label: "All" },
                  { id: "songs", label: "Songs" },
                  { id: "albums", label: "Albums" },
                  { id: "artists", label: "Artists" },
                  { id: "offline", label: `Offline (${state.cachedTrackCount})` },
                ] as const
              ).map((chip) => {
                const selected =
                  filter === chip.id && selectedAlbumKey === null && selectedArtist === null;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => {
                      setFilter(chip.id);
                      clearSubFilter();
                    }}
                    className={cn(
                      "h-9 shrink-0 cursor-pointer rounded-full px-3 sm:px-4 text-xs font-semibold transition-colors",
                      selected
                        ? "bg-white text-black"
                        : "bg-surface text-zinc-300 hover:bg-elevated hover:text-white",
                    )}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>

            {state.tracks.length > 0 ? (
              <div className="hidden items-center gap-2 sm:flex">
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-9 px-4"
                  onClick={() => gracePlayerStore.playShuffled()}
                >
                  <Shuffle className="h-3.5 w-3.5" />
                  Shuffle
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="h-9 px-4"
                  onClick={() => {
                    const first = visibleTracks[0];
                    if (first !== undefined) {
                      gracePlayerStore.playTrackById(first.id);
                    }
                  }}
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Play all
                </Button>
              </div>
            ) : null}
          </div>

          {state.statusMessage !== null ? (
            <p
              role="status"
              className="mt-4 rounded-xl border border-white/[0.1] bg-surface px-4 py-2.5 text-xs text-ink-secondary"
            >
              {state.statusMessage}
            </p>
          ) : null}

          {/* Empty Library State */}
          {state.tracks.length === 0 ? (
            <div className="mt-10 flex flex-col items-center justify-center rounded-2xl border border-dashed border-white/[0.1] bg-surface/50 px-6 py-16 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-elevated text-white">
                <Disc3 className="h-7 w-7" />
              </div>
              <h1 className="m-0 text-lg font-semibold text-ink">
                {state.query.length > 0 ? "No matching songs" : "Your library is empty"}
              </h1>
              <p className="mt-1.5 max-w-sm text-sm text-ink-secondary">
                {state.query.length > 0
                  ? "Try searching another song, artist, or album."
                  : "Scan your music folder to index lossless audio, album covers, and synced lyrics."}
              </p>
              {state.query.length === 0 ? (
                <Button
                  variant="primary"
                  size="md"
                  className="mt-6 h-11 px-6"
                  disabled={state.isScanning}
                  onClick={() => void gracePlayerStore.triggerScan()}
                >
                  {state.isScanning ? "Scanning..." : "Scan music folder"}
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="mt-4 space-y-6 md:mt-6 md:space-y-8">
              {/* Selected Album / Artist Header (seamless single-page drill-in) */}
              {activeAlbumSummary !== null ? (
                <section className="flex flex-col gap-5 rounded-2xl border border-white/[0.08] bg-surface/70 p-5 sm:flex-row sm:items-center">
                  <div className="h-28 w-28 shrink-0 overflow-hidden rounded-xl bg-elevated shadow-xl ring-1 ring-white/[0.1]">
                    <CoverArt
                      coverHash={activeAlbumSummary.coverHash}
                      seedText={activeAlbumSummary.album}
                      className="text-3xl"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={clearSubFilter}
                      className="mb-2 inline-flex cursor-pointer items-center gap-1.5 rounded-full border-0 bg-transparent p-0 text-xs font-medium text-ink-secondary hover:text-white"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      All library
                    </button>
                    <h1 className="m-0 truncate text-2xl font-bold tracking-[-0.025em] text-ink">
                      {activeAlbumSummary.album}
                    </h1>
                    <p className="m-0 mt-1 text-sm text-ink-secondary">
                      {activeAlbumSummary.artist} · {activeAlbumSummary.trackCount}{" "}
                      {activeAlbumSummary.trackCount === 1 ? "song" : "songs"}
                    </p>
                  </div>
                  <Button
                    variant="primary"
                    size="md"
                    className="h-11 shrink-0 px-5"
                    onClick={() =>
                      void gracePlayerStore.playTrackAt(activeAlbumSummary.firstTrackIndex)
                    }
                  >
                    <Play className="h-4 w-4 fill-current" />
                    Play album
                  </Button>
                </section>
              ) : selectedArtist !== null ? (
                <div className="flex items-center justify-between">
                  <div>
                    <button
                      type="button"
                      onClick={clearSubFilter}
                      className="mb-1 inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-xs font-medium text-ink-secondary hover:text-white"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      All artists
                    </button>
                    <h1 className="m-0 text-2xl font-bold tracking-[-0.025em] text-ink">
                      {selectedArtist}
                    </h1>
                  </div>
                </div>
              ) : null}

              {/* Albums Shelf (Horizontal carousel in All view, responsive grid in Albums view) */}
              {activeAlbumSummary === null &&
              selectedArtist === null &&
              (filter === "all" || filter === "albums") &&
              albums.length > 0 ? (
                <section aria-label="Albums">
                  <div className="mb-3 flex items-baseline justify-between">
                    <h2 className="m-0 text-lg font-bold tracking-[-0.02em] text-ink">Albums</h2>
                    <span className="text-xs tabular-nums text-ink-muted">
                      {albums.length} {albums.length === 1 ? "album" : "albums"}
                    </span>
                  </div>

                  <div
                    className={cn(
                      filter === "albums"
                        ? "grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
                        : "grace-no-scrollbar -mx-2 flex gap-2 overflow-x-auto px-2 pb-1",
                    )}
                  >
                    {albums.map((item) => (
                      <AlbumCard
                        key={item.key}
                        item={item}
                        isActive={
                          currentTrack !== null &&
                          `${currentTrack.album}::${currentTrack.artist}` === item.key
                        }
                        isSelectedFilter={selectedAlbumKey === item.key}
                        className={filter === "all" ? "w-[152px] sm:w-[172px]" : "w-full"}
                        onOpenAlbum={() => setSelectedAlbumKey(item.key)}
                        onPlayAlbum={() => void gracePlayerStore.playTrackAt(item.firstTrackIndex)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {/* Artists Grid (when Artists chip is selected) */}
              {filter === "artists" && selectedArtist === null ? (
                <section aria-label="Artists">
                  <div className="mb-3 flex items-baseline justify-between">
                    <h2 className="m-0 text-lg font-bold tracking-[-0.02em] text-ink">Artists</h2>
                    <span className="text-xs tabular-nums text-ink-muted">
                      {artists.length} {artists.length === 1 ? "artist" : "artists"}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
                    {artists.map((entry) => (
                      <button
                        key={entry.artist}
                        type="button"
                        onClick={() => setSelectedArtist(entry.artist)}
                        className="group flex cursor-pointer flex-col items-center rounded-2xl bg-surface/40 p-4 text-center transition-colors hover:bg-surface"
                      >
                        <div className="h-28 w-28 overflow-hidden rounded-full bg-elevated ring-1 ring-white/[0.1] shadow-lg">
                          <CoverArt
                            coverHash={entry.coverHash}
                            seedText={entry.artist}
                            className="text-3xl"
                          />
                        </div>
                        <span className="mt-3 block w-full truncate text-sm font-semibold text-ink">
                          {entry.artist}
                        </span>
                        <span className="mt-0.5 text-xs text-ink-muted">
                          {entry.count} {entry.count === 1 ? "song" : "songs"}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              ) : null}

              {/* Songs / Quick Picks List */}
              {filter !== "albums" && (filter !== "artists" || selectedArtist !== null) ? (
                <section aria-label="Songs">
                  <div className="mb-2 flex items-baseline justify-between">
                    <h2 className="m-0 text-lg font-bold tracking-[-0.02em] text-ink">
                      {activeAlbumSummary !== null
                        ? "Tracks"
                        : filter === "offline"
                          ? "Cached offline"
                          : "Songs"}
                    </h2>
                    <span className="text-xs tabular-nums text-ink-muted">
                      {visibleTracks.length} {visibleTracks.length === 1 ? "song" : "songs"}
                    </span>
                  </div>

                  {visibleTracks.length === 0 ? (
                    <div className="rounded-2xl border border-white/[0.07] bg-surface/40 px-6 py-10 text-center text-sm text-ink-secondary">
                      No cached tracks yet. Play any track to cache it locally for instant offline
                      playback.
                    </div>
                  ) : (
                    <>
                      {/* Subtle Spotify-style desktop column headers */}
                      <div className="mb-1 hidden grid-cols-[28px_44px_minmax(0,1.4fr)_minmax(0,1fr)_20px_44px] items-center gap-3 border-b border-white/[0.07] px-2.5 pb-2 text-2xs font-medium uppercase tracking-[0.08em] text-ink-muted md:grid">
                        <span className="text-center">#</span>
                        <span />
                        <span>Title</span>
                        <span>Album</span>
                        <span />
                        <span className="text-right">Time</span>
                      </div>

                      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                        {visibleTracks.map((track, idx) => {
                          const isActive = currentTrack?.id === track.id;
                          return (
                            <li key={track.id}>
                              <TrackRow
                                index={idx}
                                track={track}
                                isActive={isActive}
                                isPlaying={state.audio.isPlaying}
                                isCached={state.cachedTrackIds.has(track.id)}
                                onSelect={() => gracePlayerStore.playTrackById(track.id)}
                              />
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  )}
                </section>
              ) : null}
            </div>
          )}
        </div>
      </main>

      {/* Dedicated Full-Immersion Now Playing View (YT Music / Metrolist / Symfonium) */}
      <NowPlayingView
        state={state}
        open={nowPlayingOpen}
        desktopTab={desktopTab}
        mobileTab={mobileTab}
        onDesktopTabChange={setDesktopTab}
        onMobileTabChange={setMobileTab}
        onClose={() => setNowPlayingOpen(false)}
        onPlayTrackAt={(idx) => void gracePlayerStore.playTrackAt(idx)}
        onPlayPrevious={() => gracePlayerStore.playPrevious()}
        onTogglePlay={() => gracePlayerStore.togglePlay()}
        onAdvanceNext={() => gracePlayerStore.advanceNext()}
        onSeekTo={(ms) => gracePlayerStore.seekTo(ms)}
        onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
        onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
        onSetReplayGainMode={(mode) => gracePlayerStore.setReplayGainMode(mode)}
        onCycleReplayGain={cycleReplayGain}
        onCoverImageLoad={handleCoverImageLoad}
      />

      {/* Persistent Spotify / YT Music Desktop Bar & Metrolist Mobile Mini-Player */}
      <PlayerBar
        state={state}
        nowPlayingOpen={nowPlayingOpen}
        activeDesktopTab={desktopTab}
        onOpenNowPlaying={openNowPlayingTo}
        onToggleNowPlaying={() => setNowPlayingOpen((prev) => !prev)}
        onPlayPrevious={() => gracePlayerStore.playPrevious()}
        onTogglePlay={() => gracePlayerStore.togglePlay()}
        onAdvanceNext={() => gracePlayerStore.advanceNext()}
        onSeekTo={(ms) => gracePlayerStore.seekTo(ms)}
        onSetVolume={(vol) => gracePlayerStore.setVolume(vol)}
        onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
        onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
        onCycleReplayGain={cycleReplayGain}
        onCoverImageLoad={handleCoverImageLoad}
      />
    </div>
  );
}
