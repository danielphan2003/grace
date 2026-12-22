import type { ReactNode } from "react";
import { KeyboardInsetView } from "app-graceuikit";
import {
  registerView,
  ScrollView,
  ScrollViewContent,
  type SharedViewProps,
  useKeyboardInset,
  viewPropsSetters,
} from "nitro-ui-renderer";
import { GraceListHost } from "./GraceListHost.tsx";
import { useSafeAreaInsets, useTheme } from "./theme.ts";

interface NativeKeyboardInsetProps extends SharedViewProps {
  readonly children?: ReactNode;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    KeyboardInsetView: { view: KeyboardInsetView; props: NativeKeyboardInsetProps };
  }
}

const NativeKeyboardInset = registerView("KeyboardInsetView", () => new KeyboardInsetView(), {
  ...viewPropsSetters,
});

/**
 * Vertically scrolling page with consistent artwork-tinted surface background,
 * optional sticky sheet header, safe-area gutters, and live IME avoidance.
 */
export function ScrollPage(props: {
  readonly children: ReactNode;
  readonly header?: ReactNode;
  readonly sheet?: boolean;
  readonly gap?: number;
  readonly paddingTop?: number;
  readonly paddingBottom?: number;
  readonly paddingHorizontal?: number;
  readonly background?: string;
  readonly safeArea?: boolean;
  readonly includeTopSafeArea?: boolean;
  readonly showScrollBar?: boolean;
  readonly disableOverscroll?: boolean;
}) {
  const { showScrollBar = props.sheet !== true, disableOverscroll = false } = props;
  const theme = useTheme();
  const safeInsets = useSafeAreaInsets();
  const keyboardInset = useKeyboardInset();
  const horizontalInset = props.paddingHorizontal ?? 16;
  const top =
    (props.includeTopSafeArea === true ? safeInsets.top : 0) +
    (props.paddingTop ?? (props.sheet ? 4 : 12));
  const left = (props.safeArea === false ? 0 : safeInsets.left) + horizontalInset;
  const right = (props.safeArea === false ? 0 : safeInsets.right) + horizontalInset;
  const bottom =
    (props.safeArea === false ? 0 : safeInsets.bottom) +
    keyboardInset +
    (props.paddingBottom ?? (props.sheet ? 18 : 28));
  const background = props.background ?? (props.sheet ? theme.surfaceContainerLow : theme.screen);

  return (
    <NativeKeyboardInset layout={{ flex: 1 }} style={{ background }}>
      {props.header ?? null}
      <GraceListHost
        showScrollBar={showScrollBar}
        disableOverscroll={disableOverscroll}
        layout={{ flex: 1 }}
      >
        <ScrollView
          layout={{ flex: 1 }}
          style={{ background }}
          showsVerticalScrollIndicator={showScrollBar}
        >
          <ScrollViewContent
            layout={{
              gap: props.gap ?? 14,
              paddingTop: top,
              paddingBottom: bottom,
              paddingLeft: left,
              paddingRight: right,
            }}
          >
            {props.children}
          </ScrollViewContent>
        </ScrollView>
      </GraceListHost>
    </NativeKeyboardInset>
  );
}
