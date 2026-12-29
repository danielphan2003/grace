import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

interface Props<T> {
  tracks: readonly T[];
  renderRow: (item: T, index: number) => ReactNode;
  className: string;
  before?: ReactNode;
  after?: ReactNode;
  tab?: string | undefined;
  position?: Map<string, number>;
  view?: string;
  reset?: string;
  variable?: boolean;
  estimateHeight?: number;
}

export interface ScrollRestoreResult {
  readonly mounted: boolean;
  readonly restore: number | null;
}

export function restoreScrollPosition(
  node: { scrollTop: number },
  options: {
    readonly mounted: boolean;
    readonly target: number;
    readonly virtual: boolean;
  },
): ScrollRestoreResult {
  if (!options.mounted && options.target === 0) {
    return { mounted: true, restore: null };
  }
  node.scrollTop = options.target;
  const settled = !options.virtual || node.scrollTop === options.target;
  return { mounted: true, restore: settled ? null : options.target };
}

// Each row has the same CSS block size in track lists. Measure one grid row,
// including at large text sizes, so scrolling changes only the visible slice
// and its two spacers. Variable-height lists measure the rendered rows.
export function WindowedList<T>({
  tracks,
  renderRow,
  className,
  before,
  after,
  tab,
  position,
  view = "",
  reset,
  variable = false,
  estimateHeight = 96,
}: Props<T>) {
  const scroll = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const heights = useRef<number[]>([]);
  const prefix = useRef<number[]>([]);
  const prefixDirty = useRef(true);
  const estimate = useRef(estimateHeight);
  const estimateReady = useRef(false);
  const measureRef = useRef<() => void>(() => {});
  const [range, setRange] = useState({
    first: 0,
    visible: 32,
    columns: 1,
    stride: 0,
    last: 16,
    top: 0,
    bottom: 0,
  });
  const count = tracks.length;
  const virtual = count > 80;
  const restore = useRef<number | null>(null);
  const mounted = useRef(false);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- restore the DOM scroll position when a library view mounts
  useLayoutEffect(() => {
    const node = scroll.current!;
    const next = restoreScrollPosition(node, {
      mounted: mounted.current,
      target: position?.get(view) ?? 0,
      virtual,
    });
    mounted.current = next.mounted;
    restore.current = next.restore;
  }, [view, position, reset]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize the visible grid window with scroll, font and viewport geometry
  useLayoutEffect(() => {
    const node = scroll.current!;
    const host = grid.current!;
    const setOverflowFlag = (name: string, active: boolean) => {
      if (active) {
        if (node.getAttribute(name) !== "true") node.setAttribute(name, "true");
      } else if (node.hasAttribute(name)) {
        node.removeAttribute(name);
      }
    };
    const updateOverflow = () => {
      setOverflowFlag("data-overflow-top", node.scrollTop > 1);
      setOverflowFlag(
        "data-overflow-bottom",
        node.scrollTop + node.clientHeight < node.scrollHeight - 1,
      );
    };
    let stride = 0,
      columns = 1,
      offset = 0;
    if (!virtual) restore.current = null;
    if (variable) {
      heights.current = [];
      prefix.current = [];
      prefixDirty.current = true;
      estimate.current = estimateHeight;
      estimateReady.current = false;
    }
    const rebuildPrefix = () => {
      const next = new Array<number>(count + 1);
      next[0] = 0;
      for (let index = 0; index < count; index += 1) {
        next[index + 1] = (next[index] ?? 0) + (heights.current[index] ?? estimate.current);
      }
      prefix.current = next;
      prefixDirty.current = false;
    };
    const update = () => {
      updateOverflow();
      if (position && (restore.current === null || !virtual)) position.set(view, node.scrollTop);
      if (!virtual) return;
      if (variable) {
        if (prefixDirty.current || prefix.current.length !== count + 1) rebuildPrefix();
        const offsets = prefix.current;
        const target = node.scrollTop - offset;
        let low = 0;
        let high = count;
        while (low < high) {
          const mid = (low + high + 1) >> 1;
          if ((offsets[mid] ?? 0) <= target) low = mid;
          else high = mid - 1;
        }
        const firstVisible = Math.max(0, low - 6);
        const limit = target + node.clientHeight;
        let end = low;
        while (end < count && (offsets[end] ?? 0) < limit) end += 1;
        const last = Math.min(count, end + 6);
        const top = offsets[firstVisible] ?? 0;
        const bottom = (offsets[count] ?? 0) - (offsets[last] ?? 0);
        setRange((previous) =>
          previous.first === firstVisible &&
          previous.last === last &&
          previous.top === top &&
          previous.bottom === bottom
            ? previous
            : { ...previous, first: firstVisible, last, top, bottom, columns: 1, stride: 0 },
        );
        return;
      }
      if (!stride) return;
      const first = Math.max(0, Math.floor((node.scrollTop - offset) / stride) - 6);
      const visible = Math.ceil(node.clientHeight / stride) + 14;
      setRange((previous) =>
        previous.first === first &&
        previous.visible === visible &&
        previous.columns === columns &&
        previous.stride === stride
          ? previous
          : { ...previous, first, visible, columns, stride },
      );
    };
    const measure = () => {
      updateOverflow();
      if (!virtual) return;
      if (restore.current !== null && node.scrollHeight - node.clientHeight >= restore.current) {
        node.scrollTop = restore.current;
        restore.current = null;
      }
      const row = host.firstElementChild;
      if (!row) return;
      const style = getComputedStyle(host);
      offset = host.offsetTop;
      if (variable) {
        const gap = parseFloat(style.rowGap) || 0;
        const children = host.children;
        let measuredSum = 0;
        let measuredCount = 0;
        let changed = false;
        for (let index = 0; index < children.length; index += 1) {
          const child = children[index] as HTMLElement;
          const itemIndex = Number(child.dataset.index);
          if (!Number.isFinite(itemIndex)) continue;
          const nextHeight = child.getBoundingClientRect().height + gap;
          if (nextHeight <= 0) continue;
          measuredSum += nextHeight;
          measuredCount += 1;
          const previous = heights.current[itemIndex];
          if (previous === undefined || Math.abs(previous - nextHeight) > 0.5) {
            heights.current[itemIndex] = nextHeight;
            changed = true;
          }
        }
        if (!estimateReady.current && measuredCount > 0) {
          estimate.current = measuredSum / measuredCount;
          estimateReady.current = true;
          changed = true;
        }
        if (changed) prefixDirty.current = true;
        update();
        return;
      }
      columns = style.gridTemplateColumns.split(" ").length;
      stride = row.getBoundingClientRect().height + (parseFloat(style.rowGap) || 0);
      update();
    };
    measureRef.current = measure;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    observer.observe(host);
    if (host.previousElementSibling) observer.observe(host.previousElementSibling);
    measure();
    node.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", update);
    };
  }, [count, virtual, view, position, reset, variable, estimateHeight]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- measure newly rendered variable-height rows after each window update
  useLayoutEffect(() => {
    if (variable) measureRef.current();
  }, [variable, range.first, range.last, tracks]);
  // Clamp before rendering when a sync or removal shortens a scrolled list.
  // A transient short grid would make the browser reset scrollTop too early.
  const rows = variable ? count : Math.ceil(count / range.columns);
  const first = variable
    ? virtual
      ? Math.min(range.first, Math.max(0, count - 1))
      : 0
    : virtual
      ? Math.min(range.first, Math.max(0, rows - range.visible))
      : 0;
  const last = variable
    ? virtual
      ? Math.min(count, range.last)
      : count
    : virtual
      ? Math.min(rows, first + range.visible)
      : rows;
  const start = variable ? first : first * range.columns;
  const end = variable ? last : Math.min(count, last * range.columns);
  const top = variable ? (virtual ? range.top : 0) : first * range.stride;
  const bottom = variable ? (virtual ? range.bottom : 0) : (rows - last) * range.stride;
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
