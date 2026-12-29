import { Heart, ListStart } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

export const SWIPE_ACTIVATE_SLOP = 8;
export const SWIPE_TRIGGER_PX = 84;
export const SWIPE_MAX_PX = 128;
const CLICK_SUPPRESS_MS = 320;

export function resolveSwipeOffset(dx: number): number {
  if (!Number.isFinite(dx) || dx === 0) return 0;
  const abs = Math.abs(dx);
  const clamped =
    abs <= SWIPE_TRIGGER_PX
      ? abs
      : SWIPE_TRIGGER_PX +
        (SWIPE_MAX_PX - SWIPE_TRIGGER_PX) * (1 - Math.exp(-(abs - SWIPE_TRIGGER_PX) / 60));
  return dx > 0 ? clamped : -clamped;
}

export function resolveSwipeCommit(dx: number): "left" | "right" | null {
  if (!Number.isFinite(dx)) return null;
  if (dx <= -SWIPE_TRIGGER_PX) return "left";
  if (dx >= SWIPE_TRIGGER_PX) return "right";
  return null;
}

interface SwipeGesture {
  startX: number;
  startY: number;
  axis: "horizontal" | "vertical" | null;
  dx: number;
  crossed: boolean;
}

// Left swipe toggles Favorite, right swipe queues Play next.
// Non-passive touchmove yields horizontal drags on Android without blocking vertical scroll.
export function SwipeRow({
  enabled = true,
  favorite,
  trackTitle,
  onFavorite,
  onPlayNext,
  className = "",
  children,
}: {
  enabled?: boolean;
  favorite: boolean;
  trackTitle: string;
  onFavorite: () => void;
  onPlayNext: () => void;
  className?: string;
  children: ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const foregroundRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<SwipeGesture | null>(null);
  const suppressClickUntilRef = useRef(0);
  const callbacksRef = useRef({ onFavorite, onPlayNext });
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keep latest row action callbacks reachable from touch listeners without rebinding
  useEffect(() => {
    callbacksRef.current = { onFavorite, onPlayNext };
  }, [onFavorite, onPlayNext]);
  const [reveal, setReveal] = useState<"none" | "left" | "right">("none");
  const [armed, setArmed] = useState(false);

  const paintOffset = (offset: number, animate: boolean) => {
    const fg = foregroundRef.current;
    if (!fg) return;
    fg.style.transition = animate ? "transform 220ms cubic-bezier(0.23, 1, 0.32, 1)" : "none";
    fg.style.transform = offset === 0 ? "" : `translate3d(${offset}px, 0, 0)`;
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- attach non-passive touchmove listener so horizontal row swipes intercept cleanly on Android Chromium
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !enabled) return;

    let currentReveal: "none" | "left" | "right" = "none";
    let currentArmed = false;

    const reset = (animate = true) => {
      gestureRef.current = null;
      if (currentReveal !== "none") {
        currentReveal = "none";
        setReveal("none");
      }
      if (currentArmed) {
        currentArmed = false;
        setArmed(false);
      }
      paintOffset(0, animate);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        reset(true);
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      gestureRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        axis: null,
        dx: 0,
        crossed: false,
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      const g = gestureRef.current;
      if (!g) return;
      if (event.touches.length !== 1) {
        reset(true);
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - g.startX;
      const dy = touch.clientY - g.startY;
      if (g.axis === null) {
        if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > SWIPE_ACTIVATE_SLOP) {
          g.axis = "vertical";
          return;
        }
        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > SWIPE_ACTIVATE_SLOP) {
          g.axis = "horizontal";
        } else {
          return;
        }
      }
      if (g.axis !== "horizontal") return;
      if (event.cancelable) event.preventDefault();
      g.dx = dx;
      const offset = resolveSwipeOffset(dx);
      const nextReveal = dx < 0 ? "left" : dx > 0 ? "right" : "none";
      const isArmed = resolveSwipeCommit(dx) !== null;
      if (isArmed && !g.crossed) {
        g.crossed = true;
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          navigator.vibrate(10);
        }
      } else if (!isArmed) {
        g.crossed = false;
      }
      if (nextReveal !== currentReveal) {
        currentReveal = nextReveal;
        setReveal(nextReveal);
      }
      if (isArmed !== currentArmed) {
        currentArmed = isArmed;
        setArmed(isArmed);
      }
      paintOffset(offset, false);
    };

    const finish = (cancelled: boolean) => {
      const g = gestureRef.current;
      if (!g) return;
      if (g.axis === "horizontal") {
        suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
        const commit = cancelled ? null : resolveSwipeCommit(g.dx);
        if (commit === "left") callbacksRef.current.onFavorite();
        else if (commit === "right") callbacksRef.current.onPlayNext();
      }
      reset(true);
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);
    const onClickCapture = (event: MouseEvent) => {
      if (performance.now() <= suppressClickUntilRef.current) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    host.addEventListener("touchstart", onTouchStart, { passive: true });
    host.addEventListener("touchmove", onTouchMove, { passive: false });
    host.addEventListener("touchend", onTouchEnd, { passive: true });
    host.addEventListener("touchcancel", onTouchCancel, { passive: true });
    host.addEventListener("click", onClickCapture, { capture: true });

    return () => {
      host.removeEventListener("touchstart", onTouchStart);
      host.removeEventListener("touchmove", onTouchMove);
      host.removeEventListener("touchend", onTouchEnd);
      host.removeEventListener("touchcancel", onTouchCancel);
      host.removeEventListener("click", onClickCapture, { capture: true });
    };
  }, [enabled]);

  return (
    <div
      ref={hostRef}
      className={
        "swipe-row" +
        (reveal !== "none" ? ` swiping-${reveal}` : "") +
        (armed ? " armed" : "") +
        (className ? ` ${className}` : "")
      }
    >
      {enabled && reveal !== "none" && (
        <div className={"swipe-rail " + reveal} aria-hidden="true">
          {reveal === "right" ? (
            <span className="swipe-action play-next" aria-label={`Play ${trackTitle} next`}>
              <ListStart size={20} />
              <span>Play next</span>
            </span>
          ) : (
            <span
              className="swipe-action favorite"
              aria-label={
                favorite ? `Remove ${trackTitle} from favorites` : `Favorite ${trackTitle}`
              }
            >
              <span>{favorite ? "Unfavorite" : "Favorite"}</span>
              <Heart size={20} fill={favorite ? "none" : "currentColor"} />
            </span>
          )}
        </div>
      )}
      <div ref={foregroundRef} className="swipe-foreground">
        {children}
      </div>
    </div>
  );
}
