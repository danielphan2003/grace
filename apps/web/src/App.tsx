import type { Track, TrackId } from "@grace/contracts";
import {
  ArrowLeft,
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
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);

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
  const desktopSearchRef = useRef<HTMLInputElement | null>(null);
  const mobileSearchRef = useRef<HTMLInputElement | null>(null);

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
        if (desktopSearchRef.current !== null && desktopSearchRef.current.offsetParent !== null) {
          desktopSearchRef.current.focus();
        } else {
          setMobileSearchOpen(true);
          requestAnimationFrame(() => mobileSearchRef.current?.focus());
        }
        return;
      }

      if (event.key === "Escape") {
        if (fullLyricsOpen) setFullLyricsOpen(false);
        else if (nowPlayingOpen) setNowPlayingOpen(false);
        else if (mobileSearchOpen) {
          setMobileSearchOpen(false);
          void gracePlayerStore.refreshLibrary("");
        } else if (state.query.length > 0) {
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
  }, [fullLyricsOpen, mobileSearchOpen, nowPlayingOpen, state.query]);

  const baseTracks = state.tracks;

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
          ? "Favorites"
          : section === "albums"
            ? "Albums"
            : section === "artists"
              ? "Artists"
              : section === "songs"
                ? "Songs"
                : section === "offline"
                  ? "Offline"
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
      {/* Unified App Shell: T3-style full-height desktop sidebar + clean right canvas */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Desktop Full-Height Navigation Sidebar (one clean home for every view & Settings) */}
        <aside
          aria-label="Library navigation"
          className="hidden w-[228px] shrink-0 flex-col border-r border-white/[0.06] bg-[#0c0c0f] lg:flex"
        >
          <div className="flex h-14 shrink-0 items-center gap-2.5 px-4">
            <span
              aria-hidden="true"
              style={{ backgroundColor: "rgb(var(--grace-accent-rgb))" }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-black"
            >
              <Disc3 className="h-3.5 w-3.5" />
            </span>
            <span className="text-[15px] font-semibold tracking-[-0.02em] text-ink">Grace</span>
          </div>

          <nav aria-label="Library sections" className="flex flex-1 flex-col gap-0.5 px-2.5 pt-1">
            {(
              [
                { id: "home", label: "Home", icon: Home, count: undefined },
                { id: "albums", label: "Albums", icon: Disc3, count: albums.length },
                { id: "artists", label: "Artists", icon: Users, count: artists.length },
                { id: "songs", label: "Songs", icon: ListMusic, count: baseTracks.length },
                { id: "favorites", label: "Favorites", icon: Heart, count: favoriteTracks.length },
                { id: "offline", label: "Offline", icon: HardDrive, count: state.cachedTrackCount },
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
                    "flex h-9 w-full cursor-pointer items-center justify-between rounded-lg border-0 px-2.5 text-left text-[13px] transition-colors",
                    active
                      ? "bg-white/[0.08] font-medium text-white"
                      : "bg-transparent font-normal text-ink-secondary hover:bg-white/[0.045] hover:text-ink",
                  )}
                >
                  <span className="flex items-center gap-2.5">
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
          </nav>

          <div className="border-t border-white/[0.06] p-2.5">
            <button
              type="button"
              aria-label={`Library and sync settings (${state.wsStatus === "live" ? "Live sync" : "Offline"})`}
              onClick={() => setSettingsOpen(true)}
              className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2.5 text-left text-[13px] text-ink-secondary transition-colors hover:bg-white/[0.045] hover:text-ink"
            >
              <Settings className="h-4 w-4 text-ink-muted" />
              <span>Settings</span>
            </button>
          </div>
        </aside>

        {/* Right Column: Minimal Top Header + Scrollable Library Canvas */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* Mobile Header (< lg): Brand/Back on left, just Search + Settings on right */}
          <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] bg-canvas/95 px-4 backdrop-blur-md lg:hidden">
            {mobileSearchOpen ? (
              <div className="flex flex-1 items-center gap-2">
                <label className="relative flex flex-1 items-center" aria-label="Search library">
                  <Search className="pointer-events-none absolute left-3 h-4 w-4 text-ink-muted" />
                  <input
                    ref={mobileSearchRef}
                    type="search"
                    value={state.query}
                    onChange={(e) => void gracePlayerStore.refreshLibrary(e.target.value)}
                    placeholder="Search songs, albums, artists"
                    className="h-10 w-full rounded-xl border border-white/[0.1] bg-surface pl-9 pr-3 text-sm text-ink placeholder:text-ink-muted focus:border-white/25 focus:outline-none"
                  />
                </label>
                <Button
                  variant="icon"
                  size="icon-lg"
                  aria-label="Close search"
                  onClick={() => {
                    setMobileSearchOpen(false);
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
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-black"
                    >
                      <Disc3 className="h-3.5 w-3.5" />
                    </span>
                  )}
                  <h1 className="m-0 truncate text-base font-semibold tracking-[-0.02em] text-ink">
                    {headerTitle}
                  </h1>
                </div>

                <div className="flex shrink-0 items-center">
                  <Button
                    variant="icon"
                    size="icon-lg"
                    aria-label="Search library"
                    onClick={() => {
                      setMobileSearchOpen(true);
                      requestAnimationFrame(() => mobileSearchRef.current?.focus());
                    }}
                    className="text-ink-secondary hover:text-ink"
                  >
                    <Search className="h-4.5 w-4.5" />
                  </Button>
                  <Button
                    variant="icon"
                    size="icon-lg"
                    aria-label={`Library and sync settings (${state.wsStatus === "live" ? "Live sync" : "Offline"})`}
                    onClick={() => setSettingsOpen(true)}
                    className="text-ink-secondary hover:text-ink"
                  >
                    <Settings className="h-4.5 w-4.5" />
                  </Button>
                </div>
              </>
            )}
          </header>

          {/* Desktop Top Bar (>= lg): Inline quiet Search input + single Shuffle button */}
          <header className="hidden h-14 shrink-0 items-center justify-between gap-4 border-b border-white/[0.06] px-6 lg:flex">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              {isDrilledIn ? (
                <button
                  type="button"
                  onClick={navigateHome}
                  aria-label="Back to home"
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border-0 bg-transparent px-2 text-sm font-medium text-ink-secondary transition-colors hover:bg-white/[0.06] hover:text-ink"
                >
                  <ArrowLeft className="h-4 w-4" />
                  <span>{headerTitle}</span>
                </button>
              ) : null}

              <label
                className="relative flex w-full max-w-[360px] items-center"
                aria-label="Search library"
              >
                <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-ink-muted" />
                <input
                  ref={desktopSearchRef}
                  type="search"
                  value={state.query}
                  onChange={(e) => void gracePlayerStore.refreshLibrary(e.target.value)}
                  placeholder="Search songs, albums, artists..."
                  className="h-9 w-full rounded-lg border border-white/[0.08] bg-[#121216] pl-8.5 pr-9 text-[13px] text-ink placeholder:text-ink-muted transition-colors focus:border-white/25 focus:outline-none"
                />
                {state.query.length > 0 ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => void gracePlayerStore.refreshLibrary("")}
                    className="absolute right-2 flex h-5 w-5 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-ink-muted hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <kbd className="pointer-events-none absolute right-2.5 rounded border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                    /
                  </kbd>
                )}
              </label>
            </div>

            {state.tracks.length > 0 ? (
              <button
                type="button"
                onClick={() => gracePlayerStore.playShuffleAll()}
                className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-white/[0.08] bg-[#121216] px-3.5 text-xs font-medium text-ink transition-colors hover:border-white/[0.15] hover:bg-white/[0.07]"
              >
                <Shuffle className="h-3.5 w-3.5 text-[rgb(var(--grace-accent-rgb))]" />
                <span>Shuffle</span>
              </button>
            ) : null}
          </header>

          {/* Scrollable Library Canvas */}
          <main
            aria-label="Library"
            className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-8 md:px-6 md:pt-5"
          >
            <div className="mx-auto max-w-[1160px]">
              {state.statusMessage !== null ? (
                <div className="mb-4 flex items-center justify-between rounded-xl border border-white/[0.08] bg-surface px-3.5 py-2 text-xs text-ink-secondary">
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
                <div className="space-y-6">
                  {/* Single-Page Home View (zero duplicate sections, zero giant stretched bars) */}
                  {section === "home" && selectedAlbumKey === null && selectedArtist === null ? (
                    <>
                      {/* Mobile Single Compact Chip Strip (fits cleanly in 390px without clipping) */}
                      <div className="grace-no-scrollbar -mx-4 flex items-center gap-1.5 overflow-x-auto px-4 lg:hidden">
                        <button
                          type="button"
                          onClick={() => gracePlayerStore.playShuffleAll()}
                          className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-[rgb(var(--grace-accent-rgb))]/18 px-3 text-xs font-medium text-white transition-colors hover:bg-[rgb(var(--grace-accent-rgb))]/28"
                        >
                          <Shuffle className="h-3.5 w-3.5 text-[rgb(var(--grace-accent-rgb))]" />
                          <span>Shuffle</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setSection("favorites")}
                          className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-white/[0.08] bg-surface px-3 text-xs font-medium text-ink-secondary transition-colors hover:text-ink"
                        >
                          <Heart className="h-3.5 w-3.5" />
                          <span>Favorites</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setSection("artists")}
                          className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-white/[0.08] bg-surface px-3 text-xs font-medium text-ink-secondary transition-colors hover:text-ink"
                        >
                          <Users className="h-3.5 w-3.5" />
                          <span>Artists</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setSection("offline")}
                          className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-white/[0.08] bg-surface px-3 text-xs font-medium text-ink-secondary transition-colors hover:text-ink"
                        >
                          <HardDrive className="h-3.5 w-3.5" />
                          <span>Offline</span>
                        </button>
                      </div>

                      {/* Albums Artwork Shelf (single clean heading, zero duplicate links) */}
                      {albums.length > 0 ? (
                        <section aria-label="Albums">
                          <div className="mb-2 flex items-center justify-between">
                            <button
                              type="button"
                              onClick={() => setSection("albums")}
                              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[15px] font-semibold tracking-[-0.015em] text-ink transition-colors hover:text-white"
                            >
                              <span>Albums</span>
                              <ChevronRight className="h-4 w-4 text-ink-muted" />
                            </button>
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
                                className="w-[126px] md:w-[148px]"
                                onOpenAlbum={() => setSelectedAlbumKey(item.key)}
                                onPlayAlbum={() =>
                                  void gracePlayerStore.playFromList(
                                    baseTracks.filter(
                                      (t) => `${t.album}::${t.artist}` === item.key,
                                    ),
                                    0,
                                    item.album,
                                  )
                                }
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

                  {/* Tracks List (batch multi-select invoked cleanly via any track's ⋮ menu) */}
                  {section !== "albums" && (section !== "artists" || selectedArtist !== null) ? (
                    <section aria-label="Tracks">
                      <div className="mb-2 flex items-center justify-between">
                        <h2 className="m-0 text-[15px] font-semibold tracking-[-0.015em] text-ink">
                          {section === "home" &&
                          selectedAlbumKey === null &&
                          selectedArtist === null
                            ? "Songs"
                            : section === "favorites"
                              ? `Favorites (${sectionTracks.length})`
                              : `${sectionTracks.length} ${sectionTracks.length === 1 ? "song" : "songs"}`}
                        </h2>

                        {selectionMode ? (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectionMode(false);
                              setSelectedIds(new Set());
                            }}
                            className="inline-flex h-8 cursor-pointer items-center rounded-lg border-0 bg-[rgb(var(--grace-accent-rgb))]/20 px-3 text-xs font-medium text-[rgb(var(--grace-accent-rgb))]"
                          >
                            Done
                          </button>
                        ) : section === "favorites" && favoriteTracks.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => gracePlayerStore.playFavorites()}
                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-white/[0.08] bg-surface px-3 text-xs font-medium text-ink hover:bg-elevated"
                          >
                            <Play className="h-3 w-3 fill-current" />
                            <span>Play all</span>
                          </button>
                        ) : null}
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
                                  void gracePlayerStore.playFromList(
                                    sectionTracks,
                                    idx,
                                    headerTitle,
                                  );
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
            </div>
          </main>
        </div>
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
        onSelectMultiple={(track) => {
          setNowPlayingOpen(false);
          setSelectionMode(true);
          setSelectedIds(new Set([track.id]));
        }}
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
