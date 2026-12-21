import { M3LoadingIndicatorView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

interface NativeM3LoadingIndicatorProps extends SharedViewProps {
  readonly indicatorSize: number;
  readonly contentDescription: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3LoadingIndicatorView: { view: M3LoadingIndicatorView; props: NativeM3LoadingIndicatorProps };
  }
}

const NativeM3LoadingIndicator = registerView(
  "M3LoadingIndicatorView",
  () => new M3LoadingIndicatorView(),
  {
    ...viewPropsSetters,
    indicatorSize: (view, indicatorSize) => {
      view.indicatorSize = indicatorSize;
    },
    contentDescription: (view, contentDescription) => {
      view.contentDescription = contentDescription;
    },
  },
);

/**
 * Stock Material 3 Expressive morphing polygon LoadingIndicator.
 */
export function M3LoadingIndicator(props: {
  readonly size?: number;
  readonly contentDescription?: string;
  readonly layout?: ViewProps["layout"];
}) {
  const size = props.size ?? 40;
  return (
    <NativeM3LoadingIndicator
      indicatorSize={size}
      contentDescription={props.contentDescription ?? ""}
      layout={{
        width: size,
        height: size,
        ...props.layout,
      }}
    />
  );
}
