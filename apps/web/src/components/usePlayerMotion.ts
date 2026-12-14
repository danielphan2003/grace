import { useLayoutEffect, useRef } from "react";

const clamp = (x: number) => Math.min(1, Math.max(0, x));

function controller(root: HTMLElement, initial: boolean) {
  const mini = root.querySelector<HTMLElement>(".mini")!;
  const expanded = root.querySelector<HTMLElement>(".expanded")!;
  const art = root.querySelector<HTMLElement>(".artwork")!;
  const slot = root.querySelector<HTMLElement>(".spot")!;
  const thumb = root.querySelector<HTMLElement>(".mini-space")!;
  const skin = root.querySelector<HTMLElement>(".skin")!;
  const haze = root.querySelector<HTMLElement>(".haze")!;
  let progress = Number(initial),
    goal = progress,
    velocity = 0,
    frame = 0;
  let distance = 1;
  let paint = () => {};
  const measure = () => {
    const box = root.getBoundingClientRect();
    const large = slot.getBoundingClientRect();
    const small = thumb.getBoundingClientRect();
    const start = mini.offsetTop;
    distance = Math.max(1, start);
    const dx = small.left - large.left;
    const top = large.top - expanded.getBoundingClientRect().top;
    const dy = start + small.top - mini.getBoundingClientRect().top - top;
    const scale = small.width / Math.max(1, large.width);
    const inset = mini.offsetLeft;
    const totalHeight = box.height;
    const height = mini.offsetHeight;
    art.style.width = large.width + "px";
    art.style.left = large.left - box.left + "px";
    art.style.top = top + "px";
    paint = () => {
      const p = clamp(progress),
        q = 1 - p;
      const y = start * q;
      skin.style.transform = "translateY(" + y + "px)";
      skin.style.insetInline = inset * q + "px";
      skin.style.height = height + (totalHeight - height) * p + "px";
      skin.style.borderRadius = 23 * q + "px";
      haze.style.opacity = String(p);
      art.style.transform =
        "translate(" + dx * q + "px," + dy * q + "px) scale(" + (scale + (1 - scale) * p) + ")";
      art.style.borderRadius = 21 - 15 * p + "%";
      mini.style.transform = "translateY(" + -start * p + "px)";
      mini.style.opacity = String(clamp(1 - p * 4));
      expanded.style.transform = "translateY(" + y + "px)";
      expanded.style.opacity = String(clamp((p - 0.12) / 0.65));
      art.style.pointerEvents = p === 1 ? "auto" : "none";
      art.style.setProperty("--heart-opacity", String(clamp((p - 0.65) / 0.35)));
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
  const settle = (open: boolean, speed = 0) => {
    stop();
    goal = Number(open);
    velocity = speed / distance;
    if (
      matchMedia("(prefers-reduced-motion: reduce)").matches ||
      Math.abs(goal - progress) < 0.001
    ) {
      progress = goal;
      paint();
      return;
    }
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
      } else frame = requestAnimationFrame(step);
      paint();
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
      progress = clamp(start - dy / distance);
      paint();
    },
    dispose: () => {
      observer.disconnect();
      stop();
    },
  };
}

interface Gesture {
  id: number;
  x: number;
  y: number;
  last: number;
  time: number;
  speed: number;
  start: number;
  moving: boolean;
  horizontal: boolean;
  art: boolean;
}
export function usePlayerMotion(
  mobile: boolean,
  full: boolean,
  onOpen: () => void,
  onClose: () => void,
  onQueue: () => void,
  skip: (forward: boolean) => void,
) {
  const root = useRef<HTMLElement>(null);
  const motion = useRef<ReturnType<typeof controller> | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppress = useRef(false);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- measure both artwork slots and maintain an interruptible browser animation across viewport changes
  useLayoutEffect(() => {
    if (!mobile) return;
    const control = controller(root.current!, full);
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
      const speed = e.timeStamp - drag.time > 80 ? 0 : drag.speed;
      const open = cancel ? full : Math.abs(speed) > 500 ? speed > 0 : control.progress >= 0.5;
      control.settle(open, cancel ? 0 : speed);
      if (!cancel && full && dy < -66 && open) onQueue();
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
      gesture.current = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        last: e.clientY,
        time: e.timeStamp,
        speed: 0,
        start: motion.current?.progress ?? 1,
        moving: false,
        horizontal: false,
        art,
      };
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const drag = gesture.current;
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y;
      if (!drag.moving) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 5) return;
        drag.horizontal = Math.abs(dx) > Math.abs(dy);
        drag.moving = true;
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      if (drag.horizontal) return;
      const dt = e.timeStamp - drag.time;
      if (dt > 0) drag.speed = ((drag.last - e.clientY) * 1000) / dt;
      drag.last = e.clientY;
      drag.time = e.timeStamp;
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
