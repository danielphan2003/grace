import type { GraceThemeTokens } from "@grace/client-runtime";
import { ChevronRight } from "lucide-react-native";
import type { ReactNode } from "react";
import { Switch, Text, View } from "react-native";

import { cn } from "../lib/cn.ts";
import { GRACE_SHAPE } from "../lib/typography.ts";
import { RowPressable, type RowPressableHaptic } from "./RowPressable.tsx";

export interface ListSectionProps {
  readonly title?: string;
  readonly titleIcon?: ReactNode;
  readonly trailing?: ReactNode;
  readonly footer?: string;
  readonly className?: string;
  readonly children: ReactNode;
}

export function ListSection({
  title,
  titleIcon,
  trailing,
  footer,
  className,
  children,
}: ListSectionProps) {
  return (
    <View className={cn("gap-2", className)}>
      {title !== undefined ? (
        <View className="flex-row items-center justify-between gap-3 px-4">
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            {titleIcon}
            <Text className="font-grace-medium text-sm text-ink-muted">{title}</Text>
          </View>
          {trailing}
        </View>
      ) : null}

      <View style={{ borderRadius: GRACE_SHAPE.group }} className="overflow-hidden bg-grouped-card">
        {children}
      </View>

      {footer !== undefined ? (
        <Text className="font-grace px-4 text-xs leading-[17px] text-ink-muted">{footer}</Text>
      ) : null}
    </View>
  );
}

export interface ListRowProps {
  readonly leading?: ReactNode;
  readonly title: string;
  readonly subtitle?: string;
  readonly value?: string;
  readonly trailing?: ReactNode;
  readonly showChevron?: boolean;
  readonly showDivider?: boolean;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly haptic?: RowPressableHaptic;
  readonly tokens: GraceThemeTokens;
  readonly accessibilityLabel?: string;
  readonly onPress?: () => void;
}

export function ListRow({
  leading,
  title,
  subtitle,
  value,
  trailing,
  showChevron = false,
  showDivider = false,
  destructive = false,
  disabled = false,
  haptic = "light",
  tokens,
  accessibilityLabel,
  onPress,
}: ListRowProps) {
  const content = (
    <View>
      {showDivider ? (
        <View className={cn("h-[0.5px] bg-edge", leading !== undefined ? "ml-14" : "ml-4")} />
      ) : null}
      <View className="min-h-[56px] flex-row items-center px-4 py-3" style={{ gap: 14 }}>
        {leading !== undefined ? (
          <View className="w-6 shrink-0 items-center justify-center">{leading}</View>
        ) : null}

        <View className="min-w-0 flex-1">
          <Text
            numberOfLines={1}
            className={cn(
              "font-grace-medium text-[15px] leading-[20px]",
              destructive ? "text-red-500" : "text-ink",
            )}
          >
            {title}
          </Text>
          {subtitle !== undefined ? (
            <Text numberOfLines={2} className="font-grace mt-0.5 text-xs text-ink-muted">
              {subtitle}
            </Text>
          ) : null}
        </View>

        {value !== undefined ? (
          <Text numberOfLines={1} className="font-grace max-w-[58%] text-sm text-ink-secondary">
            {value}
          </Text>
        ) : null}

        {trailing}

        {showChevron ? <ChevronRight size={18} color={tokens.inkMuted} strokeWidth={1.9} /> : null}
      </View>
    </View>
  );

  if (onPress === undefined) {
    return <View style={{ opacity: disabled ? 0.5 : 1 }}>{content}</View>;
  }

  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      disabled={disabled}
      haptic={haptic}
      onPress={onPress}
      style={{ opacity: disabled ? 0.5 : 1 }}
    >
      {content}
    </RowPressable>
  );
}

export interface ListSwitchRowProps {
  readonly leading?: ReactNode | undefined;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly value: boolean;
  readonly showDivider?: boolean | undefined;
  readonly tokens: GraceThemeTokens;
  readonly onValueChange: (nextValue: boolean) => void;
}

export function ListSwitchRow({
  leading,
  title,
  subtitle,
  value,
  showDivider = false,
  tokens,
  onValueChange,
}: ListSwitchRowProps) {
  return (
    <ListRow
      {...(leading !== undefined ? { leading } : {})}
      title={title}
      {...(subtitle !== undefined ? { subtitle } : {})}
      showDivider={showDivider}
      tokens={tokens}
      trailing={
        <Switch
          accessibilityLabel={title}
          value={value}
          onValueChange={onValueChange}
          trackColor={{ false: tokens.inkMuted, true: tokens.accent }}
          thumbColor="#ffffff"
        />
      }
    />
  );
}
