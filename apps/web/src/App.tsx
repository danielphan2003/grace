import type { Track, TrackId } from "@grace/contracts";
import {
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  AudioLines,
  CheckCircle2,
  Ellipsis,
  GripVertical,
  Search,
  SkipForward,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player } from "./audio/GracePlayerStore.ts";
import { CoverArt } from "./components/CoverArt.tsx";
import { KaraokeLyrics } from "./components/KaraokeLyrics.tsx";
import { Listen, Pin, PlayButton, type Page } from "./components/Listen.tsx";
import { Settings } from "./components/Settings.tsx";
import { formatBytes, formatDuration } from "./lib/format.ts";
import { getMobileViewportSnapshot, subscribeMobileViewport } from "./lib/viewport.ts";

const tabs = ["Songs", "Albums", "Artists", "Favorites", "Recent"] as const;
type Tab = (typeof tabs)[number];
const fold = (text: string) =>
  text.normalize("NFD").toLowerCase().replaceAll(/\p{M}/gu, "").replaceAll("đ", "d");
const album = (t: Track) => t.artist + "\0" + t.album;
const filterSearch = (
  tracks: ReadonlyArray<Track>,
  query: string,
  searchIndex: ReadonlyMap<TrackId, string>,
) => {
  const trimmed = fold(query).trim();
  if (!trimmed) return tracks;
  const terms = trimmed.split(/\s+/u);
  return tracks.filter((track) => {
    const indexed = searchIndex.get(track.id);
    const text =
      indexed !== undefined && indexed.length > 0
        ? indexed
        : fold([track.title, track.album, track.artist].join(" "));
    return terms.every((term) => text.includes(term));
  });
};

interface NavSnapshot {
  readonly route: Page | null;
  readonly full: boolean;
  readonly tab: Tab;
  readonly group: Track | null;
  readonly selection: ReadonlyArray<TrackId> | null;
}

interface HistoryNavState extends NavSnapshot {
  readonly grace: true;
  readonly depth: number;
}

const ROOT_NAV: HistoryNavState = {
  grace: true,
  depth: 0,
  route: null,
  full: false,
  tab: "Songs",
  group: null,
  selection: null,
};

const isGraceNavState = (value: unknown): value is HistoryNavState =>
  typeof value === "object" &&
  value !== null &&
  "grace" in value &&
  (value as { grace?: unknown }).grace === true;

const sameNav = (a: NavSnapshot, b: NavSnapshot): boolean =>
  a.route === b.route &&
  a.full === b.full &&
  a.tab === b.tab &&
  (a.group?.id ?? null) === (b.group?.id ?? null) &&
  (a.selection?.length ?? 0) === (b.selection?.length ?? 0) &&
  (a.selection ?? []).every((id, i) => id === b.selection?.[i]);

const findIndexAtOffset = (offsetsArr: Float64Array, count: number, offsetPx: number): number => {
  if (count <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsetsArr[mid + 1]! <= offsetPx) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
};

const findEndAtOffset = (offsetsArr: Float64Array, count: number, bottomPx: number): number => {
  if (count <= 0) return 0;
  if (bottomPx >= offsetsArr[count]!) return count;
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsetsArr[mid]! < bottomPx) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
};

