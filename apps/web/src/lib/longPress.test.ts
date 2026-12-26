import type { MouseEvent, PointerEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { computePointMenuPlacement, type MenuAnchor } from "../components/Menu.tsx";
import { copyToClipboard, createLongPressHandlers } from "./longPress.ts";

describe("web context menu positioning and long-press", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens point-anchored menus down-and-right from cursor when space allows", () => {
    const placed = computePointMenuPlacement({
      point: { x: 180, y: 200 },
      area: { left: 0, top: 0, width: 1200, height: 800 },
      panel: { width: 260, height: 300 },
      compact: false,
    });
    expect(placed.below).toBe(true);
    expect(placed.left).toBe(true);
    expect(placed.panelX).toBe(158);
    expect(placed.panelY).toBe(178);
  });

  it("flips point-anchored menus cleanly near bottom-right viewport edges", () => {
    const placed = computePointMenuPlacement({
      point: { x: 1120, y: 720 },
      area: { left: 0, top: 0, width: 1200, height: 800 },
      panel: { width: 260, height: 300 },
      compact: false,
    });
    expect(placed.below).toBe(false);
    expect(placed.left).toBe(false);
    expect(placed.panelX).toBeLessThanOrEqual(1200 - 260);
    expect(placed.panelY).toBeLessThanOrEqual(800 - 300);
  });

  it("passes cursor coordinates on mouse right-click and falls back to element on keyboard trigger", () => {
    const received: MenuAnchor[] = [];
    const handlers = createLongPressHandlers((anchor) => received.push(anchor));
    const fakeElement = {} as HTMLElement;
    const pointPreventDefault = vi.fn();
    const keyboardPreventDefault = vi.fn();

    handlers.onContextMenu({
      clientX: 420,
      clientY: 260,
      currentTarget: fakeElement,
      preventDefault: pointPreventDefault,
    } as unknown as MouseEvent<HTMLElement>);

    handlers.onContextMenu({
      clientX: 0,
      clientY: 0,
      currentTarget: fakeElement,
      preventDefault: keyboardPreventDefault,
    } as unknown as MouseEvent<HTMLElement>);

    expect(received).toEqual([{ x: 420, y: 260 }, fakeElement]);
    expect(pointPreventDefault).toHaveBeenCalledOnce();
    expect(keyboardPreventDefault).toHaveBeenCalledOnce();
  });

  it("passes pointer hold coordinates on long-press and cancels when pointer drifts", () => {
    vi.useFakeTimers();
    const received: MenuAnchor[] = [];
    const handlers = createLongPressHandlers((anchor) => received.push(anchor));

    handlers.onPointerDown({
      pointerType: "touch",
      button: 0,
      clientX: 120,
      clientY: 340,
    } as unknown as PointerEvent<HTMLElement>);
    vi.advanceTimersByTime(450);
    expect(received).toEqual([{ x: 120, y: 340 }]);

    const clickPreventDefault = vi.fn();
    const clickStopPropagation = vi.fn();
    handlers.onClickCapture({
      preventDefault: clickPreventDefault,
      stopPropagation: clickStopPropagation,
    } as unknown as MouseEvent<HTMLElement>);
    expect(clickPreventDefault).toHaveBeenCalledOnce();
    expect(clickStopPropagation).toHaveBeenCalledOnce();

    handlers.onPointerDown({
      pointerType: "touch",
      button: 0,
      clientX: 120,
      clientY: 340,
    } as unknown as PointerEvent<HTMLElement>);
    handlers.onPointerMove({
      clientX: 145,
      clientY: 340,
    } as unknown as PointerEvent<HTMLElement>);
    vi.advanceTimersByTime(500);
    expect(received).toHaveLength(1);
  });

  it("copies trimmed text and ignores empty values", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    copyToClipboard("  Grace  ");
    copyToClipboard("   ");

    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith("Grace");
  });

  it("swallows clipboard write rejections", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    expect(() => copyToClipboard("Grace")).not.toThrow();
    expect(writeText).toHaveBeenCalledWith("Grace");
    await Promise.resolve();
  });

  it("stays silent when clipboard access is unavailable", () => {
    vi.stubGlobal("navigator", {});

    expect(() => copyToClipboard("Grace")).not.toThrow();
  });
});
