import { PlayerNavBarView, type PlayerNavBarItemData } from "app-graceuikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";
import { materialIconGlyph, type MaterialIconName } from "./MaterialIcon.tsx";

type LayoutStyle = SharedViewProps["layout"];
type ViewStyle = SharedViewProps["style"];

interface NativeProps extends SharedViewProps {
  readonly items: PlayerNavBarItemData[];
  readonly selectedIndex: number;
  readonly onSelect: (index: number) => void;
  readonly onReselect?: (index: number) => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    PlayerNavBarView: { view: PlayerNavBarView; props: NativeProps };
  }
}

const NativePlayerNavBar = registerView("PlayerNavBarView", () => new PlayerNavBarView(), {
  ...viewPropsSetters,
  items: (view, items) => {
    view.items = items;
  },
  selectedIndex: (view, index) => {
    view.selectedIndex = index;
  },
  onSelect: (view, listener) => {
    view.setOnSelect(listener);
  },
  onReselect: (view, listener) => {
    view.setOnReselect(listener);
  },
});

export interface PlayerNavBarItem {
  readonly id: string;
  readonly label: string;
  readonly icon: MaterialIconName;
  readonly activeBadgeIcon?: MaterialIconName;
  readonly accessibilityLabel?: string;
}

export const PLAYER_NAV_BAR_HEIGHT = 54;
const PLAYER_NAV_BAR_SLOT_PITCH = 60;
const PLAYER_NAV_BAR_HORIZONTAL_PAD = 7;

export function computePlayerNavBarWidth(itemCount: number): number {
  const count = Math.max(1, itemCount);
  return count * PLAYER_NAV_BAR_SLOT_PITCH + PLAYER_NAV_BAR_HORIZONTAL_PAD * 2;
}

export function PlayerNavBar(props: {
  readonly items: ReadonlyArray<PlayerNavBarItem>;
  readonly selectedIndex: number;
  readonly onSelect: (index: number) => void;
  readonly onReselect?: (index: number) => void;
  readonly style?: ViewStyle;
  readonly layout?: LayoutStyle;
}): React.JSX.Element {
  return (
    <NativePlayerNavBar
      items={props.items.map((item) => ({
        id: item.id,
        label: item.label,
        glyph: materialIconGlyph(item.icon),
        activeBadgeGlyph: materialIconGlyph(item.activeBadgeIcon),
        contentDescription: item.accessibilityLabel ?? item.label,
      }))}
      selectedIndex={props.selectedIndex}
      onSelect={props.onSelect}
      onReselect={props.onReselect}
      style={props.style}
      layout={{
        width: computePlayerNavBarWidth(props.items.length),
        height: PLAYER_NAV_BAR_HEIGHT,
        ...props.layout,
      }}
    />
  );
}
