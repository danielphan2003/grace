import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import { useColorScheme, useRootContext } from "nitro-ui-renderer";
import {
  buildAndroidNavigationConfigJson,
  buildArtworkPalette,
  buildGraceTheme,
  DEFAULT_GRACE_HUE,
  type GraceTheme,
} from "./materialYou.logic.ts";
import { applyAndroidNavigationStyle, isSystemDark, onAppearanceChange } from "./uikit.ts";

export type GraceAppearancePref = "system" | "light" | "dark";

export const CONTENT_GUTTER = 20;
export const MINI_PLAYER_HEIGHT = 72;

const DEFAULT_THEME = buildGraceTheme(buildArtworkPalette(true, DEFAULT_GRACE_HUE), true);
const ThemeContext = createContext<GraceTheme>(DEFAULT_THEME);

interface NativeAppearanceSnapshot {
  readonly dark: boolean | null;
  readonly revision: number;
}

let appearanceSnapshot: NativeAppearanceSnapshot = { dark: null, revision: 0 };
const appearanceListeners = new Set<() => void>();
let unsubNativeAppearance: (() => void) | null = null;

function subscribeNativeAppearance(listener: () => void): () => void {
  appearanceListeners.add(listener);
  if (unsubNativeAppearance === null) {
    const initial = isSystemDark();
    if (initial !== appearanceSnapshot.dark) {
      appearanceSnapshot = { dark: initial, revision: appearanceSnapshot.revision };
    }
    unsubNativeAppearance = onAppearanceChange((isDark) => {
      appearanceSnapshot = { dark: isDark, revision: appearanceSnapshot.revision + 1 };
      for (const cb of appearanceListeners) cb();
    });
  }
  return () => {
    appearanceListeners.delete(listener);
    if (appearanceListeners.size === 0 && unsubNativeAppearance !== null) {
      unsubNativeAppearance();
      unsubNativeAppearance = null;
    }
  };
}

function getNativeAppearanceSnapshot(): NativeAppearanceSnapshot {
  return appearanceSnapshot;
}

export function ThemeProvider(props: {
  readonly appearance: GraceAppearancePref;
  readonly artworkHue?: number | null;
  readonly children: ReactNode;
}) {
  const systemScheme = useColorScheme();
  const nativeAppearance = useSyncExternalStore(
    subscribeNativeAppearance,
    getNativeAppearanceSnapshot,
  );
  const nativeSystemDark = nativeAppearance.dark ?? systemScheme === "dark";

  const dark =
    props.appearance === "dark" ? true : props.appearance === "light" ? false : nativeSystemDark;
  const effectiveHue =
    typeof props.artworkHue === "number" && Number.isFinite(props.artworkHue)
      ? props.artworkHue
      : DEFAULT_GRACE_HUE;

  const theme = useMemo(() => {
    void nativeAppearance.revision;
    return buildGraceTheme(buildArtworkPalette(dark, effectiveHue), dark);
  }, [dark, effectiveHue, nativeAppearance.revision]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- syncs native Android navigation bar, status bar, and sheet surfaces with the active M3E palette
  useEffect(() => {
    applyAndroidNavigationStyle(buildAndroidNavigationConfigJson(theme));
  }, [theme]);

  return createElement(ThemeContext.Provider, { value: theme }, props.children);
}

export function useTheme(): GraceTheme {
  return useContext(ThemeContext);
}

export interface SafeAreaInsets {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

type RootContext = ReturnType<typeof useRootContext>;

interface RootExternalStore<T> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => T;
}

const insetsStoreCache = new WeakMap<RootContext, RootExternalStore<SafeAreaInsets>>();

function getSafeAreaInsetsStore(root: RootContext): RootExternalStore<SafeAreaInsets> {
  const cached = insetsStoreCache.get(root);
  if (cached) return cached;
  const read = (): SafeAreaInsets => {
    const insets = root.view.safeAreaInsets;
    return {
      top: insets.top,
      bottom: insets.bottom,
      left: insets.left,
      right: insets.right,
    };
  };
  let snapshot = read();
  const listeners = new Set<() => void>();
  let teardown: (() => void) | null = null;
  const emit = (next: SafeAreaInsets) => {
    if (
      next.top === snapshot.top &&
      next.bottom === snapshot.bottom &&
      next.left === snapshot.left &&
      next.right === snapshot.right
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const store: RootExternalStore<SafeAreaInsets> = {
    subscribe: (listener) => {
      listeners.add(listener);
      if (teardown === null) {
        snapshot = read();
        const subSize = root.addOnSizeChangedListener(() => emit(read()));
        const subInsets = root.addOnSafeAreaInsetsChangedListener((next) =>
          emit({
            top: next.top,
            bottom: next.bottom,
            left: next.left,
            right: next.right,
          }),
        );
        teardown = () => {
          subSize.remove();
          subInsets.remove();
        };
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && teardown !== null) {
          teardown();
          teardown = null;
        }
      };
    },
    getSnapshot: () => snapshot,
  };
  insetsStoreCache.set(root, store);
  return store;
}

export function useSafeAreaInsets(): SafeAreaInsets {
  const root = useRootContext();
  const store = getSafeAreaInsetsStore(root);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export interface WindowSize {
  readonly width: number;
  readonly height: number;
}

const windowSizeStoreCache = new WeakMap<RootContext, RootExternalStore<WindowSize>>();

function getWindowSizeStore(root: RootContext): RootExternalStore<WindowSize> {
  const cached = windowSizeStoreCache.get(root);
  if (cached) return cached;
  const read = (): WindowSize => {
    const frame = root.view.getFrame();
    return {
      width: frame.width > 0 ? frame.width : 412,
      height: frame.height > 0 ? frame.height : 892,
    };
  };
  let snapshot = read();
  const listeners = new Set<() => void>();
  let teardown: (() => void) | null = null;
  const emit = (next: WindowSize) => {
    if (next.width === snapshot.width && next.height === snapshot.height) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const store: RootExternalStore<WindowSize> = {
    subscribe: (listener) => {
      listeners.add(listener);
      if (teardown === null) {
        snapshot = read();
        const sub = root.addOnSizeChangedListener((next) => {
          if (next.width > 0 && next.height > 0) {
            emit({ width: next.width, height: next.height });
          }
        });
        teardown = () => {
          sub.remove();
        };
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && teardown !== null) {
          teardown();
          teardown = null;
        }
      };
    },
    getSnapshot: () => snapshot,
  };
  windowSizeStoreCache.set(root, store);
  return store;
}

export function useWindowSize(): WindowSize {
  const root = useRootContext();
  const store = getWindowSizeStore(root);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
