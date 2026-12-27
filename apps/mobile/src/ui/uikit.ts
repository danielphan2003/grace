// @effect-diagnostics globalConsole:off -- logs unexpected native GraceUIKit errors outside the Effect runtime.
import { GraceUIKit, type GraceMenuItem } from "app-graceuikit";
import { materialIconGlyph, type MaterialIconName } from "./MaterialIcon.tsx";

let instance: GraceUIKit | null = null;

function graceUIKit(): GraceUIKit {
  if (instance === null) {
    instance = new GraceUIKit();
  }
  return instance;
}

function callGraceUIKit<T>(fallback: T, call: (uikit: GraceUIKit) => T): T {
  try {
    return call(graceUIKit());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // oxlint-disable-next-line grace/no-ad-hoc-errors -- Nitro/TurboModule host throws untyped errors when a native module is absent.
    if (!/native module|not available|not found|TurboModule/i.test(message)) {
      console.error("GraceUIKit native call failed", error);
    }
    return fallback;
  }
}

export type HapticKind = "selection" | "impact" | "confirm" | "reject";

export function triggerHaptic(kind: HapticKind): void {
  callGraceUIKit<void>(undefined, (uikit) => uikit.haptic(kind));
}

export function areAnimatorsEnabled(): boolean {
  return callGraceUIKit(true, (uikit) => uikit.areAnimatorsEnabled());
}

export function applyAndroidNavigationStyle(configJson: string): void {
  callGraceUIKit<void>(undefined, (uikit) => uikit.setAndroidNavigationStyle(configJson));
}

export function applyAppearanceMode(mode: "system" | "light" | "dark"): void {
  callGraceUIKit<void>(undefined, (uikit) => uikit.setAppearanceMode(mode));
}

export function isSystemDark(): boolean | null {
  return callGraceUIKit<boolean | null>(null, (uikit) => uikit.isSystemDark());
}

export function onAppearanceChange(listener: (isDark: boolean) => void): () => void {
  callGraceUIKit<void>(undefined, (uikit) => uikit.setOnAppearanceChange(listener));
  return () => {
    callGraceUIKit<void>(undefined, (uikit) => uikit.setOnAppearanceChange(undefined));
  };
}

export function dismissKeyboard(): void {
  callGraceUIKit<void>(undefined, (uikit) => uikit.dismissKeyboard());
}

export function copyText(text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  callGraceUIKit<void>(undefined, (uikit) => uikit.copyText(trimmed));
}

export type BackGesturePhase = "start" | "progress" | "commit" | "cancel";
export type BackGestureEdge = "left" | "right";

export interface BackGestureEvent {
  readonly phase: BackGesturePhase;
  readonly progress: number;
  readonly swipeEdge: BackGestureEdge;
  readonly touchOffsetY: number;
}

export function setBackGestureHandler(
  enabled: boolean,
  onEvent?: (event: BackGestureEvent) => void,
): void {
  callGraceUIKit<void>(undefined, (uikit) =>
    uikit.setBackGestureHandler(
      enabled,
      onEvent
        ? (phase, progress, swipeEdge, touchOffsetY) => {
            if (
              (phase === "start" ||
                phase === "progress" ||
                phase === "commit" ||
                phase === "cancel") &&
              (swipeEdge === "left" || swipeEdge === "right")
            ) {
              onEvent({ phase, progress, swipeEdge, touchOffsetY });
            }
          }
        : undefined,
    ),
  );
}

export interface NativeMenuAction {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly icon?: MaterialIconName;
  readonly checked?: boolean;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly section?: string;
}

export function showNativeMenu(
  title: string,
  actions: ReadonlyArray<NativeMenuAction>,
  onSelect: (actionId: string) => void,
): void {
  callGraceUIKit<void>(undefined, (uikit) => {
    const items: GraceMenuItem[] = actions.map((action) => ({
      id: action.id,
      title: action.title,
      subtitle: action.subtitle ?? "",
      icon: materialIconGlyph(action.icon),
      checked: action.checked ?? false,
      destructive: action.destructive ?? false,
      disabled: action.disabled ?? false,
      section: action.section ?? "",
    }));
    uikit.showMenu(title, items, onSelect);
  });
}

export function startNativeSpring(options: {
  readonly from: number;
  readonly to: number;
  readonly initialVelocity?: number;
  readonly stiffness?: number;
  readonly dampingRatio?: number;
  readonly onFrame: (value: number) => void;
  readonly onComplete?: () => void;
}): () => void {
  const id = callGraceUIKit<number | null>(null, (uikit) =>
    uikit.startSpring(
      options.from,
      options.to,
      options.initialVelocity ?? 0,
      options.stiffness ?? 420,
      options.dampingRatio ?? 1,
      options.onFrame,
      options.onComplete,
    ),
  );
  if (id === null) {
    options.onFrame(options.to);
    options.onComplete?.();
    return () => {};
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    callGraceUIKit<void>(undefined, (uikit) => uikit.stopSpring(id));
  };
}
