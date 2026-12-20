import { Text, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceClock, useGraceState } from "../state/graceStore.ts";
import { Pressable } from "./Pressable.tsx";
import { CoverArt } from "./RemoteImage.tsx";
import type { GracePalette } from "./theme.ts";

export function MiniPlayer(props: {
  readonly palette: GracePalette;
  readonly onOpenPlayer: () => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const clock = useGraceClock("mini");
  const track = state.currentTrack;

  if (!track) return null;

  const p = props.palette;
  const coverUrl = store.getTrackCoverUrl(track, 128);
  const duration = Math.max(1, state.audio.durationMs || track.durationMs || 1);
  const progress = Math.max(0, Math.min(1, clock.positionMs / duration));
  const isFav = state.favoriteIds.has(track.id);

  return (
    <View
      layout={{
        marginHorizontal: 10,
        marginBottom: 8,
        overflow: "hidden",
      }}
      style={{
        background: p.surfaceElevated,
        cornerRadius: 14,
        borderColor: p.border,
      }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 10,
          paddingVertical: 8,
          gap: 10,
        }}
      >
        <Pressable
          onPress={props.onOpenPlayer}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
          }}
        >
          <CoverArt url={coverUrl} label={track.album || track.title} size={42} cornerRadius={8} />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={14} fontWeight="semibold" color={p.ink} numberOfLines={1}>
              {track.title}
            </Text>
            <Text fontSize={12} color={p.inkMuted} numberOfLines={1}>
              {track.artist}
            </Text>
          </View>
        </Pressable>

        <Pressable
          onPress={() => void store.toggleFavorite(track.id)}
          layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Text fontSize={18} color={isFav ? p.heart : p.inkMuted}>
            {isFav ? "♥" : "♡"}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => store.togglePlayPause()}
          layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
          style={{ background: p.accent, cornerRadius: 20 }}
        >
          <Text fontSize={15} fontWeight="bold" color={p.onAccent}>
            {state.audio.isPlaying ? "❚❚" : "▶"}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => store.next()}
          layout={{ width: 36, height: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Text fontSize={16} color={p.ink}>
            ⏭
          </Text>
        </Pressable>
      </View>

      <View layout={{ height: 2, flexDirection: "row" }} style={{ background: p.border }}>
        <View layout={{ flex: progress }} style={{ background: p.accent }} />
        <View layout={{ flex: Math.max(0.0001, 1 - progress) }} />
      </View>
    </View>
  );
}
