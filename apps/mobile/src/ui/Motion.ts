import { type RefObject, useEffect } from "react";
import type { Animator, ViewDefinitionMap } from "nitro-ui-renderer";
import type { View } from "nitro-ui-renderer/hybrids";
import { areAnimatorsEnabled } from "./uikit.ts";

export type NativeViewHandle = ViewDefinitionMap["View"]["view"];

/**
 * Material 3 Expressive spring tokens mapped to Nitro UI's native View animator.
 * Strictly honors Android's system reduced-motion setting (`ValueAnimator.areAnimatorsEnabled()`).
 */
export const M3E_MOTION = {
  /** Expressive spatial spring for panels, mini-player entrance, swipe settle. */
  spatial: { duration: 0.42, dampingRatio: 0.8 },
  /** Fast spatial spring for icon/card feedback and tab content shifts. */
  fastSpatial: { duration: 0.28, dampingRatio: 0.84 },
} as const;

export function runSpring(
  view: View | null | undefined,
  changes: () => void,
  options: { readonly duration?: number; readonly dampingRatio?: number } = {},
): Animator | null {
  if (!view) return null;
  if (!areAnimatorsEnabled()) {
    changes();
    return null;
  }
  const animator = view.animateSpring(
    options.duration ?? M3E_MOTION.spatial.duration,
    options.dampingRatio ?? M3E_MOTION.spatial.dampingRatio,
    changes,
  );
  animator.startAnimation();
  return animator;
}

/**
 * Runs a subtle M3E spring entrance (slide + fade) when a view mounts or `triggerKey` changes.
 * Skips animation and restores resting geometry automatically when Android's animator scale is 0.
 */
export function useEntranceSpring(
  ref: RefObject<NativeViewHandle | View | null>,
  options: {
    readonly triggerKey?: string | number;
    readonly fromY?: number;
    readonly fromScale?: number;
    readonly duration?: number;
    readonly dampingRatio?: number;
  } = {},
): void {
  const {
    triggerKey = 0,
    fromY = 14,
    fromScale = 0.97,
    duration = M3E_MOTION.spatial.duration,
    dampingRatio = M3E_MOTION.spatial.dampingRatio,
  } = options;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- drives native spring entrance animation on mount/key change
  useEffect(() => {
    const view = ref.current;
    if (!view) return;
    if (!areAnimatorsEnabled()) {
      view.opacity = 1;
      view.setTranslation(0, 0, 0);
      view.setScale(1, 1, 1);
      return;
    }
    view.opacity = 0;
    view.setTranslation(0, fromY, 0);
    if (fromScale !== 1) {
      view.setScale(fromScale, fromScale, 1);
    }
    const animator = runSpring(
      view,
      () => {
        view.opacity = 1;
        view.setTranslation(0, 0, 0);
        if (fromScale !== 1) {
          view.setScale(1, 1, 1);
        }
      },
      { duration, dampingRatio },
    );
    return () => {
      animator?.stopAnimation(true);
    };
  }, [ref, triggerKey, fromY, fromScale, duration, dampingRatio]);
}
