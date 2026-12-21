import { M3SliderView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

interface NativeM3SliderProps extends SharedViewProps {
  readonly value: number;
  readonly valueFrom: number;
  readonly valueTo: number;
  readonly stepSize: number;
  readonly enabled: boolean;
  readonly showLabel: boolean;
  readonly contentDescription: string;
  readonly valueFormat: string;
  readonly onValueChange?: (value: number) => void;
  readonly onSlidingStart?: () => void;
  readonly onSlidingEnd?: (value: number) => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3SliderView: { view: M3SliderView; props: NativeM3SliderProps };
  }
}

const NativeM3Slider = registerView("M3SliderView", () => new M3SliderView(), {
  ...viewPropsSetters,
  value: (view, value) => {
    view.value = value;
  },
  valueFrom: (view, valueFrom) => {
    view.valueFrom = valueFrom;
  },
  valueTo: (view, valueTo) => {
    view.valueTo = valueTo;
  },
  stepSize: (view, stepSize) => {
    view.stepSize = stepSize;
  },
  enabled: (view, enabled) => {
    view.enabled = enabled;
  },
  showLabel: (view, showLabel) => {
    view.showLabel = showLabel;
  },
  contentDescription: (view, contentDescription) => {
    view.contentDescription = contentDescription;
  },
  valueFormat: (view, valueFormat) => {
    view.valueFormat = valueFormat;
  },
  onValueChange: (view, onValueChange) => {
    view.setOnValueChange(onValueChange);
  },
  onSlidingStart: (view, onSlidingStart) => {
    view.setOnSlidingStart(onSlidingStart);
  },
  onSlidingEnd: (view, onSlidingEnd) => {
    view.setOnSlidingEnd(onSlidingEnd);
  },
});

/**
 * Stock Material 3 Expressive Slider with native thumb morphing and stop indicator.
 */
export function M3Slider(props: {
  readonly value: number;
  readonly min?: number;
  readonly max?: number;
  readonly stepSize?: number;
  readonly enabled?: boolean;
  readonly showLabel?: boolean;
  readonly contentDescription?: string;
  readonly valueFormat?: "clock" | "number" | `waveform:${string}` | `seekbar:${string}`;
  readonly onValueChange?: (value: number) => void;
  readonly onChangeStart?: () => void;
  readonly onChangeFinished?: (value: number) => void;
  readonly layout?: ViewProps["layout"];
}) {
  return (
    <NativeM3Slider
      value={props.value}
      valueFrom={props.min ?? 0}
      valueTo={props.max ?? 1}
      stepSize={props.stepSize ?? 0}
      enabled={props.enabled ?? true}
      showLabel={props.showLabel ?? false}
      contentDescription={props.contentDescription ?? ""}
      valueFormat={props.valueFormat ?? "number"}
      onValueChange={props.onValueChange}
      onSlidingStart={props.onChangeStart}
      onSlidingEnd={props.onChangeFinished}
      layout={{
        height: 48,
        ...props.layout,
      }}
    />
  );
}
