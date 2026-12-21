import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useColorScheme, useRootContext } from "nitro-ui-renderer";
import {
  buildAndroidNavigationConfigJson,
  buildArtworkPalette,
  buildGraceTheme,
  DEFAULT_GRACE_HUE,
  type GraceTheme,
} from "./materialYou.logic.ts";
import {
  applyAndroidNavigationStyle,
  applyAppearanceMode,
  isSystemDark,
  onAppearanceChange,
} from "./uikit.ts";

export type GraceAppearancePref = "system" | "light" | "dark";

export const CONTENT_GUTTER = 20;
export const MINI_PLAYER_HEIGHT = 72;

const DEFAULT_THEME = buildGraceTheme(buildArtworkPalette(true, DEFAULT_GRACE_HUE), true);
const ThemeContext = createContext<GraceTheme>(DEFAULT_THEME);

export function ThemeProvider(props: {
  readonly appearance: GraceAppearancePref;
  readonly artworkHue?: number | null;
  readonly children: ReactNode;
}) {
  const systemScheme = useColorScheme();
  const [nativeSystemDark, setNativeSystemDark] = useState<boolean>(
    () => isSystemDark() ?? systemScheme === "dark",
  );
  const [paletteRevision, setPaletteRevision] = useState(0);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to live Android uiMode night changes dispatched by MainActivity.onConfigurationChanged
  useEffect(() => {
    const current = isSystemDark();
    if (current !== null) {
      setNativeSystemDark(current);
    }
    return onAppearanceChange((isDark) => {
      setNativeSystemDark(isDark);
      setPaletteRevision((rev) => rev + 1);
    });
  }, []);

  const dark =
    props.appearance === "dark" ? true : props.appearance === "light" ? false : nativeSystemDark;
  const effectiveHue =
    typeof props.artworkHue === "number" && Number.isFinite(props.artworkHue)
      ? props.artworkHue
      : DEFAULT_GRACE_HUE;

  const theme = useMemo(() => {
    void paletteRevision;
    return buildGraceTheme(buildArtworkPalette(dark, effectiveHue), dark);
  }, [dark, effectiveHue, paletteRevision]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- syncs native AppCompat night mode with user appearance preference
  useEffect(() => {
    applyAppearanceMode(props.appearance);
  }, [props.appearance]);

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

export function useSafeAreaInsets(): SafeAreaInsets {
  const root = useRootContext();
  const read = (): SafeAreaInsets => {
    const insets = root.view.safeAreaInsets;
    return {
      top: insets.top,
      bottom: insets.bottom,
      left: insets.left,
      right: insets.right,
    };
  };
  const [insets, setInsets] = useState<SafeAreaInsets>(read);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to root view controller resize/inset updates
  useEffect(() => {
    setInsets(read());
    const subSize = root.addOnSizeChangedListener(() => {
      setInsets(read());
    });
    const subInsets = root.addOnSafeAreaInsetsChangedListener((next) => {
      setInsets({
        top: next.top,
        bottom: next.bottom,
        left: next.left,
        right: next.right,
      });
    });
    return () => {
      subSize.remove();
      subInsets.remove();
    };
  }, [root]);

  return insets;
}

export interface WindowSize {
  readonly width: number;
  readonly height: number;
}

export function useWindowSize(): WindowSize {
  const root = useRootContext();
  const read = (): WindowSize => {
    const frame = root.view.getFrame();
    return {
      width: frame.width > 0 ? frame.width : 412,
      height: frame.height > 0 ? frame.height : 892,
    };
  };
  const [size, setSize] = useState<WindowSize>(read);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to root view controller resize updates for responsive layout sizing
  useEffect(() => {
    setSize(read());
    const sub = root.addOnSizeChangedListener((next) => {
      if (next.width > 0 && next.height > 0) {
        setSize({ width: next.width, height: next.height });
      }
    });
    return () => {
      sub.remove();
    };
  }, [root]);

  return size;
}
