import { M3TransportControlsView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

interface NativeM3TransportControlsProps extends SharedViewProps {
  readonly isPlaying: boolean;
  readonly isBuffering: boolean;
  readonly canPrevious: boolean;
  readonly canNext: boolean;
  readonly compact: boolean;
  readonly onPrevious?: () => void;
  readonly onPlayPause?: () => void;
  readonly onNext?: () => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3TransportControlsView: {
      view: M3TransportControlsView;
      props: NativeM3TransportControlsProps;
    };
  }
}

const NativeM3TransportControls = registerView(
  "M3TransportControlsView",
  () => new M3TransportControlsView(),
  {
    ...viewPropsSetters,
    isPlaying: (view, isPlaying) => {
      view.isPlaying = isPlaying;
    },
    isBuffering: (view, isBuffering) => {
      view.isBuffering = isBuffering;
    },
    canPrevious: (view, canPrevious) => {
      view.canPrevious = canPrevious;
    },
    canNext: (view, canNext) => {
      view.canNext = canNext;
    },
    compact: (view, compact) => {
      view.compact = compact;
    },
    onPrevious: (view, onPrevious) => {
      view.setOnPrevious(onPrevious);
    },
    onPlayPause: (view, onPlayPause) => {
      view.setOnPlayPause(onPlayPause);
    },
    onNext: (view, onNext) => {
      view.setOnNext(onNext);
    },
  },
);

/**
 * Native Material 3 Expressive connected transport controls (Previous / Play-Pause / Next)
 * with bouncy weight-squish, shape morphing, and animated icon crossfade.
 */
export function M3TransportControls(props: {
  readonly isPlaying: boolean;
  readonly isBuffering: boolean;
  readonly canPrevious?: boolean;
  readonly canNext: boolean;
  readonly compact?: boolean;
  readonly onPrevious: () => void;
  readonly onPlayPause: () => void;
  readonly onNext: () => void;
  readonly layout?: ViewProps["layout"];
}) {
  return (
    <NativeM3TransportControls
      isPlaying={props.isPlaying}
      isBuffering={props.isBuffering}
      canPrevious={props.canPrevious ?? true}
      canNext={props.canNext}
      compact={props.compact ?? false}
      onPrevious={props.onPrevious}
      onPlayPause={props.onPlayPause}
      onNext={props.onNext}
      layout={{
        height: props.compact ? 62 : 72,
        ...props.layout,
      }}
    />
  );
}
