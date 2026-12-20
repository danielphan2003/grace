import { Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceClock, useGraceState } from "../state/graceStore.ts";
import { GlyphButton } from "./Glass.tsx";
import { M3EFloatingToolbar } from "./M3E.tsx";
import { Pressable } from "./Pressable.tsx";
import { RemoteImage } from "./RemoteImage.tsx";
import type { GracePalette } from "./theme.ts";

export function MiniPlayerPill({
  palette,
  onOpenCover,
}: {
  readonly palette: GracePalette;
  readonly onOpenCover: () => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const clock = useGraceClock("mini");
  const insets = useSafeAreaInsets();

  const track = state.currentTrack;
  if (!track) return null;

  const duration = state.audio.durationMs > 0 ? state.audio.durationMs : track.durationMs;
  const fraction = duration > 0 ? Math.max(0, Math.min(1, clock.positionMs / duration)) : 0;
  const hasNext = state.queueIndex + 1 < state.queue.length || state.repeatMode === "all";
  const coverUrl = store.getTrackCoverUrl(track, 128);
  const authHeader = store.api.getAuthHeader();

  return (
    <View
      layout={{
        position: "absolute",
        left: 12,
        right: 12,
        bottom: Math.max(14, insets.bottom + 10),
      }}
    >
      <M3EFloatingToolbar
        palette={palette}
        radius={26}
        layout={{ height: 72, justifyContent: "center" }}
      >
        {/* Subtle inline playback progress wash matching Listen.kt MiniPlayerPill */}
        <View
          layout={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 0,
            width: `${Math.round(fraction * 100)}%`,
          }}
          style={{ background: palette.pillProgress }}
        />

        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 10,
            paddingRight: 6,
            gap: 10,
          }}
        >
          <Pressable
            onPress={onOpenCover}
            layout={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingVertical: 6,
            }}
          >
            <RemoteImage
              url={coverUrl}
              authHeader={authHeader}
              seed={`${track.artist}:${track.album}`}
              label={track.album || track.title}
              size={52}
              cornerRadius={13}
            />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="bold" color={palette.ink} numberOfLines={1}>
                {track.title}
              </Text>
              <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                {track.artist}
              </Text>
            </View>
          </Pressable>

          <View layout={{ flexDirection: "row", alignItems: "center" }}>
            <GlyphButton
              icon={state.audio.isPlaying ? "❚❚" : "▶"}
              color={palette.ink}
              size={44}
              iconSize={17}
              onPress={() => store.togglePlayPause()}
            />
            <GlyphButton
              icon="⏭"
              color={palette.ink}
              size={44}
              iconSize={18}
              disabled={!hasNext}
              onPress={() => store.next()}
            />
          </View>
        </View>
      </M3EFloatingToolbar>
    </View>
  );
}
