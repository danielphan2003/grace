import * as Haptics from "expo-haptics";

export function tickLight(): void {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
}

export function impactMedium(): void {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
}

export function selection(): void {
  void Haptics.selectionAsync().catch(() => {});
}
