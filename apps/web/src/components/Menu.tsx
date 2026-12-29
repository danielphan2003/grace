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
const MENU_MIN_HEIGHT_PX = 120;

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
  const top = Math.max(0, y - MENU_GAP_PX);
  const bottomEdge = Math.min(area.height, y + MENU_GAP_PX);
  const panelY = below ? top : Math.max(0, bottomEdge - panel.height);
  const originY = below ? y - top : panel.height - (bottomEdge - y);
  return { panelX, panelY, below, left, originX: x - panelX, originY };
};

const setStyleProperty = (element: HTMLElement, property: string, value: string) => {
  if (value === "") {
    if (element.style.getPropertyValue(property) !== "") element.style.removeProperty(property);
    return;
  }
  if (element.style.getPropertyValue(property) !== value) {
    element.style.setProperty(property, value);
  }
};

function applyMenuPlacement(
  panel: HTMLElement,
  placed: ReturnType<typeof placePanel>,
  position: { readonly area: MenuArea; readonly y: number },
) {
  const { area, y } = position;
  panel.classList.toggle("below", placed.below);
  panel.classList.toggle("left", placed.left);
  setStyleProperty(panel, "left", placed.panelX + "px");
  const bottomEdge = Math.min(area.height, y + MENU_GAP_PX);
  if (placed.below) {
    const top = Math.max(0, y - MENU_GAP_PX);
    setStyleProperty(panel, "top", top + "px");
    setStyleProperty(panel, "bottom", "");
    setStyleProperty(panel, "max-height", Math.max(MENU_MIN_HEIGHT_PX, area.height - top) + "px");
  } else {
    setStyleProperty(panel, "top", "");
    setStyleProperty(panel, "bottom", area.height - bottomEdge + "px");
    setStyleProperty(panel, "max-height", Math.max(MENU_MIN_HEIGHT_PX, bottomEdge) + "px");
  }
  const originY = placed.below
    ? y - Math.max(0, y - MENU_GAP_PX)
    : panel.offsetHeight - (bottomEdge - y);
  setStyleProperty(panel, "--origin", placed.originX + "px " + originY + "px");
}

const naturalPanelHeight = (panel: HTMLElement) => {
  const pop = panel.querySelector<HTMLElement>(":scope > .pop");
  const scroll = pop?.querySelector<HTMLElement>(":scope > .pop-scroll");
  if (!pop || !scroll) return panel.offsetHeight;
  const close = panel.querySelector<HTMLElement>(":scope > .icon");
  const gap = close ? Number.parseFloat(getComputedStyle(panel).rowGap) || 0 : 0;
  const popStyle = getComputedStyle(pop);
  const frame =
    (Number.parseFloat(popStyle.paddingTop) || 0) +
    (Number.parseFloat(popStyle.paddingBottom) || 0) +
    (Number.parseFloat(popStyle.borderTopWidth) || 0) +
    (Number.parseFloat(popStyle.borderBottomWidth) || 0);
  return scroll.scrollHeight + frame + (close ? close.offsetHeight + gap : 0);
};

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
  align,
}: {
  title: string;
  anchor: MenuAnchor;
  close: () => void;
  children: ReactNode;
  compact?: boolean;
  center?: boolean;
  align?: "start" | "end" | undefined;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- use native modal focus and keep the floating controls inside the browser's safe visual viewport
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const panel = dialog.querySelector<HTMLElement>(".menu")!;
    const scroll = dialog.querySelector<HTMLElement>(".pop-scroll")!;
    const trigger = isPointAnchor(anchor) ? null : anchor.getBoundingClientRect();
    dialog.showModal();
    const setOverflowFlag = (name: string, active: boolean) => {
      if (active) {
        if (scroll.getAttribute(name) !== "true") scroll.setAttribute(name, "true");
      } else if (scroll.hasAttribute(name)) {
        scroll.removeAttribute(name);
      }
    };
    const updateOverflow = () => {
      setOverflowFlag("data-overflow-top", scroll.scrollTop > 1);
      setOverflowFlag(
        "data-overflow-bottom",
        scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1,
      );
    };
    const place = () => {
      const sheet = !compact && window.matchMedia("(max-width: 560px)").matches;
      if (sheet) {
        panel.classList.remove("below", "left");
        setStyleProperty(panel, "left", "");
        setStyleProperty(panel, "top", "");
        setStyleProperty(panel, "bottom", "");
        setStyleProperty(panel, "max-height", "");
        setStyleProperty(panel, "--origin", "");
        return;
      }
      if (center) {
        panel.classList.remove("below", "left");
        setStyleProperty(panel, "left", "50%");
        setStyleProperty(panel, "top", "50%");
        setStyleProperty(panel, "bottom", "");
        setStyleProperty(panel, "max-height", "");
        setStyleProperty(panel, "--origin", "");
        return;
      }
      const area = dialog.getBoundingClientRect();
      const { offsetWidth: w } = panel;
      const h = naturalPanelHeight(panel);
      if (isPointAnchor(anchor)) {
        const y = anchor.y - area.top;
        applyMenuPlacement(
          panel,
          computePointMenuPlacement({
            point: anchor,
            area,
            panel: { width: w, height: h },
            compact,
          }),
          { area, y },
        );
        return;
      }
      const bounds = anchor.isConnected ? anchor.getBoundingClientRect() : trigger!;
      const x = bounds.right - area.left - (compact ? MENU_GAP_PX : bounds.width / 2);
      const y = bounds.top - area.top + bounds.height / 2;
      const below =
        y < h - MENU_GAP_PX && (area.height - y >= h - MENU_GAP_PX || y < area.height / 2);
      const left =
        !compact && (align === "end" ? false : align === "start" ? true : x < area.width / 2);
      applyMenuPlacement(
        panel,
        placePanel({ x, y, area, panel: { width: w, height: h }, below, left }),
        { area, y },
      );
    };
    const observer = new ResizeObserver(() => {
      place();
      updateOverflow();
    });
    observer.observe(panel);
    observer.observe(dialog);
    observer.observe(scroll);
    for (const child of Array.from(scroll.children)) observer.observe(child);
    scroll.addEventListener("scroll", updateOverflow, { passive: true });
    place();
    updateOverflow();
    return () => {
      scroll.removeEventListener("scroll", updateOverflow);
      observer.disconnect();
      dialog.close();
    };
  }, [anchor, align, compact, center]);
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
        <section className="glass pop">
          <div className="pop-scroll scroll">{children}</div>
        </section>
        {compact && (
          <button className="glass primary icon" aria-label={"Close " + title} onClick={close}>
            <X />
          </button>
        )}
      </div>
    </dialog>
  );
}
