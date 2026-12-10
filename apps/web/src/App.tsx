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
  PanelLeft,
  Play,
  Search,
  Settings,
  Shuffle,
  Users,
  X,
} from "lucide-react";
import { type CSSProperties, useEffect, useState, useSyncExternalStore } from "react";

import { gracePlayerStore } from "./audio/GracePlayerStore.ts";
import { AlbumCard, type AlbumSummary } from "./components/AlbumCard.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { CoverArt } from "./components/CoverArt.tsx";
import { FullScreenLyrics } from "./components/FullScreenLyrics.tsx";
import { NowPlayingView } from "./components/NowPlayingView.tsx";
import { PlayerBar } from "./components/PlayerBar.tsx";
import { SettingsDialog, type SettingsTab } from "./components/SettingsDialog.tsx";
import {
  AudioDspSheet,
  QueueSheet,
  SleepTimerSheet,
  TrackActionSheet,
} from "./components/Sheets.tsx";
import { TrackRow } from "./components/TrackRow.tsx";
import { Button } from "./components/ui/Button.tsx";
import { appearanceStore } from "./lib/appearance.ts";
import { cn } from "./lib/cn.ts";
import {
  DEFAULT_COVER_PALETTE,
  type DynamicCoverPalette,
  extractCoverPalette,
} from "./lib/coverTint.ts";

type ViewSection = "home" | "favorites" | "albums" | "artists" | "songs" | "offline";