export function App() {
  const state = useSyncExternalStore(player.subscribe, player.getSnapshot);
  const mobile = useSyncExternalStore(subscribeMobileViewport, getMobileViewportSnapshot);
  const [route, setRoute] = useState<Page | null>(null);
  const page = route ?? (mobile ? null : "Collection");
  const [full, setFullState] = useState(false);
  const [tab, setTab] = useState<Tab>("Songs");
  const [group, setGroup] = useState<Track | null>(null);
  const [query, setQuery] = useState("");
  const [action, setAction] = useState<Track | null>(null);
  const [selection, select] = useState<ReadonlySet<TrackId> | null>(null);
  const [drop, setDrop] = useState<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [scrollMetrics, setScrollMetrics] = useState({
    paneWidth: 0,
    viewportHeight: 640,
    listOffsetTop: 0,
    fontScale: 1,
  });
  const [measureVersion, setMeasureVersion] = useState(0);
  const [queueAnnouncement, setQueueAnnouncement] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rowsHostRef = useRef<HTMLDivElement | null>(null);
  const restoredScrollKey = useRef<string | null>(null);
  const measuredHeightsRef = useRef(new Map<string, number>());
  const prevLayoutSignatureRef = useRef("");
  const prevMaxScrollTopRef = useRef(0);
  const prevWindowMeasureSigRef = useRef("");
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const observedNodesByKeyRef = useRef(new Map<string, HTMLElement>());
  const nodeToKeyRef = useRef(new WeakMap<Element, string>());
  const rowRefCallbacksRef = useRef(new Map<string, (node: HTMLElement | null) => void>());
  const virtContextRef = useRef({
    windowed: false,
    rowsLength: 0,
    endIndex: 0,
    scrollTop: 0,
    scrollKey: "",
    estimatedRowHeight: 68,
  });
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const offsets = useRef(new Map<string, number>());
  const navDepth = useRef(0);
  const scrollKey = JSON.stringify([page, tab, group?.id ?? null]);
  const restoreScroll = (node: HTMLDivElement | null) => {
    scrollRef.current = node;
    if (!node) return;
    if (restoredScrollKey.current !== scrollKey) {
      restoredScrollKey.current = scrollKey;
      node.scrollTop = offsets.current.get(scrollKey) ?? 0;
    }
  };
  const openAction = (t: Track, trigger?: HTMLElement | null) => {
    triggerRef.current =
      trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setAction(t);
  };
  const closeAction = (restoreFocus = true) => {
    setAction(null);
    const target = triggerRef.current;
    triggerRef.current = null;
    if (restoreFocus && target && target.isConnected) {
      requestAnimationFrame(() => target.focus());
    }
  };
  const commitNav = (next: NavSnapshot, mode: "push" | "replace") => {
    const cur = isGraceNavState(window.history.state) ? window.history.state : ROOT_NAV;
    if (mode === "push" && sameNav(cur, next)) return;
    if (mode === "push") {
      navDepth.current += 1;
      window.history.pushState({ grace: true, depth: navDepth.current, ...next }, "");
    } else {
      window.history.replaceState({ grace: true, depth: navDepth.current, ...next }, "");
    }
  };
  const open = (next: Page | null) => {
    setRoute(next);
    select(null);
    setAction(null);
    setFullState(false);
    setDrop(null);
    setScrollTop(0);
    commitNav({ route: next, full: false, tab, group, selection: null }, "push");
  };
  const browse = (filter: Tab, track: Track | null = null) => {
    const sameCollectionRoot = page === "Collection" && group === null && track === null;
    setRoute("Collection");
    select(null);
    setAction(null);
    setFullState(false);
    setDrop(null);
    setScrollTop(0);
    setTab(filter);
    setGroup(track);
    commitNav(
      { route: "Collection", full: false, tab: filter, group: track, selection: null },
      sameCollectionRoot ? "replace" : "push",
    );
  };
  const setFull = (nextFull: boolean) => {
    if (nextFull) {
      if (!mobile) return;
      setFullState(true);
      commitNav(
        { route, full: true, tab, group, selection: selection ? [...selection] : null },
        "push",
      );
    } else if (
      navDepth.current > 0 &&
      isGraceNavState(window.history.state) &&
      window.history.state.full
    ) {
      window.history.back();
    } else {
      setFullState(false);
    }
  };
  const clearSelection = () => {
    if (
      navDepth.current > 0 &&
      isGraceNavState(window.history.state) &&
      window.history.state.selection?.length
    ) {
      window.history.back();
    } else {
      select(null);
    }
  };
  const back = () => {
    if (selection) clearSelection();
    else if (page === "Collection" && group) {
      if (
        navDepth.current > 0 &&
        isGraceNavState(window.history.state) &&
        window.history.state.group
      ) {
        window.history.back();
      } else {
        setGroup(null);
      }
    } else if (full) setFull(false);
    else if (
      navDepth.current > 0 &&
      isGraceNavState(window.history.state) &&
      window.history.state.route !== null
    ) {
      window.history.back();
    } else open(null);
  };
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize in-app navigation layers with the browser History API popstate events
  useEffect(() => {
    if (isGraceNavState(window.history.state)) {
      const s = window.history.state;
      navDepth.current = s.depth;
      setRoute(s.route);
      setFullState(s.full);
      setTab(s.tab);
      setGroup(s.group);
      select(s.selection?.length ? new Set(s.selection) : null);
    } else {
      window.history.replaceState(ROOT_NAV, "");
    }
    const onPopState = (event: PopStateEvent) => {
      const s = isGraceNavState(event.state) ? event.state : ROOT_NAV;
      navDepth.current = s.depth;
      setRoute(s.route);
      setFullState(s.full);
      setTab(s.tab);
      setGroup(s.group);
      select(s.selection?.length ? new Set(s.selection) : null);
      setAction(null);
      setDrop(null);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize the native HTML <dialog> modal state with the active track action sheet
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (action) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [action]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- focus the Search input after mounting when navigating to the Search view
  useEffect(() => {
    if (page === "Search") {
      search.current?.focus();
    }
  }, [page]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- notify GracePlayerStore whether the Lyrics page is visible so remote lyrics only fetch on demand
  useEffect(() => {
    player.setLyricsVisible(page === "Lyrics");
    return () => {
      player.setLyricsVisible(false);
    };
  }, [player, page]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize browser shortcuts with the visible pane and native dialog focus
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      const target = e.target;
      const typing =
        target instanceof HTMLElement &&
        (target.matches("input,textarea,select") || target.isContentEditable);
      const interactive =
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest(
            "button,a,input,textarea,select,[role='button'],[role='slider'],[role='tab']",
          ) !== null);
      const mod = e.ctrlKey || e.metaKey;
      if (action) return;
      if ((mod && e.key.toLowerCase() === "k") || (!typing && e.key === "/")) {
        e.preventDefault();
        open("Search");
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (selection) clearSelection();
        else if (full) setFull(false);
        else back();
      } else if (mod && e.key === ",") {
        e.preventDefault();
        open("Playback settings");
      } else if (e.code === "Space" && !interactive && !mod && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) player.togglePlay();
      }
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [page, group, selection, action, full, mobile, tab, route]);
  const tracks = state.tracks;
  // oxlint-disable-next-line grace/no-manual-memo -- apps/web/vite.config.ts has no React Compiler plugin; avoid recomputing filtered lists on clock ticks
  const list = useMemo(
    () =>
      page === "Queue"
        ? state.queue
        : page === "Offline"
          ? tracks.filter((t) => state.pinned.has(t.id))
          : page === "Search"
            ? filterSearch(tracks, query, state.searchIndex)
            : tab === "Favorites"
              ? tracks.filter((t) => state.favoriteIds.has(t.id))
              : tab === "Recent"
                ? (() => {
                    const byId = new Map(tracks.map((t) => [t.id, t]));
                    return state.recentTrackIds
                      .map((id) => byId.get(id))
                      .filter((t) => t !== undefined);
                  })()
                : group
                  ? tracks.filter((t) =>
                      tab === "Albums" ? album(t) === album(group) : t.artist === group.artist,
                    )
                  : tracks,
    [
      page,
      state.queue,
      state.pinned,
      state.searchIndex,
      state.favoriteIds,
      state.recentTrackIds,
      tracks,
      query,
      tab,
      group,
    ],
  );
  const grouped = page === "Collection" && !group && (tab === "Albums" || tab === "Artists");
  // oxlint-disable-next-line grace/no-manual-memo -- apps/web/vite.config.ts has no React Compiler plugin; avoid regrouping album/artist rows on clock ticks
  const rows = useMemo(
    () =>
      grouped
        ? [...new Map(list.map((t) => [tab === "Albums" ? album(t) : t.artist, t])).values()]
        : list,
    [grouped, list, tab],
  );
  const OVERSCAN = 8;
  const isQueue = page === "Queue";
  const isWrappedQueue = isQueue && scrollMetrics.paneWidth > 0 && scrollMetrics.paneWidth <= 440;
  const isNarrow = scrollMetrics.paneWidth > 0 && scrollMetrics.paneWidth <= 560;
  const baseRow = isWrappedQueue ? 116 : isNarrow ? 86 : 68;
  const estimatedRowHeight = Math.max(44, Math.round(baseRow * scrollMetrics.fontScale));
  const windowed = rows.length > 80;
  const layoutSignature = `${scrollKey}|${scrollMetrics.paneWidth}|${scrollMetrics.fontScale}|${grouped ? "g" : "f"}`;
  if (prevLayoutSignatureRef.current !== layoutSignature) {
    prevLayoutSignatureRef.current = layoutSignature;
    measuredHeightsRef.current.clear();
    prevMaxScrollTopRef.current = 0;
  }
  // oxlint-disable-next-line grace/no-manual-memo -- apps/web/vite.config.ts has no React Compiler plugin; avoid rebuilding row keys on scrollTop updates
  const rowKeys = useMemo(() => {
    if (!windowed && !isQueue) return [] as string[];
    const keys: string[] = [];
    const occ = new Map<TrackId, number>();
    for (let idx = 0; idx < rows.length; idx++) {
      const item = rows[idx]!;
      if (isQueue) {
        const count = occ.get(item.id) ?? 0;
        occ.set(item.id, count + 1);
        keys.push(`${item.id}:${count}`);
      } else if (grouped) {
        keys.push(tab === "Albums" ? album(item) : item.artist);
      } else {
        keys.push(item.id);
      }
    }
    return keys;
  }, [rows, windowed, isQueue, grouped, tab]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- measure pane width, scroll viewport height, list offset, and root font scale for variable-height virtualization
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const paneEl = scrollEl.closest<HTMLElement>(".pane");
    const update = () => {
      const nextPaneWidth = paneEl?.clientWidth ?? 0;
      const nextViewportHeight = scrollEl.clientHeight || 640;
      const nextListOffsetTop = rowsHostRef.current?.offsetTop ?? 0;
      const rootFontSize =
        Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const nextFontScale = rootFontSize / 16;
      setScrollMetrics((prev) =>
        prev.paneWidth === nextPaneWidth &&
        prev.viewportHeight === nextViewportHeight &&
        prev.listOffsetTop === nextListOffsetTop &&
        prev.fontScale === nextFontScale
          ? prev
          : {
              paneWidth: nextPaneWidth,
              viewportHeight: nextViewportHeight,
              listOffsetTop: nextListOffsetTop,
              fontScale: nextFontScale,
            },
      );
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (ro) {
      ro.observe(scrollEl);
      if (paneEl) ro.observe(paneEl);
      ro.observe(document.documentElement);
    }
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(update) : null;
    mo?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class"],
    });
    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [page, tab, group, rows.length]);
  // oxlint-disable-next-line grace/no-manual-memo -- apps/web/vite.config.ts has no React Compiler plugin; avoid rebuilding Float64Array prefix offsets on scrollTop updates
  const { prefixOffsets, totalListHeight } = useMemo(() => {
    if (!windowed || rows.length === 0) {
      return { prefixOffsets: null as Float64Array | null, totalListHeight: 0 };
    }
    const offsetsArr = new Float64Array(rows.length + 1);
    for (let idx = 0; idx < rows.length; idx++) {
      const key = rowKeys[idx]!;
      const h = measuredHeightsRef.current.get(key) ?? estimatedRowHeight;
      offsetsArr[idx + 1] = offsetsArr[idx]! + h;
    }
    return {
      prefixOffsets: offsetsArr,
      totalListHeight: offsetsArr[rows.length]!,
    };
  }, [windowed, rows.length, rowKeys, estimatedRowHeight, measureVersion, layoutSignature]);
  let startIndex = 0;
  let endIndex = rows.length;
  let topPadPx = 0;
  let bottomPadPx = 0;
  if (prefixOffsets !== null && rows.length > 0) {
    const viewportHeight = scrollMetrics.viewportHeight || 720;
    const maxScrollTop = Math.max(
      0,
      scrollMetrics.listOffsetTop + totalListHeight + 32 - viewportHeight,
    );
    const rawScrollTop = scrollTop || (offsets.current.get(scrollKey) ?? 0);
    const effectiveScrollTop = Math.max(0, Math.min(rawScrollTop, maxScrollTop));
    const relativeScrollTop = Math.max(0, effectiveScrollTop - scrollMetrics.listOffsetTop);
    const firstVisible = findIndexAtOffset(prefixOffsets, rows.length, relativeScrollTop);
    const lastVisible = findEndAtOffset(
      prefixOffsets,
      rows.length,
      relativeScrollTop + viewportHeight,
    );
    startIndex = Math.max(0, Math.min(rows.length, firstVisible - OVERSCAN));
    endIndex = Math.max(startIndex, Math.min(rows.length, lastVisible + OVERSCAN));
    topPadPx = prefixOffsets[startIndex]!;
    bottomPadPx = Math.max(0, totalListHeight - prefixOffsets[endIndex]!);
  }
  const visibleRows = windowed ? rows.slice(startIndex, endIndex) : rows;
  virtContextRef.current = {
    windowed,
    rowsLength: rows.length,
    endIndex,
    scrollTop,
    scrollKey,
    estimatedRowHeight,
  };
  const applyRowMeasurements = (
    targets: Iterable<readonly [string, HTMLElement]>,
    fromObserver: boolean,
  ) => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const ctx = virtContextRef.current;
    if (!ctx.windowed) return;
    const prevMax = prevMaxScrollTopRef.current;
    const beforeTop = scrollEl.scrollTop;
    const nextMax = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    const wasAtBottom =
      prevMax > 0 &&
      (Math.max(beforeTop, ctx.scrollTop) >= prevMax - 4 ||
        (ctx.endIndex === ctx.rowsLength && beforeTop > 0 && beforeTop >= nextMax - 4));
    let changed = false;
    let aboveDelta = 0;
    const scrollRect = beforeTop > 0 ? scrollEl.getBoundingClientRect() : null;
    for (const [key, rowEl] of targets) {
      if (!rowEl.isConnected) continue;
      const nextHeight = rowEl.offsetHeight;
      if (nextHeight <= 0) continue;
      const prevHeight = measuredHeightsRef.current.get(key) ?? ctx.estimatedRowHeight;
      if (Math.abs(nextHeight - prevHeight) >= 1) {
        measuredHeightsRef.current.set(key, nextHeight);
        changed = true;
        if (scrollRect !== null && beforeTop > 0) {
          const rowRect = rowEl.getBoundingClientRect();
          if (rowRect.bottom <= scrollRect.top + 1) {
            aboveDelta += nextHeight - prevHeight;
          }
        }
      }
    }
    if (changed) {
      if (wasAtBottom && nextMax > 0) {
        scrollEl.scrollTop = nextMax;
        offsets.current.set(ctx.scrollKey, nextMax);
        setScrollTop(nextMax);
      } else if (aboveDelta !== 0 && beforeTop > 0) {
        const anchored = Math.max(0, Math.min(nextMax, beforeTop + aboveDelta));
        scrollEl.scrollTop = anchored;
        offsets.current.set(ctx.scrollKey, anchored);
        setScrollTop(anchored);
      }
      prevMaxScrollTopRef.current = nextMax;
      setMeasureVersion((v) => v + 1);
    } else if (!fromObserver) {
      prevMaxScrollTopRef.current = nextMax;
    }
  };
  const applyRowMeasurementsRef = useRef(applyRowMeasurements);
  applyRowMeasurementsRef.current = applyRowMeasurements;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- maintain a single persistent ResizeObserver across scroll updates for mounted virtualized rows
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const targets: Array<readonly [string, HTMLElement]> = [];
      for (const entry of entries) {
        const key = nodeToKeyRef.current.get(entry.target);
        if (key !== undefined && entry.target instanceof HTMLElement) {
          targets.push([key, entry.target]);
        }
      }
      if (targets.length > 0) {
        applyRowMeasurementsRef.current(targets, true);
      }
    });
    rowObserverRef.current = ro;
    for (const node of observedNodesByKeyRef.current.values()) {
      ro.observe(node);
    }
    return () => {
      ro.disconnect();
      rowObserverRef.current = null;
    };
  }, []);
  const measureRowRef = (key: string) => {
    let cb = rowRefCallbacksRef.current.get(key);
    if (!cb) {
      cb = (node: HTMLElement | null) => {
        const prevNode = observedNodesByKeyRef.current.get(key);
        if (prevNode && prevNode !== node) {
          rowObserverRef.current?.unobserve(prevNode);
          observedNodesByKeyRef.current.delete(key);
        }
        if (node) {
          observedNodesByKeyRef.current.set(key, node);
          nodeToKeyRef.current.set(node, key);
          rowObserverRef.current?.observe(node);
        } else {
          rowRefCallbacksRef.current.delete(key);
        }
      };
      rowRefCallbacksRef.current.set(key, cb);
    }
    return cb;
  };
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- measure newly mounted virtualized rows and clamp or anchor scroll position to the DOM
  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    const host = rowsHostRef.current;
    if (!scrollEl || !host) return;
    const currentScrollTop = scrollEl.scrollTop;
    if (currentScrollTop < scrollTop - 1) {
      offsets.current.set(scrollKey, currentScrollTop);
      setScrollTop(currentScrollTop);
    }
    if (!windowed) {
      prevMaxScrollTopRef.current = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      prevWindowMeasureSigRef.current = "";
      return;
    }
    const windowMeasureSig = `${startIndex}|${endIndex}|${layoutSignature}|${rows.length}|${scrollKey}`;
    if (prevWindowMeasureSigRef.current !== windowMeasureSig) {
      prevWindowMeasureSigRef.current = windowMeasureSig;
      applyRowMeasurementsRef.current(observedNodesByKeyRef.current.entries(), false);
    } else {
      prevMaxScrollTopRef.current = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    }
  }, [windowed, startIndex, endIndex, layoutSignature, rows.length, scrollKey, scrollTop]);
  const moveQueueTrack = (from: number, to: number, trackTitle: string) => {
    player.moveQueueItem(from, to);
    setQueueAnnouncement(`Moved ${trackTitle} to position ${to + 1} of ${rows.length}`);
  };
  const selected = selection ? list.filter((t) => selection.has(t.id)) : [];
  const toggle = (t: Track) => {
    const next = new Set(selection);
    if (next.has(t.id)) next.delete(t.id);
    else next.add(t.id);
    if (next.size) {
      const hadSelection = Boolean(selection?.size);
      select(next);
      commitNav(
        { route, full, tab, group, selection: [...next] },
        hadSelection ? "replace" : "push",
      );
    } else {
      clearSelection();
    }
  };
  const play = (track: Track, i: number) => {
    if (grouped) {
      browse(tab, track);
      return;
    }
    if (selection) {
      toggle(track);
      return;
    }
    if (page === "Queue") void player.playQueueAt(i);
    else if (page === "Collection" && tab === "Recent") player.resumeRecent(list, i);
    else void player.playFromList(list, i, page === "Collection" ? tab : (page ?? "Collection"));
    if (mobile) open(null);
  };
  const sync = state.wsStatus === "live" ? "Live sync" : state.wsStatus;
  const status = state.audio.errorMessage || state.statusMessage;
  const current = state.currentTrack;
  const title =
    page === "Collection" && group ? (tab === "Albums" ? group.album : group.artist) : page;
  return (
    <div className="shell">
      {(!mobile || (!page && !full)) && (
        <header>
          <button className="mark" onClick={() => open(null)}>
            Grace
          </button>
          <button
            className="header-link"
            aria-current={page === "Collection" ? "page" : undefined}
            onClick={() => open("Collection")}
          >
            Collection
          </button>
          <button title="Search (/)" aria-label="Search" onClick={() => open("Search")}>
            <Search />
          </button>
          <button title="Offline" aria-label={`Offline (${sync})`} onClick={() => open("Offline")}>
            <CheckCircle2 />
          </button>
        </header>
      )}
      <main>
        {page && (
          <section className="pane" aria-label={page}>
            <div className="heading">
              {(mobile || page !== "Collection" || group) && (
                <button aria-label={"Close " + page} onClick={back}>
                  <ArrowLeft />
                </button>
              )}
              <h1>{title}</h1>
              {page === "Queue" && list.length > 0 && (
                <button className="clear-action" onClick={() => player.clearQueue()}>
                  Clear queue
                </button>
              )}
              {page === "Collection" && (
                <small>
                  {rows.length.toLocaleString()}{" "}
                  {grouped ? tab.toLowerCase() : rows.length === 1 ? "song" : "songs"}
                </small>
              )}
            </div>
            {page === "Playback settings" ? (
              <Settings state={state} />
            ) : page === "Lyrics" ? (
              <KaraokeLyrics key={current?.id} state={state} />
            ) : (
              <>
                {page === "Collection" && !group && (
                  <div className="tabs" role="tablist" aria-label="Collection views">
                    {tabs.map((label, idx) => {
                      const selected = tab === label;
                      return (
                        <button
                          key={label}
                          id={`tab-${label}`}
                          role="tab"
                          aria-selected={selected}
                          aria-controls="collection-tabpanel"
                          tabIndex={selected ? 0 : -1}
                          onClick={() => browse(label)}
                          onKeyDown={(e) => {
                            if (
                              e.key !== "ArrowLeft" &&
                              e.key !== "ArrowRight" &&
                              e.key !== "Home" &&
                              e.key !== "End"
                            ) {
                              return;
                            }
                            e.preventDefault();
                            const nextIdx =
                              e.key === "Home"
                                ? 0
                                : e.key === "End"
                                  ? tabs.length - 1
                                  : (idx + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) %
                                    tabs.length;
                            const nextLabel = tabs[nextIdx]!;
                            browse(nextLabel);
                            const tabButtons =
                              e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                                '[role="tab"]',
                              );
                            tabButtons?.item(nextIdx)?.focus();
                          }}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                )}
                {page === "Search" && (
                  <div className="search">
                    <Search />
                    <input
                      ref={search}
                      type="search"
                      aria-label="Search collection"
                      placeholder="Songs, albums, artists"
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setScrollTop(0);
                        offsets.current.set(scrollKey, 0);
                        if (scrollRef.current) scrollRef.current.scrollTop = 0;
                      }}
                    />
                  </div>
                )}
                {selection && (
                  <div className="choices">
                    <button onClick={clearSelection}>Cancel</button>
                    <button
                      onClick={() => {
                        player.addTracksToQueue(selected, true);
                        clearSelection();
                      }}
                    >
                      Play {selected.length}
                    </button>
                    <button
                      onClick={() => {
                        player.addTracksToQueue(selected);
                        clearSelection();
                      }}
                    >
                      Add to queue
                    </button>
                  </div>
                )}
                <div
                  className="scroll"
                  key={scrollKey}
                  ref={restoreScroll}
                  role={page === "Collection" && !group ? "tabpanel" : undefined}
                  id={page === "Collection" && !group ? "collection-tabpanel" : undefined}
                  aria-labelledby={page === "Collection" && !group ? `tab-${tab}` : undefined}
                  onScroll={({ currentTarget: node }) => {
                    offsets.current.set(scrollKey, node.scrollTop);
                    if (windowed) {
                      setScrollTop(node.scrollTop);
                    }
                  }}
                >
                  {page === "Queue" && (
                    <div className="sr-only" aria-live="polite">
                      {queueAnnouncement}
                    </div>
                  )}
                  {page === "Offline" && (
                    <div className="storage">
                      <h2>Streaming cache</h2>
                      <p>
                        {state.cachedTrackCount} cached ({formatBytes(state.cachedBytes)}) · 64 MiB
                        limit
                      </p>
                      <button
                        className="iris"
                        disabled={!state.cachedTrackCount}
                        onClick={() => void player.clearOfflineCache()}
                      >
                        Clear streaming cache
                      </button>
                      <h2>Pinned songs · {list.length}</h2>
                      <p>Pins stay on this device when the streaming cache clears.</p>
                    </div>
                  )}
                  {!rows.length && (
                    <div className="empty">
                      {!tracks.length && page === "Collection" ? (
                        <>
                          <h2>Your library is quiet</h2>
                          <button
                            className="iris"
                            disabled={state.isScanning}
                            onClick={() => void player.triggerScan()}
                          >
                            Scan music folder
                          </button>
                        </>
                      ) : page === "Queue" ? (
                        "Your queue is empty."
                      ) : page === "Offline" ? (
                        "Use the download button beside a song to pin it."
                      ) : page === "Search" ? (
                        "No matches."
                      ) : tab === "Favorites" ? (
                        "Favorite a song to see it here."
                      ) : (
                        "No songs yet."
                      )}
                    </div>
                  )}
                  <div ref={rowsHostRef} className={windowed ? "rows-windowed" : undefined}>
                    {topPadPx > 0 && <div style={{ height: topPadPx }} aria-hidden="true" />}
                    {visibleRows.map((t, offset) => {
                      const i = startIndex + offset;
                      const queue = page === "Queue";
                      const rowKey =
                        rowKeys[i] ?? (grouped ? (tab === "Albums" ? album(t) : t.artist) : t.id);
                      const active =
                        !grouped && (queue ? state.queueIndex === i : current?.id === t.id);
                      return (
                        <div
                          key={rowKey}
                          ref={windowed ? measureRowRef(rowKey) : undefined}
                          data-index={i}
                          className={
                            "row" +
                            (queue ? " queue-row" : "") +
                            (queue && active ? " active" : "") +
                            (drop === i ? " target" : "")
                          }
                        >
                          {queue && (
                            <button
                              className="handle"
                              aria-label={`Drag ${t.title} by ${t.artist}`}
                              aria-keyshortcuts="ArrowUp ArrowDown"
                              aria-description="Use arrow keys to move in queue"
                              onKeyDown={(e) => {
                                if (e.key === "ArrowUp" && i > 0) {
                                  e.preventDefault();
                                  moveQueueTrack(i, i - 1, t.title);
                                } else if (e.key === "ArrowDown" && i < rows.length - 1) {
                                  e.preventDefault();
                                  moveQueueTrack(i, i + 1, t.title);
                                }
                              }}
                              onPointerDown={(e) => {
                                e.currentTarget.setPointerCapture(e.pointerId);
                                setDrop(i);
                              }}
                              onPointerMove={(e) => {
                                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                                const node = document
                                  .elementFromPoint(e.clientX, e.clientY)
                                  ?.closest<HTMLElement>("[data-index]");
                                if (node) {
                                  setDrop(Number(node.dataset.index));
                                  node.scrollIntoView({ block: "nearest" });
                                }
                              }}
                              onPointerUp={() => {
                                if (drop !== null && drop !== i) moveQueueTrack(i, drop, t.title);
                                setDrop(null);
                              }}
                              onPointerCancel={() => setDrop(null)}
                            >
                              <GripVertical />
                            </button>
                          )}
                          <button
                            className="entry"
                            aria-current={active ? "true" : undefined}
                            aria-pressed={selection?.has(t.id)}
                            onClick={() => play(t, i)}
                          >
                            <CoverArt track={t} />
                            <span className="details">
                              <strong>
                                {grouped ? (tab === "Albums" ? t.album : t.artist) : t.title}
                              </strong>
                              {(!grouped || tab === "Albums") && <small>{t.artist}</small>}
                            </span>
                            {queue && active && (
                              <AudioLines className="queue-active-icon" aria-hidden="true" />
                            )}
                            {!grouped && !queue && (
                              <>
                                <small className="album">{t.album}</small>
                                <time>
                                  {t.durationMs > 0 ? formatDuration(t.durationMs) : "--:--"}
                                </time>
                              </>
                            )}
                          </button>
                          {queue ? (
                            <div className="row-actions">
                              <button
                                className="queue-move queue-move-up"
                                disabled={!i}
                                aria-label={`Move ${t.title} by ${t.artist} up`}
                                onClick={(e) => {
                                  const rowEl = e.currentTarget.closest<HTMLElement>(".queue-row");
                                  moveQueueTrack(i, i - 1, t.title);
                                  if (i - 1 === 0 && rowEl) {
                                    requestAnimationFrame(() => {
                                      const downBtn =
                                        rowEl.querySelector<HTMLButtonElement>(
                                          "button.queue-move-down",
                                        );
                                      if (downBtn && !downBtn.disabled) downBtn.focus();
                                      else
                                        rowEl
                                          .querySelector<HTMLButtonElement>("button.handle")
                                          ?.focus();
                                    });
                                  }
                                }}
                              >
                                <ArrowUp />
                              </button>
                              <button
                                className="queue-move queue-move-down"
                                disabled={i === rows.length - 1}
                                aria-label={`Move ${t.title} by ${t.artist} down`}
                                onClick={(e) => {
                                  const rowEl = e.currentTarget.closest<HTMLElement>(".queue-row");
                                  moveQueueTrack(i, i + 1, t.title);
                                  if (i + 1 === rows.length - 1 && rowEl) {
                                    requestAnimationFrame(() => {
                                      const upBtn =
                                        rowEl.querySelector<HTMLButtonElement>(
                                          "button.queue-move-up",
                                        );
                                      if (upBtn && !upBtn.disabled) upBtn.focus();
                                      else
                                        rowEl
                                          .querySelector<HTMLButtonElement>("button.handle")
                                          ?.focus();
                                    });
                                  }
                                }}
                              >
                                <ArrowDown />
                              </button>
                              <button
                                aria-label={`Remove ${t.title} by ${t.artist} from queue`}
                                onClick={() => player.removeFromQueue(i)}
                              >
                                <X />
                              </button>
                            </div>
                          ) : (
                            !grouped && (
                              <>
                                <Pin track={t} state={state} className="pin-btn" />
                                <span
                                  className={
                                    "pin-slot " + (state.pinned.has(t.id) ? "mint" : "pin-unpinned")
                                  }
                                  role={state.pinned.has(t.id) ? "img" : undefined}
                                  aria-label={
                                    state.pinned.has(t.id)
                                      ? `${t.title} by ${t.artist}, pinned offline`
                                      : undefined
                                  }
                                  aria-hidden={!state.pinned.has(t.id) || undefined}
                                >
                                  {state.pinned.has(t.id) ? (
                                    <CheckCircle2 aria-hidden="true" />
                                  ) : null}
                                </span>
                                <button
                                  aria-label={`More actions for ${t.title} by ${t.artist}`}
                                  onClick={(e) => openAction(t, e.currentTarget)}
                                >
                                  <Ellipsis />
                                </button>
                              </>
                            )
                          )}
                        </div>
                      );
                    })}
                    {bottomPadPx > 0 && <div style={{ height: bottomPadPx }} aria-hidden="true" />}
                  </div>
                </div>
              </>
            )}
            {mobile && current && (
              <div className="mini">
                <button className="entry" onClick={() => open(null)}>
                  <CoverArt track={current} />
                  <span className="details">
                    <strong>{current.title}</strong>
                    <small>{current.artist}</small>
                  </span>
                </button>
                <PlayButton state={state} />
                <button
                  aria-label="Next"
                  disabled={
                    state.queueIndex >= state.queue.length - 1 && state.repeatMode !== "all"
                  }
                  onClick={() => player.advanceNext()}
                >
                  <SkipForward fill="currentColor" />
                </button>
              </div>
            )}
          </section>
        )}
        {(!mobile || !page) && (
          <Listen
            state={state}
            open={open}
            page={page}
            full={full}
            mobile={mobile}
            onFull={setFull}
            onAlbum={(t) => browse("Albums", t)}
            onArtist={(t) => browse("Artists", t)}
            onActions={(t) => openAction(t)}
          />
        )}
      </main>
      {status && (
        <div className="status" role="status">
          {status}
          <button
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
      <dialog
        ref={dialogRef}
        className="actions"
        aria-labelledby={action ? "track-actions-title" : undefined}
        onCancel={(e) => {
          e.preventDefault();
          closeAction();
        }}
        onClick={(e) => {
          const dialog = e.currentTarget;
          const rect = dialog.getBoundingClientRect();
          if (
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom
          ) {
            closeAction();
          }
        }}
      >
        {action && (
          <>
            <div className="spread">
              <h2 id="track-actions-title">{action.title}</h2>
              <button aria-label="Close actions" onClick={() => closeAction()}>
                <X />
              </button>
            </div>
            <button
              onClick={() => {
                player.playNext(action);
                closeAction();
              }}
            >
              Play next
            </button>
            <button
              onClick={() => {
                player.addToQueue(action);
                closeAction();
              }}
            >
              Add to queue
            </button>
            <button
              onClick={() => {
                void player.togglePin(action);
                closeAction();
              }}
            >
              {state.pinned.has(action.id) ? "Remove offline pin" : "Pin offline"}
            </button>
            <button
              onClick={() => {
                void player.toggleFavorite(action.id);
                closeAction();
              }}
            >
              {state.favoriteIds.has(action.id) ? "Remove from favorites" : "Add to favorites"}
            </button>
            <button
              onClick={() => {
                closeAction(false);
                browse("Albums", action);
              }}
            >
              Go to album
            </button>
            <button
              onClick={() => {
                closeAction(false);
                browse("Artists", action);
              }}
            >
              Go to artist
            </button>
            <button
              onClick={() => {
                toggle(action);
                closeAction();
              }}
            >
              Select multiple
            </button>
          </>
        )}
      </dialog>
    </div>
  );
}
