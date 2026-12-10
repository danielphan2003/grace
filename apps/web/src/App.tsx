import type { Track, TrackId } from "@grace/contracts";
import {
  ArrowLeft,
  CheckSquare,
  ChevronRight,
  Disc3,
  HardDrive,
  Heart,
  Home,
  ListEnd,
  ListMusic,
  Play,
  Search,
  Settings,
  Shuffle,
  SlidersHorizontal,
  Users,
  X,
} from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { gracePlayerStore } from "./audio/GracePlayerStore.ts";
import { AlbumCard, type AlbumSummary } from "./components/AlbumCard.tsx";
import { CoverArt } from "./components/CoverArt.tsx";
import { FullScreenLyrics } from "./components/FullScreenLyrics.tsx";
import { NowPlayingView } from "./components/NowPlayingView.tsx";
import { PlayerBar } from "./components/PlayerBar.tsx";
import {
  AudioDspSheet,
  LibrarySettingsSheet,
  QueueSheet,
  SleepTimerSheet,
  TrackActionSheet,
} from "./components/Sheets.tsx";
import { TrackRow } from "./components/TrackRow.tsx";
import { Button } from "./components/ui/Button.tsx";
import { cn } from "./lib/cn.ts";
import {
  DEFAULT_COVER_PALETTE,
  type DynamicCoverPalette,
  extractCoverPalette,
} from "./lib/coverTint.ts";

type ViewSection = "home" | "favorites" | "albums" | "artists" | "songs" | "offline";

