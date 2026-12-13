import { Dialog } from "@base-ui/react/dialog";
import type { Track, TrackId } from "@grace/contracts";
import {
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Ellipsis,
  GripVertical,
  Search,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player } from "./audio/GracePlayerStore.ts";
import { CoverArt } from "./components/CoverArt.tsx";
import { KaraokeLyrics } from "./components/KaraokeLyrics.tsx";
import { Listen, Pin, PlayButton, type Page } from "./components/Listen.tsx";
import { Settings } from "./components/Settings.tsx";
import { Button } from "./components/ui/Button.tsx";
import { formatBytes, formatDuration } from "./lib/format.ts";
import { getMobileViewportSnapshot, subscribeMobileViewport } from "./lib/viewport.ts";

const tabs = ["Songs", "Albums", "Artists", "Favorites", "Recent"] as const;
type Tab = (typeof tabs)[number];
const fold = (text: string) =>
  text.normalize("NFD").toLowerCase().replaceAll(/\p{M}/gu, "").replaceAll("đ", "d");
const album = (t: Track) => t.artist + "\0" + t.album;

export function App() {
  const state = useSyncExternalStore(player.subscribe, player.getSnapshot);
  const mobile = useSyncExternalStore(subscribeMobileViewport, getMobileViewportSnapshot);
  const [route, setRoute] = useState<Page | null>(null);
  const page = route ?? (mobile ? null : "Collection");
  const [full, setFull] = useState(false);
  const [tab, setTab] = useState<Tab>("Songs");
  const [group, setGroup] = useState<Track | null>(null);
  const [query, setQuery] = useState("");
  const [action, setAction] = useState<Track | null>(null);
  const [selection, select] = useState<ReadonlySet<TrackId> | null>(null);
  const [limit, setLimit] = useState(100);
  const [drop, setDrop] = useState<number | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const offsets = useRef(new Map<string, number>());
  const scrollKey = JSON.stringify([page, tab, group?.id, page === "Search" ? query : null]);
  const restoreScroll = (node: HTMLDivElement | null) => {
    if (!node) return;
    node.scrollTop = offsets.current.get(scrollKey) ?? 0;
  };
  const open = (next: Page | null) => {
    setRoute(next);
    select(null);
    setAction(null);
    setFull(false);
    setDrop(null);
    if (next === "Search") search.current?.focus();
  };
  const browse = (filter: Tab, track: Track | null = null) => {
    open("Collection");
    setTab(filter);
    setGroup(track);
  };
  const back = () => {
    if (selection) select(null);
    else if (page === "Collection" && group) setGroup(null);
    else open(null);
  };
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize browser shortcuts with the visible pane and native dialog focus
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      const target = e.target;
      const typing =
        target instanceof HTMLElement &&
        (target.matches("input,textarea,select") || target.isContentEditable);
      const mod = e.ctrlKey || e.metaKey;
      if (action) return;
      if ((mod && e.key.toLowerCase() === "k") || (!typing && e.key === "/")) {
        e.preventDefault();
        open("Search");
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (full) setFull(false);
        else back();
      } else if (mod && e.key === ",") {
        e.preventDefault();
        open("Playback settings");
      } else if (e.code === "Space" && !typing && !mod && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) player.togglePlay();
      }
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [page, group, selection, action, full, mobile]);
  const tracks = state.tracks;
  const indexed = tracks.map((track) => ({
    track,
    text: fold([track.title, track.album, track.artist].join(" ")),
  }));
  const terms = fold(query).trim().split(/\s+/u);
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const list =
    page === "Queue"
      ? state.queue
      : page === "Offline"
        ? tracks.filter((t) => state.pinned.has(t.id))
        : page === "Search"
          ? indexed
              .filter(({ text }) => terms.every((term) => text.includes(term)))
              .map(({ track }) => track)
          : tab === "Favorites"
            ? tracks.filter((t) => state.favoriteIds.has(t.id))
            : tab === "Recent"
              ? state.recentTrackIds.map((id) => byId.get(id)).filter((t) => t !== undefined)
              : group
                ? tracks.filter((t) =>
                    tab === "Albums" ? album(t) === album(group) : t.artist === group.artist,
                  )
                : tracks;
  const grouped = page === "Collection" && !group && (tab === "Albums" || tab === "Artists");
  const rows = grouped
    ? [...new Map(list.map((t) => [tab === "Albums" ? album(t) : t.artist, t])).values()]
    : list;
  const selected = selection ? list.filter((t) => selection.has(t.id)) : [];
  const toggle = (t: Track) => {
    const next = new Set(selection);
    if (next.has(t.id)) next.delete(t.id);
    else next.add(t.id);
    select(next.size ? next : null);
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
    <main>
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
                <div className="tabs">
                  {tabs.map((label) => (
                    <button key={label} aria-pressed={tab === label} onClick={() => browse(label)}>
                      {label}
                    </button>
                  ))}
                </div>
              )}
              {page === "Search" && (
                <div className="search">
                  <Search />
                  <input
                    ref={search}
                    autoFocus
                    type="search"
                    aria-label="Search collection"
                    placeholder="Songs, albums, artists"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setLimit(100);
                    }}
                  />
                </div>
              )}
              {selection && (
                <div className="choices">
                  <button onClick={() => select(null)}>Cancel</button>
                  <button
                    onClick={() => {
                      player.addTracksToQueue(selected, true);
                      select(null);
                    }}
                  >
                    Play {selected.length}
                  </button>
                  <button
                    onClick={() => {
                      player.addTracksToQueue(selected);
                      select(null);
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
                onScroll={({ currentTarget: node }) => {
                  offsets.current.set(scrollKey, node.scrollTop);
                  if (
                    limit < rows.length &&
                    node.scrollHeight - node.scrollTop - node.clientHeight < 600
                  )
                    setLimit(limit + 100);
                }}
              >
                {page === "Offline" && (
                  <div className="storage">
                    <h3>Streaming cache</h3>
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
                    <h3>Pinned songs · {list.length}</h3>
                    <p>Pins stay on this device when the streaming cache clears.</p>
                  </div>
                )}
                {!rows.length && (
                  <div className="empty">
                    {!tracks.length && page === "Collection" ? (
                      <>
                        <h2>Your library is quiet</h2>
                        <Button
                          disabled={state.isScanning}
                          onClick={() => void player.triggerScan()}
                        >
                          Scan music folder
                        </Button>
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
                {rows.slice(0, limit).map((t, i) => {
                  const queue = page === "Queue";
                  const active =
                    !grouped && (queue ? state.queueIndex === i : current?.id === t.id);
                  return (
                    <div
                      key={queue ? t.id + i : t.id}
                      data-index={i}
                      className={"row" + (drop === i ? " target" : "")}
                      aria-current={active}
                    >
                      {queue && (
                        <button
                          className="handle"
                          aria-label={"Drag " + t.title}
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
                            if (drop !== null && drop !== i) player.moveQueueItem(i, drop);
                            setDrop(null);
                          }}
                          onPointerCancel={() => setDrop(null)}
                        >
                          <GripVertical />
                        </button>
                      )}
                      <button
                        className="entry"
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
                        {!grouped && !queue && (
                          <>
                            <small className="album">{t.album}</small>
                            <time>{formatDuration(t.durationMs)}</time>
                          </>
                        )}
                      </button>
                      {queue ? (
                        <>
                          <button
                            disabled={!i}
                            aria-label={"Move " + t.title + " up"}
                            onClick={() => player.moveQueueItem(i, i - 1)}
                          >
                            <ArrowUp />
                          </button>
                          <button
                            disabled={i === rows.length - 1}
                            aria-label={"Move " + t.title + " down"}
                            onClick={() => player.moveQueueItem(i, i + 1)}
                          >
                            <ArrowDown />
                          </button>
                          <button
                            aria-label={"Remove " + t.title + " from queue"}
                            onClick={() => player.removeFromQueue(i)}
                          >
                            <X />
                          </button>
                        </>
                      ) : (
                        !grouped && (
                          <>
                            <Pin track={t} state={state} />
                            <button
                              aria-label={"More actions for " + t.title}
                              onClick={() => setAction(t)}
                            >
                              <Ellipsis />
                            </button>
                          </>
                        )
                      )}
                    </div>
                  );
                })}
                {rows.length > limit && (
                  <button className="iris" onClick={() => setLimit(limit + 100)}>
                    Show more
                  </button>
                )}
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
        />
      )}
      {status && (
        <div className="status" role="status">
          {status}
          {!state.audio.errorMessage && (
            <button aria-label="Dismiss" onClick={() => player.dismissStatusMessage()}>
              <X />
            </button>
          )}
        </div>
      )}
      <Dialog.Root
        open={!!action}
        onOpenChange={(v) => {
          if (!v) setAction(null);
        }}
      >
        {action && (
          <Dialog.Portal>
            <Dialog.Backdrop className="shade" />
            <Dialog.Popup className="actions">
              <div className="spread">
                <Dialog.Title>{action.title}</Dialog.Title>
                <Dialog.Close aria-label="Close actions">
                  <X />
                </Dialog.Close>
              </div>
              <button
                onClick={() => {
                  player.playNext(action);
                  setAction(null);
                }}
              >
                Play next
              </button>
              <button
                onClick={() => {
                  player.addToQueue(action);
                  setAction(null);
                }}
              >
                Add to queue
              </button>
              <button
                onClick={() => {
                  void player.toggleFavorite(action.id);
                  setAction(null);
                }}
              >
                {state.favoriteIds.has(action.id) ? "Remove from favorites" : "Add to favorites"}
              </button>
              <button onClick={() => browse("Albums", action)}>Go to album</button>
              <button onClick={() => browse("Artists", action)}>Go to artist</button>
              <button
                onClick={() => {
                  toggle(action);
                  setAction(null);
                }}
              >
                Select multiple
              </button>
            </Dialog.Popup>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </main>
  );
}
