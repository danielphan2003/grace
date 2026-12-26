import { useCallback, useEffect, useRef, useState } from "react";
import { buildInitialLyricsQuery, formatDuration } from "@grace/client-runtime";
import type {
  LyricsCandidate,
  LyricsCandidateSource,
  LyricsDocument,
  LyricsSyncLevel,
  Track,
  TrackId,
} from "@grace/contracts";
import { Text, TextInput, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceSelector } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";
import { useSnapshotTrack } from "./useSnapshotTrack.ts";

function formatSyncLabel(level: LyricsSyncLevel): string {
  switch (level) {
    case "word":
      return "Word-synced";
    case "line":
      return "Synced";
    case "plain":
      return "Plain";
  }
}

function formatSourceLabel(source: LyricsCandidateSource): string {
  switch (source) {
    case "amll":
      return "AMLL";
    case "lrclib":
      return "LRCLIB";
    case "netease":
      return "NetEase";
    case "qq":
      return "QQ";
    case "unison":
      return "Unison";
    case "betterlyrics":
      return "Better Lyrics";
  }
}

function describeCurrentLyrics(
  lyrics: LyricsDocument | null | undefined,
  track: Track | null | undefined,
): { readonly label: string; readonly aligned: boolean } {
  if (lyrics) {
    const hasWords = lyrics.lines.some((line) => line.words.length > 0);
    const syncLabel =
      lyrics.format === "plain" ? "Plain text" : hasWords ? "Word-synced" : "Line-synced";
    const formatLabel = lyrics.format.toUpperCase();
    const aligned = lyrics.timingSource === "aligned";
    const timingLabel = aligned ? "Aligned by Grace" : "Provider timing";
    return {
      label:
        lyrics.format === "plain"
          ? `Current: ${syncLabel}`
          : `Current: ${syncLabel} (${formatLabel}) · ${timingLabel}`,
      aligned,
    };
  }
  if (track?.hasLyrics) {
    const fmt = track.lyricsFormat ? ` (${track.lyricsFormat.toUpperCase()})` : "";
    return { label: `Current: Saved lyrics${fmt}`, aligned: false };
  }
  return { label: "Current: No lyrics", aligned: false };
}

