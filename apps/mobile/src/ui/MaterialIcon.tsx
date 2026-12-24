import { M3IconView } from "app-graceuikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

interface NativeM3IconProps extends SharedViewProps {
  readonly glyph: string;
  readonly iconSize: number;
  readonly color: string;
  readonly contentDescription: string;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3IconView: { view: M3IconView; props: NativeM3IconProps };
  }
}

const NativeM3Icon = registerView("M3IconView", () => new M3IconView(), {
  ...viewPropsSetters,
  glyph: (view, glyph) => {
    view.glyph = glyph;
  },
  iconSize: (view, iconSize) => {
    view.iconSize = iconSize;
  },
  color: (view, color) => {
    view.color = color;
  },
  contentDescription: (view, contentDescription) => {
    view.contentDescription = contentDescription;
  },
});

const MATERIAL_ICONS = {
  add: "\ue145",
  album: "\ue019",
  arrow_back: "\ue5c4",
  arrow_forward: "\ue5c8",
  auto_awesome: "\ue65f",
  bar_chart: "\ue26b",
  bedtime: "\uef44",
  bookmark_add: "\ue598",
  check: "\ue5ca",
  chevron_right: "\ue5cc",
  cleaning_services: "\uf0ff",
  clear_all: "\ue0b8",
  close: "\ue5cd",
  cloud_off: "\ue2c1",
  contrast: "\ueb37",
  create_new_folder: "\ue2cc",
  delete_outline: "\ue92e",
  dns: "\ue875",
  download: "\uf090",
  downloading: "\uf001",
  drag_handle: "\ue25d",
  edit: "\ue3c9",
  error_outline: "\ue001",
  favorite: "\ue87d",
  favorite_border: "\ue87e",
  folder: "\ue2c7",
  folder_open: "\ue2c8",
  forward_10: "\ue056",
  graphic_eq: "\ue1b8",
  headphones: "\uf01f",
  hearing: "\ue023",
  key: "\ue73c",
  keyboard_arrow_down: "\ue313",
  keyboard_arrow_up: "\ue316",
  location_on: "\ue0c8",
  lock: "\ue897",
  logout: "\ue9ba",
  lyrics: "\uec0b",
  more_horiz: "\ueae1",
  music_note: "\ue405",
  offline_pin: "\ue90a",
  open_in_browser: "\ue89d",
  pause: "\ue034",
  person: "\ue7fd",
  play_arrow: "\ue037",
  playlist_add: "\ue03b",
  playlist_play: "\ue05f",
  public: "\ue80b",
  qr_code_2: "\ue00a",
  radio: "\ue03e",
  refresh: "\ue5d5",
  remove: "\ue15b",
  repeat: "\ue040",
  repeat_one: "\ue041",
  replay_10: "\ue059",
  search: "\ue8b6",
  settings: "\ue8b8",
  shuffle: "\ue043",
  signal_cellular_alt: "\ue202",
  skip_next: "\ue044",
  skip_previous: "\ue045",
  smartphone: "\ue32c",
  sort: "\ue164",
  speed: "\ue9e4",
  sync: "\ue627",
  tune: "\ue429",
  vpn_key: "\ue0da",
} as const;

export type MaterialIconName = keyof typeof MATERIAL_ICONS;

export function materialIconGlyph(name: MaterialIconName | undefined): string {
  return name ? MATERIAL_ICONS[name] : "";
}

/**
 * Decorative Material Symbols Rounded icon rendered via a native ImageView
 * with IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS so raw PUA glyphs never
 * leak into Android TalkBack trees.
 */
export function MaterialIcon({
  name,
  size = 22,
  color,
  opacity = 1,
}: {
  readonly name: MaterialIconName;
  readonly size?: number;
  readonly color: string;
  readonly opacity?: number;
}) {
  return (
    <NativeM3Icon
      glyph={MATERIAL_ICONS[name]}
      iconSize={size}
      color={color}
      contentDescription=""
      layout={{ width: size, height: size }}
      style={opacity < 1 ? { opacity } : undefined}
    />
  );
}
