import { GraceUIKit, type GraceMenuItem } from "app-graceuikit";
import { materialIconGlyph, type MaterialIconName } from "./MaterialIcon.tsx";

let instance: GraceUIKit | null = null;

function graceUIKit(): GraceUIKit {
  if (instance === null) {
    instance = new GraceUIKit();
  }
  return instance;
}

export type HapticKind = "selection" | "impact" | "confirm" | "reject";

export function triggerHaptic(kind: HapticKind): void {
  try {
    graceUIKit().haptic(kind);
  } catch {
    // Non-fatal in headless or test environments.
  }
}

export function areAnimatorsEnabled(): boolean {
  try {
    return graceUIKit().areAnimatorsEnabled();
  } catch {
    return true;
  }
}

export function applyAndroidNavigationStyle(configJson: string): void {
  try {
    graceUIKit().setAndroidNavigationStyle(configJson);
  } catch {
    // Non-fatal in headless or test environments.
  }
}

export function applyAppearanceMode(mode: "system" | "light" | "dark"): void {
  try {
    graceUIKit().setAppearanceMode(mode);
  } catch {
    // Non-fatal in headless or test environments.
  }
}

export function isSystemDark(): boolean | null {
  try {
    return graceUIKit().isSystemDark();
  } catch {
    return null;
  }
}

export function onAppearanceChange(listener: (isDark: boolean) => void): () => void {
  try {
    graceUIKit().setOnAppearanceChange(listener);
  } catch {
    // Non-fatal in headless or test environments.
  }
  return () => {
    try {
      graceUIKit().setOnAppearanceChange(undefined);
    } catch {
      // Non-fatal in headless or test environments.
    }
  };
}

export function dismissKeyboard(): void {
  try {
    graceUIKit().dismissKeyboard();
  } catch {
    // Non-fatal in headless or test environments.
  }
}

export function copyText(text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  try {
    graceUIKit().copyText(trimmed);
  } catch {
    // Non-fatal in headless or test environments.
  }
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
  try {
    graceUIKit().setBackGestureHandler(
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
    );
  } catch {
    // Non-fatal in headless or test environments.
  }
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
  try {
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
    graceUIKit().showMenu(title, items, onSelect);
  } catch {
    // Non-fatal in headless or test environments.
  }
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
  try {
    const id = graceUIKit().startSpring(
      options.from,
      options.to,
      options.initialVelocity ?? 0,
      options.stiffness ?? 420,
      options.dampingRatio ?? 1,
      options.onFrame,
      options.onComplete,
    );
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      try {
        graceUIKit().stopSpring(id);
      } catch {
        // Non-fatal in headless or test environments.
      }
    };
  } catch {
    options.onFrame(options.to);
    options.onComplete?.();
    return () => {};
  }
}
