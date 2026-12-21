import { useMemo } from "react";
import { M3ButtonGroupView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";
import { materialIconGlyph, type MaterialIconName } from "./MaterialIcon.tsx";

export interface M3ButtonGroupItem {
  readonly label?: string;
  readonly icon?: MaterialIconName;
  readonly contentDescription?: string;
}

interface NativeM3ButtonGroupProps extends SharedViewProps {
  readonly labels: string[];
  readonly icons: string[];
  readonly contentDescriptions: string[];
  readonly selectedIndex: number;
  readonly scrollable: boolean;
  readonly onSelectionChange?: (index: number) => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3ButtonGroupView: { view: M3ButtonGroupView; props: NativeM3ButtonGroupProps };
  }
}

const NativeM3ButtonGroup = registerView("M3ButtonGroupView", () => new M3ButtonGroupView(), {
  ...viewPropsSetters,
  labels: (view, labels) => {
    view.labels = labels;
  },
  icons: (view, icons) => {
    view.icons = icons;
  },
  contentDescriptions: (view, contentDescriptions) => {
    view.contentDescriptions = contentDescriptions;
  },
  selectedIndex: (view, selectedIndex) => {
    view.selectedIndex = selectedIndex;
  },
  scrollable: (view, scrollable) => {
    view.scrollable = scrollable;
  },
  onSelectionChange: (view, onSelectionChange) => {
    view.setOnSelectionChange(onSelectionChange);
  },
});

/**
 * Stock Material 3 Expressive MaterialButtonToggleGroup with connected button shape morphing.
 */
export function M3ButtonGroup(props: {
  readonly items: ReadonlyArray<M3ButtonGroupItem>;
  readonly selectedIndex: number;
  readonly scrollable?: boolean;
  readonly onSelect: (index: number) => void;
  readonly layout?: ViewProps["layout"];
}) {
  const labels = useMemo(() => props.items.map((item) => item.label ?? ""), [props.items]);
  const icons = useMemo(
    () => props.items.map((item) => materialIconGlyph(item.icon)),
    [props.items],
  );
  const contentDescriptions = useMemo(
    () => props.items.map((item) => item.contentDescription ?? ""),
    [props.items],
  );

  return (
    <NativeM3ButtonGroup
      labels={labels}
      icons={icons}
      contentDescriptions={contentDescriptions}
      selectedIndex={props.selectedIndex}
      scrollable={props.scrollable ?? false}
      onSelectionChange={props.onSelect}
      layout={{
        height: 48,
        ...props.layout,
      }}
    />
  );
}
