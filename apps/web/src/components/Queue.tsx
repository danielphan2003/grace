import { formatDuration } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { ArrowDown, ArrowUp, Disc3, ListStart, ListX, MoreHorizontal, X } from "lucide-react";
import { useRef, useState } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";
import { createLongPressHandlers } from "../lib/longPress.ts";
import { CoverArt } from "./CoverArt.tsx";
import { formatLongDuration, formatTrackArtist } from "./Library.tsx";
import { Menu, type MenuAnchor } from "./Menu.tsx";
import { WindowedList } from "./WindowedList.tsx";

interface QueueRows {
  readonly first: number;
  readonly rows: readonly Track[];
  readonly durationMs: number;
}
const queueRowsCache = new WeakMap<readonly Track[], QueueRows>();
export function queueRowsFor(queue: readonly Track[], first: number): QueueRows {
  const cached = queueRowsCache.get(queue);
  if (cached !== undefined && cached.first === first) return cached;
  const rows = queue.slice(first);
  let durationMs = 0;
  for (const track of rows) durationMs += track.durationMs;
  const entry = { first, rows, durationMs };
  queueRowsCache.set(queue, entry);
  return entry;
}

export function Queue({
  state,
  onAlbum,
  clearQueue,
}: {
  state: GracePlayerState;
  clearQueue: () => void;
  onAlbum: (track: Track) => void;
}) {
  const first = state.queueIndex + 1;
  const { rows, durationMs: duration } = queueRowsFor(state.queue, first);
  const minutes = Math.floor(duration / 60_000);
  const [action, setAction] = useState<{
    index: number;
    anchor: MenuAnchor;
    queue: readonly Track[];
  } | null>(null);
  const [announcement, say] = useState("");
  const drag = useRef<{
    y: number;
    row: HTMLElement;
    unit: number;
    offset: number;
    id: number;
  } | null>(null);
  const moved = useRef(false);
  const close = () => setAction(null);
  const move = (from: number, to: number) => {
    const track = state.queue[from];
    if (!track || from === to || to < first || to >= state.queue.length) return;
    player.moveQueueItem(from, to);
    say("Moved " + track.title + " to position " + (to - first + 1) + " of " + rows.length);
    close();
  };
  const finish = (index: number, pointerId: number, cancel = false) => {
    const d = drag.current;
    if (!d || d.id !== pointerId) return;
    d.row.style.removeProperty("transform");
    d.row.classList.remove("moving");
    drag.current = null;
    if (!cancel && d.offset) move(index, index + d.offset);
  };
  const current = action && action.queue === state.queue ? state.queue[action.index] : null;
  return (
    <>
      <div className="page-head">
        <div className="page-head-title">
          <h2>Up next</h2>
          <small>
            {rows.length} {rows.length === 1 ? "song" : "songs"} ·{" "}
            {minutes >= 60 ? formatLongDuration(duration) : formatDuration(duration)}
          </small>
        </div>
        {state.queue.length > 0 && (
          <button className="clear-pill" onClick={clearQueue}>
            <ListX size={15} />
            <span>Clear</span>
          </button>
        )}
      </div>
      <div className="sr-only" aria-live="polite">
        {announcement}
      </div>
      <WindowedList
        tracks={rows}
        className="queue"
        before={!rows.length && <p className="empty">End of queue</p>}
        renderRow={(track, i) => {
          const index = i + first;
          const openMenu = (anchor: MenuAnchor) => setAction({ index, anchor, queue: state.queue });
          const longPress = createLongPressHandlers(openMenu);
          return (
            <div key={index} data-index={index} className="row queue-row">
              <button
                className="entry"
                {...longPress}
                onClick={() => void player.playQueueAt(index)}
              >
                <CoverArt track={track} />
                <span className="meta">
                  <strong>{track.title}</strong>
                  <small>{formatTrackArtist(track)}</small>
                </span>
                <time>{formatDuration(track.durationMs)}</time>
              </button>
              <button
                className="icon handle"
                aria-haspopup="dialog"
                aria-label={"Move " + track.title + " or open queue options"}
                onClick={(e) => {
                  if (e.detail && moved.current) return;
                  openMenu(e.currentTarget);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  const hasPoint = e.clientX !== 0 || e.clientY !== 0;
                  openMenu(hasPoint ? { x: e.clientX, y: e.clientY } : e.currentTarget);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    const to = index + (e.key === "ArrowDown" ? 1 : -1);
                    if (to >= first && to < state.queue.length) {
                      const host = e.currentTarget.closest(".queue");
                      move(index, to);
                      host
                        ?.querySelector<HTMLButtonElement>(`[data-index="${to}"] .handle`)
                        ?.focus();
                    }
                  }
                }}
                onPointerDown={(e) => {
                  if (e.button !== 0 || !e.isPrimary || drag.current) return;
                  moved.current = false;
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const row = e.currentTarget.parentElement!;
                  drag.current = {
                    id: e.pointerId,
                    y: e.clientY,
                    row,
                    unit: row.offsetHeight,
                    offset: 0,
                  };
                }}
                onPointerMove={(e) => {
                  const d = drag.current;
                  if (!d || d.id !== e.pointerId) return;
                  const delta = e.clientY - d.y;
                  if (Math.abs(delta) < 5 && !moved.current) return;
                  moved.current = true;
                  const { unit } = d;
                  const y = Math.max(-i * unit, Math.min(delta, (rows.length - i - 1) * unit));
                  d.offset = Math.round(y / unit);
                  d.row.classList.add("moving");
                  d.row.style.transform = "translateY(" + y + "px)";
                }}
                onPointerUp={(e) => finish(index, e.pointerId)}
                onPointerCancel={(e) => finish(index, e.pointerId, true)}
                onLostPointerCapture={(e) => finish(index, e.pointerId, true)}
              >
                <MoreHorizontal />
              </button>
            </div>
          );
        }}
      />
      {action && current && (
        <Menu anchor={action.anchor} title="Queue options" close={close}>
          <div className="device">
            <CoverArt track={current} />
            <span className="meta">
              <strong>{current.title}</strong>
              <small>{formatTrackArtist(current)}</small>
            </span>
          </div>
          <button
            className="menu-item"
            disabled={action.index === first}
            onClick={() => move(action.index, first)}
          >
            <ListStart />
            Play next
          </button>
          <button
            className="menu-item"
            disabled={action.index === first}
            onClick={() => move(action.index, action.index - 1)}
          >
            <ArrowUp />
            Move up
          </button>
          <button
            className="menu-item"
            disabled={action.index === state.queue.length - 1}
            onClick={() => move(action.index, action.index + 1)}
          >
            <ArrowDown />
            Move down
          </button>
          <button className="menu-item" onClick={() => onAlbum(current)}>
            <Disc3 />
            View album
          </button>
          <button
            className="menu-item"
            onClick={() => {
              player.removeFromQueue(action.index);
              close();
            }}
          >
            <X />
            Remove from queue
          </button>
        </Menu>
      )}
    </>
  );
}