export function LyricsSearchSheet(props: {
  readonly navigation: RootNavigationProp;
  readonly trackId: string;
}) {
  const store = getGraceStore();
  const theme = useTheme();

  const track = useSnapshotTrack(props.trackId);
  const currentLyrics = useGraceSelector((state) =>
    state.lyrics?.trackId === props.trackId ? state.lyrics : null,
  );
  const currentLyricsInfo = describeCurrentLyrics(currentLyrics, track);

  const [query, setQuery] = useState(() => (track ? buildInitialLyricsQuery(track) : ""));
  const [inputKey, setInputKey] = useState(0);
  const [candidates, setCandidates] = useState<ReadonlyArray<LyricsCandidate>>([]);
  const [loading, setLoading] = useState(true);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const runSearch = useCallback(
    async (customQuery?: string) => {
      if (!track) return;
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const trimmed = customQuery?.trim();
        const res = await store.fetchTrackLyricsCandidates(props.trackId as TrackId, {
          ...(trimmed ? { query: trimmed } : {}),
          title: track.title,
          artist: track.artist,
          album: track.album,
          durationMs: track.durationMs,
        });
        if (requestSeqRef.current !== seq) return;
        setCandidates(res.candidates);
        if (!trimmed && res.query) {
          setQuery(res.query);
          setInputKey((k) => k + 1);
        }
      } catch (err) {
        if (requestSeqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : "Could not search lyrics");
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [props.trackId, store, track],
  );

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads initial lyrics candidates when sheet opens
  useEffect(() => {
    if (!track) return;
    void runSearch();
  }, [track, runSearch]);

  const handleSearch = () => {
    dismissKeyboard();
    triggerHaptic("selection");
    void runSearch(query);
  };

  const handleApply = async (candidate: LyricsCandidate) => {
    if (applyingId !== null) return;
    dismissKeyboard();
    setApplyingId(candidate.id);
    setError(null);
    triggerHaptic("selection");
    try {
      await store.applyTrackLyrics(props.trackId as TrackId, {
        candidateId: candidate.id,
        ...(track ? { title: track.title, artist: track.artist } : {}),
      });
      triggerHaptic("confirm");
      props.navigation.goBack();
    } catch (err) {
      triggerHaptic("reject");
      setError(err instanceof Error ? err.message : "Could not apply lyrics");
      setApplyingId(null);
    }
  };

  return (
    <ScrollPage
      sheet
      gap={14}
      paddingTop={4}
      paddingBottom={24}
      header={<SheetHeader title="Search lyrics" onClose={() => props.navigation.goBack()} />}
    >
      <View
        layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
        style={{ background: theme.surfaceContainer, cornerRadius: 16 }}
      >
        <Text
          fontSize={12}
          fontWeight={currentLyricsInfo.aligned ? "semibold" : "regular"}
          color={currentLyricsInfo.aligned ? theme.primary : theme.muted}
          numberOfLines={1}
        >
          {currentLyricsInfo.label}
        </Text>
      </View>

      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          padding: 10,
        }}
        style={{ background: theme.surfaceContainer, cornerRadius: 20 }}
      >
        <TextInput
          key={inputKey}
          defaultValue={query}
          placeholder="Song or artist"
          onTextChanged={(change) => {
            setQuery(change.text);
          }}
          layout={{ flex: 1, height: 42, paddingHorizontal: 12 }}
          style={{
            background: theme.surfaceContainerLowest,
            cornerRadius: 12,
          }}
        />
        <M3Button
          variant="tonal"
          icon="search"
          label="Search"
          enabled={!loading && query.trim().length > 0}
          onPress={handleSearch}
        />
      </View>

      {error ? (
        <Text fontSize={13} color={theme.onErrorContainer} layout={{ paddingHorizontal: 4 }}>
          {error}
        </Text>
      ) : null}

      {loading ? (
        <View layout={{ alignItems: "center", paddingVertical: 28, gap: 10 }}>
          <M3LoadingIndicator size={32} contentDescription="Searching lyrics" />
        </View>
      ) : candidates.length === 0 ? (
        <Text
          fontSize={14}
          color={theme.muted}
          textAlign="center"
          layout={{ paddingVertical: 24, paddingHorizontal: 16 }}
        >
          No matches found.
        </Text>
      ) : (
        <GroupedSection>
          {candidates.map((candidate, index) => {
            const applying = applyingId === candidate.id;
            const metaParts = [
              candidate.artist,
              candidate.durationMs ? formatDuration(candidate.durationMs) : null,
              formatSyncLabel(candidate.syncLevel),
              formatSourceLabel(candidate.source),
            ].filter((part): part is string => Boolean(part && part.length > 0));
            const preview = candidate.previewLines[0] ?? "";
            return (
              <View key={candidate.id}>
                {index > 0 ? (
                  <View
                    layout={{ height: 1, marginLeft: 16 }}
                    style={{ background: theme.separator }}
                  />
                ) : null}
                <Pressable
                  disabled={applyingId !== null}
                  onPress={() => void handleApply(candidate)}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    paddingHorizontal: 16,
                    paddingVertical: 12,
                    minHeight: 60,
                  }}
                >
                  <View layout={{ flex: 1, gap: 3 }}>
                    <Text
                      fontSize={15}
                      fontWeight="semibold"
                      color={theme.foreground}
                      numberOfLines={1}
                    >
                      {candidate.title}
                    </Text>
                    <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                      {metaParts.join(" · ")}
                    </Text>
                    {preview.length > 0 ? (
                      <Text fontSize={12} color={theme.tertiaryText} numberOfLines={1}>
                        {preview}
                      </Text>
                    ) : null}
                  </View>
                  {applying ? (
                    <M3LoadingIndicator size={20} contentDescription="Applying lyrics" />
                  ) : null}
                </Pressable>
              </View>
            );
          })}
        </GroupedSection>
      )}
    </ScrollPage>
  );
}
