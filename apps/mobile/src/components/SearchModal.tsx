import { formatDuration, type GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { RefreshCw, Search, Settings, Shuffle, X } from "lucide-react-native";
import { FlatList, Modal, Pressable, Text, TextInput, View } from "react-native";

import { CoverArt } from "./CoverArt.tsx";

export interface SearchModalProps {
  readonly visible: boolean;
  readonly query: string;
  readonly tracks: ReadonlyArray<Track>;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly onChangeQuery: (query: string) => void;
  readonly onSelectTrack: (track: Track, index: number) => void;
  readonly onShuffleAll: () => void;
  readonly onSyncLibrary: () => void;
  readonly onOpenSettings: () => void;
  readonly onClose: () => void;
}

export function SearchModal({
  visible,
  query,
  tracks,
  serverUrl,
  authToken,
  tokens,
  topInset,
  bottomInset,
  onChangeQuery,
  onSelectTrack,
  onShuffleAll,
  onSyncLibrary,
  onOpenSettings,
  onClose,
}: SearchModalProps) {
  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={onClose}>
      <View
        style={{
          flex: 1,
          backgroundColor: "rgba(0, 0, 0, 0.56)",
          paddingTop: topInset + 12,
          paddingBottom: Math.max(bottomInset, 16),
        }}
        className="px-4"
      >
        <View
          style={{ borderColor: tokens.borderStrong, borderWidth: 1 }}
          className="max-h-[82%] overflow-hidden rounded-2xl bg-elevated"
        >
          {/* Command Palette Search Input Row matching T3 Code / Grace Web */}
          <View
            style={{ borderBottomColor: tokens.border, borderBottomWidth: 1 }}
            className="h-13 flex-row items-center px-3.5"
          >
            <Search size={17} color={tokens.inkMuted} strokeWidth={1.9} />
            <TextInput
              value={query}
              onChangeText={onChangeQuery}
              placeholder="Search songs, albums, artists..."
              placeholderTextColor={tokens.inkMuted}
              autoFocus
              returnKeyType="search"
              style={{ color: tokens.ink }}
              className="ml-2.5 flex-1 text-[14px]"
            />
            {query.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                onPress={() => onChangeQuery("")}
                hitSlop={8}
                className="mr-1 h-8 w-8 items-center justify-center rounded-lg active:bg-hover"
              >
                <X size={15} color={tokens.inkMuted} />
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close search"
              onPress={onClose}
              hitSlop={8}
              className="rounded-md bg-surface px-2 py-1"
            >
              <Text className="text-[11px] font-medium text-ink-muted">Close</Text>
            </Pressable>
          </View>

          <FlatList
            data={tracks.slice(0, 40)}
            keyExtractor={(item) => item.id}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ padding: 8 }}
            ListHeaderComponent={
              query.length === 0 ? (
                <View className="mb-2">
                  <Text className="px-2.5 py-1.5 text-xs font-medium text-ink-muted">Actions</Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      onClose();
                      onShuffleAll();
                    }}
                    className="h-11 flex-row items-center rounded-xl px-2.5 active:bg-hover"
                    style={{ gap: 10 }}
                  >
                    <Shuffle size={16} color={tokens.accent} strokeWidth={1.9} />
                    <Text className="text-[13.5px] font-medium text-ink">Shuffle library</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      onClose();
                      onSyncLibrary();
                    }}
                    className="h-11 flex-row items-center rounded-xl px-2.5 active:bg-hover"
                    style={{ gap: 10 }}
                  >
                    <RefreshCw size={16} color={tokens.inkSecondary} strokeWidth={1.9} />
                    <Text className="text-[13.5px] font-medium text-ink">Sync library deltas</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      onClose();
                      onOpenSettings();
                    }}
                    className="h-11 flex-row items-center rounded-xl px-2.5 active:bg-hover"
                    style={{ gap: 10 }}
                  >
                    <Settings size={16} color={tokens.inkSecondary} strokeWidth={1.9} />
                    <Text className="text-[13.5px] font-medium text-ink">Open settings</Text>
                  </Pressable>
                  {tracks.length > 0 ? (
                    <Text className="mt-2 px-2.5 py-1.5 text-xs font-medium text-ink-muted">
                      Songs
                    </Text>
                  ) : null}
                </View>
              ) : undefined
            }
            ListEmptyComponent={
              <View className="items-center py-8">
                <Text className="text-sm text-ink-secondary">No matching songs found.</Text>
              </View>
            }
            renderItem={({ item, index }) => (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  onSelectTrack(item, index);
                  onClose();
                }}
                className="min-h-[52px] flex-row items-center rounded-xl px-2.5 py-1.5 active:bg-hover"
                style={{ gap: 10 }}
              >
                <View
                  style={{ borderColor: tokens.border, borderWidth: 1 }}
                  className="h-9 w-9 shrink-0 overflow-hidden rounded-lg bg-surface"
                >
                  <CoverArt
                    serverUrl={serverUrl}
                    authToken={authToken}
                    coverHash={item.coverHash}
                    seedText={item.album || item.title}
                    size={36}
                    monogramClassName="text-xs"
                  />
                </View>
                <View className="min-w-0 flex-1">
                  <Text numberOfLines={1} className="text-[13.5px] font-medium text-ink">
                    {item.title}
                  </Text>
                  <Text numberOfLines={1} className="text-xs text-ink-secondary">
                    {item.artist} · {item.album}
                  </Text>
                </View>
                <Text className="text-xs text-ink-muted">{formatDuration(item.durationMs)}</Text>
              </Pressable>
            )}
          />
        </View>
      </View>
    </Modal>
  );
}
