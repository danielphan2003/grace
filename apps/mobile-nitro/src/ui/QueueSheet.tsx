import { ScrollView, ScrollViewContent, Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceState } from "../state/graceStore.ts";
import { Pressable } from "./Pressable.tsx";
import { CoverArt } from "./RemoteImage.tsx";
import type { GracePalette } from "./theme.ts";

export function QueueSheet(props: {
  readonly palette: GracePalette;
  readonly onClose: () => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();
  const p = props.palette;

  const sheetHeight =
    state.queue.length === 0
      ? 168 + Math.max(insets.bottom, 16)
      : Math.min(520, 112 + Math.max(insets.bottom, 16) + state.queue.length * 66);

  return (
    <View
      layout={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        justifyContent: "flex-end",
      }}
      style={{ background: "#000000A6" }}
    >
      <Pressable onPress={props.onClose} layout={{ flex: 1 }} />
      <View
        layout={{
          height: sheetHeight,
          maxHeight: "75%",
          paddingTop: 14,
          paddingBottom: Math.max(insets.bottom, 16),
          paddingHorizontal: 16,
          gap: 12,
        }}
        style={{ background: p.surfaceElevated, cornerRadius: 20 }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <View layout={{ gap: 2 }}>
            <Text fontSize={18} fontWeight="bold" color={p.ink}>
              Up Next
            </Text>
            <Text fontSize={12} color={p.inkMuted}>
              {`${state.queue.length} ${state.queue.length === 1 ? "track" : "tracks"}${
                state.queueSourceLabel ? ` · ${state.queueSourceLabel}` : ""
              }`}
            </Text>
          </View>
          <View layout={{ flexDirection: "row", gap: 8 }}>
            {state.queue.length > 0 ? (
              <Pressable
                onPress={() => store.clearQueue()}
                layout={{ paddingHorizontal: 12, paddingVertical: 8 }}
                style={{ background: p.surface, cornerRadius: 10 }}
              >
                <Text fontSize={12} fontWeight="semibold" color={p.danger}>
                  Clear
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={props.onClose}
              layout={{ paddingHorizontal: 12, paddingVertical: 8 }}
              style={{ background: p.surface, cornerRadius: 10 }}
            >
              <Text fontSize={12} fontWeight="semibold" color={p.ink}>
                Done
              </Text>
            </Pressable>
          </View>
        </View>

        {state.queue.length === 0 ? (
          <View layout={{ paddingVertical: 28, alignItems: "center" }}>
            <Text fontSize={14} color={p.inkMuted}>
              Queue is empty.
            </Text>
          </View>
        ) : (
          <ScrollView layout={{ flex: 1 }}>
            <ScrollViewContent layout={{ gap: 6, paddingBottom: 8 }}>
              {state.queue.map((track, idx) => {
                const isCurrent = idx === state.queueIndex;
                return (
                  <View
                    key={`${track.id}-${idx}`}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                    }}
                    style={{
                      background: isCurrent ? p.accentSoft : p.surface,
                      cornerRadius: 12,
                    }}
                  >
                    <Pressable
                      onPress={() => store.jumpToQueueIndex(idx)}
                      layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10 }}
                    >
                      <CoverArt
                        url={store.getTrackCoverUrl(track, 128)}
                        label={track.album || track.title}
                        size={40}
                        cornerRadius={6}
                      />
                      <View layout={{ flex: 1, gap: 2 }}>
                        <Text
                          fontSize={14}
                          fontWeight={isCurrent ? "bold" : "medium"}
                          color={isCurrent ? p.accent : p.ink}
                          numberOfLines={1}
                        >
                          {track.title}
                        </Text>
                        <Text fontSize={12} color={p.inkMuted} numberOfLines={1}>
                          {track.artist}
                        </Text>
                      </View>
                    </Pressable>
                    <Pressable
                      onPress={() => store.removeFromQueue(idx)}
                      layout={{
                        width: 34,
                        height: 34,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      style={{ cornerRadius: 17 }}
                    >
                      <Text fontSize={15} color={p.inkMuted}>
                        ✕
                      </Text>
                    </Pressable>
                  </View>
                );
              })}
            </ScrollViewContent>
          </ScrollView>
        )}
      </View>
    </View>
  );
}
