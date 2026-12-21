import type { ReactNode } from "react";
import { ScrollView, ScrollViewContent } from "nitro-ui-renderer";
import { useSafeAreaInsets, useTheme } from "./theme.ts";

/**
 * T3-style vertically scrolling page with consistent M3E surface background and safe-area gutters.
 */
export function ScrollPage(props: {
  readonly children: ReactNode;
  readonly gap?: number;
  readonly paddingTop?: number;
  readonly paddingBottom?: number;
  readonly paddingHorizontal?: number;
  readonly background?: string;
  readonly safeArea?: boolean;
}) {
  const theme = useTheme();
  const safeInsets = useSafeAreaInsets();
  const horizontalInset = props.paddingHorizontal ?? 16;
  const left = (props.safeArea === false ? 0 : safeInsets.left) + horizontalInset;
  const right = (props.safeArea === false ? 0 : safeInsets.right) + horizontalInset;
  const bottom = (props.safeArea === false ? 0 : safeInsets.bottom) + (props.paddingBottom ?? 24);

  return (
    <ScrollView layout={{ flex: 1 }} style={{ background: props.background ?? theme.screen }}>
      <ScrollViewContent
        layout={{
          gap: props.gap ?? 16,
          paddingTop: props.paddingTop ?? 12,
          paddingBottom: bottom,
          paddingLeft: left,
          paddingRight: right,
        }}
      >
        {props.children}
      </ScrollViewContent>
    </ScrollView>
  );
}
