import { Text, View } from "nitro-ui-renderer";
import { M3Button } from "./M3Button.tsx";
import { useTheme } from "./theme.ts";
import { triggerHaptic } from "./uikit.ts";

/**
 * Compact header for form bottom sheets. Sits directly beneath the overlaid 36x4dp native drag
 * pill on the exact same artwork-tinted sheet surface, eliminating stacked bars and empty gaps.
 */
export function SheetHeader(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly onClose?: () => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 20,
        paddingRight: 8,
        paddingTop: 22,
        paddingBottom: 6,
        minHeight: 56,
        gap: 8,
      }}
      style={{ background: theme.surfaceContainerLow }}
    >
      <View layout={{ flex: 1, gap: 1 }}>
        <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
          {props.title}
        </Text>
        {props.subtitle ? (
          <Text fontSize={13} color={theme.muted} numberOfLines={1}>
            {props.subtitle}
          </Text>
        ) : null}
      </View>
      {props.onClose ? (
        <M3Button
          variant="icon"
          icon="close"
          iconSize={20}
          contentDescription={`Close ${props.title}`}
          onPress={() => {
            triggerHaptic("selection");
            props.onClose?.();
          }}
        />
      ) : null}
    </View>
  );
}
