import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

export const PULL_THRESHOLD = 64;
export const MAX_PULL = 96;
export const REFRESH_REST_OFFSET = 52;
const PULL_ACTIVATE_SLOP = 6;
const MIN_REFRESH_MS = 450;
const CLICK_SUPPRESS_MS = 350;
export const PULL_IGNORE_SELECTOR =
  "input,textarea,select,[role=dialog],[role=slider],.sheet,[contenteditable=''],[contenteditable='true']";

export function shouldIgnorePullTarget(target: EventTarget | null): boolean {
  return (
    target !== null &&
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest(PULL_IGNORE_SELECTOR) !== null
  );
}

export function dampPullDistance(deltaY: number): number {
  if (!Number.isFinite(deltaY) || deltaY <= 0) return 0;
  return MAX_PULL * (1 - Math.exp(-deltaY / 110));
}

export function pullProgress(damped: number): number {
  if (!Number.isFinite(damped) || damped <= 0) return 0;
  return Math.min(1, damped / PULL_THRESHOLD);
}

type PullPhase = "idle" | "pulling" | "ready" | "refreshing";

interface PullGesture {
  startX: number;
  startY: number;
  engaged: boolean;
  cancelled: boolean;
  damped: number;
  crossedThreshold: boolean;
}

export function PullToRefresh({
  enabled,
  onRefresh,
  children,
}: {
  enabled: boolean;
  onRefresh: () => Promise<void>;
  children: ReactNode;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const iconRef = useRef<HTMLSpanElement>(null);
  const gestureRef = useRef<PullGesture | null>(null);
  const refreshingRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const settleTimerRef = useRef<number | null>(null);
  const onRefreshRef = useRef(onRefresh);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keep latest refresh callback reachable from touch event handlers without rebinding listeners
  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);
  const [phase, setPhase] = useState<PullPhase>("idle");

  const paintIndicator = (damped: number, animate: boolean) => {
    const indicator = indicatorRef.current;
    const icon = iconRef.current;
    if (!indicator) return;
    const progress = pullProgress(damped);
    indicator.style.transition = animate
      ? "transform 240ms cubic-bezier(0.23, 1, 0.32, 1), opacity 180ms ease-out"
      : "none";
    indicator.style.transform = `translate(-50%, ${damped - 44}px) scale(${0.65 + 0.35 * progress})`;
    indicator.style.opacity = damped > 2 ? String(Math.min(1, progress * 1.15)) : "0";
    if (icon) {
      icon.style.transform = refreshingRef.current ? "" : `rotate(${progress * 270}deg)`;
    }
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- attach non-passive touch listeners so downward pulls at scrollTop 0 intercept cleanly without hurting momentum scrolling
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !enabled) return;

    const getScroller = () => host.querySelector<HTMLElement>(".scroll");

    const onTouchStart = (event: TouchEvent) => {
      if (refreshingRef.current || event.touches.length !== 1) return;
      if (shouldIgnorePullTarget(event.target)) return;
      const scroller = getScroller();
      if (!scroller || scroller.scrollTop > 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      gestureRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        engaged: false,
        cancelled: false,
        damped: 0,
        crossedThreshold: false,
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.cancelled || refreshingRef.current) return;
      if (event.touches.length !== 1) {
        gesture.cancelled = true;
        paintIndicator(0, true);
        setPhase("idle");
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      const scroller = getScroller();

      if (!gesture.engaged) {
        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > PULL_ACTIVATE_SLOP) {
          gesture.cancelled = true;
          return;
        }
        if (dy < -PULL_ACTIVATE_SLOP || !scroller || scroller.scrollTop > 1) {
          gesture.cancelled = true;
          return;
        }
        if (dy <= PULL_ACTIVATE_SLOP) return;
        gesture.engaged = true;
      }

      if (event.cancelable) event.preventDefault();
      const damped = dampPullDistance(dy);
      gesture.damped = damped;
      const isReady = damped >= PULL_THRESHOLD;
      if (isReady && !gesture.crossedThreshold) {
        gesture.crossedThreshold = true;
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          navigator.vibrate(10);
        }
      } else if (!isReady) {
        gesture.crossedThreshold = false;
      }
      paintIndicator(damped, false);
      setPhase(isReady ? "ready" : "pulling");
    };

    const finish = (cancelled: boolean) => {
      const gesture = gestureRef.current;
      gestureRef.current = null;
      if (!gesture || !gesture.engaged || refreshingRef.current) return;

      if (!cancelled && gesture.damped >= PULL_THRESHOLD) {
        suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
        refreshingRef.current = true;
        setPhase("refreshing");
        paintIndicator(REFRESH_REST_OFFSET, true);
        const startedAt = performance.now();
        void Promise.resolve(onRefreshRef.current())
          .catch(() => undefined)
          .finally(() => {
            const elapsed = performance.now() - startedAt;
            const delay = Math.max(0, MIN_REFRESH_MS - elapsed);
            if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
            settleTimerRef.current = window.setTimeout(() => {
              settleTimerRef.current = null;
              refreshingRef.current = false;
              setPhase("idle");
              paintIndicator(0, true);
            }, delay);
          });
      } else {
        suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS;
        setPhase("idle");
        paintIndicator(0, true);
      }
    };

    const onClickCapture = (event: MouseEvent) => {
      if (performance.now() <= suppressClickUntilRef.current) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);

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
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    };
  }, [enabled]);

  return (
    <div ref={hostRef} className="pull-refresh-host">
      <div
        ref={indicatorRef}
        className={"pull-refresh-indicator" + (phase !== "idle" ? " active" : "")}
        data-phase={phase}
        aria-hidden={phase !== "refreshing"}
        role={phase === "refreshing" ? "status" : undefined}
      >
        <span
          ref={iconRef}
          className={"pull-refresh-icon" + (phase === "refreshing" ? " spinning" : "")}
        >
          <RefreshCw />
        </span>
      </div>
      {children}
    </div>
  );
}
