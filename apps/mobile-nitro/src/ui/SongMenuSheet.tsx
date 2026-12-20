import { isOnDemandTrackId } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceState } from "../state/graceStore.ts";
import { Pressable } from "./Pressable.tsx";
import { CoverArt } from "./RemoteImage.tsx";
import type { GracePalette } from "./theme.ts";

export function SongMenuSheet(props: {
  readonly track: Track | null;
  readonly palette: GracePalette;
  readonly onClose: () => void;
  readonly onOpenAlbum?: (album: string, artist: string) => void;
  readonly onOpenArtist?: (artist: string) => void;
  readonly onOpenLyrics?: () => void;
}) {
  const track = props.track;
  const insets = useSafeAreaInsets();
  const state = useGraceState();
  const store = getGraceStore();

  if (!track) return null;

  const isOnDemand = isOnDemandTrackId(track.id);
  const isFav = state.favoriteIds.has(track.id);
  const isPinned = state.pinnedTrackIds.has(track.id);
  const isPinning = state.pinningTrackIds.has(track.id);
  const odEntry = state.onDemand[track.id];
  const coverUrl = store.getTrackCoverUrl(track, 160);
  const p = props.palette;
  const artistNames =
    track.artists && track.artists.length > 0
      ? track.artists
      : track.artist
        ? track.artist
            .split(/;\s*/u)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

  const actionRow = (
    key: string,
    label: string,
    subtitle: string | undefined,
    onPress: () => void,
    options?: { readonly tone?: string; readonly disabled?: boolean },
  ) => (
    <Pressable
      key={key}
      disabled={options?.disabled === true}
      onPress={() => {
        if (options?.disabled) return;
        onPress();
        props.onClose();
      }}
      layout={{
        paddingVertical: 14,
        paddingHorizontal: 18,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
      }}
      style={{ cornerRadius: 12, opacity: options?.disabled ? 0.55 : 1 }}
    >
      <Text fontSize={16} fontWeight="medium" color={options?.tone ?? p.ink}>
        {label}
      </Text>
      {subtitle ? (
        <Text fontSize={13} color={p.inkMuted} numberOfLines={1}>
          {subtitle}
        </Text>
      ) : null}
    </Pressable>
  );

  return (
    <View
      layout={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        justifyContent: "flex-end",
      }}
      style={{ background: "#00000088" }}
    >
      <Pressable onPress={props.onClose} layout={{ flex: 1 }} />
      <View
        layout={{
          paddingTop: 14,
          paddingBottom: Math.max(20, insets.bottom + 12),
          paddingHorizontal: 14,
          gap: 4,
        }}
        style={{
          background: p.surfaceElevated,
          cornerRadius: 24,
        }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingHorizontal: 12,
            paddingVertical: 10,
            marginBottom: 6,
          }}
        >
          <CoverArt url={coverUrl} label={track.album || track.title} size={52} cornerRadius={10} />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={16} fontWeight="bold" color={p.ink} numberOfLines={1}>
              {track.title}
            </Text>
            <Text fontSize={13} color={p.inkMuted} numberOfLines={1}>
              {`${track.artist}${track.album ? ` · ${track.album}` : ""}`}
            </Text>
            <Text fontSize={11} color={p.inkDim} numberOfLines={1}>
              {isOnDemand
                ? `On Demand · ${odEntry?.upgradeStatus ?? "YouTube"}`
                : track.codec.toUpperCase()}
            </Text>
          </View>
        </View>

        <View layout={{ height: 1, marginBottom: 4 }} style={{ background: p.border }} />

        {actionRow("play-next", "Play Next", undefined, () => store.playNext(track))}
        {actionRow("add-queue", "Add to Queue", undefined, () => store.addToQueue(track))}
        {actionRow(
          "favorite",
          isFav ? "Remove from Favorites" : "Add to Favorites",
          isFav ? "♥" : "♡",
          () => {
            if (isOnDemand && odEntry) {
              void store.toggleOnDemandFavorite({
                id: track.id,
                title: track.title,
                artist: track.artist,
                album: track.album,
                durationMs: track.durationMs,
                ...(odEntry.artworkUrl ? { artworkUrl: odEntry.artworkUrl } : {}),
              });
            } else {
              void store.toggleFavorite(track.id);
            }
          },
          { tone: isFav ? p.heart : p.ink },
        )}

        {!isOnDemand
          ? actionRow(
              "offline",
              isPinned
                ? "Remove Offline Download"
                : isPinning
                  ? "Downloading..."
                  : "Download Offline",
              isPinned ? "Saved" : undefined,
              () => {
                void store.togglePinTrack(track);
              },
              { disabled: isPinning },
            )
          : null}

        {track.album && props.onOpenAlbum
          ? actionRow("album", "Go to Album", track.album, () =>
              props.onOpenAlbum?.(track.album, track.artist),
            )
          : null}

        {props.onOpenArtist
          ? artistNames.map((artistName, i) =>
              actionRow(
                `artist-${i}`,
                artistNames.length > 1 ? `Go to ${artistName}` : "Go to Artist",
                artistNames.length > 1 ? undefined : artistName,
                () => props.onOpenArtist?.(artistName),
              ),
            )
          : null}

        {props.onOpenLyrics
          ? actionRow(
              "lyrics",
              state.currentTrack?.id === track.id ? "View Lyrics" : "Play & View Lyrics",
              undefined,
              () => {
                if (state.currentTrack?.id !== track.id) {
                  store.playQueue([track], 0, "Lyrics", true);
                }
                props.onOpenLyrics?.();
              },
            )
          : null}

        <Pressable
          onPress={props.onClose}
          layout={{
            marginTop: 8,
            paddingVertical: 13,
            alignItems: "center",
          }}
          style={{ background: p.surface, cornerRadius: 12 }}
        >
          <Text fontSize={15} fontWeight="semibold" color={p.inkMuted}>
            Close
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
