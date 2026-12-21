// @effect-diagnostics globalTimers:off -- UI pointer hold timer for song context menus
import type { MouseEvent, PointerEvent } from "react";
import type { MenuAnchor } from "../components/Menu.tsx";

const HOLD_MS = 450;
const MOVE_TOLERANCE_PX = 10;

export function createLongPressHandlers(onLongPress: (anchor: MenuAnchor) => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startX = 0;
  let startY = 0;
  let fired = false;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      fired = false;
      startX = e.clientX;
      startY = e.clientY;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        fired = true;
        onLongPress({ x: startX, y: startY });
      }, HOLD_MS);
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      if (timer === null) return;
      if (
        Math.abs(e.clientX - startX) > MOVE_TOLERANCE_PX ||
        Math.abs(e.clientY - startY) > MOVE_TOLERANCE_PX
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
