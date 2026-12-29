import {
  clampUnit,
  computeMiniExpandProgress,
  computeSheetMorphFrame,
  createGestureVelocityTracker,
  resolveExpansionSettle,
  resolveMiniPanAxis,
} from "@grace/client-runtime";
import { useLayoutEffect, useRef } from "react";

function controller(
  root: HTMLElement,
  initial: boolean,
  onTransitionChange?: (animating: boolean) => void,
) {
  const mini = root.querySelector<HTMLElement>(".mini")!;
  const miniSkin = root.querySelector<HTMLElement>(".mini-skin");
  const sheetBg = root.querySelector<HTMLElement>(".sheet-bg");
  const expanded = root.querySelector<HTMLElement>(".expanded")!;
  const art = root.querySelector<HTMLElement>(".artwork")!;
  const slot = root.querySelector<HTMLElement>(".spot")!;
  const thumb = root.querySelector<HTMLElement>(".mini-space")!;
  const peekViewport = root.querySelector<HTMLElement>(".mini-peek-viewport");
  let progress = Number(initial),
    goal = progress,
    velocity = 0,
    frame = 0;
  let miniTop = 1;
  let paint = () => {};
  let lastAnimating = false;
  const setAnimating = (next: boolean) => {
    if (lastAnimating === next) return;
    lastAnimating = next;
    if (next) root.dataset.animating = "true";
    else delete root.dataset.animating;
    onTransitionChange?.(next);
  };
  const clearMiniTranslate = () => {
    mini.style.removeProperty("translate");
    if (miniSkin) miniSkin.style.removeProperty("translate");
    art.style.removeProperty("translate");
    if (peekViewport) {
      peekViewport.style.opacity = "0";
      peekViewport.style.visibility = "hidden";
    }
  };
  const measure = () => {
    const box = root.getBoundingClientRect();
    const large = slot.getBoundingClientRect();
    const small = thumb.getBoundingClientRect();
    const start = mini.offsetTop;
    miniTop = Math.max(1, start);
    const dx = small.left - large.left;
    const top = large.top - expanded.getBoundingClientRect().top;
    const dy = start + small.top - mini.getBoundingClientRect().top - top;
    const scale = small.width / Math.max(1, large.width);
    art.style.width = large.width + "px";
    art.style.left = large.left - box.left + "px";
    art.style.top = top + "px";
    paint = () => {
      const p = clampUnit(progress);
      const q = 1 - p;
      const morph = computeSheetMorphFrame(p, miniTop);
      if (p > 0.001) clearMiniTranslate();
      if (sheetBg) {
        sheetBg.style.transform = "translate3d(0," + morph.sheetTop + "px,0)";
        sheetBg.style.opacity = String(morph.sheetAlpha);
        const corner = morph.sheetCornerRadius + "px";
        sheetBg.style.borderTopLeftRadius = corner;
        sheetBg.style.borderTopRightRadius = corner;
      }
      if (miniSkin) {
        miniSkin.style.transform = "translate3d(0," + -miniTop * p + "px,0)";
        miniSkin.style.opacity = String(morph.miniAlpha);
        miniSkin.style.visibility = morph.miniAlpha <= 0.005 ? "hidden" : "visible";
      }
      const s = scale + (1 - scale) * p;
      art.style.transform = "translate3d(" + dx * q + "px," + dy * q + "px,0) scale(" + s + ")";
      art.style.borderRadius = (13 * q + 22 * p) / Math.max(0.05, s) + "px";
      mini.style.transform = "translate3d(0," + -miniTop * p + "px,0)";
      mini.style.opacity = String(morph.miniAlpha);
      expanded.style.transform =
        "translate3d(0," + (morph.sheetTop + morph.contentSlideY) + "px,0)";
      expanded.style.opacity = String(morph.contentAlpha);
      art.style.pointerEvents = p === 1 ? "auto" : "none";
    };
    paint();
  };
  const observer = new ResizeObserver(measure);
  observer.observe(root);
  observer.observe(slot);
  observer.observe(mini);
  measure();
  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
  };
  const settle = (open: boolean, speedPxPerSec = 0) => {
    stop();
    goal = Number(open);
    velocity = -speedPxPerSec / miniTop;
    if (
      matchMedia("(prefers-reduced-motion: reduce)").matches ||
      Math.abs(goal - progress) < 0.001
    ) {
      progress = goal;
      paint();
      setAnimating(false);
      return;
    }
    setAnimating(true);
    let last = performance.now();
    const step = (time: number) => {
      const dt = Math.max(0, Math.min(0.032, (time - last) / 1000));
      last = time;
      // Critically damped spring, with position and velocity in fractions of travel.
      const k = 20,
        delta = progress - goal,
        v = velocity + k * delta;
      const decay = Math.exp(-k * dt);
      progress = goal + (delta + v * dt) * decay;
      velocity = (velocity - k * v * dt) * decay;
      if (Math.abs(progress - goal) < 0.0005 && Math.abs(velocity) < 0.02) {
        progress = goal;
        frame = 0;
        paint();
        setAnimating(false);
      } else {
        paint();
        frame = requestAnimationFrame(step);
      }
    };
    frame = requestAnimationFrame(step);
  };
  return {
    settle,
    get open() {
      return goal === 1;
    },
    get progress() {
      return progress;
    },
    drag: (start: number, dy: number) => {
      stop();
      setAnimating(true);
      progress = clampUnit(
        dy < 0 ? start + computeMiniExpandProgress(dy, miniTop) : start - dy / miniTop,
      );
      paint();
    },
    dispose: () => {
      observer.disconnect();
      stop();
      setAnimating(false);
    },
  };
}

