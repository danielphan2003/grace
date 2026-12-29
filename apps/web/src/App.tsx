// @effect-diagnostics globalTimers:off -- debounces server lyric-search requests in the web UI.
import type { MusicMemory, Track, TrackId } from "@grace/contracts";
import { Check, LoaderCircle, X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player } from "./audio/GracePlayerStore.ts";
import { completePairHashIfPresent } from "./audio/webAuth.ts";
import { resolveDiscoveryCoverSrc, subscribeCoverUrls } from "./audio/webHost.ts";
import { Library, filters, sorts, type Filter, type Sort } from "./components/Library.tsx";
import { Listen, type Layer } from "./components/Listen.tsx";
import { Menu, type MenuAnchor } from "./components/Menu.tsx";
import { usePalette } from "./components/Palette.ts";
import { startStatusBarSampler } from "./lib/appearance.ts";
import { getMobileViewportSnapshot, subscribeMobileViewport } from "./lib/viewport.ts";

const loadSettings = () => import("./components/Settings.tsx");
const Settings = lazy(() => loadSettings().then((module) => ({ default: module.Settings })));
const OfflinePolicyPicker = lazy(() =>
  loadSettings().then((module) => ({ default: module.OfflinePolicyPicker })),
);
const MemoryActions = lazy(() =>
  loadSettings().then((module) => ({ default: module.MemoryActions })),
);
const MemoryComposer = lazy(() =>
  loadSettings().then((module) => ({ default: module.MemoryComposer })),
);
const SongActions = lazy(() => loadSettings().then((module) => ({ default: module.SongActions })));
const loadListeningStatsModule = () => import("./components/ListeningStats.tsx");
const ListeningStats = lazy(() =>
  loadListeningStatsModule().then((module) => ({ default: module.ListeningStats })),
);
const loadPairMobile = () => import("./components/PairMobile.tsx");
const PairMobile = lazy(() => loadPairMobile().then((module) => ({ default: module.PairMobile })));
const RefetchMetadataModal = lazy(() =>
  import("./components/RefetchMetadataModal.tsx").then((module) => ({
    default: module.RefetchMetadataModal,
  })),
);
let externalDiscoveryModule: Promise<typeof import("./components/ExternalDiscovery.tsx")> | null =
  null;
const loadExternalDiscovery = () => {
  externalDiscoveryModule ??= import("./components/ExternalDiscovery.tsx");
  return externalDiscoveryModule;
};
function scheduleOnDemandSearch(query: string): void {
  if (!query.trim() && externalDiscoveryModule === null) return;
  void loadExternalDiscovery()
    .then((module) => module.scheduleOnDemandSearch(query))
    .catch(() => undefined);
}

interface Navigation {
  graceV2: true;
  tab: Filter;
  group: { kind: "album" | "artist"; track: Track; artist?: string } | null;
  search: boolean;
  query: string;
  selection: readonly TrackId[];
  full: boolean;
  layer: Layer;
}
type Panel = { anchor: MenuAnchor } & (
  | { kind: "sort" | "pair" | "offline" | "stats" }
  | { kind: "settings"; focusEnvironments?: boolean }
  | { kind: "song"; track: Track; selectable: boolean }
  | { kind: "memoryActions"; memory: MusicMemory; track: Track | undefined }
  | { kind: "memory"; track: Track }
  | { kind: "metadata"; track: Track }
);
const filterKey = "grace:library:filter",
  sortKey = "grace:library:sort";
