// @effect-diagnostics globalTimers:off -- long-press hold timer engages drag-to-reorder on queue rows
import { formatDuration } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { ArrowDown, ArrowUp, Disc3, ListStart, ListX, MoreHorizontal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { gracePlayerStore as player, type GracePlayerState } from "../audio/GracePlayerStore.ts";
import { CoverArt } from "./CoverArt.tsx";
import { formatLongDuration, formatTrackArtist } from "./Library.tsx";
import { Menu, type MenuAnchor } from "./Menu.tsx";
import { WindowedList } from "./WindowedList.tsx";

const REORDER_HOLD_MS = 380;
const REORDER_MOVE_SLOP_PX = 8;
const CLICK_SUPPRESS_MS = 350;

interface QueueDragState {
  y: number;
  startX: number;
  index: number;
  rowIndex: number;
  row: HTMLElement;
  entry: HTMLElement;
  unit: number;
  offset: number;
  id: number;
  active: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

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
  const drag = useRef<QueueDragState | null>(null);
  const suppressClickUntil = useRef(0);
  const lastPointerType = useRef<string>("mouse");
  const close = () => setAction(null);
  const clearTimer = (d: QueueDragState) => {
    if (d.timer !== null) {
      clearTimeout(d.timer);
      d.timer = null;
    }
  };
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- cancel pending long-press reorder timer when leaving Queue
  useEffect(
    () => () => {
      const d = drag.current;
      if (d) {
        clearTimer(d);
        d.row.style.removeProperty("transform");
        d.row.classList.remove("moving");
        drag.current = null;
      }
    },
    [],
  );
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
    clearTimer(d);
    const wasActive = d.active;
    d.row.style.removeProperty("transform");
    d.row.classList.remove("moving");
    drag.current = null;
    if (wasActive) {
      suppressClickUntil.current = performance.now() + CLICK_SUPPRESS_MS;
      if (!cancel && d.offset) move(index, index + d.offset);
    }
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
          return (
            <div key={index} data-index={index} className="row queue-row">
              <button
                className="entry"
                onClickCapture={(e) => {
                  if (performance.now() <= suppressClickUntil.current) {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                onClick={() => void player.playQueueAt(index)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  // On touch, long-press enters drag-to-reorder instead of opening the menu.
                  if (lastPointerType.current === "touch" || drag.current?.active) return;
                  const d = drag.current;
                  if (d) {
                    clearTimer(d);
                    drag.current = null;
                  }
                  const hasPoint = e.clientX !== 0 || e.clientY !== 0;
                  openMenu(hasPoint ? { x: e.clientX, y: e.clientY } : e.currentTarget);
                }}
                onPointerDown={(e) => {
                  lastPointerType.current = e.pointerType;
                  if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0) || drag.current)
                    return;
                  const entry = e.currentTarget;
                  const row = entry.parentElement!;
                  const d: QueueDragState = {
                    id: e.pointerId,
                    index,
                    rowIndex: i,
                    startX: e.clientX,
                    y: e.clientY,
                    row,
                    entry,
                    unit: row.offsetHeight || 60,
                    offset: 0,
                    active: false,
                    timer: null,
                  };
                  d.timer = setTimeout(() => {
                    d.timer = null;
                    if (drag.current !== d) return;
                    d.active = true;
                    suppressClickUntil.current = performance.now() + CLICK_SUPPRESS_MS;
                    try {
                      d.entry.setPointerCapture(d.id);
                    } catch {
                      // Pointer may have been released before capture.
                    }
                    d.row.classList.add("moving");
                    if (
                      typeof navigator !== "undefined" &&
                      typeof navigator.vibrate === "function"
                    ) {
                      navigator.vibrate(12);
                    }
                    say("Reordering " + track.title);
                  }, REORDER_HOLD_MS);
                  drag.current = d;
                }}
                onPointerMove={(e) => {
                  const d = drag.current;
                  if (!d || d.id !== e.pointerId) return;
                  if (!d.active) {
                    if (Math.hypot(e.clientX - d.startX, e.clientY - d.y) > REORDER_MOVE_SLOP_PX) {
                      clearTimer(d);
                      drag.current = null;
                    }
                    return;
                  }
                  if (e.cancelable) e.preventDefault();
                  const delta = e.clientY - d.y;
                  const { unit } = d;
                  const y = Math.max(
                    -d.rowIndex * unit,
                    Math.min(delta, (rows.length - d.rowIndex - 1) * unit),
                  );
                  d.offset = Math.round(y / unit);
                  d.row.style.transform = "translateY(" + y + "px)";
                }}
                onPointerUp={(e) => finish(index, e.pointerId)}
                onPointerCancel={(e) => finish(index, e.pointerId, true)}
                onLostPointerCapture={(e) => finish(index, e.pointerId, true)}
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
                aria-label={"Queue options for " + track.title}
                onClick={(e) => openMenu(e.currentTarget)}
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