export function App() {
  const state = useSyncExternalStore(gracePlayerStore.subscribe, gracePlayerStore.getSnapshot);
  useSyncExternalStore(appearanceStore.subscribe, appearanceStore.getSnapshot);
  const [section, setSection] = useState<ViewSection>("home");
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const [inlineLyricsOpen, setInlineLyricsOpen] = useState(false);
  const [fullLyricsOpen, setFullLyricsOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [audioDspOpen, setAudioDspOpen] = useState(false);
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [actionTrack, setActionTrack] = useState<Track | null>(null);

  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<TrackId>>(new Set());

  const [paletteByCover, setPaletteByCover] = useState<{
    readonly hash: string;
    readonly palette: DynamicCoverPalette;
  } | null>(null);

  const openSettingsAt = (tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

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
        setSettingsOpen(false);
        setPaletteOpen((prev) => !prev);
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        event.preventDefault();
        setPaletteOpen(false);
        setSettingsOpen((prev) => !prev);
        return;
      }

      if (event.key === "Escape") {
        if (paletteOpen) setPaletteOpen(false);
        else if (settingsOpen) setSettingsOpen(false);
        else if (fullLyricsOpen) setFullLyricsOpen(false);
        else if (nowPlayingOpen) setNowPlayingOpen(false);
        return;
      }

      if (event.key === " " && !isEditable && target?.tagName !== "BUTTON") {
        event.preventDefault();
        gracePlayerStore.togglePlay();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [fullLyricsOpen, nowPlayingOpen, paletteOpen, settingsOpen]);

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
  const activeArtistSummary =
    selectedArtist !== null ? (artistMap.get(selectedArtist) ?? null) : null;
  const isApplePlatform =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent);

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
      {/* Unified App Shell: T3 Code sidebar + continuous hairline divider */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Desktop Full-Height T3 Code Sidebar (collapsible, clean stylized Grace wordmark, Search -> Ctrl+K) */}
        {sidebarOpen ? (
          <aside
            aria-label="Library navigation"
            className="relative hidden w-[236px] shrink-0 flex-col overflow-hidden border-r border-edge bg-sidebar lg:flex"
          >
            {/* Subtle ambient cover-art tint bleeding softly at the top of the sidebar in dark mode */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 hidden h-28 opacity-40 dark:block"
              style={{
                background:
                  "radial-gradient(ellipse 110% 85% at 65% 0%, rgba(var(--grace-backdrop-rgb), 0.7), transparent 78%)",
              }}
            />

            {/* Top brand bar: Panel toggle + stylized typographic wordmark (zero icon blob) */}
            <div className="relative z-10 flex h-12 shrink-0 items-center gap-2.5 px-3">
              <button
                type="button"
                aria-label="Toggle sidebar"
                onClick={() => setSidebarOpen(false)}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg border border-edge bg-surface text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={navigateHome}
                className="flex cursor-pointer items-baseline gap-1 border-0 bg-transparent p-0 text-left"
              >
                <span className="text-[15px] font-bold tracking-[-0.03em] text-ink">Grace</span>
                <span className="text-[14px] font-normal tracking-[-0.015em] text-ink-muted">
                  Music
                </span>
              </button>
            </div>

            {/* Quiet Search row inside sidebar (opens Command Palette) */}
            <div className="relative z-10 px-2.5 pt-1 pb-2">
              <button
                type="button"
                aria-label="Search library"
                onClick={() => setPaletteOpen(true)}
                className="flex h-9 w-full cursor-pointer items-center justify-between rounded-lg border-0 bg-transparent px-2.5 text-left text-[13px] text-ink-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <span className="flex items-center gap-2.5">
                  <Search className="h-4 w-4" />
                  <span>Search</span>
                </span>
                <kbd className="rounded border border-edge bg-surface px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                  {isApplePlatform ? "⌘ K" : "Ctrl K"}
                </kbd>
              </button>
            </div>

            <nav
              aria-label="Library sections"
              className="relative z-10 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2.5 pb-2"
            >
              {(
                [
                  {
                    heading: "Discover",
                    items: [
                      { id: "home", label: "Home", icon: Home, count: undefined },
                      { id: "albums", label: "Albums", icon: Disc3, count: albums.length },
                      { id: "artists", label: "Artists", icon: Users, count: artists.length },
                      { id: "songs", label: "Songs", icon: ListMusic, count: baseTracks.length },
                    ],
                  },
                  {
                    heading: "Collection",
                    items: [
                      {
                        id: "favorites",
                        label: "Favorites",
                        icon: Heart,
                        count: favoriteTracks.length,
                      },
                      {
                        id: "offline",
                        label: "Offline",
                        icon: HardDrive,
                        count: state.cachedTrackCount,
                      },
                    ],
                  },
                ] as const
              ).map((group) => (
                <div key={group.heading} className="flex flex-col gap-0.5">
                  <div className="px-2.5 pb-1 text-[11px] font-medium text-ink-muted">
                    {group.heading}
                  </div>
                  {group.items.map((nav) => {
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
                            ? "bg-active font-medium text-ink"
                            : "bg-transparent font-normal text-ink-secondary hover:bg-hover hover:text-ink",
                        )}
                      >
                        <span className="flex items-center gap-2.5">
                          <Icon
                            className={cn("h-4 w-4", active ? "text-accent" : "text-ink-muted")}
                          />
                          <span>{nav.label}</span>
                        </span>
                        {nav.count !== undefined ? (
                          <span className="text-xs tabular-nums text-ink-muted">{nav.count}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>

            <div className="relative z-10 border-t border-edge/60 p-2.5">
              <button
                type="button"
                aria-label={`Library and sync settings (${state.wsStatus === "live" ? "Live sync" : "Offline"})`}
                onClick={() => openSettingsAt("general")}
                className="flex h-9 w-full cursor-pointer items-center justify-between rounded-lg border-0 bg-transparent px-2.5 text-left text-[13px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
              >
                <span className="flex items-center gap-2.5">
                  <Settings className="h-4 w-4 text-ink-muted" />
                  <span>Settings</span>
                </span>
                <span
                  title={state.wsStatus === "live" ? "Live sync connected" : "Offline"}
                  aria-hidden="true"
                  className={cn(
                    "h-2 w-2 rounded-full transition-colors",
                    state.wsStatus === "live" ? "bg-live" : "bg-ink-muted/40",
                  )}
                />
              </button>
            </div>
          </aside>
        ) : null}

        {/* Right Column: Borderless T3 Top Breadcrumb + Scrollable Library Canvas */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* Mobile Header (< lg): Clean stylized Grace wordmark + Search (Command Palette) + Settings */}
          <header className="flex h-13 shrink-0 items-center justify-between gap-2 px-4 lg:hidden">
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
              ) : null}
              {isDrilledIn ? (
                <h1 className="m-0 truncate text-base font-semibold tracking-[-0.02em] text-ink">
                  {headerTitle}
                </h1>
              ) : (
                <h1 className="m-0 flex items-baseline gap-1 text-base tracking-[-0.03em]">
                  <span className="font-bold text-ink">Grace</span>
                  <span className="text-[15px] font-normal text-ink-muted">Music</span>
                </h1>
              )}
            </div>

            <div className="flex shrink-0 items-center">
              <Button
                variant="icon"
                size="icon-lg"
                aria-label="Search library"
                onClick={() => setPaletteOpen(true)}
                className="text-ink-secondary hover:text-ink"
              >
                <Search className="h-4.5 w-4.5" />
              </Button>
              <Button
                variant="icon"
                size="icon-lg"
                aria-label={`Library and sync settings (${state.wsStatus === "live" ? "Live sync" : "Offline"})`}
                onClick={() => openSettingsAt("general")}
                className="text-ink-secondary hover:text-ink"
              >
                <Settings className="h-4.5 w-4.5" />
              </Button>
            </div>
          </header>

          {/* Desktop Minimal Breadcrumb Bar (>= lg): exact T3 Code style (no dividing line!) */}
          <header className="hidden h-12 shrink-0 items-center justify-between gap-4 px-6 lg:flex">
            <div className="flex min-w-0 items-center gap-2.5 text-[13px]">
              {!sidebarOpen ? (
                <button
                  type="button"
                  aria-label="Open sidebar"
                  onClick={() => setSidebarOpen(true)}
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg border border-edge bg-surface text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
                >
                  <PanelLeft className="h-3.5 w-3.5" />
                </button>
              ) : null}

              {isDrilledIn ? (
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={navigateHome}
                    className="cursor-pointer border-0 bg-transparent p-0 text-[13px] font-medium text-ink-muted transition-colors hover:text-ink"
                  >
                    Library
                  </button>
                  <span className="text-ink-muted/60">/</span>
                  <span className="truncate font-medium text-ink">{headerTitle}</span>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="text-ink-muted">Library</span>
                  <span className="text-ink-muted/60">/</span>
                  <span className="font-medium text-ink">Home</span>
                </div>
              )}
            </div>

            {state.tracks.length > 0 ? (
              <button
                type="button"
                onClick={() => gracePlayerStore.playShuffleAll()}
                className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-edge bg-surface px-3 text-xs font-medium text-ink-secondary transition-colors hover:border-edge-strong hover:bg-hover hover:text-ink"
              >
                <Shuffle className="h-3.5 w-3.5 text-accent" />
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
                <div className="mb-4 flex items-center justify-between rounded-xl border border-edge bg-surface px-3.5 py-2 text-xs text-ink-secondary">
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
                <div className="mt-10 flex flex-col items-center justify-center rounded-2xl border border-dashed border-edge-strong bg-surface/50 px-6 py-14 text-center">
                  <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-edge bg-elevated text-ink">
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
                          className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-accent/25 bg-active px-3 text-xs font-medium text-ink transition-colors hover:opacity-90"
                        >
                          <Shuffle className="h-3.5 w-3.5 text-accent" />
                          <span>Shuffle</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setSection("favorites")}
                          className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-edge bg-surface px-3 text-xs font-medium text-ink-secondary transition-colors hover:text-ink"
                        >
                          <Heart className="h-3.5 w-3.5" />
                          <span>Favorites</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setSection("artists")}
                          className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-edge bg-surface px-3 text-xs font-medium text-ink-secondary transition-colors hover:text-ink"
                        >
                          <Users className="h-3.5 w-3.5" />
                          <span>Artists</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setSection("offline")}
                          className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-edge bg-surface px-3 text-xs font-medium text-ink-secondary transition-colors hover:text-ink"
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
                              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[15px] font-semibold tracking-[-0.015em] text-ink transition-colors hover:opacity-80"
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
                    <section className="flex flex-col gap-4 rounded-2xl border border-edge bg-surface/65 p-4 sm:flex-row sm:items-center">
                      <div className="h-24 w-24 shrink-0 overflow-hidden rounded-xl bg-elevated shadow-lg ring-1 ring-edge-strong">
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
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedAlbumKey(null);
                              setSelectedArtist(activeAlbumSummary.artist);
                            }}
                            className="cursor-pointer border-0 bg-transparent p-0 font-medium text-ink transition-colors hover:text-accent hover:underline"
                          >
                            {activeAlbumSummary.artist}
                          </button>{" "}
                          · {activeAlbumSummary.trackCount}{" "}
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
                          aria-label={`Shuffle ${activeAlbumSummary.album}`}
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

                  {/* Selected Artist Banner */}
                  {activeArtistSummary !== null && activeAlbumSummary === null ? (
                    <section className="flex flex-col gap-4 rounded-2xl border border-edge bg-surface/65 p-4 sm:flex-row sm:items-center">
                      <div className="h-24 w-24 shrink-0 overflow-hidden rounded-full bg-elevated shadow-lg ring-1 ring-edge-strong">
                        <CoverArt
                          coverHash={activeArtistSummary.coverHash}
                          seedText={activeArtistSummary.artist}
                          className="text-3xl"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h2 className="m-0 truncate text-xl font-bold text-ink">
                          {activeArtistSummary.artist}
                        </h2>
                        <p className="m-0 mt-1 text-sm text-ink-secondary">
                          {activeArtistSummary.count}{" "}
                          {activeArtistSummary.count === 1 ? "track" : "tracks"}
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
                              activeArtistSummary.artist,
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
                          aria-label={`Shuffle ${activeArtistSummary.artist}`}
                          onClick={() =>
                            void gracePlayerStore.playFromList(
                              sectionTracks,
                              0,
                              activeArtistSummary.artist,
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
                          className="flex cursor-pointer flex-col items-center rounded-2xl border border-edge bg-surface/50 p-4 text-center transition-colors hover:bg-hover"
                        >
                          <div className="h-24 w-24 overflow-hidden rounded-full bg-elevated ring-1 ring-edge-strong">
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
                            className="inline-flex h-8 cursor-pointer items-center rounded-lg border-0 bg-accent-soft px-3 text-xs font-medium text-accent"
                          >
                            Done
                          </button>
                        ) : section === "favorites" && favoriteTracks.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => gracePlayerStore.playFavorites()}
                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-edge bg-surface px-3 text-xs font-medium text-ink transition-colors hover:bg-hover"
                          >
                            <Play className="h-3 w-3 fill-current" />
                            <span>Play all</span>
                          </button>
                        ) : null}
                      </div>

                      {sectionTracks.length === 0 ? (
                        <div className="rounded-2xl border border-edge bg-surface/40 px-6 py-10 text-center text-sm text-ink-secondary">
                          {section === "favorites"
                            ? "Tap the heart on any song to build your Favorite tracks list."
                            : "No tracks match this filter."}
                        </div>
                      ) : (
                        <>
                          <div
                            aria-hidden="true"
                            className="mb-1 hidden items-center gap-1 border-b border-edge pr-1 pb-2 text-[11px] font-medium uppercase tracking-[0.06em] text-ink-muted md:flex"
                          >
                            <div
                              className={cn(
                                "grid flex-1 items-center gap-3 px-2.5",
                                activeAlbumSummary === null
                                  ? "grid-cols-[24px_42px_minmax(0,1.4fr)_minmax(0,1fr)_auto]"
                                  : "grid-cols-[24px_42px_minmax(0,1fr)_auto]",
                              )}
                            >
                              <span className="text-center">#</span>
                              <span className="col-span-2">Title</span>
                              {activeAlbumSummary === null ? <span>Album</span> : null}
                              <span className="w-10 text-right">Time</span>
                            </div>
                            <span className="w-11 shrink-0" />
                          </div>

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
                                showAlbumColumn={activeAlbumSummary === null}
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
                        </>
                      )}
                    </section>
                  ) : null}
                </div>
              )}

              {/* Symfonium Multi-Select Floating Batch Bar */}
              {selectionMode && selectedTracks.length > 0 ? (
                <div className="sticky bottom-3 z-20 mx-auto mt-4 flex max-w-md items-center justify-between gap-2 rounded-2xl border border-edge-strong bg-elevated/95 px-4 py-2 text-ink shadow-xl backdrop-blur-md">
                  <span className="text-xs font-bold tabular-nums">
                    {selectedTracks.length} / {sectionTracks.length}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-label="Play selected tracks"
                      onClick={() => {
                        gracePlayerStore.addTracksToQueue(selectedTracks, true);
                        setSelectionMode(false);
                        setSelectedIds(new Set());
                      }}
                      className="flex h-9 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-accent px-3.5 text-xs font-semibold text-white transition-opacity hover:opacity-90"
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
                      className="flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-edge bg-surface px-3 text-xs font-semibold text-ink transition-colors hover:bg-hover"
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
        onSetPlaybackRate={(rate) => gracePlayerStore.setPlaybackRate(rate)}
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

      <CommandPalette
        open={paletteOpen}
        state={state}
        albums={albums}
        onClose={() => setPaletteOpen(false)}
        onPlayTrack={(track) => {
          const idx = baseTracks.findIndex((t) => t.id === track.id);
          void gracePlayerStore.playFromList(baseTracks, idx >= 0 ? idx : 0, "Grace");
        }}
        onOpenAlbum={(albumKey) => {
          setSection("home");
          setSelectedArtist(null);
          setSelectedAlbumKey(albumKey);
        }}
        onShuffleAll={() => gracePlayerStore.playShuffleAll()}
        onTogglePlay={() => gracePlayerStore.togglePlay()}
        onOpenQueue={() => setQueueOpen(true)}
        onOpenAudioDsp={() => openSettingsAt("audio")}
        onOpenSettings={() => openSettingsAt("general")}
        onTriggerScan={() => void gracePlayerStore.triggerScan()}
      />

      <SettingsDialog
        open={settingsOpen}
        activeTab={settingsTab}
        state={state}
        onSelectTab={setSettingsTab}
        onClose={() => setSettingsOpen(false)}
        onTriggerScan={() => void gracePlayerStore.triggerScan()}
        onClearCache={() => void gracePlayerStore.clearOfflineCache()}
        onSetReplayGainMode={(mode) => gracePlayerStore.setReplayGainMode(mode)}
        onSetPlaybackRate={(rate) => gracePlayerStore.setPlaybackRate(rate)}
        onUpdateLyricsPrefs={(patch) => gracePlayerStore.updateLyricsPrefs(patch)}
        onAdjustLyricsOffset={(delta) => gracePlayerStore.adjustLyricsOffset(delta)}
        onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
        onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
        onSetSleepTimer={(setting) => gracePlayerStore.setSleepTimer(setting)}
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
