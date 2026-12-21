import { M3SwitchView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

interface NativeM3SwitchProps extends SharedViewProps {
  readonly checked: boolean;
  readonly enabled: boolean;
  readonly contentDescription: string;
  readonly onCheckedChange?: (checked: boolean) => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3SwitchView: { view: M3SwitchView; props: NativeM3SwitchProps };
  }
}

const NativeM3Switch = registerView("M3SwitchView", () => new M3SwitchView(), {
  ...viewPropsSetters,
  checked: (view, checked) => {
    view.checked = checked;
  },
  enabled: (view, enabled) => {
    view.enabled = enabled;
  },
  contentDescription: (view, contentDescription) => {
    view.contentDescription = contentDescription;
  },
  onCheckedChange: (view, onCheckedChange) => {
    view.setOnCheckedChange(onCheckedChange);
  },
});

/**
 * Stock Material 3 Expressive MaterialSwitch.
 */
export function M3Switch(props: {
  readonly checked: boolean;
  readonly enabled?: boolean;
  readonly contentDescription?: string;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly layout?: ViewProps["layout"];
}) {
  return (
    <NativeM3Switch
      checked={props.checked}
      enabled={props.enabled ?? true}
      contentDescription={props.contentDescription ?? ""}
      onCheckedChange={props.onCheckedChange}
      layout={{
        width: 56,
        height: 48,
        ...props.layout,
      }}
    />
  );
}
