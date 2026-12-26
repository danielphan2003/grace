import { Text, type TextProps } from "nitro-ui-renderer";
import { Pressable } from "./Pressable.tsx";
import { copyText, triggerHaptic } from "./uikit.ts";

const noop = () => {};

export function CopyableText(props: {
  readonly children: string;
  readonly copyValue?: string;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly fontSize?: number;
  readonly fontWeight?: TextProps["fontWeight"];
  readonly color?: TextProps["color"];
  readonly lineHeight?: number;
  readonly textAlign?: TextProps["textAlign"];
  readonly numberOfLines?: number;
  readonly ellipsizeMode?: TextProps["ellipsizeMode"];
  readonly layout?: TextProps["layout"];
  readonly style?: TextProps["style"];
  readonly textLayout?: TextProps["layout"];
}) {
  const text = props.copyValue ?? props.children;
  const disabled = props.disabled === true || text.trim().length === 0;
  return (
    <Pressable
      disabled={disabled}
      onPress={props.onPress ?? noop}
      onLongPress={() => {
        triggerHaptic("confirm");
        copyText(text);
      }}
      layout={props.layout ?? { justifyContent: "center" }}
      style={props.style ?? { cornerRadius: 8 }}
    >
      <Text
        fontSize={props.fontSize}
        fontWeight={props.fontWeight}
        color={props.color}
        lineHeight={props.lineHeight}
        textAlign={props.textAlign}
        numberOfLines={props.numberOfLines}
        ellipsizeMode={props.ellipsizeMode}
        layout={props.textLayout}
      >
        {props.children}
      </Text>
    </Pressable>
  );
}