interface Gesture {
  id: number;
  x: number;
  y: number;
  start: number;
  moving: boolean;
  horizontal: boolean;
  art: boolean;
  tracker: ReturnType<typeof createGestureVelocityTracker>;
}
export function usePlayerMotion(
  mobile: boolean,
  full: boolean,
  onOpen: () => void,
  onClose: () => void,
  onQueue: () => void,
  skip: (forward: boolean) => void,
  onTransitionChange?: (animating: boolean) => void,
) {
  const root = useRef<HTMLElement>(null);
  const motion = useRef<ReturnType<typeof controller> | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppress = useRef(false);
  const transitionCb = useRef(onTransitionChange);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- keep latest transition callback without restarting the motion controller
  useLayoutEffect(() => {
    transitionCb.current = onTransitionChange;
  }, [onTransitionChange]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- measure both artwork slots and maintain an interruptible GPU-composited animation across viewport changes
  useLayoutEffect(() => {
    if (!mobile) {
      transitionCb.current?.(false);
      return;
    }
    const control = controller(root.current!, full, (anim) => transitionCb.current?.(anim));
    motion.current = control;
    return () => {
      control.dispose();
      motion.current = null;
    };
  }, [mobile]);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize tap and browser history transitions with the current animation target
  useLayoutEffect(() => {
    if (motion.current && motion.current.open !== full) motion.current.settle(full);
  }, [full]);
  const finish = (e: React.PointerEvent<HTMLElement>, cancel: boolean) => {
    const drag = gesture.current;
    if (!drag || drag.id !== e.pointerId) return;
    gesture.current = null;
    if (!drag.moving) return;
    suppress.current = true;
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    const control = motion.current;
    if (drag.horizontal) {
      if (!cancel && drag.art && Math.abs(dx) > 65) skip(dx < 0);
    } else if (control) {
      const { vy } = cancel ? { vy: 0 } : drag.tracker.velocity(e.timeStamp);
      const { open, openQueue } = cancel
        ? { open: full, openQueue: false }
        : resolveExpansionSettle(control.progress, vy, full, dy);
      control.settle(open, cancel ? 0 : vy);
      if (!cancel && openQueue) onQueue();
      else if (open !== full) (open ? onOpen : onClose)();
    }
  };
  return {
    ref: root,
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (!e.isPrimary || e.button !== 0 || !(e.target instanceof Element)) return;
      suppress.current = false;
      if (e.target.closest(".sheet,[role=slider],button:not(.open),input")) return;
      const art = !!e.target.closest(".artwork");
      if (!mobile && !art) return;
      const tracker = createGestureVelocityTracker(90);
      tracker.reset(e.clientX, e.clientY, e.timeStamp);
      gesture.current = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        start: motion.current?.progress ?? 1,
        moving: false,
        horizontal: false,
        art,
        tracker,
      };
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const drag = gesture.current;
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y;
      if (!drag.moving) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 5) return;
        drag.horizontal = resolveMiniPanAxis(dx, dy) === "horizontal";
        drag.moving = true;
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      if (drag.horizontal) return;
      drag.tracker.push(e.clientX, e.clientY, e.timeStamp);
      motion.current?.drag(drag.start, dy);
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => finish(e, false),
    onPointerCancel: (e: React.PointerEvent<HTMLElement>) => finish(e, true),
    onClickCapture: (e: React.MouseEvent<HTMLElement>) => {
      if (suppress.current && e.detail) {
        suppress.current = false;
        e.stopPropagation();
        e.preventDefault();
      }
    },
  };
}
