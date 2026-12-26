// @effect-diagnostics globalTimers:off -- UI pointer hold timer for song context menus
import type { MouseEvent, PointerEvent } from "react";
import type { MenuAnchor } from "../components/Menu.tsx";

const HOLD_MS = 450;
const MOVE_TOLERANCE_PX = 8;

export function createLongPressHandlers(onLongPress: (anchor: MenuAnchor) => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startX = 0;
  let startY = 0;
  let fired = false;
  let listeningScroll = false;

  const stopScrollWatch = () => {
    if (!listeningScroll) return;
    listeningScroll = false;
    if (typeof window !== "undefined") {
      window.removeEventListener("scroll", cancel, true);
      window.removeEventListener("wheel", cancel, true);
    }
  };

  const cancel = () => {
    stopScrollWatch();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (e.isPrimary === false) {
        cancel();
        return;
      }
      if (e.pointerType === "mouse" && e.button !== 0) return;
      fired = false;
      startX = e.clientX;
      startY = e.clientY;
      cancel();
      if (typeof window !== "undefined") {
        listeningScroll = true;
        window.addEventListener("scroll", cancel, { capture: true, passive: true });
        window.addEventListener("wheel", cancel, { capture: true, passive: true });
      }
      timer = setTimeout(() => {
        stopScrollWatch();
        timer = null;
        fired = true;
        onLongPress({ x: startX, y: startY });
      }, HOLD_MS);
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      if (timer === null) return;
      if (
        e.isPrimary === false ||
        Math.hypot(e.clientX - startX, e.clientY - startY) > MOVE_TOLERANCE_PX
      ) {
        cancel();
      }
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onClickCapture: (e: MouseEvent<HTMLElement>) => {
      if (!fired) return;
      fired = false;
      e.preventDefault();
      e.stopPropagation();
    },
    onContextMenu: (e: MouseEvent<HTMLElement>) => {
      e.preventDefault();
      cancel();
      fired = false;
      const hasPoint = e.clientX !== 0 || e.clientY !== 0;
      onLongPress(hasPoint ? { x: e.clientX, y: e.clientY } : e.currentTarget);
    },
  };
}

export function copyToClipboard(text: string): void {
  const value = text.trim();
  if (!value) return;
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clipboard !== undefined && typeof clipboard.writeText === "function") {
    void clipboard.writeText(value).catch(() => {
      fallbackCopyToClipboard(value);
    });
    return;
  }
  fallbackCopyToClipboard(value);
}

function fallbackCopyToClipboard(value: string): void {
  if (typeof document === "undefined") return;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    try {
      textarea.select();
      document.execCommand("copy");
    } finally {
      textarea.remove();
    }
  } catch {
    // Clipboard access can be blocked by the browser; copy stays best-effort.
  }
}
