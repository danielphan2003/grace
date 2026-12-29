import { X } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";

export type MenuAnchor = HTMLElement | { readonly x: number; readonly y: number };

const isPointAnchor = (value: MenuAnchor): value is { readonly x: number; readonly y: number } =>
  typeof HTMLElement === "undefined" || !(value instanceof HTMLElement);

interface MenuArea {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface MenuPanel {
  readonly width: number;
  readonly height: number;
}

const MENU_GAP_PX = 22;

const placePanel = (params: {
  readonly x: number;
  readonly y: number;
  readonly area: MenuArea;
  readonly panel: MenuPanel;
  readonly below: boolean;
  readonly left: boolean;
}) => {
  const { x, y, area, panel, below, left } = params;
  const panelX = Math.max(
    0,
    Math.min(area.width - panel.width, left ? x - MENU_GAP_PX : x + MENU_GAP_PX - panel.width),
  );
  const panelY = Math.max(
    0,
    Math.min(area.height - panel.height, below ? y - MENU_GAP_PX : y + MENU_GAP_PX - panel.height),
  );
  return { panelX, panelY, below, left, originX: x - panelX, originY: y - panelY };
};

function applyMenuPlacement(panel: HTMLElement, placed: ReturnType<typeof placePanel>) {
  panel.classList.toggle("below", placed.below);
  panel.classList.toggle("left", placed.left);
  panel.style.left = placed.panelX + "px";
  panel.style.top = placed.panelY + "px";
  panel.style.setProperty("--origin", placed.originX + "px " + placed.originY + "px");
}

export function computePointMenuPlacement(params: {
  readonly point: { readonly x: number; readonly y: number };
  readonly area: MenuArea;
  readonly panel: MenuPanel;
  readonly compact: boolean;
}) {
  const { point, area, panel, compact } = params;
  const x = point.x - area.left;
  const y = point.y - area.top;
  // Open down-and-right from the cursor/pointer when space allows, flipping cleanly near edges.
  const below =
    area.height - y >= panel.height - MENU_GAP_PX ||
    (y < panel.height - MENU_GAP_PX && y < area.height / 2);
  const left = !compact && (area.width - x >= panel.width - MENU_GAP_PX || x < area.width / 2);
  return placePanel({ x, y, area, panel, below, left });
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
      const sheet = !compact && window.matchMedia("(max-width: 560px)").matches;
      if (sheet) {
        panel.classList.remove("below", "left");
        panel.style.removeProperty("left");
        panel.style.removeProperty("top");
        panel.style.removeProperty("--origin");
        return;
      }
      if (center) {
        panel.classList.remove("below", "left");
        panel.style.left = "50%";
        panel.style.top = "50%";
        panel.style.removeProperty("--origin");
        return;
      }
      const area = dialog.getBoundingClientRect();
      const { offsetHeight: h, offsetWidth: w } = panel;
      if (isPointAnchor(anchor)) {
        applyMenuPlacement(
          panel,
          computePointMenuPlacement({
            point: anchor,
            area,
            panel: { width: w, height: h },
            compact,
          }),
        );
        return;
      }
      const bounds = anchor.isConnected ? anchor.getBoundingClientRect() : trigger!;
      const x = bounds.right - area.left - (compact ? MENU_GAP_PX : bounds.width / 2);
      const y = bounds.top - area.top + bounds.height / 2;
      const below =
        y < h - MENU_GAP_PX && (area.height - y >= h - MENU_GAP_PX || y < area.height / 2);
      const left = !compact && x < area.width / 2;
      applyMenuPlacement(
        panel,
        placePanel({ x, y, area, panel: { width: w, height: h }, below, left }),
      );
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