function readPreference<T extends string>(key: string, values: readonly T[]) {
  try {
    const stored = localStorage.getItem(key);
    return values.find((value) => value === stored) ?? values[0]!;
  } catch {
    return values[0]!;
  }
}
function writePreference(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Private browsing can disable storage. */
  }
}
function syncNavigationSideEffects(next: Navigation): void {
  const isMobile = getMobileViewportSnapshot();
  player.setLyricsVisible((!isMobile || next.full) && next.layer === "Lyrics");
  const snapshot = player.getSnapshot();
  if (
    next.tab === "Memories" &&
    !next.group &&
    !next.search &&
    !next.query.trim() &&
    (snapshot.memories.length === 0 || snapshot.localTrackCount > 0)
  ) {
    player.ensureMemoriesLoaded();
  }
  if (snapshot.remoteCapabilities.onDemand) {
    scheduleOnDemandSearch(next.query);
  } else {
    scheduleOnDemandSearch("");
  }
}
function initialNav(): Navigation {
  return {
    graceV2: true,
    tab: readPreference(filterKey, filters),
    group: null,
    search: false,
    query: "",
    selection: [],
    full: false,
    layer: null,
  };
}
export function App() {
  const state = useSyncExternalStore(player.subscribe, player.getSnapshot);
  const mobile = useSyncExternalStore(subscribeMobileViewport, getMobileViewportSnapshot);
  const [nav, setNav] = useState(initialNav);
  const [sort, setSort] = useState<Sort>(() => readPreference(sortKey, sorts));
  const [panel, setPanel] = useState<Panel | null>(null);
  const [lyricMatches, setLyricMatches] = useState<{
    readonly query: string;
    readonly tracks: ReadonlyArray<Track>;
  }>({ query: "", tracks: [] });
  const input = useRef<HTMLInputElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const [positions] = useState(() => new Map<string, number>());
  const { tab, group, search, query, selection, layer } = nav;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- queries connected servers for lyric matches when the search text settles
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void player
        .searchLibraryTracks(trimmed)
        .then((tracks) => {
          if (!cancelled) setLyricMatches({ query: trimmed, tracks });
        })
        .catch(() => {});
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);
  const activeLyricMatches = lyricMatches.query === query.trim() ? lyricMatches.tracks : [];
  const track = state.currentTrack ?? (!mobile ? state.tracks[0] : undefined);
  const onDemandArtwork = track ? player.getSnapshot().onDemand[track.id]?.artworkUrl : undefined;
  const onDemandCover = useSyncExternalStore(subscribeCoverUrls, () =>
    resolveDiscoveryCoverSrc(
      onDemandArtwork,
      player.getEnvIdForCapability("acquisition") ?? undefined,
    ),
  );
  const full = mobile && !!track && nav.full;
  const style = usePalette(track, onDemandCover, full);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- continuously sample top viewport layers (haze, sheets, scrims, scrolls) to keep mobile status bar seamless
  useEffect(() => startStatusBarSampler(), []);
  const activeLayer = !mobile || full ? layer : null;
  const change = (patch: Partial<Navigation>, push = false) => {
    const next = { ...nav, ...patch };
    if (patch.tab !== undefined) writePreference(filterKey, next.tab);
    if (push) history.pushState(next, "");
    else history.replaceState(next, "");
    setNav(next);
    setPanel(null);
    syncNavigationSideEffects(next);
  };
  const selectSort = (value: Sort) => {
    writePreference(sortKey, value);
    setSort(value);
    positions.clear();
    setPanel(null);
  };
  const back = () => history.back();
  const openGroup = (kind: "artist" | "album", item: Track, artist?: string) => {
    change(
      {
        group: artist !== undefined ? { kind, track: item, artist } : { kind, track: item },
        selection: [],
        full: false,
        layer: null,
      },
      true,
    );
  };
  const startSearch = () => {
    if (!group && !full && input.current) {
      input.current.focus();
      return;
    }
    change({ group: null, selection: [], search: true, full: false, layer: null }, true);
  };
  const toggle = (id: TrackId) => {
    const next = selection.includes(id)
      ? selection.filter((value) => value !== id)
      : [...selection, id];
    if (!next.length) back();
    else change({ selection: next }, !selection.length);
  };
  const settings = (anchor: MenuAnchor, focusEnvironments = false) =>
    setPanel(
      focusEnvironments
        ? { kind: "settings", anchor, focusEnvironments: true }
        : { kind: "settings", anchor },
    );
  const song = (item: Track, anchor: MenuAnchor, selectable = false) =>
    setPanel({ kind: "song", track: item, anchor, selectable });
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize layers with the browser's Back and Forward history and redeem #pair=... links
  useEffect(() => {
    const initial = initialNav();
    history.replaceState(initial, "");
    syncNavigationSideEffects(initial);
    void completePairHashIfPresent().then((res) => {
      if (res.handled && res.ok && res.connection) {
        player.applyCompletedPairConnection(res.connection);
      } else if (res.handled && !res.ok && res.error) {
        player.reportStatusMessage(res.error);
      }
    });
    const pop = (e: PopStateEvent) => {
      const next = e.state?.graceV2 ? (e.state as Navigation) : initialNav();
      setPanel(null);
      setNav(next);
      syncNavigationSideEffects(next);
    };
    window.addEventListener("popstate", pop);
    return () => {
      window.removeEventListener("popstate", pop);
      player.setLyricsVisible(false);
    };
  }, []);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- give the browser's search field focus when its mobile route opens
  useEffect(() => {
    if (search && !group && !full) input.current?.focus();
  }, [search, group, full]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- route browser keyboard shortcuts around editable controls, modal focus and IME composition sessions
  useEffect(() => {
    const start = () => {
      composing.current = true;
    };
    const end = () => {
      composing.current = false;
    };
    const keys = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        composing.current ||
        e.keyCode === 229 ||
        panel ||
        document.querySelector("dialog[open]")
      )
        return;
      const target = e.target;
      const typing =
        target instanceof HTMLElement &&
        (target.isContentEditable || target.matches("input,textarea,select"));
      const interactive =
        target instanceof HTMLElement &&
        target.closest("button,a,[role=slider],[role=tab],[role=button]");
      const mod = e.ctrlKey || e.metaKey;
      if ((mod && e.key.toLowerCase() === "k") || (!typing && e.key === "/")) {
        e.preventDefault();
        startSearch();
      } else if (mod && e.key === ",") {
        e.preventDefault();
        if (settingsButton.current) settings(settingsButton.current);
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (activeLayer || full || selection.length || group || search) back();
        else if (query) change({ query: "" });
        else input.current?.blur();
      } else if (!typing && !interactive && !mod && !e.altKey) {
        if (e.code === "Space") {
          e.preventDefault();
          if (!e.repeat) player.togglePlay();
        } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          e.preventDefault();
          if (!e.repeat) {
            if (e.key === "ArrowRight") player.advanceNext();
            else player.playPrevious();
          }
        }
      }
    };
    document.addEventListener("compositionstart", start, true);
    document.addEventListener("compositionend", end, true);
    window.addEventListener("blur", end);
    window.addEventListener("keydown", keys);
    return () => {
      document.removeEventListener("compositionstart", start, true);
      document.removeEventListener("compositionend", end, true);
      window.removeEventListener("blur", end);
      window.removeEventListener("keydown", keys);
    };
  }, [nav, panel, activeLayer, full]);
  const close = () => setPanel(null);
  const status = state.audio.errorMessage || state.statusMessage;
  const emptyShell = !mobile && !track && state.tracks.length === 0;
  return (
    <main
      className={"shell" + (mobile ? " mobile" : " desktop") + (emptyShell ? " empty-shell" : "")}
      style={style}
    >
      <Library
        state={state}
        mobile={mobile}
        hidden={full}
        tab={tab}
        sort={sort}
        group={group}
        search={search}
        query={query}
        lyricMatches={activeLyricMatches}
        selection={selection}
        toggle={toggle}
        positions={positions}
        input={input}
        settingsButton={settingsButton}
        onFilter={(value) => change({ tab: value, selection: [], query: "", search: false })}
        onQuery={(value) => {
          if (value !== query) {
            positions.delete("search");
            change({ query: value, selection: [] });
          }
        }}
        back={back}
        onSearch={startSearch}
        onAlbum={(item) => openGroup("album", item)}
        onSettings={(anchor) => settings(anchor)}
        onConnectServer={(anchor) => settings(anchor, true)}
        onOfflinePolicy={(anchor) => setPanel({ kind: "offline", anchor })}
        onSort={(anchor) => setPanel({ kind: "sort", anchor })}
        onSong={(item, anchor) => song(item, anchor, true)}
        onMemory={(memory, linked, anchor) =>
          setPanel({ kind: "memoryActions", memory, track: linked, anchor })
        }
      />
      {track && (
        <Listen
          key={mobile ? "mobile" : "desktop"}
          state={state}
          track={track}
          mobile={mobile}
          full={full}
          layer={activeLayer}
          clearQueue={() => {
            player.clearQueue();
            change({ full: false, layer: null });
          }}
          expand={() => change({ full: true, layer: null }, true)}
          back={back}
          onLayer={(value) => change({ layer: value }, !activeLayer)}
          onGroup={openGroup}
          onSong={song}
        />
      )}
      {status && (
        <div className="status glass" role="status">
          {status}
          <button
            className="icon"
            aria-label="Dismiss"
            onClick={() => {
              if (state.audio.errorMessage) player.clearError();
              if (state.statusMessage) player.dismissStatusMessage();
            }}
          >
            <X />
          </button>
        </div>
      )}
      {panel && (
        <Menu
          anchor={panel.anchor}
          close={close}
          compact={panel.kind === "sort"}
          center={panel.kind === "pair" || panel.kind === "metadata"}
          align={
            panel.kind === "settings" || panel.kind === "offline" || panel.kind === "stats"
              ? "end"
              : undefined
          }
          title={
            panel.kind === "song"
              ? "Track actions"
              : panel.kind === "memoryActions"
                ? "Memory actions"
                : panel.kind === "memory"
                  ? "Save memory"
                  : panel.kind === "metadata"
                    ? "Refetch song info"
                    : panel.kind === "sort"
                      ? "Sort library"
                      : panel.kind === "offline"
                        ? "Offline downloads"
                        : panel.kind === "stats"
                          ? "Listening stats"
                          : panel.kind === "pair"
                            ? "Connect a device"
                            : "Settings"
          }
        >
          <Suspense
            fallback={
              <div className="menu-loading" role="status" aria-label="Loading">
                <LoaderCircle className="spin" />
              </div>
            }
          >
            {panel.kind === "settings" ? (
              <Settings
                state={state}
                focusEnvironments={Boolean(panel.focusEnvironments)}
                pair={() => {
                  void loadPairMobile()
                    .then((module) => module.loadMobileTokens())
                    .catch(() => undefined);
                  setPanel({ kind: "pair", anchor: panel.anchor });
                }}
                onOfflinePolicy={() => setPanel({ kind: "offline", anchor: panel.anchor })}
                onStats={() => {
                  void loadListeningStatsModule()
                    .then((module) => module.loadListeningStats())
                    .catch(() => undefined);
                  setPanel({ kind: "stats", anchor: panel.anchor });
                }}
              />
            ) : panel.kind === "offline" ? (
              <OfflinePolicyPicker state={state} close={close} />
            ) : panel.kind === "stats" ? (
              <ListeningStats
                state={state}
                close={close}
                onBack={() => setPanel({ kind: "settings", anchor: panel.anchor })}
              />
            ) : panel.kind === "pair" ? (
              <PairMobile />
            ) : panel.kind === "memory" ? (
              <MemoryComposer track={panel.track} close={close} />
            ) : panel.kind === "memoryActions" ? (
              <MemoryActions
                state={state}
                memory={panel.memory}
                track={panel.track}
                close={close}
                onGroup={openGroup}
                onSearch={(searchQuery) => {
                  close();
                  change({ search: true, query: searchQuery, selection: [], group: null });
                }}
              />
            ) : panel.kind === "metadata" ? (
              <RefetchMetadataModal track={panel.track} close={close} />
            ) : panel.kind === "song" ? (
              <SongActions
                state={state}
                track={panel.track}
                close={close}
                onGroup={openGroup}
                onMemory={(item) => setPanel({ kind: "memory", track: item, anchor: panel.anchor })}
                onRefetchMetadata={(item) =>
                  setPanel({ kind: "metadata", track: item, anchor: panel.anchor })
                }
                select={panel.selectable ? () => toggle(panel.track.id) : undefined}
              />
            ) : (
              sorts.map((value) => (
                <div key={value}>
                  {value === "Newest" && <h2>Date added</h2>}
                  {value === "Title" && <h2>A to Z</h2>}
                  <button
                    className="menu-item"
                    aria-pressed={sort === value}
                    onClick={() => selectSort(value)}
                  >
                    {value}
                    {value === "Newest" || value === "Oldest" ? " first" : ""}
                    {sort === value && <Check />}
                  </button>
                </div>
              ))
            )}
          </Suspense>
        </Menu>
      )}
    </main>
  );
}
