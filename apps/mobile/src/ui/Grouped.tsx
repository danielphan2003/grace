import { Children, memo, type ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";
import { MaterialIcon, type MaterialIconName } from "./MaterialIcon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";

const GROUPED_ROW_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 14,
  minHeight: 56,
  paddingLeft: 16,
  paddingRight: 16,
  paddingTop: 12,
  paddingBottom: 12,
} as const;

const TITLE_COLUMN_LAYOUT = { flex: 1, gap: 2 } as const;
const FLEX_ONE_LAYOUT = { flex: 1 } as const;
const DETAIL_LAYOUT = { maxWidth: "42%", flexShrink: 1 } as const;

/**
 * T3-style inset grouped card using Material 3 Expressive 28dp surface containers.
 */
export function GroupedSection(props: {
  readonly title?: string;
  readonly footer?: string;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const rows = Children.toArray(props.children);
  return (
    <View layout={{ gap: 8 }}>
      {props.title === undefined ? null : (
        <Text
          fontSize={13}
          fontWeight="medium"
          color={theme.primary}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {props.title}
        </Text>
      )}
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.surfaceContainer,
          cornerRadius: 24,
        }}
      >
        {rows}
      </View>
      {props.footer === undefined ? null : (
        <Text
          fontSize={12}
          color={theme.muted}
          numberOfLines={0}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {props.footer}
        </Text>
      )}
    </View>
  );
}

export function GroupedDisclosureRow(props: {
  readonly icon?: MaterialIconName;
  readonly title: string;
  readonly subtitle?: string;
  readonly detail?: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const theme = useTheme();
  return (
    <GroupedRow
      icon={props.icon}
      title={props.title}
      subtitle={props.subtitle}
      detail={props.detail ?? (props.expanded ? "Hide" : "Show")}
      onPress={props.onToggle}
      accessory={
        <MaterialIcon
          name={props.expanded ? "keyboard_arrow_up" : "keyboard_arrow_down"}
          size={20}
          color={theme.muted}
        />
      }
    />
  );
}

export const GroupedRow = memo(function GroupedRow(props: {
  readonly icon?: MaterialIconName;
  readonly iconColor?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly detail?: string;
  readonly chevron?: boolean;
  readonly selected?: boolean;
  readonly tint?: string;
  readonly accessory?: ReactNode;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const tint = disabled ? theme.tertiaryText : props.tint;
  const rowStyle = props.selected === true ? { background: theme.secondaryContainer } : undefined;
  const titleColor =
    props.selected === true ? theme.onSecondaryContainer : (tint ?? theme.foreground);
  const iconColor =
    props.selected === true
      ? theme.onSecondaryContainer
      : disabled
        ? theme.tertiaryText
        : (props.iconColor ?? tint ?? theme.muted);
  const secondaryColor =
    props.selected === true
      ? theme.onSecondaryContainer
      : disabled
        ? theme.tertiaryText
        : theme.muted;

  const labelContent = (
    <>
      {props.icon === undefined ? null : (
        <MaterialIcon name={props.icon} size={22} color={iconColor} />
      )}
      {props.subtitle === undefined ? (
        <Text fontSize={15} color={titleColor} numberOfLines={1} layout={FLEX_ONE_LAYOUT}>
          {props.title}
        </Text>
      ) : (
        <View layout={TITLE_COLUMN_LAYOUT}>
          <Text fontSize={15} color={titleColor} numberOfLines={1}>
            {props.title}
          </Text>
          <Text fontSize={13} color={secondaryColor} numberOfLines={2}>
            {props.subtitle}
          </Text>
        </View>
      )}
      {props.detail === undefined ? null : (
        <Text fontSize={14} color={secondaryColor} numberOfLines={1} layout={DETAIL_LAYOUT}>
          {props.detail}
        </Text>
      )}
    </>
  );

  if (props.onPress === undefined) {
    return (
      <View layout={GROUPED_ROW_LAYOUT} style={rowStyle}>
        {labelContent}
        {props.accessory ?? null}
        {props.chevron === true ? (
          <MaterialIcon name="chevron_right" size={20} color={theme.muted} />
        ) : null}
      </View>
    );
  }
  if (props.accessory !== undefined) {
    return (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingRight: 16,
          minHeight: 56,
        }}
        style={rowStyle}
      >
        <Pressable
          onPress={props.onPress}
          disabled={disabled}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 14,
            minHeight: 56,
            paddingLeft: 16,
            paddingRight: 12,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          {labelContent}
        </Pressable>
        {props.accessory}
        {props.chevron === true ? (
          <MaterialIcon name="chevron_right" size={20} color={theme.muted} />
        ) : null}
      </View>
    );
  }
  return (
    <Pressable
      onPress={props.onPress}
      disabled={disabled}
      layout={GROUPED_ROW_LAYOUT}
      style={rowStyle}
    >
      {labelContent}
      {props.chevron === true ? (
        <MaterialIcon name="chevron_right" size={20} color={theme.muted} />
      ) : null}
    </Pressable>
  );
});
