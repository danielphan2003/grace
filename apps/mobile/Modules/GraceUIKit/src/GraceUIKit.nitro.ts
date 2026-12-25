import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/GraceUIKit";

export interface GraceMenuItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly icon: string;
  readonly checked: boolean;
  readonly destructive: boolean;
  readonly disabled: boolean;
  readonly section: string;
}

@Android({ language: "kotlin", implementation: { className: "HybridGraceUIKit" } })
export declare class GraceUIKit extends HybridObject {
  public constructor();

  setAndroidNavigationStyle(configJson: string): void;
  setAppearanceMode(mode: string): void;
  isSystemDark(): boolean;
  setOnAppearanceChange(listener?: (dark: boolean) => void): void;
  isSystemColorsAvailable(): boolean;
  getSystemColorPalettesJson(): string;
  areAnimatorsEnabled(): boolean;
  dismissKeyboard(): void;
  copyText(text: string): void;
  haptic(kind: string): void;
  setBackGestureHandler(
    enabled: boolean,
    onEvent:
      | ((phase: string, progress: number, swipeEdge: string, touchOffsetY: number) => void)
      | undefined,
  ): void;
  showMenu(title: string, items: GraceMenuItem[], onSelect: (id: string) => void): void;
  startSpring(
    from: number,
    to: number,
    initialVelocity: number,
    stiffness: number,
    dampingRatio: number,
    onFrame: (value: number) => void,
    onComplete?: () => void,
  ): number;
  stopSpring(id: number): void;
}
