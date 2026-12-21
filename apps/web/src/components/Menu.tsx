import { X } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";

export type MenuAnchor = HTMLElement | { readonly x: number; readonly y: number };

const isPointAnchor = (value: MenuAnchor): value is { readonly x: number; readonly y: number } =>
  typeof HTMLElement === "undefined" || !(value instanceof HTMLElement);

export function computePointMenuPlacement(params: {
  readonly point: { readonly x: number; readonly y: number };
  readonly area: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
  readonly panel: { readonly width: number; readonly height: number };
  readonly compact: boolean;
}) {
  const { point, area, panel, compact } = params;
  const x = point.x - area.left;
  const y = point.y - area.top;
  // Open down-and-right from the cursor/pointer when space allows, flipping cleanly near edges.
  const below =
    area.height - y >= panel.height - 22 || (y < panel.height - 22 && y < area.height / 2);
  const left = !compact && (area.width - x >= panel.width - 22 || x < area.width / 2);
  const panelX = Math.max(
    0,
    Math.min(area.width - panel.width, left ? x - 22 : x + 22 - panel.width),
  );
  const panelY = Math.max(
    0,
    Math.min(area.height - panel.height, below ? y - 22 : y + 22 - panel.height),
  );
  return { panelX, panelY, below, left, originX: x - panelX, originY: y - panelY };
}

export function Menu({
  title,
  anchor,
  close,
  children,
  compact = false,
  center = false,
}: {
  title: string;
  anchor: MenuAnchor;
  close: () => void;
  children: ReactNode;
  compact?: boolean;
  center?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- use native modal focus and keep the floating controls inside the browser's safe visual viewport
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const panel = dialog.querySelector<HTMLElement>(".menu")!;
    const trigger = isPointAnchor(anchor) ? null : anchor.getBoundingClientRect();
    dialog.showModal();
    const place = () => {
      if (center) {
        panel.style.left = "50%";
        panel.style.top = "50%";
        return;
      }
      const area = dialog.getBoundingClientRect();
      const { offsetHeight: h, offsetWidth: w } = panel;
      if (isPointAnchor(anchor)) {
        const placed = computePointMenuPlacement({
          point: anchor,
          area,
          panel: { width: w, height: h },
          compact,
        });
        panel.classList.toggle("below", placed.below);
        panel.classList.toggle("left", placed.left);
        panel.style.left = placed.panelX + "px";
        panel.style.top = placed.panelY + "px";
        panel.style.setProperty("--origin", placed.originX + "px " + placed.originY + "px");
        return;
      }
      const bounds = anchor.isConnected ? anchor.getBoundingClientRect() : trigger!;
      const x = bounds.right - area.left - (compact ? 22 : bounds.width / 2);
      const y = bounds.top - area.top + bounds.height / 2;
      const below = y < h - 22 && (area.height - y >= h - 22 || y < area.height / 2);
      const left = !compact && x < area.width / 2;
      panel.classList.toggle("below", below);
      panel.classList.toggle("left", left);
      const panelX = Math.max(0, Math.min(area.width - w, left ? x - 22 : x + 22 - w));
      const panelY = Math.max(0, Math.min(area.height - h, below ? y - 22 : y + 22 - h));
      panel.style.left = panelX + "px";
      panel.style.top = panelY + "px";
      panel.style.setProperty("--origin", x - panelX + "px " + (y - panelY) + "px");
    };
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(dialog);
    place();
    return () => {
      observer.disconnect();
      dialog.close();
    };
  }, [anchor, compact, center]);
  return (
    <dialog
      ref={ref}
      className="overlay"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className={"menu" + (compact ? " compact" : "") + (center ? " centered" : "")}>
        <section className="glass pop scroll">{children}</section>
        <button className="glass primary icon" aria-label={"Close " + title} onClick={close}>
          <X />
        </button>
      </div>
    </dialog>
  );
}
