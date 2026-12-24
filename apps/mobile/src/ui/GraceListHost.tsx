import { GraceListHostView } from "app-graceuikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

type LayoutStyle = SharedViewProps["layout"];
type ViewStyle = SharedViewProps["style"];

interface NativeProps extends SharedViewProps {
  readonly showScrollBar: boolean;
  readonly disableOverscroll: boolean;
  readonly reorderable: boolean;
  readonly reorderMinIndex: number;
  readonly refreshEnabled: boolean;
  readonly refreshing: boolean;
  readonly onUserDragStart?: () => void;
  readonly onReorder?: (fromIndex: number, toIndex: number) => void;
  readonly onRefresh?: () => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    GraceListHostView: { view: GraceListHostView; props: NativeProps };
  }
}

const NativeGraceListHost = registerView("GraceListHostView", () => new GraceListHostView(), {
  ...viewPropsSetters,
  showScrollBar: (view, value) => {
    view.showScrollBar = value;
  },
  disableOverscroll: (view, value) => {
    view.disableOverscroll = value;
  },
  reorderable: (view, value) => {
    view.reorderable = value;
  },
  reorderMinIndex: (view, index) => {
    view.reorderMinIndex = index;
  },
  refreshEnabled: (view, value) => {
    view.refreshEnabled = value;
  },
  refreshing: (view, value) => {
    view.refreshing = value;
  },
  onUserDragStart: (view, listener) => {
    view.setOnUserDragStart(listener);
  },
  onReorder: (view, listener) => {
    view.setOnReorder(listener);
  },
  onRefresh: (view, listener) => {
    view.setOnRefresh(listener);
  },
});

export function GraceListHost(props: {
  readonly showScrollBar?: boolean;
  readonly disableOverscroll?: boolean;
  readonly reorderable?: boolean;
  readonly reorderMinIndex?: number;
  readonly refreshEnabled?: boolean;
  readonly refreshing?: boolean;
  readonly onUserDragStart?: () => void;
  readonly onReorder?: (fromIndex: number, toIndex: number) => void;
  readonly onRefresh?: () => void;
  readonly layout?: LayoutStyle;
  readonly style?: ViewStyle;
  readonly children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <NativeGraceListHost
      {...props}
      showScrollBar={props.showScrollBar ?? true}
      disableOverscroll={props.disableOverscroll ?? false}
      reorderable={props.reorderable ?? false}
      reorderMinIndex={props.reorderMinIndex ?? 0}
      refreshEnabled={props.refreshEnabled ?? false}
      refreshing={props.refreshing ?? false}
    />
  );
}
