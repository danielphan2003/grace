import { Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceClock, useGraceState } from "../state/graceStore.ts";
import { Glass, GlyphButton } from "./Glass.tsx";
import { Pressable } from "./Pressable.tsx";
import { RemoteImage } from "./RemoteImage.tsx";
import { MINI_HEIGHT, type GracePalette } from "./theme.ts";

/**
 * Exact port of Jetpack Compose `MiniPlayerPill` (`Listen.kt`):
 * 68dp tall, 23dp radius Glass pill, inline progress wash,
 * 52dp cover (13dp radius), 16sp bold title + 13sp muted artist,
 * crisp Material Rounded Play/Pause + SkipNext controls.
 */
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
        bottom: Math.max(12, insets.bottom + 10),
        alignItems: "center",
      }}
    >
      <Glass
        palette={palette}
        radius={23}
        strong
        layout={{
          width: "100%",
          maxWidth: 620,
          height: MINI_HEIGHT,
          justifyContent: "center",
        }}
      >
        {/* Inline playback progress wash matching Listen.kt MiniProgress */}
        <View
          isUserInteractionEnabled={false}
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
            paddingLeft: 8,
            paddingRight: 4,
            height: MINI_HEIGHT,
          }}
        >
          <Pressable
            onPress={onOpenCover}
            layout={{
              flex: 1,
              height: MINI_HEIGHT,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingRight: 6,
            }}
          >
            <RemoteImage
              url={coverUrl}
              authHeader={authHeader}
              album={track.album}
              artist={track.artist}
              title={track.title}
              size={52}
              cornerRadius={13}
            />
            <View layout={{ flex: 1, gap: 1 }}>
              <Text fontSize={16} fontWeight="bold" color={palette.ink} numberOfLines={1}>
                {track.title}
              </Text>
              <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                {track.artist}
              </Text>
            </View>
          </Pressable>

          <View layout={{ flexDirection: "row", alignItems: "center" }}>
            <GlyphButton
              icon={state.audio.isPlaying ? "pause" : "play_arrow"}
              color={palette.ink}
              size={48}
              iconSize={24}
              onPress={() => store.togglePlayPause()}
            />
            <GlyphButton
              icon="skip_next"
              color={palette.ink}
              size={48}
              iconSize={24}
              disabled={!hasNext}
              onPress={() => store.next()}
            />
          </View>
        </View>
      </Glass>
    </View>
  );
}
