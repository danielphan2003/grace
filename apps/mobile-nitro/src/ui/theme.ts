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
  buildGraceTheme,
  FALLBACK_M3E_PALETTES,
  type GraceTheme,
} from "./materialYou.logic.ts";
import { readSystemColorPalettes } from "./materialYou.ts";
import { applyAndroidNavigationStyle, applyAppearanceMode } from "./uikit.ts";

export type GraceAppearancePref = "system" | "light" | "dark";

export const CONTENT_GUTTER = 16;
export const MINI_PLAYER_HEIGHT = 72;

const DEFAULT_THEME = buildGraceTheme(FALLBACK_M3E_PALETTES.dark, true);
const ThemeContext = createContext<GraceTheme>(DEFAULT_THEME);

export function ThemeProvider(props: {
  readonly appearance: GraceAppearancePref;
  readonly children: ReactNode;
}) {
  const systemScheme = useColorScheme();
  const dark =
    props.appearance === "dark"
      ? true
      : props.appearance === "light"
        ? false
        : systemScheme === "dark";

  const theme = useMemo(() => {
    const palettes = readSystemColorPalettes() ?? FALLBACK_M3E_PALETTES;
    return buildGraceTheme(dark ? palettes.dark : palettes.light, dark);
  }, [dark]);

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
    const sub = root.addOnSizeChangedListener(() => {
      setInsets(read());
    });
    return () => {
      sub.remove();
    };
  }, [root]);

  return insets;
}
