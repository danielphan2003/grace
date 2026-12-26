import { useEffect, useState } from "react";
import type { OnDemandEntry } from "@grace/client-runtime";
import type { TrackId } from "@grace/contracts";
import { Text, TextInput, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceSelector } from "../../state/graceStore.ts";
import { CopyableText } from "../../ui/CopyableText.tsx";
import { GroupedDisclosureRow, GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { useSnapshotTrack } from "./useSnapshotTrack.ts";

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function describeUpgradeStatus(entry: OnDemandEntry | undefined): {
  readonly title: string;
  readonly subtitle: string;
  readonly active: boolean;
} {
  if (!entry) {
    return {
      title: "No lossless match yet",
      subtitle: "Streaming YouTube audio; retry Soulseek anytime",
      active: false,
    };
  }
  const status = entry.upgradeStatus;
  const codec = (entry.upgradedTrack?.codec ?? entry.upgradeCodec)?.trim().toUpperCase();
  const filename = entry.upgradeFilename;
  const error = entry.upgradeError;
  switch (status) {
    case "searching":
      return {
        title: "Searching Soulseek",
        subtitle: "Looking for FLAC",
        active: true,
      };
    case "downloading": {
      const attemptLabel =
        entry.upgradeAttempt && entry.upgradeTotalAttempts && entry.upgradeTotalAttempts > 1
          ? `Peer ${entry.upgradeAttempt}/${entry.upgradeTotalAttempts}`
          : "";
      const transferBytes = entry.upgradeBytesTransferred ?? 0;
      const totalBytes = entry.upgradeTotalBytes;
      const pct =
        entry.upgradeProgress !== undefined && transferBytes > 0
          ? `${Math.round(entry.upgradeProgress * 100)}%`
          : "";
      let progressText = "";
      if (transferBytes > 0 && totalBytes) {
        progressText = `${formatMegabytes(transferBytes)} / ${formatMegabytes(totalBytes)} (${pct})`;
      } else if (transferBytes > 0) {
        progressText = `${formatMegabytes(transferBytes)} downloaded`;
      } else if (entry.upgradeTransferStatus) {
        const s = entry.upgradeTransferStatus.toLowerCase();
        progressText = s.includes("queue")
          ? "Waiting in peer queue"
          : `Status: ${entry.upgradeTransferStatus}`;
      }
      const title = pct ? `Downloading lossless · ${pct}` : "Downloading lossless";
      const detailParts = [
        attemptLabel,
        progressText || filename || "Downloading from Soulseek",
      ].filter(Boolean);
      return {
        title,
        subtitle: detailParts.join(" · "),
        active: true,
      };
    }
    case "importing":
      return {
        title: "Importing into library",
        subtitle: "Adding ReplayGain and lyrics",
        active: true,
      };
    case "ready":
      return {
        title: codec ? `${codec} ready in library` : "Lossless ready in library",
        subtitle: "Currently playing YouTube · switch keeps your spot",
        active: false,
      };
    case "failed":
      return {
        title: "Lossless upgrade failed",
        subtitle: error || "Retry to search Soulseek again",
        active: false,
      };
    default:
      return {
        title: "No lossless match yet",
        subtitle: "Streaming YouTube audio",
        active: false,
      };
  }
}

export function AudioSourceSheet(props: {
  readonly navigation: RootNavigationProp;
  readonly trackId: string;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const trackId = props.trackId as TrackId;

  const track = useSnapshotTrack(trackId);
  const entry = useGraceSelector((state) => state.onDemand[trackId]);
  const activeVideoId =
    entry?.youtubeVideoId ?? (trackId.startsWith("yt_") ? trackId.slice(3) : undefined);
  const [query, setQuery] = useState(() => (track ? `${track.artist} ${track.title}`.trim() : ""));
  const [searchExpanded, setSearchExpanded] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- fetches current server upgrade progress and resumes polling when sheet opens
  useEffect(() => {
    if (track) {
      void store.loadOnDemandCandidates(track);
    }
  }, [store, track?.id]);

  const upgradeInfo = describeUpgradeStatus(entry);
  const readyTrack = entry?.upgradeStatus === "ready" ? entry.upgradedTrack : undefined;
  const readyCodec =
    readyTrack?.codec.trim().toUpperCase() || entry?.upgradeCodec?.trim().toUpperCase() || "FLAC";
  const canRetryUpgrade = track !== null && !upgradeInfo.active && entry?.upgradeStatus !== "ready";

  const candidates = entry?.youtubeCandidates ?? [];

  const runYoutubeSearch = () => {
    triggerHaptic("selection");
    void store.searchOnDemandYoutubeCandidates(trackId, query);
  };
  const runSoulseekRetry = () => {
    triggerHaptic("selection");
    if (track) void store.retryOnDemandUpgrade(track, query);
  };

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
            url={store.getCoverUrlForTrack(track, 128)}
            authHeader={store.getAuthHeaderForTrack(track)}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={48}
            cornerRadius={12}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <CopyableText
              fontSize={16}
              fontWeight="bold"
              color={theme.foreground}
              numberOfLines={1}
            >
              {track.title}
            </CopyableText>
            <CopyableText fontSize={13} color={theme.muted} numberOfLines={1}>
              {track.artist}
            </CopyableText>
          </View>
          <View
            layout={{ paddingHorizontal: 10, paddingVertical: 4 }}
            style={{ background: theme.surfaceContainerHigh, cornerRadius: 999 }}
          >
            <Text fontSize={11} fontWeight="semibold" color={theme.muted}>
              YouTube
            </Text>
          </View>
        </View>
      ) : null}

      <GroupedSection title={readyTrack ? "Library lossless" : "Lossless upgrade"}>
        {readyTrack ? (
          <View layout={{ padding: 16, gap: 12 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <MaterialIcon name="auto_awesome" size={22} color={theme.primary} />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                  {upgradeInfo.title}
                </Text>
                <Text fontSize={13} color={theme.muted} numberOfLines={2}>
                  {upgradeInfo.subtitle}
                </Text>
              </View>
            </View>
            <M3Button
              variant="filled"
              icon="auto_awesome"
              label={`Switch to ${readyCodec}`}
              onPress={() => {
                triggerHaptic("selection");
                void store.switchOnDemandToLibrary(props.trackId as TrackId);
                props.navigation.goBack();
              }}
            />
          </View>
        ) : (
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
              <MaterialIcon name="auto_awesome" size={22} color={theme.muted} />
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
              <M3Button variant="tonal" icon="refresh" label="Retry" onPress={runSoulseekRetry} />
            ) : null}
          </View>
        )}
      </GroupedSection>

      <GroupedSection title="YouTube stream">
        {selectionError ? (
          <View layout={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 }}>
            <Text fontSize={13} color={theme.danger}>
              {selectionError}
            </Text>
          </View>
        ) : null}
        {candidates.length === 0 ? (
          <View layout={{ padding: 16, gap: 10, alignItems: "center" }}>
            <Text fontSize={14} color={theme.muted} textAlign="center">
              No YouTube matches yet.
            </Text>
            {track ? (
              <M3Button
                variant="tonal"
                icon="refresh"
                label="Find audio sources"
                onPress={runYoutubeSearch}
              />
            ) : null}
          </View>
        ) : (
          candidates.map((candidate) => {
            const isSelected = candidate.id === activeVideoId;
            const durationText = candidate.durationMs > 0 ? formatClock(candidate.durationMs) : "";
            const metaText = [isSelected ? "Playing now" : "", candidate.channel, durationText]
              .filter(Boolean)
              .join(" · ");
            return (
              <Pressable
                key={candidate.id}
                onPress={() => {
                  triggerHaptic("selection");
                  setSelectionError(null);
                  void store.selectOnDemandCandidate(trackId, candidate.id).then((err) => {
                    if (err) setSelectionError(err);
                  });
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

      <GroupedSection>
        <GroupedDisclosureRow
          title="Search manually"
          expanded={searchExpanded}
          onToggle={() => {
            triggerHaptic("selection");
            setSearchExpanded((value) => !value);
          }}
        />
        {searchExpanded ? (
          <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 16, gap: 10 }}>
            <TextInput
              defaultValue={query}
              onTextChanged={(change) => {
                setQuery(change.text);
              }}
              placeholder="Artist, title, or search terms"
              layout={{ height: 46, paddingHorizontal: 14 }}
              style={{ background: theme.surfaceContainerLowest, cornerRadius: 16 }}
            />
            <View layout={{ flexDirection: "row", gap: 10 }}>
              <View layout={{ flex: 1 }}>
                <M3Button
                  variant="tonal"
                  icon="search"
                  label="YouTube"
                  contentDescription="Search YouTube with query"
                  onPress={() => {
                    dismissKeyboard();
                    runYoutubeSearch();
                  }}
                />
              </View>
              <View layout={{ flex: 1 }}>
                <M3Button
                  variant="tonal"
                  icon="auto_awesome"
                  label="Soulseek"
                  contentDescription="Search Soulseek with query"
                  onPress={() => {
                    dismissKeyboard();
                    runSoulseekRetry();
                  }}
                />
              </View>
            </View>
          </View>
        ) : null}
      </GroupedSection>
    </ScrollPage>
  );
}
