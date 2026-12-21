import { M3WavyProgressView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

interface NativeM3WavyProgressProps extends SharedViewProps {
  readonly progress: number;
  readonly indeterminate: boolean;
  readonly animating: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3WavyProgressView: { view: M3WavyProgressView; props: NativeM3WavyProgressProps };
  }
}

const NativeM3WavyProgress = registerView("M3WavyProgressView", () => new M3WavyProgressView(), {
  ...viewPropsSetters,
  progress: (view, progress) => {
    view.progress = progress;
  },
  indeterminate: (view, indeterminate) => {
    view.indeterminate = indeterminate;
  },
  animating: (view, animating) => {
    view.animating = animating;
  },
});

/**
 * Stock Material 3 Expressive wavy LinearProgressIndicator.
 * Automatically flattens when paused or when system animators are disabled.
 */
export function M3WavyProgress(props: {
  readonly progress: number;
  readonly indeterminate?: boolean;
  readonly wavy?: boolean;
  readonly layout?: ViewProps["layout"];
}) {
  return (
    <NativeM3WavyProgress
      progress={props.progress}
      indeterminate={props.indeterminate ?? false}
      animating={props.wavy ?? true}
      layout={{
        height: 10,
        ...props.layout,
      }}
    />
  );
}
