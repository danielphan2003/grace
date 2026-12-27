// @effect-diagnostics globalTimers:off -- metadata request timeout and cover-upgrade polling use short UI timers.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  MetadataCandidate,
  MetadataCandidateSource,
  MetadataReleaseType,
  TrackId,
  TrackMetadataCandidatesResponse,
} from "@grace/contracts";
import { Text, TextInput, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore } from "../../state/graceStore.ts";
import { CopyableText } from "../../ui/CopyableText.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";
import { useSnapshotTrack } from "./useSnapshotTrack.ts";

const REQUEST_TIMEOUT_MS = 30_000;

function withRequestTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out`));
    }, REQUEST_TIMEOUT_MS);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function formatReleaseType(type: MetadataReleaseType): string {
  switch (type) {
    case "album":
      return "Album";
    case "ep":
      return "EP";
    case "single":
      return "Single";
    case "soundtrack":
      return "Soundtrack";
    case "compilation":
      return "Compilation";
  }
}

function formatSourceLabel(source: MetadataCandidateSource): string {
  switch (source) {
    case "itunes":
      return "iTunes";
    case "deezer":
      return "Deezer";
    case "musicbrainz":
      return "MusicBrainz";
    case "youtube":
      return "YouTube";
  }
}

function artworkSizeFromUrl(url: string): number | null {
  const match = /(?:^|[^\d])(\d{2,5})x(\d{2,5})(?:[^\d]|$)/iu.exec(url);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return Math.min(width, height);
}

function describeCoverArt(candidate: MetadataCandidate): {
  readonly label: string;
  readonly missing: boolean;
  readonly low: boolean;
} {
  if (!candidate.artworkUrl) {
    return { label: "No cover art", missing: true, low: false };
  }
  if (candidate.source === "youtube") {
    return { label: "YouTube thumbnail", missing: false, low: false };
  }
  const pixels =
    artworkSizeFromUrl(candidate.artworkUrl) ??
    (candidate.source === "itunes" ? 1200 : candidate.source === "deezer" ? 1000 : null);
  if (pixels === null) {
    return { label: "Cover art included", missing: false, low: false };
  }
  if (pixels >= 1000) {
    return { label: `High-res cover (${pixels}px)`, missing: false, low: false };
  }
  if (pixels >= 500) {
    return { label: `Standard cover (${pixels}px)`, missing: false, low: false };
  }
  return { label: `Low-res cover (${pixels}px)`, missing: false, low: true };
}

export function RefetchMetadataSheet(props: {
  readonly navigation: RootNavigationProp;
  readonly trackId: string;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const trackId = props.trackId as TrackId;

  const track = useSnapshotTrack(trackId);

  const [query, setQuery] = useState(() => (track ? `${track.artist} ${track.title}`.trim() : ""));
  const [response, setResponse] = useState<TrackMetadataCandidatesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const loadCandidates = useCallback(
    async (customQuery?: string) => {
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const trimmed = customQuery?.trim();
        const res = await withRequestTimeout(
          store.fetchTrackMetadataCandidates(trackId, trimmed ? { query: trimmed } : undefined),
          "Fetching song info",
        );
        if (requestSeqRef.current !== seq) return;
        setResponse(res);
      } catch (err) {
        if (requestSeqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : "Could not fetch song info");
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [trackId, store],
  );

  const hasTrack = track !== null;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- fetches ranked metadata candidates when sheet opens for trackId
  useEffect(() => {
    if (!hasTrack) return;
    void loadCandidates();
  }, [hasTrack, loadCandidates]);

  const handleSearch = () => {
    dismissKeyboard();
    triggerHaptic("selection");
    void loadCandidates(query);
  };

  const handleApply = async (candidate: MetadataCandidate) => {
    if (applyingId !== null) return;
    dismissKeyboard();
    setApplyingId(candidate.id);
    setError(null);
    triggerHaptic("selection");
    try {
      await withRequestTimeout(
        store.applyTrackMetadata(trackId, {
          title: candidate.title,
          artist: candidate.artist,
          album: candidate.album,
          albumArtist: candidate.albumArtist,
          ...(candidate.releaseYear !== undefined ? { releaseYear: candidate.releaseYear } : {}),
          ...(candidate.trackNumber !== undefined ? { trackNumber: candidate.trackNumber } : {}),
          ...(candidate.discNumber !== undefined ? { discNumber: candidate.discNumber } : {}),
          ...(candidate.artworkUrl ? { artworkUrl: candidate.artworkUrl } : {}),
          source: `manual:${candidate.source}`,
        }),
        "Updating song info",
      );
      triggerHaptic("confirm");
      props.navigation.goBack();
    } catch (err) {
      triggerHaptic("reject");
      setError(err instanceof Error ? err.message : "Could not update song info");
      setApplyingId(null);
    }
  };

  const candidates = response?.candidates ?? [];
  const bestCandidate = candidates[0] ?? null;
  const authHeader = track ? store.getAuthHeaderForTrack(track) : null;
  const currentHasCover = response
    ? Boolean(response.current.coverHash)
    : Boolean(track?.coverHash);
  const currentCoverWidth = response?.current.coverWidth;
  const currentCoverHeight = response?.current.coverHeight;
  const currentCoverMinPx =
    currentCoverWidth !== undefined && currentCoverHeight !== undefined
      ? Math.min(currentCoverWidth, currentCoverHeight)
      : null;
  const currentCoverLowRes = currentCoverMinPx !== null && currentCoverMinPx < 600;
  const currentCoverLabel = !currentHasCover
    ? "No cover art"
    : currentCoverWidth !== undefined && currentCoverHeight !== undefined
      ? currentCoverLowRes
        ? `Low-res cover (${currentCoverWidth}x${currentCoverHeight})`
        : `Cover art (${currentCoverWidth}x${currentCoverHeight})`
      : "Cover art present";

  return (
    <ScrollPage
      sheet
      gap={14}
      paddingTop={4}
      paddingBottom={24}
      header={<SheetHeader title="Refetch song info" onClose={() => props.navigation.goBack()} />}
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
            authHeader={authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={52}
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
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
              <CopyableText
                fontSize={12}
                color={theme.muted}
                numberOfLines={1}
                layout={{ flexShrink: 1 }}
              >
                {track.album}
              </CopyableText>
              {response?.current.isCompilation ? (
                <View
                  layout={{ paddingHorizontal: 8, paddingVertical: 2 }}
                  style={{ background: theme.tertiaryContainer, cornerRadius: 999 }}
                >
                  <Text fontSize={11} fontWeight="semibold" color={theme.onTertiaryContainer}>
                    Compilation
                  </Text>
                </View>
              ) : null}
            </View>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
              <MaterialIcon
                name={!currentHasCover || currentCoverLowRes ? "error_outline" : "check"}
                size={14}
                color={
                  !currentHasCover
                    ? theme.onErrorContainer
                    : currentCoverLowRes
                      ? theme.tertiary
                      : theme.primary
                }
              />
              <Text
                fontSize={12}
                fontWeight="medium"
                color={
                  !currentHasCover
                    ? theme.onErrorContainer
                    : currentCoverLowRes
                      ? theme.tertiary
                      : theme.primary
                }
                numberOfLines={1}
              >
                {currentCoverLabel}
              </Text>
            </View>
          </View>
        </View>
      ) : (
        <Text fontSize={15} color={theme.muted}>
          Track not found.
        </Text>
      )}

      {track ? (
        <>
          <GroupedSection title="Search query">
            <View layout={{ padding: 14, gap: 10 }}>
              <TextInput
                defaultValue={query}
                onTextChanged={(change) => {
                  setQuery(change.text);
                }}
                placeholder="Artist and song title"
                layout={{ height: 46, paddingHorizontal: 14 }}
                style={{ background: theme.surfaceContainerLowest, cornerRadius: 16 }}
              />
              <View layout={{ flexDirection: "row", gap: 10 }}>
                <View layout={{ flex: 1 }}>
                  <M3Button
                    variant="tonal"
                    icon="search"
                    label={loading ? "Searching..." : "Search"}
                    enabled={!loading && applyingId === null}
                    onPress={handleSearch}
                  />
                </View>
                {bestCandidate ? (
                  <View layout={{ flex: 1 }}>
                    <M3Button
                      variant="filled"
                      icon="auto_awesome"
                      label={applyingId === bestCandidate.id ? "Applying..." : "Auto-pick best"}
                      enabled={!loading && applyingId === null}
                      onPress={() => void handleApply(bestCandidate)}
                    />
                  </View>
                ) : null}
              </View>
            </View>
          </GroupedSection>

          {error ? (
            <View
              layout={{ padding: 14 }}
              style={{ background: theme.errorContainer, cornerRadius: 20 }}
            >
              <Text fontSize={14} color={theme.onErrorContainer} numberOfLines={0}>
                {error}
              </Text>
            </View>
          ) : null}

          <GroupedSection title="Canonical releases">
            {loading ? (
              <View
                layout={{
                  padding: 20,
                  gap: 10,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <M3LoadingIndicator size={28} contentDescription="Searching releases" />
                <Text fontSize={13} color={theme.muted}>
                  Looking up releases...
                </Text>
              </View>
            ) : candidates.length === 0 ? (
              <View layout={{ padding: 18, gap: 8, alignItems: "center" }}>
                <Text fontSize={14} color={theme.muted} textAlign="center">
                  No matching releases. Try a different search.
                </Text>
              </View>
            ) : (
              candidates.map((candidate) => {
                const isApplying = applyingId === candidate.id;
                const coverUrl = store.getCandidateCoverUrlForTrack(
                  trackId,
                  candidate.artworkThumbUrl ?? candidate.artworkUrl,
                );
                const subtitleParts = [
                  candidate.artist,
                  candidate.releaseYear !== undefined ? String(candidate.releaseYear) : "",
                ].filter(Boolean);
                const badgeText = [
                  formatReleaseType(candidate.releaseType),
                  formatSourceLabel(candidate.source),
                ].join(" · ");
                const coverInfo = describeCoverArt(candidate);

                return (
                  <Pressable
                    key={candidate.id}
                    disabled={applyingId !== null}
                    onPress={() => void handleApply(candidate)}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      minHeight: 72,
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      gap: 12,
                    }}
                  >
                    {candidate.artworkUrl ? (
                      <RemoteImage
                        url={coverUrl}
                        authHeader={authHeader}
                        album={candidate.album}
                        artist={candidate.artist}
                        title={candidate.title}
                        size={64}
                        cornerRadius={12}
                      />
                    ) : (
                      <View
                        layout={{
                          width: 64,
                          height: 64,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                        style={{ background: theme.surfaceContainerHigh, cornerRadius: 12 }}
                      >
                        <MaterialIcon name="music_note" size={24} color={theme.muted} />
                      </View>
                    )}
                    <View layout={{ flex: 1, gap: 2 }}>
                      <Text
                        fontSize={15}
                        fontWeight="semibold"
                        color={theme.foreground}
                        numberOfLines={1}
                      >
                        {candidate.album}
                      </Text>
                      <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                        {subtitleParts.join(" · ")}
                      </Text>
                      <View
                        layout={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 6,
                          flexWrap: "wrap",
                        }}
                      >
                        <View
                          layout={{ paddingHorizontal: 7, paddingVertical: 2 }}
                          style={{ background: theme.secondaryContainer, cornerRadius: 999 }}
                        >
                          <Text
                            fontSize={11}
                            fontWeight="medium"
                            color={theme.onSecondaryContainer}
                          >
                            {badgeText}
                          </Text>
                        </View>
                        <View
                          layout={{ paddingHorizontal: 7, paddingVertical: 2 }}
                          style={{
                            background:
                              coverInfo.missing || coverInfo.low
                                ? theme.errorContainer
                                : theme.primaryContainer,
                            cornerRadius: 999,
                          }}
                        >
                          <Text
                            fontSize={11}
                            fontWeight="medium"
                            color={
                              coverInfo.missing || coverInfo.low
                                ? theme.onErrorContainer
                                : theme.onPrimaryContainer
                            }
                          >
                            {coverInfo.label}
                          </Text>
                        </View>
                      </View>
                      {candidate.title.toLowerCase() !== track.title.toLowerCase() ? (
                        <Text
                          fontSize={11}
                          color={theme.muted}
                          numberOfLines={1}
                          layout={{ flexShrink: 1 }}
                        >
                          {candidate.title}
                        </Text>
                      ) : null}
                    </View>
                    {isApplying ? (
                      <M3LoadingIndicator size={20} contentDescription="Applying metadata" />
                    ) : (
                      <MaterialIcon name="check" size={20} color={theme.muted} />
                    )}
                  </Pressable>
                );
              })
            )}
          </GroupedSection>
        </>
      ) : null}
    </ScrollPage>
  );
}
