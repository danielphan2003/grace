import type { TrackId } from "@grace/contracts";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";

function describeUpgradeStatus(
  status: string,
  codec?: string,
  filename?: string,
  error?: string,
): { readonly title: string; readonly subtitle: string; readonly active: boolean } {
  switch (status) {
    case "searching":
      return {
        title: "Searching Soulseek",
        subtitle: "Looking for a lossless FLAC copy",
        active: true,
      };
    case "downloading":
      return {
        title: "Downloading lossless",
        subtitle: filename || "Transferring audio from Soulseek",
        active: true,
      };
    case "importing":
      return {
        title: "Importing into library",
        subtitle: "Computing ReplayGain and fetching lyrics",
        active: true,
      };
    case "ready":
      return {
        title: "Upgraded to lossless",
        subtitle: codec ? `${codec.toUpperCase()} added to your library` : "Available in library",
        active: false,
      };
    case "failed":
      return {
        title: "Lossless upgrade failed",
        subtitle: error || "Tap retry to search Soulseek again",
        active: false,
      };
    default:
      return {
        title: "No lossless match yet",
        subtitle: "Streaming YouTube audio; retry Soulseek anytime",
        active: false,
      };
  }
}

export function AudioSourceSheet(props: {
  readonly navigation: RootNavigationProp;
  readonly trackId: string;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();

  const track =
    (state.currentTrack?.id === props.trackId ? state.currentTrack : null) ??
    state.queue.find((t) => t.id === props.trackId) ??
    state.tracks.find((t) => t.id === props.trackId) ??
    null;

  const entry = state.onDemand[props.trackId];
  const authHeader = store.api.getAuthHeader();
  const activeVideoId =
    entry?.youtubeVideoId ?? (props.trackId.startsWith("yt_") ? props.trackId.slice(3) : undefined);

  const upgradeInfo = describeUpgradeStatus(
    entry?.upgradeStatus ?? "no_match",
    entry?.upgradeCodec,
    entry?.upgradeFilename,
    entry?.upgradeError,
  );
  const canRetryUpgrade = track !== null && !upgradeInfo.active && entry?.upgradeStatus !== "ready";

  const candidates = entry?.youtubeCandidates ?? [];

  return (
    <ScrollPage
      sheet
      gap={14}
      paddingTop={4}
      paddingBottom={20}
      header={<SheetHeader title="Audio source" onClose={() => props.navigation.goBack()} />}
    >
      {track ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            padding: 14,
            gap: 12,
          }}
          style={{ background: theme.surfaceContainer, cornerRadius: 24 }}
        >
          <RemoteImage
            url={store.getTrackCoverUrl(track, 128)}
            authHeader={authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={48}
            cornerRadius={12}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={16} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
              {track.title}
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {track.artist}
            </Text>
          </View>
        </View>
      ) : null}

      <GroupedSection title="Lossless Upgrade">
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 16,
            paddingVertical: 14,
            gap: 12,
          }}
        >
          {upgradeInfo.active ? (
            <M3LoadingIndicator size={24} contentDescription={upgradeInfo.title} />
          ) : (
            <MaterialIcon
              name={entry?.upgradeStatus === "ready" ? "check" : "auto_awesome"}
              size={22}
              color={entry?.upgradeStatus === "ready" ? theme.primary : theme.muted}
            />
          )}
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
              {upgradeInfo.title}
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={2}>
              {upgradeInfo.subtitle}
            </Text>
          </View>
          {canRetryUpgrade ? (
            <M3Button
              variant="tonal"
              icon="refresh"
              label="Retry"
              onPress={() => {
                triggerHaptic("selection");
                void store.retryOnDemandUpgrade(track);
              }}
            />
          ) : null}
        </View>
      </GroupedSection>

      <GroupedSection title="YouTube Audio Sources">
        {candidates.length === 0 ? (
          <View layout={{ padding: 16, gap: 10, alignItems: "center" }}>
            <Text fontSize={14} color={theme.muted} textAlign="center">
              No alternative YouTube matches loaded yet.
            </Text>
            {track ? (
              <M3Button
                variant="tonal"
                icon="refresh"
                label="Find audio sources"
                onPress={() => {
                  triggerHaptic("selection");
                  void store.loadOnDemandCandidates(track);
                }}
              />
            ) : null}
          </View>
        ) : (
          candidates.map((candidate) => {
            const isSelected = candidate.id === activeVideoId;
            const durationText = candidate.durationMs > 0 ? formatClock(candidate.durationMs) : "";
            const metaText = [candidate.channel, durationText].filter(Boolean).join(" · ");
            return (
              <Pressable
                key={candidate.id}
                onPress={() => {
                  triggerHaptic("selection");
                  void store.selectOnDemandCandidate(props.trackId as TrackId, candidate.id);
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  minHeight: 60,
                  paddingHorizontal: 16,
                  paddingVertical: 10,
                  gap: 12,
                }}
              >
                <MaterialIcon
                  name={isSelected ? "graphic_eq" : "music_note"}
                  size={20}
                  color={isSelected ? theme.primary : theme.muted}
                />
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text
                    fontSize={15}
                    fontWeight={isSelected ? "semibold" : "medium"}
                    color={isSelected ? theme.primary : theme.foreground}
                    numberOfLines={1}
                  >
                    {candidate.title}
                  </Text>
                  <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                    {metaText || candidate.id}
                  </Text>
                </View>
                {isSelected ? <MaterialIcon name="check" size={20} color={theme.primary} /> : null}
              </Pressable>
            );
          })
        )}
      </GroupedSection>
    </ScrollPage>
  );
}
