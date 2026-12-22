import { SilentTapZoneView } from "app-graceuikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

type LayoutStyle = SharedViewProps["layout"];
type ViewStyle = SharedViewProps["style"];

interface NativeProps extends SharedViewProps {
  readonly enabled: boolean;
  readonly sideFraction: number;
  readonly onLeftTap?: () => void;
  readonly onRightTap?: () => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    SilentTapZoneView: { view: SilentTapZoneView; props: NativeProps };
  }
}

const NativeSilentTapZone = registerView("SilentTapZoneView", () => new SilentTapZoneView(), {
  ...viewPropsSetters,
  enabled: (view, enabled) => {
    view.enabled = enabled;
  },
  sideFraction: (view, fraction) => {
    view.sideFraction = fraction;
  },
  onLeftTap: (view, listener) => {
    view.setOnLeftTap(listener);
  },
  onRightTap: (view, listener) => {
    view.setOnRightTap(listener);
  },
});

export function SilentTapZone(props: {
  readonly enabled?: boolean;
  readonly sideFraction?: number;
  readonly onLeftTap?: () => void;
  readonly onRightTap?: () => void;
  readonly layout?: LayoutStyle;
  readonly style?: ViewStyle;
}): React.JSX.Element {
  return (
    <NativeSilentTapZone
      {...props}
      enabled={props.enabled ?? true}
      sideFraction={props.sideFraction ?? 0.35}
    />
  );
}
