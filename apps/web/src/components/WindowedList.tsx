import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Track } from "@grace/contracts";

interface Props {
  tracks: readonly Track[];
  renderRow: (track: Track, index: number) => ReactNode;
  className: string;
  before?: ReactNode;
  after?: ReactNode;
  tab?: string | undefined;
  position?: Map<string, number>;
  view?: string;
  reset?: string;
}

// Each row has the same CSS block size. Measure one grid row, including at large
// text sizes, so scrolling changes only the visible slice and its two spacers.
export function WindowedList({
  tracks,
  renderRow,
  className,
  before,
  after,
  tab,
  position,
  view = "",
  reset,
}: Props) {
  const scroll = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ first: 0, visible: 32, columns: 1, stride: 0 });
  const count = tracks.length;
  const virtual = count > 80;
  const restore = useRef<number | null>(null);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- restore the DOM scroll position when a library view mounts
  useLayoutEffect(() => {
    const node = scroll.current!;
    restore.current = position?.get(view) ?? 0;
    node.scrollTop = restore.current;
    if (!virtual || node.scrollTop === restore.current) restore.current = null;
  }, [view, position, reset]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize the visible grid window with scroll, font and viewport geometry
  useLayoutEffect(() => {
    const node = scroll.current!;
    const host = grid.current!;
    let stride = 0,
      columns = 1,
      offset = 0;
    if (!virtual) restore.current = null;
    const update = () => {
      if (position && (restore.current === null || !virtual)) position.set(view, node.scrollTop);
      if (!virtual || !stride) return;
      const first = Math.max(0, Math.floor((node.scrollTop - offset) / stride) - 6);
      const visible = Math.ceil(node.clientHeight / stride) + 14;
      setRange((prev) =>
        prev.first === first &&
        prev.visible === visible &&
        prev.columns === columns &&
        prev.stride === stride
          ? prev
          : { first, visible, columns, stride },
      );
    };
    const measure = () => {
      if (!virtual) return;
      if (restore.current !== null && node.scrollHeight - node.clientHeight >= restore.current) {
        node.scrollTop = restore.current;
        restore.current = null;
      }
      const row = host.firstElementChild;
      if (!row) return;
      const style = getComputedStyle(host);
      columns = style.gridTemplateColumns.split(" ").length;
      stride = row.getBoundingClientRect().height + (parseFloat(style.rowGap) || 0);
      offset = host.offsetTop;
      update();
    };
    const observer = new ResizeObserver(measure);
    if (virtual) {
      observer.observe(node);
      observer.observe(host);
      if (host.previousElementSibling) observer.observe(host.previousElementSibling);
      measure();
    }
    node.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", update);
    };
  }, [count, virtual, view, position, reset]);
  // Clamp before rendering when a sync or removal shortens a scrolled list.
  // A transient short grid would make the browser reset scrollTop too early.
  const rows = Math.ceil(count / range.columns);
  const first = virtual ? Math.min(range.first, Math.max(0, rows - range.visible)) : 0;
  const last = virtual ? Math.min(rows, first + range.visible) : rows;
  const start = first * range.columns,
    end = Math.min(count, last * range.columns);
  const top = first * range.stride,
    bottom = (rows - last) * range.stride;
  return (
    <div
      className={"scroll " + className}
      ref={scroll}
      data-count={count}
      role={tab ? "tabpanel" : undefined}
      id={tab ? "library-panel" : undefined}
      aria-labelledby={tab ? "tab-" + tab : undefined}
    >
      {before}
      <div ref={grid} className="items" style={{ paddingBlockStart: top, paddingBlockEnd: bottom }}>
        {tracks.slice(start, end).map((track, i) => renderRow(track, i + start))}
      </div>
      {after}
    </div>
  );
}
