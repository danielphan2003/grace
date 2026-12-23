import { useRef } from "react";
import { Image, ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { type NativeViewHandle, useEntranceSpring } from "../../ui/Motion.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { getBrandMarkLoader } from "../../ui/RemoteImage.tsx";
import { useSafeAreaInsets, useTheme, useWindowSize } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";

export function WelcomeScreen(props: {
  readonly onConnect: () => void;
  readonly onUseLocal: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const windowSize = useWindowSize();
  const contentRef = useRef<NativeViewHandle | null>(null);
  useEntranceSpring(contentRef, { fromY: 18, fromScale: 0.97, duration: 0.36, dampingRatio: 0.9 });

  const brandMark = getBrandMarkLoader();
  const minHeight = Math.max(0, windowSize.height);

  return (
    <ScrollView
      layout={{ flex: 1 }}
      style={{ background: theme.screen }}
      showsVerticalScrollIndicator={false}
    >
      <ScrollViewContent
        layout={{
          alignItems: "center",
          justifyContent: "center",
          minHeight,
          paddingTop: insets.top + 32,
          paddingBottom: insets.bottom + 36,
          paddingLeft: insets.left + 28,
          paddingRight: insets.right + 28,
        }}
      >
        <View
          ref={contentRef}
          layout={{
            width: "100%",
            maxWidth: 400,
            alignItems: "center",
          }}
        >
          <View
            layout={{
              width: 92,
              height: 92,
              alignItems: "center",
              justifyContent: "center",
              marginBottom: 24,
            }}
            style={{
              background: theme.surfaceContainerHigh,
              cornerRadius: 28,
            }}
          >
            <Image image={brandMark} resizeMode="contain" layout={{ width: 64, height: 64 }} />
          </View>

          <Text
            fontSize={32}
            lineHeight={39}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={0}
            textAlign="center"
          >
            Welcome to Grace
          </Text>

          <Text
            fontSize={16}
            lineHeight={23}
            color={theme.muted}
            numberOfLines={0}
            textAlign="center"
            layout={{ marginTop: 12, maxWidth: 272 }}
          >
            Stream from your Grace server, or listen to on-device music offline.
          </Text>

          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              props.onConnect();
            }}
            layout={{
              marginTop: 40,
              minHeight: 54,
              alignSelf: "stretch",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              paddingHorizontal: 20,
              paddingVertical: 14,
            }}
            style={{
              background: theme.primary,
              cornerRadius: 18,
            }}
          >
            <Text
              fontSize={17}
              fontWeight="bold"
              color={theme.onPrimary}
              numberOfLines={1}
              textAlign="center"
            >
              Connect to a server
            </Text>
            <MaterialIcon name="arrow_forward" size={19} color={theme.onPrimary} />
          </Pressable>

          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              props.onUseLocal();
            }}
            layout={{
              marginTop: 8,
              minHeight: 48,
              alignSelf: "stretch",
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 16,
              paddingVertical: 10,
            }}
          >
            <View layout={{ alignItems: "center", gap: 2 }}>
              <Text fontSize={15} color={theme.muted} numberOfLines={0} textAlign="center">
                Use on-device library instead
              </Text>
              <View
                layout={{ alignSelf: "stretch", height: 1 }}
                style={{ background: theme.outlineVariant }}
              />
            </View>
          </Pressable>
        </View>
      </ScrollViewContent>
    </ScrollView>
  );
}
