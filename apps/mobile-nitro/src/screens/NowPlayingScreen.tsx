import { formatDuration, isOnDemandTrackId } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { ScrollView, ScrollViewContent, Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceClock, useGraceState } from "../state/graceStore.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { CoverArt } from "../ui/RemoteImage.tsx";
import type { GracePalette } from "../ui/theme.ts";

export function NowPlayingScreen(props: {
  readonly palette: GracePalette;
  readonly onOpenAlbum: (album: string) => void;
  readonly onOpenLyrics: () => void;
  readonly onOpenMenu: (track: Track) => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const clock = useGraceClock("timeline");
  const insets = useSafeAreaInsets();
  const p = props.palette;
  const track = state.currentTrack;

  if (!track) {
    return (
      <View
        layout={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 32,
          gap: 10,
        }}
        style={{
          background: {
            type: "linear-gradient",
            colors: [p.bgGradientTop, p.bgGradientBottom],
          },
        }}
      >
        <Text fontSize={20} fontWeight="bold" color={p.ink}>
          Nothing Playing
        </Text>
        <Text fontSize={14} color={p.inkMuted} textAlign="center">
          Pick a track from your library or search On Demand to start listening.
        </Text>
      </View>
    );
  }

  const coverUrl = store.getTrackCoverUrl(track, 640);
  const duration = Math.max(1, state.audio.durationMs || track.durationMs || 1);
  const position = Math.max(0, Math.min(duration, clock.positionMs));
  const progress = position / duration;
  const isFav = state.favoriteIds.has(track.id);
  const isPinned = state.pinnedTrackIds.has(track.id);
  const isOnDemand = isOnDemandTrackId(track.id);
  const odEntry = state.onDemand[track.id];

  const seekStep = (deltaMs: number) => {
    store.seek(Math.max(0, Math.min(duration, position + deltaMs)));
  };

  return (
    <View
      layout={{ flex: 1 }}
      style={{
        background: {
          type: "linear-gradient",
          colors: [p.bgGradientTop, p.bgGradientBottom],
        },
      }}
    >
      <ScrollView layout={{ flex: 1 }}>
        <ScrollViewContent
          layout={{
            paddingTop: insets.top + 16,
            paddingBottom: insets.bottom + 28,
            paddingHorizontal: 22,
            alignItems: "center",
            gap: 18,
          }}
        >
          {track.album ? (
            <Pressable
              onPress={() => props.onOpenAlbum(track.album)}
              layout={{
                minHeight: 44,
                paddingHorizontal: 16,
                paddingVertical: 10,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
              }}
              style={{ background: p.surfaceElevated, cornerRadius: 22, borderColor: p.border }}
            >
              <Text fontSize={13} fontWeight="medium" color={p.ink} numberOfLines={1}>
                {`◎  ${track.album}`}
              </Text>
            </Pressable>
          ) : null}

          <View
            layout={{ marginVertical: 4 }}
            style={{
              cornerRadius: 20,
              boxShadow: [{ offsetX: 0, offsetY: 14, blurRadius: 28, color: "#00000055" }],
            }}
          >
            <CoverArt
              url={coverUrl}
              label={track.album || track.title}
              size={290}
              cornerRadius={20}
            />
          </View>

          <View
            layout={{
              width: "100%",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <View layout={{ flex: 1, gap: 4 }}>
              <Text fontSize={22} fontWeight="bold" color={p.ink} numberOfLines={2}>
                {track.title}
              </Text>
              <Text fontSize={15} color={p.inkMuted} numberOfLines={1}>
                {track.artist}
              </Text>
            </View>

            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Pressable
                onPress={() => void store.toggleFavorite(track.id)}
                layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                style={{ background: p.surfaceElevated, cornerRadius: 22 }}
              >
                <Text fontSize={20} color={isFav ? p.heart : p.inkMuted}>
                  {isFav ? "♥" : "♡"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => props.onOpenMenu(track)}
                layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                style={{ background: p.surfaceElevated, cornerRadius: 22 }}
              >
                <Text fontSize={20} fontWeight="bold" color={p.ink}>
                  ⋯
                </Text>
              </Pressable>
            </View>
          </View>

          <View layout={{ width: "100%", gap: 8 }}>
            <View
              layout={{ height: 6, flexDirection: "row", overflow: "hidden" }}
              style={{ background: p.surfaceElevated, cornerRadius: 3 }}
            >
              <View
                layout={{ flex: Math.max(0.001, progress) }}
                style={{ background: p.accent, cornerRadius: 3 }}
              />
              <View layout={{ flex: Math.max(0.001, 1 - progress) }} />
            </View>

            <View
              layout={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <Text fontSize={12} color={p.inkMuted}>
                {formatDuration(position)}
              </Text>
              <View layout={{ flexDirection: "row", gap: 10 }}>
                <Pressable
                  onPress={() => seekStep(-15_000)}
                  layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
                  style={{ background: p.surfaceElevated, cornerRadius: 8 }}
                >
                  <Text fontSize={12} fontWeight="semibold" color={p.inkMuted}>
                    -15s
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => seekStep(15_000)}
                  layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
                  style={{ background: p.surfaceElevated, cornerRadius: 8 }}
                >
                  <Text fontSize={12} fontWeight="semibold" color={p.inkMuted}>
                    +15s
                  </Text>
                </Pressable>
              </View>
              <Text fontSize={12} color={p.inkMuted}>
                {formatDuration(duration)}
              </Text>
            </View>
          </View>

          <View
            layout={{
              width: "100%",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingVertical: 6,
            }}
          >
            <Pressable
              onPress={() => store.toggleShuffle()}
              layout={{ width: 46, height: 46, alignItems: "center", justifyContent: "center" }}
              style={{ background: state.shuffle ? p.accentSoft : undefined, cornerRadius: 23 }}
            >
              <Text fontSize={18} color={state.shuffle ? p.accent : p.inkMuted}>
                ⇄
              </Text>
            </Pressable>

            <Pressable
              onPress={() => store.previous()}
              layout={{ width: 52, height: 52, alignItems: "center", justifyContent: "center" }}
            >
              <Text fontSize={24} color={p.ink}>
                ⏮
              </Text>
            </Pressable>

            <Pressable
              onPress={() => store.togglePlayPause()}
              layout={{ width: 68, height: 68, alignItems: "center", justifyContent: "center" }}
              style={{ background: p.accent, cornerRadius: 34 }}
            >
              <Text fontSize={24} fontWeight="bold" color={p.onAccent}>
                {state.audio.isPlaying ? "❚❚" : "▶"}
              </Text>
            </Pressable>

            <Pressable
              onPress={() => store.next()}
              layout={{ width: 52, height: 52, alignItems: "center", justifyContent: "center" }}
            >
              <Text fontSize={24} color={p.ink}>
                ⏭
              </Text>
            </Pressable>

            <Pressable
              onPress={() => store.cycleRepeatMode()}
              layout={{ width: 46, height: 46, alignItems: "center", justifyContent: "center" }}
              style={{
                background: state.repeatMode !== "off" ? p.accentSoft : undefined,
                cornerRadius: 23,
              }}
            >
              <Text
                fontSize={16}
                fontWeight="bold"
                color={state.repeatMode !== "off" ? p.accent : p.inkMuted}
              >
                {state.repeatMode === "one" ? "↻1" : "↻"}
              </Text>
            </Pressable>
          </View>

          <View
            layout={{ flexDirection: "row", gap: 10, flexWrap: "wrap", justifyContent: "center" }}
          >
            <Pressable
              onPress={props.onOpenLyrics}
              layout={{ paddingHorizontal: 16, paddingVertical: 10 }}
              style={{ background: p.surfaceElevated, cornerRadius: 18, borderColor: p.border }}
            >
              <Text fontSize={13} fontWeight="semibold" color={p.ink}>
                Lyrics
              </Text>
            </Pressable>

            {!isOnDemand ? (
              <Pressable
                onPress={() => void store.togglePinTrack(track)}
                layout={{ paddingHorizontal: 16, paddingVertical: 10 }}
                style={{
                  background: isPinned ? p.accentSoft : p.surfaceElevated,
                  cornerRadius: 18,
                  borderColor: p.border,
                }}
              >
                <Text fontSize={13} fontWeight="semibold" color={isPinned ? p.accent : p.ink}>
                  {isPinned ? "✓ Offline" : "Download"}
                </Text>
              </Pressable>
            ) : (
              <View
                layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
                style={{ background: p.surfaceElevated, cornerRadius: 18 }}
              >
                <Text fontSize={12} fontWeight="semibold" color={p.accent}>
                  {odEntry?.upgradeStatus === "ready"
                    ? "Upgraded to FLAC"
                    : odEntry?.upgradeStatus === "downloading"
                      ? "Downloading FLAC..."
                      : odEntry?.upgradeStatus === "searching"
                        ? "Searching Soulseek..."
                        : (odEntry?.upgradeError ?? "Streaming On Demand")}
                </Text>
              </View>
            )}

            <View
              layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
              style={{ background: p.surface, cornerRadius: 18 }}
            >
              <Text fontSize={12} color={p.inkMuted}>
                {isOnDemand ? "YOUTUBE" : track.codec.toUpperCase()}
              </Text>
            </View>
          </View>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