export function App() {
  const state = useSyncExternalStore(gracePlayerStore.subscribe, gracePlayerStore.getSnapshot);
  const [section, setSection] = useState<ViewSection>("home");
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null);
  const [offlineOnly, setOfflineOnly] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const [inlineLyricsOpen, setInlineLyricsOpen] = useState(false);
  const [fullLyricsOpen, setFullLyricsOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [audioDspOpen, setAudioDspOpen] = useState(false);
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [actionTrack, setActionTrack] = useState<Track | null>(null);

  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<TrackId>>(new Set());

  const [paletteByCover, setPaletteByCover] = useState<{
    readonly hash: string;
    readonly palette: DynamicCoverPalette;
  } | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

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

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- attaches and cleans up global window keyboard shortcuts while mounted
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      if (
        ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") ||
        (event.key === "/" && !isEditable)
      ) {
        event.preventDefault();
        setNowPlayingOpen(false);
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
        return;
      }

      if (event.key === "Escape") {
        if (fullLyricsOpen) setFullLyricsOpen(false);
        else if (nowPlayingOpen) setNowPlayingOpen(false);
        else if (searchOpen) {
          setSearchOpen(false);
          void gracePlayerStore.refreshLibrary("");
        }
        return;
      }

      if (event.key === " " && !isEditable && target?.tagName !== "BUTTON") {
        event.preventDefault();
        gracePlayerStore.togglePlay();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [fullLyricsOpen, nowPlayingOpen, searchOpen]);

  const baseTracks = offlineOnly
    ? state.tracks.filter((track) => state.cachedTrackIds.has(track.id))
    : state.tracks;

  const favoriteTracks = baseTracks.filter((track) => state.favoriteIds.has(track.id));

  const albumMap = new Map<string, AlbumSummary>();
  const artistMap = new Map<
    string,
    { readonly artist: string; readonly coverHash?: string | undefined; readonly count: number }
  >();

  baseTracks.forEach((track, idx) => {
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

  const isDrilledIn = section !== "home" || selectedAlbumKey !== null || selectedArtist !== null;

  const sectionTracks = (() => {
    if (activeAlbumSummary !== null) {
      return baseTracks.filter((t) => `${t.album}::${t.artist}` === activeAlbumSummary.key);
    }
    if (selectedArtist !== null) {
      return baseTracks.filter((t) => t.artist === selectedArtist);
    }
    if (section === "favorites") return favoriteTracks;
    if (section === "offline") {
      return state.tracks.filter((t) => state.cachedTrackIds.has(t.id));
    }
    return baseTracks;
  })();

  const navigateHome = () => {
    setSection("home");
    setSelectedAlbumKey(null);
    setSelectedArtist(null);
    setSelectionMode(false);
    setSelectedIds(new Set());
  };

  const toggleTrackSelection = (id: TrackId) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
  };

  const selectedTracks = sectionTracks.filter((t) => selectedIds.has(t.id));

  const headerTitle =
    activeAlbumSummary !== null
      ? activeAlbumSummary.album
      : selectedArtist !== null
        ? selectedArtist
        : section === "favorites"
          ? "Favorite tracks"
          : section === "albums"
            ? "All albums"
            : section === "artists"
              ? "All artists"
              : section === "songs"
                ? "Tracks"
                : section === "offline"
                  ? "Offline cached"
                  : "Grace";

  const rootStyle = {
    "--grace-accent-rgb": activePalette.accentRgb,
    "--grace-backdrop-rgb": activePalette.backdropRgb,
  } as CSSProperties;

  return (
    <div
      style={rootStyle}
      className="flex h-dvh w-full flex-col overflow-hidden bg-canvas text-ink"
    >
      {/* Symfonium-style Ultra-Clean Top Header (NO permanent mobile search bar, NO noisy engineering badge!) */}
      <header className="shrink-0 border-b border-white/[0.06] bg-canvas/95 px-4 backdrop-blur-md md:px-6">
        <div className="mx-auto flex h-14 max-w-[1360px] items-center justify-between gap-3">
          {searchOpen ? (
            <div className="flex flex-1 items-center gap-2">
              <label className="relative flex flex-1 items-center" aria-label="Search library">
                <Search className="pointer-events-none absolute left-3.5 h-4 w-4 text-ink-muted" />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={state.query}
                  onChange={(e) => void gracePlayerStore.refreshLibrary(e.target.value)}
                  placeholder="Search songs, albums, artists"
                  className="h-10 w-full rounded-full border border-white/[0.12] bg-surface pl-10 pr-4 text-sm text-ink placeholder:text-ink-muted focus:border-white/30 focus:outline-none"
                />
              </label>
              <Button
                variant="icon"
                size="icon-lg"
                aria-label="Close search"
                onClick={() => {
                  setSearchOpen(false);
                  void gracePlayerStore.refreshLibrary("");
                }}
              >
                <X className="h-5 w-5" />
              </Button>
            </div>
          ) : (
            <>
              <div className="flex min-w-0 items-center gap-2">
                {isDrilledIn ? (
                  <Button
                    variant="icon"
                    size="icon-lg"
                    aria-label="Back to home"
                    onClick={navigateHome}
                    className="-ml-2 text-ink"
                  >
                    <ArrowLeft className="h-5 w-5" />
                  </Button>
                ) : (
                  <span
                    aria-hidden="true"
                    style={{ backgroundColor: "rgb(var(--grace-accent-rgb))" }}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-black"
                  >
                    <Disc3 className="h-4 w-4" />
                  </span>
                )}
                <h1 className="m-0 truncate text-[1.15rem] font-bold tracking-[-0.025em] text-ink">
                  {headerTitle}
                </h1>
              </div>

              {/* Symfonium signature compact floating 4-icon utility pill */}
              <div className="flex shrink-0 items-center rounded-full border border-white/[0.08] bg-surface p-0.5">
                <button
                  type="button"
                  aria-label={
                    offlineOnly ? "Show all library tracks" : "Filter offline cached only"
                  }
                  aria-pressed={offlineOnly}
                  title={offlineOnly ? "Showing offline only" : "Offline filter"}
                  onClick={() => setOfflineOnly((prev) => !prev)}
                  className={cn(
                    "flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent transition-colors",
                    offlineOnly
                      ? "bg-[rgb(var(--grace-accent-rgb))]/20 text-[rgb(var(--grace-accent-rgb))]"
                      : "text-ink-secondary hover:bg-white/[0.06] hover:text-ink",
                  )}
                >
                  <HardDrive className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  aria-label="Search library"
                  title="Search (/)"
                  onClick={() => {
                    setSearchOpen(true);
                    requestAnimationFrame(() => searchInputRef.current?.focus());
                  }}
                  className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-ink-secondary transition-colors hover:bg-white/[0.06] hover:text-ink"
                >
                  <Search className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  aria-label="Audio and DSP settings"
                  title="Audio & DSP"
                  onClick={() => setAudioDspOpen(true)}
                  className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-ink-secondary transition-colors hover:bg-white/[0.06] hover:text-ink"
                >
                  <SlidersHorizontal className="h-4 w-4" />
                </button>

                <button
                  type="button"
                  aria-label={`Library and sync settings (${state.wsStatus === "live" ? "Live sync" : "Offline"})`}
                  title="Library & Sync"
                  onClick={() => setSettingsOpen(true)}
                  className="relative flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-ink-secondary transition-colors hover:bg-white/[0.06] hover:text-ink"
                >
                  <Settings className="h-4 w-4" />
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute top-2.5 right-2.5 h-1.5 w-1.5 rounded-full",
                      state.wsStatus === "live" ? "bg-live" : "bg-ink-muted",
                    )}
                  />
                </button>
              </div>
            </>
          )}
        </div>
      </header>

      {/* Main Content Area: Desktop compact left Shortcuts rail + Symfonium Single-Page Canvas */}
      <div className="mx-auto flex min-h-0 w-full max-w-[1360px] flex-1 overflow-hidden">
        {/* Desktop Symfonium Shortcuts Sidebar */}
        <aside
          aria-label="Library shortcuts"
          className="hidden w-56 shrink-0 flex-col gap-1 border-r border-white/[0.06] px-3 py-4 lg:flex"
        >
          {(
            [
              { id: "home", label: "Home", icon: Home, count: undefined },
              {
                id: "favorites",
                label: "Favorite tracks",
                icon: Heart,
                count: favoriteTracks.length,
              },
              { id: "albums", label: "All albums", icon: Disc3, count: albums.length },
              { id: "artists", label: "All artists", icon: Users, count: artists.length },
              { id: "songs", label: "Tracks", icon: ListMusic, count: baseTracks.length },
              {
                id: "offline",
                label: "Offline cached",
                icon: HardDrive,
                count: state.cachedTrackCount,
              },
            ] as const
          ).map((nav) => {
            const Icon = nav.icon;
            const active =
              section === nav.id && selectedAlbumKey === null && selectedArtist === null;
            return (
              <button
                key={nav.id}
                type="button"
                onClick={() => {
                  setSection(nav.id);
                  setSelectedAlbumKey(null);
                  setSelectedArtist(null);
                }}
                className={cn(
                  "flex h-10 w-full cursor-pointer items-center justify-between rounded-xl border-0 px-3 text-left text-sm font-medium transition-colors",
                  active
                    ? "bg-[rgb(var(--grace-accent-rgb))]/16 text-white font-semibold"
                    : "bg-transparent text-ink-secondary hover:bg-white/[0.05] hover:text-ink",
                )}
              >
                <span className="flex items-center gap-3">
                  <Icon
                    className={cn(
                      "h-4 w-4",
                      active ? "text-[rgb(var(--grace-accent-rgb))]" : "text-ink-muted",
                    )}
                  />
                  <span>{nav.label}</span>
                </span>
                {nav.count !== undefined ? (
                  <span className="text-xs tabular-nums text-ink-muted">{nav.count}</span>
                ) : null}
              </button>
            );
          })}
        </aside>

        {/* Scrollable Single-Page Library Canvas */}
        <main
          aria-label="Library"
          className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-8 md:px-6 md:pt-5"
        >
          {state.statusMessage !== null ? (
            <div className="mb-3 flex items-center justify-between rounded-xl border border-white/[0.08] bg-surface px-3.5 py-2 text-xs text-ink-secondary">
              <span role="status">{state.statusMessage}</span>
              <button
                type="button"
                aria-label="Dismiss message"
                onClick={() => gracePlayerStore.dismissStatusMessage()}
                className="cursor-pointer border-0 bg-transparent p-1 text-ink-muted hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}

          {state.tracks.length === 0 ? (
            <div className="mt-10 flex flex-col items-center justify-center rounded-2xl border border-dashed border-white/[0.1] bg-surface/50 px-6 py-14 text-center">
              <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-elevated text-white">
                <Disc3 className="h-6 w-6" />
              </div>
              <p className="m-0 text-base font-semibold text-ink">
                {state.query.length > 0 ? "No matching songs" : "Your library is empty"}
              </p>
              <p className="mt-1 max-w-sm text-xs leading-relaxed text-ink-secondary">
                {state.query.length > 0
                  ? "Try another title, artist, or album."
                  : "Scan your music folder to index lossless FLAC files, covers, and synced lyrics."}
              </p>
              {state.query.length === 0 ? (
                <Button
                  variant="primary"
                  size="md"
                  className="mt-5 h-11 px-6"
                  disabled={state.isScanning}
                  onClick={() => void gracePlayerStore.triggerScan()}
                >
                  {state.isScanning ? "Scanning..." : "Scan music folder"}
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="space-y-5">
              {/* Symfonium Single-Page Home View */}
              {section === "home" && selectedAlbumKey === null && selectedArtist === null ? (
                <>
                  {/* Symfonium's 3 Instant-Launch Tonal Pills (upgraded with crisp friendly labels!) */}
                  <div className="grid grid-cols-3 gap-2">
                    <button
                      type="button"
                      onClick={() => gracePlayerStore.playShuffleAll()}
                      className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border-0 bg-[rgb(var(--grace-accent-rgb))]/18 px-3 text-xs font-semibold text-white transition-colors hover:bg-[rgb(var(--grace-accent-rgb))]/26"
                    >
                      <Shuffle className="h-4 w-4 text-[rgb(var(--grace-accent-rgb))]" />
                      <span className="truncate">Shuffle</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => gracePlayerStore.playRandomAlbum()}
                      className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border-0 bg-[rgb(var(--grace-accent-rgb))]/18 px-3 text-xs font-semibold text-white transition-colors hover:bg-[rgb(var(--grace-accent-rgb))]/26"
                    >
                      <Disc3 className="h-4 w-4 text-[rgb(var(--grace-accent-rgb))]" />
                      <span className="truncate sm:hidden">Random</span>
                      <span className="hidden truncate sm:inline">Random album</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => gracePlayerStore.playFavorites()}
                      className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border-0 bg-[rgb(var(--grace-accent-rgb))]/18 px-3 text-xs font-semibold text-white transition-colors hover:bg-[rgb(var(--grace-accent-rgb))]/26"
                    >
                      <Heart className="h-4 w-4 text-[rgb(var(--grace-accent-rgb))]" />
                      <span className="truncate">Favorites</span>
                    </button>
                  </div>

                  {/* Albums Artwork Shelf on BOTH mobile & desktop (replaces redundant mobile text cards!) */}
                  {albums.length > 0 ? (
                    <section aria-label="Albums">
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setSection("albums")}
                          className="flex min-h-[40px] cursor-pointer items-center gap-1 border-0 bg-transparent py-1 text-base font-bold tracking-[-0.015em] text-ink hover:text-white"
                        >
                          <span>Albums</span>
                          <ChevronRight className="h-4 w-4 text-ink-muted" />
                        </button>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setSection("artists")}
                            className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-full border-0 bg-white/[0.05] px-3 text-xs font-medium text-ink-secondary transition-colors hover:bg-white/[0.1] hover:text-ink lg:hidden"
                          >
                            <Users className="h-3.5 w-3.5 text-[rgb(var(--grace-accent-rgb))]" />
                            <span>Artists</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setSection("albums")}
                            className="hidden min-h-[36px] cursor-pointer border-0 bg-transparent py-1.5 text-xs font-medium text-ink-secondary hover:text-white md:inline-flex md:items-center"
                          >
                            See all ({albums.length})
                          </button>
                        </div>
                      </div>
                      <div className="grace-no-scrollbar -mx-2 flex gap-2 overflow-x-auto px-2 pb-1">
                        {albums.map((item) => (
                          <AlbumCard
                            key={item.key}
                            item={item}
                            isActive={
                              currentTrack !== null &&
                              `${currentTrack.album}::${currentTrack.artist}` === item.key
                            }
                            isSelectedFilter={false}
                            className="w-[126px] md:w-[152px]"
                            onOpenAlbum={() => setSelectedAlbumKey(item.key)}
                            onPlayAlbum={() =>
                              void gracePlayerStore.playFromList(
                                baseTracks.filter((t) => `${t.album}::${t.artist}` === item.key),
                                0,
                                item.album,
                              )
                            }
                          />
                        ))}
                      </div>
                    </section>
                  ) : null}

                  {/* Favorite Tracks quick section (shown automatically once you favorite tracks!) */}
                  {favoriteTracks.length > 0 ? (
                    <section aria-label="Favorite tracks">
                      <div className="mb-0.5 flex items-center justify-between">
                        <button
                          type="button"
                          onClick={() => setSection("favorites")}
                          className="flex min-h-[44px] cursor-pointer items-center gap-1.5 border-0 bg-transparent py-2 text-base font-bold tracking-[-0.015em] text-ink hover:text-white"
                        >
                          <span>Favorite tracks</span>
                          <ChevronRight className="h-4 w-4 text-ink-muted" />
                        </button>
                        <span className="text-xs tabular-nums text-ink-muted">
                          {favoriteTracks.length}
                        </span>
                      </div>
                      <div className="flex flex-col gap-0.5">
                        {favoriteTracks.slice(0, 5).map((track, idx) => (
                          <TrackRow
                            key={track.id}
                            index={idx}
                            track={track}
                            isActive={currentTrack?.id === track.id}
                            isPlaying={state.audio.isPlaying}
                            isCached={state.cachedTrackIds.has(track.id)}
                            isFavorite
                            onSelect={() =>
                              void gracePlayerStore.playFromList(
                                favoriteTracks,
                                idx,
                                "Favorite tracks",
                              )
                            }
                            onOpenActions={() => setActionTrack(track)}
                          />
                        ))}
                      </div>
                    </section>
                  ) : null}
                </>
              ) : null}

              {/* Selected Album Banner */}
              {activeAlbumSummary !== null ? (
                <section className="flex flex-col gap-4 rounded-2xl border border-white/[0.08] bg-surface/65 p-4 sm:flex-row sm:items-center">
                  <div className="h-24 w-24 shrink-0 overflow-hidden rounded-xl bg-elevated shadow-lg ring-1 ring-white/[0.1]">
                    <CoverArt
                      coverHash={activeAlbumSummary.coverHash}
                      seedText={activeAlbumSummary.album}
                      className="text-3xl"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h2 className="m-0 truncate text-xl font-bold text-ink">
                      {activeAlbumSummary.album}
                    </h2>
                    <p className="m-0 mt-1 text-sm text-ink-secondary">
                      {activeAlbumSummary.artist} · {activeAlbumSummary.trackCount}{" "}
                      {activeAlbumSummary.trackCount === 1 ? "track" : "tracks"}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="primary"
                      size="md"
                      className="h-10 px-5"
                      onClick={() =>
                        void gracePlayerStore.playFromList(
                          sectionTracks,
                          0,
                          activeAlbumSummary.album,
                        )
                      }
                    >
                      <Play className="h-4 w-4 fill-current" />
                      Play
                    </Button>
                    <Button
                      variant="secondary"
                      size="md"
                      className="h-10 px-4"
                      onClick={() =>
                        void gracePlayerStore.playFromList(
                          sectionTracks,
                          0,
                          activeAlbumSummary.album,
                          true,
                        )
                      }
                    >
                      <Shuffle className="h-4 w-4" />
                    </Button>
                  </div>
                </section>
              ) : null}

              {/* All Albums Grid */}
              {section === "albums" && selectedAlbumKey === null ? (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5">
                  {albums.map((item) => (
                    <AlbumCard
                      key={item.key}
                      item={item}
                      isActive={
                        currentTrack !== null &&
                        `${currentTrack.album}::${currentTrack.artist}` === item.key
                      }
                      isSelectedFilter={false}
                      className="w-full"
                      onOpenAlbum={() => setSelectedAlbumKey(item.key)}
                      onPlayAlbum={() =>
                        void gracePlayerStore.playFromList(
                          baseTracks.filter((t) => `${t.album}::${t.artist}` === item.key),
                          0,
                          item.album,
                        )
                      }
                    />
                  ))}
                </div>
              ) : null}

              {/* All Artists Grid */}
              {section === "artists" && selectedArtist === null ? (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                  {artists.map((entry) => (
                    <button
                      key={entry.artist}
                      type="button"
                      onClick={() => setSelectedArtist(entry.artist)}
                      className="flex cursor-pointer flex-col items-center rounded-2xl border border-white/[0.06] bg-surface/50 p-4 text-center transition-colors hover:bg-surface"
                    >
                      <div className="h-24 w-24 overflow-hidden rounded-full bg-elevated ring-1 ring-white/[0.1]">
                        <CoverArt
                          coverHash={entry.coverHash}
                          seedText={entry.artist}
                          className="text-2xl"
                        />
                      </div>
                      <span className="mt-3 block w-full truncate text-sm font-semibold text-ink">
                        {entry.artist}
                      </span>
                      <span className="mt-0.5 text-xs text-ink-muted">
                        {entry.count} {entry.count === 1 ? "track" : "tracks"}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}

              {/* Tracks List (with Symfonium multi-select toggle & per-track ⋮ menu) */}
              {section !== "albums" && (section !== "artists" || selectedArtist !== null) ? (
                <section aria-label="Tracks">
                  <div className="mb-1.5 flex items-center justify-between">
                    <h2 className="m-0 text-base font-bold tracking-[-0.015em] text-ink">
                      {section === "home" && selectedAlbumKey === null && selectedArtist === null
                        ? "Library tracks"
                        : `${sectionTracks.length} ${sectionTracks.length === 1 ? "track" : "tracks"}`}
                    </h2>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectionMode((prev) => !prev);
                          setSelectedIds(new Set());
                        }}
                        className={cn(
                          "inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border-0 px-3 text-xs font-medium transition-colors",
                          selectionMode
                            ? "bg-[rgb(var(--grace-accent-rgb))]/20 text-[rgb(var(--grace-accent-rgb))]"
                            : "bg-transparent text-ink-secondary hover:bg-white/[0.06] hover:text-ink",
                        )}
                      >
                        <CheckSquare className="h-3.5 w-3.5" />
                        <span>{selectionMode ? "Done" : "Select"}</span>
                      </button>
                    </div>
                  </div>

                  {sectionTracks.length === 0 ? (
                    <div className="rounded-2xl border border-white/[0.07] bg-surface/40 px-6 py-10 text-center text-sm text-ink-secondary">
                      {section === "favorites"
                        ? "Tap the heart on any song to build your Favorite tracks list."
                        : "No tracks match this filter."}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      {sectionTracks.map((track, idx) => (
                        <TrackRow
                          key={track.id}
                          index={idx}
                          track={track}
                          isActive={currentTrack?.id === track.id}
                          isPlaying={state.audio.isPlaying}
                          isCached={state.cachedTrackIds.has(track.id)}
                          isFavorite={state.favoriteIds.has(track.id)}
                          selectionMode={selectionMode}
                          isSelected={selectedIds.has(track.id)}
                          onSelect={() => {
                            if (selectionMode) {
                              toggleTrackSelection(track.id);
                            } else {
                              void gracePlayerStore.playFromList(sectionTracks, idx, headerTitle);
                            }
                          }}
                          onOpenActions={() => setActionTrack(track)}
                        />
                      ))}
                    </div>
                  )}
                </section>
              ) : null}
            </div>
          )}

          {/* Symfonium Multi-Select Floating Batch Bar */}
          {selectionMode && selectedTracks.length > 0 ? (
            <div className="sticky bottom-3 z-20 mx-auto mt-4 flex max-w-md items-center justify-between gap-2 rounded-2xl border border-white/15 bg-[rgb(var(--grace-accent-rgb))] px-4 py-2 text-black shadow-2xl">
              <span className="text-xs font-bold tabular-nums">
                {selectedTracks.length} / {sectionTracks.length}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="Play selected tracks"
                  onClick={() => {
                    gracePlayerStore.addTracksToQueue(selectedTracks, true);
                    setSelectionMode(false);
                    setSelectedIds(new Set());
                  }}
                  className="flex h-9 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-black/15 px-3 text-xs font-semibold text-black hover:bg-black/25"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  Play
                </button>
                <button
                  type="button"
                  aria-label="Add selected tracks to queue"
                  onClick={() => {
                    gracePlayerStore.addTracksToQueue(selectedTracks, false);
                    setSelectionMode(false);
                    setSelectedIds(new Set());
                  }}
                  className="flex h-9 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-black/15 px-3 text-xs font-semibold text-black hover:bg-black/25"
                >
                  <ListEnd className="h-3.5 w-3.5" />
                  Queue
                </button>
              </div>
            </div>
          ) : null}
        </main>
      </div>

      {/* Unified Symfonium Now Playing View */}
      <NowPlayingView
        state={state}
        open={nowPlayingOpen}
        inlineLyricsOpen={inlineLyricsOpen}
        onToggleInlineLyrics={() => setInlineLyricsOpen((prev) => !prev)}
        onOpenFullLyrics={() => setFullLyricsOpen(true)}
        onOpenQueue={() => setQueueOpen(true)}
        onOpenAudioDsp={() => setAudioDspOpen(true)}
        onOpenSleepTimer={() => setSleepTimerOpen(true)}
        onOpenMoreActions={() => {
          if (currentTrack !== null) setActionTrack(currentTrack);
        }}
        onClose={() => setNowPlayingOpen(false)}
        onPlayPrevious={() => gracePlayerStore.playPrevious()}
        onTogglePlay={() => gracePlayerStore.togglePlay()}
        onAdvanceNext={() => gracePlayerStore.advanceNext()}
        onSeekTo={(ms) => gracePlayerStore.seekTo(ms)}
        onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
        onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
        onToggleFavorite={() => {
          if (currentTrack !== null) void gracePlayerStore.toggleFavorite(currentTrack.id);
        }}
        onAdjustLyricsOffset={(delta) => gracePlayerStore.adjustLyricsOffset(delta)}
        onCoverImageLoad={handleCoverImageLoad}
      />

      {/* Distraction-Free Full-Screen Lyrics (Symfonium frame-035) */}
      <FullScreenLyrics
        state={state}
        open={fullLyricsOpen}
        onClose={() => setFullLyricsOpen(false)}
        onSeekToMs={(ms) => gracePlayerStore.seekTo(ms)}
        onAdjustOffset={(delta) => gracePlayerStore.adjustLyricsOffset(delta)}
        onUpdatePrefs={(patch) => gracePlayerStore.updateLyricsPrefs(patch)}
      />

      {/* Symfonium Sheets: Up Next Queue, Audio & DSP, Sleep Timer, Track Actions, Library Settings */}
      <QueueSheet
        state={state}
        open={queueOpen}
        onClose={() => setQueueOpen(false)}
        onPlayQueueAt={(idx) => void gracePlayerStore.playQueueAt(idx)}
        onMoveItem={(from, to) => gracePlayerStore.moveQueueItem(from, to)}
        onRemoveItem={(idx) => gracePlayerStore.removeFromQueue(idx)}
        onClearQueue={() => gracePlayerStore.clearQueue()}
        onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
        onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
      />

      <AudioDspSheet
        state={state}
        open={audioDspOpen}
        onClose={() => setAudioDspOpen(false)}
        onSetReplayGainMode={(mode) => gracePlayerStore.setReplayGainMode(mode)}
        onSetPlaybackRate={(rate) => gracePlayerStore.setPlaybackRate(rate)}
      />

      <SleepTimerSheet
        state={state}
        open={sleepTimerOpen}
        onClose={() => setSleepTimerOpen(false)}
        onSetSleepTimer={(setting) => gracePlayerStore.setSleepTimer(setting)}
      />

      <TrackActionSheet
        track={actionTrack}
        isFavorite={actionTrack !== null && state.favoriteIds.has(actionTrack.id)}
        onClose={() => setActionTrack(null)}
        onPlayNext={(track) => gracePlayerStore.playNext(track)}
        onAddToQueue={(track) => gracePlayerStore.addToQueue(track)}
        onToggleFavorite={(track) => void gracePlayerStore.toggleFavorite(track.id)}
        onGoToAlbum={(album, artist) => {
          setNowPlayingOpen(false);
          setSelectedArtist(null);
          setSelectedAlbumKey(`${album}::${artist}`);
        }}
        onGoToArtist={(artist) => {
          setNowPlayingOpen(false);
          setSelectedAlbumKey(null);
          setSelectedArtist(artist);
        }}
        onOpenAudioDsp={() => setAudioDspOpen(true)}
        onOpenSleepTimer={() => setSleepTimerOpen(true)}
        onOpenFullLyrics={
          actionTrack !== null && actionTrack.id === currentTrack?.id
            ? () => setFullLyricsOpen(true)
            : undefined
        }
      />

      <LibrarySettingsSheet
        state={state}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onTriggerScan={() => void gracePlayerStore.triggerScan()}
      />

      {/* Full-Bleed Tonal-Progress Mobile Mini-Player & Desktop Player Bar */}
      <PlayerBar
        state={state}
        nowPlayingOpen={nowPlayingOpen}
        onOpenNowPlaying={(withLyrics) => {
          if (withLyrics !== undefined) setInlineLyricsOpen(withLyrics);
          setNowPlayingOpen(true);
        }}
        onToggleNowPlaying={() => setNowPlayingOpen((prev) => !prev)}
        onOpenQueue={() => setQueueOpen(true)}
        onOpenAudioDsp={() => setAudioDspOpen(true)}
        onPlayPrevious={() => gracePlayerStore.playPrevious()}
        onTogglePlay={() => gracePlayerStore.togglePlay()}
        onAdvanceNext={() => gracePlayerStore.advanceNext()}
        onSeekTo={(ms) => gracePlayerStore.seekTo(ms)}
        onSetVolume={(vol) => gracePlayerStore.setVolume(vol)}
        onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
        onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
        onToggleFavorite={() => {
          if (currentTrack !== null) void gracePlayerStore.toggleFavorite(currentTrack.id);
        }}
        onCoverImageLoad={handleCoverImageLoad}
      />
    </div>
  );
}
