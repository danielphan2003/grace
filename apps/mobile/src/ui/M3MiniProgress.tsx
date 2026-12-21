import { M3MiniProgressView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

interface NativeM3MiniProgressProps extends SharedViewProps {
  readonly trackId: string;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly playbackSpeed: number;
  readonly active: boolean;
  readonly fillColor: string;
  readonly barColor: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3MiniProgressView: { view: M3MiniProgressView; props: NativeM3MiniProgressProps };
  }
}

const NativeM3MiniProgress = registerView("M3MiniProgressView", () => new M3MiniProgressView(), {
  ...viewPropsSetters,
  trackId: (view, trackId) => {
    view.trackId = trackId;
  },
  positionMs: (view, positionMs) => {
    view.positionMs = positionMs;
  },
  durationMs: (view, durationMs) => {
    view.durationMs = durationMs;
  },
  isPlaying: (view, isPlaying) => {
    view.isPlaying = isPlaying;
  },
  playbackSpeed: (view, playbackSpeed) => {
    view.playbackSpeed = playbackSpeed;
  },
  active: (view, active) => {
    view.active = active;
  },
  fillColor: (view, fillColor) => {
    view.fillColor = fillColor;
  },
  barColor: (view, barColor) => {
    view.barColor = barColor;
  },
});

export function M3MiniProgress(props: {
  readonly trackId: string;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly playbackSpeed: number;
  readonly active: boolean;
  readonly fillColor: string;
  readonly barColor: string;
  readonly layout?: ViewProps["layout"];
}) {
  return (
    <NativeM3MiniProgress
      isUserInteractionEnabled={false}
      trackId={props.trackId}
      positionMs={props.positionMs}
      durationMs={props.durationMs}
      isPlaying={props.isPlaying}
      playbackSpeed={props.playbackSpeed}
      active={props.active}
      fillColor={props.fillColor}
      barColor={props.barColor}
      layout={props.layout}
    />
  );
}
