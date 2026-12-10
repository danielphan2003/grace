import { GRACE_TOKENS } from "@grace/client-runtime";
import { useState, useSyncExternalStore } from "react";
import {
  FlatList,
  Image,
  Modal,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { getMobileGraceController } from "./runtime/nativeController.ts";

const formatDuration = (ms: number): string => {
  const secs = Math.max(0, Math.floor(ms / 1_000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
};

const formatCacheMb = (bytes: number): string => {
  if (bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  return mb < 0.1 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${mb.toFixed(1)} MB`;
};

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

const needsWordSpace = (current: string, next: string | undefined): boolean => {
  if (next === undefined) return false;
  if (CJK_CHAR_RE.test(current) && CJK_CHAR_RE.test(next)) return false;
  return true;
};

const coverUriFor = (serverUrl: string, coverHash?: string): string | null => {
  if (coverHash === undefined) return null;
  const base = serverUrl.trim().replace(/\/+$/u, "");
  return `${base}/api/covers/${encodeURIComponent(coverHash)}`;
};

type MobileFilter = "all" | "songs" | "albums";
type MobileStageTab = "player" | "lyrics" | "queue";

export function App() {
  const controller = getMobileGraceController();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [filter, setFilter] = useState<MobileFilter>("all");
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [serverSheetOpen, setServerSheetOpen] = useState(false);
  const [stageOpen, setStageOpen] = useState(false);
  const [stageTab, setStageTab] = useState<MobileStageTab>("player");

  const currentTrack = state.currentTrack;
  const isPlaying = state.playback.state === "playing";
  const progressRatio =
    state.playback.durationMs > 0
      ? Math.min(1, Math.max(0, state.playback.positionMs / state.playback.durationMs))
      : 0;
  const currentCoverUri = coverUriFor(state.serverUrl, currentTrack?.coverHash);

  const albumMap = new Map<
    string,
    {
      readonly key: string;
      readonly album: string;
      readonly artist: string;
      readonly coverHash?: string | undefined;
      readonly firstIndex: number;
    }
  >();
  state.tracks.forEach((track, idx) => {
    const key = `${track.album}::${track.artist}`;
    if (!albumMap.has(key)) {
      albumMap.set(key, {
        key,
        album: track.album,
        artist: track.artist,
        coverHash: track.coverHash,
        firstIndex: idx,
      });
    }
  });
  const albums = Array.from(albumMap.values());

  const visibleTracks = state.tracks.filter((track) => {
    if (selectedAlbumKey !== null) {
      return `${track.album}::${track.artist}` === selectedAlbumKey;
    }
    return true;
  });

  return (
    <SafeAreaView style={styles.root}>
      {/* Clean Symfonium Top Header */}
      <View style={styles.header}>
        <View style={styles.brandRow}>
          <View style={styles.brandDisc} />
          <Text style={styles.brand}>Grace</Text>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open server and sync settings"
          style={styles.statusPill}
          onPress={() => setServerSheetOpen(true)}
        >
          <View
            style={[
              styles.statusDot,
              state.isSyncing ? styles.statusDotSyncing : styles.statusDotReady,
            ]}
          />
          <Text style={styles.statusPillText}>{state.isSyncing ? "Syncing" : "Library"}</Text>
        </Pressable>
      </View>

      {/* Instant FTS5 Search Pill */}
      <View style={styles.searchWrap}>
        <TextInput
          style={styles.searchInput}
          value={state.query}
          onChangeText={(text) => controller.searchLocal(text)}
          placeholder="Search songs, albums, artists"
          placeholderTextColor={GRACE_TOKENS.color.inkMuted}
          returnKeyType="search"
        />
        {state.query.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            style={styles.clearButton}
            onPress={() => controller.searchLocal("")}
          >
            <Text style={styles.clearButtonText}>Clear</Text>
          </Pressable>
        ) : null}
      </View>

      {/* Symfonium Single-Page Filter Chips */}
      <View style={styles.chipRow}>
        {(
          [
            { id: "all", label: "All" },
            { id: "songs", label: "Songs" },
            { id: "albums", label: "Albums" },
          ] as const
        ).map((chip) => {
          const active = filter === chip.id && selectedAlbumKey === null;
          return (
            <Pressable
              key={chip.id}
              accessibilityRole="button"
              style={[styles.chip, active ? styles.chipActive : undefined]}
              onPress={() => {
                setFilter(chip.id);
                setSelectedAlbumKey(null);
              }}
            >
              <Text style={[styles.chipText, active ? styles.chipTextActive : undefined]}>
                {chip.label}
              </Text>
            </Pressable>
          );
        })}

        {selectedAlbumKey !== null ? (
          <Pressable
            accessibilityRole="button"
            style={styles.chip}
            onPress={() => setSelectedAlbumKey(null)}
          >
            <Text style={styles.chipText}>All library</Text>
          </Pressable>
        ) : null}
      </View>

      {state.statusMessage !== null ? (
        <View style={styles.noticeBanner}>
          <Text style={styles.noticeText}>{state.statusMessage}</Text>
        </View>
      ) : null}

      {/* Symfonium Single-Page Library List + Horizontal Albums Shelf */}
      <FlatList
        data={filter === "albums" ? [] : visibleTracks}
        keyExtractor={(item) => item.id}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        ListHeaderComponent={
          selectedAlbumKey === null &&
          (filter === "all" || filter === "albums") &&
          albums.length > 0 ? (
            <View style={styles.albumsSection}>
              <Text style={styles.sectionHeading}>Albums</Text>
              <ScrollView
                horizontal={filter === "all"}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={filter === "all" ? styles.albumsCarousel : styles.albumsGrid}
              >
                {albums.map((item) => {
                  const uri = coverUriFor(state.serverUrl, item.coverHash);
                  return (
                    <Pressable
                      key={item.key}
                      accessibilityRole="button"
                      style={filter === "all" ? styles.albumCard : styles.albumGridCard}
                      onPress={() => {
                        setSelectedAlbumKey(item.key);
                        setFilter("all");
                      }}
                    >
                      {uri !== null ? (
                        <Image source={{ uri }} style={styles.albumArt} />
                      ) : (
                        <View style={[styles.albumArt, styles.thumbPlaceholder]}>
                          <Text style={styles.monogram}>
                            {item.album.slice(0, 1).toUpperCase()}
                          </Text>
                        </View>
                      )}
                      <Text numberOfLines={1} style={styles.albumTitle}>
                        {item.album}
                      </Text>
                      <Text numberOfLines={1} style={styles.albumArtist}>
                        {item.artist}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              {filter === "all" ? <Text style={styles.sectionHeading}>Quick picks</Text> : null}
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          filter === "albums" ? undefined : (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>
                {state.query.length > 0 ? "No matching songs" : "No local songs yet"}
              </Text>
              <Text style={styles.emptyBody}>
                {state.query.length > 0
                  ? "Try another title, artist, or album."
                  : "Connect to your Grace server to pull your lossless library and synced lyrics."}
              </Text>
              {state.query.length === 0 ? (
                <Pressable
                  accessibilityRole="button"
                  style={styles.primaryButton}
                  onPress={() => setServerSheetOpen(true)}
                >
                  <Text style={styles.primaryButtonText}>Connect and sync</Text>
                </Pressable>
              ) : null}
            </View>
          )
        }
        renderItem={({ item }) => {
          const isActive = currentTrack?.id === item.id;
          const thumbUri = coverUriFor(state.serverUrl, item.coverHash);
          const originalIdx = state.tracks.findIndex((t) => t.id === item.id);
          return (
            <Pressable
              accessibilityRole="button"
              style={[styles.trackRow, isActive ? styles.trackRowActive : undefined]}
              onPress={() => void controller.playTrackAt(originalIdx >= 0 ? originalIdx : 0)}
            >
              {thumbUri !== null ? (
                <Image source={{ uri: thumbUri }} style={styles.thumb} />
              ) : (
                <View style={[styles.thumb, styles.thumbPlaceholder]}>
                  <Text style={styles.thumbMonogram}>
                    {(item.album || item.title).slice(0, 1).toUpperCase()}
                  </Text>
                </View>
              )}

              <View style={styles.trackMeta}>
                <Text
                  numberOfLines={1}
                  style={[styles.trackTitle, isActive ? styles.activeTrackTitle : undefined]}
                >
                  {item.title}
                </Text>
                <Text numberOfLines={1} style={styles.trackSub}>
                  {item.artist}
                </Text>
              </View>

              <Text style={styles.trackDuration}>{formatDuration(item.durationMs)}</Text>
            </Pressable>
          );
        }}
      />

      {/* Metrolist / Symfonium Floating Mini-Player */}
      <View style={styles.miniPlayerShell}>
        <View style={styles.miniPlayerBody}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open now playing"
            disabled={currentTrack === null}
            style={styles.miniTrackTouch}
            onPress={() => setStageOpen(true)}
          >
            {currentCoverUri !== null ? (
              <Image source={{ uri: currentCoverUri }} style={styles.miniThumb} />
            ) : (
              <View style={[styles.miniThumb, styles.thumbPlaceholder]}>
                <Text style={styles.thumbMonogram}>G</Text>
              </View>
            )}
            <View style={styles.miniMeta}>
              <Text numberOfLines={1} style={styles.miniTitle}>
                {currentTrack !== null ? currentTrack.title : "Nothing playing"}
              </Text>
              <Text numberOfLines={1} style={styles.miniArtist}>
                {currentTrack !== null ? currentTrack.artist : "Tap any song to listen"}
              </Text>
            </View>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isPlaying ? "Pause" : "Play"}
            style={styles.miniIconButton}
            onPress={() => controller.togglePlay()}
            disabled={state.tracks.length === 0}
          >
            <Text style={styles.miniIconText}>{isPlaying ? "Pause" : "Play"}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Next track"
            style={styles.miniIconButton}
            onPress={() => controller.playNext()}
            disabled={currentTrack === null}
          >
            <Text style={styles.miniIconSecondary}>Next</Text>
          </Pressable>
        </View>

        <View style={styles.miniProgressWrap}>
          <View style={styles.miniProgressTrack}>
            <View style={[styles.miniProgressFill, { width: `${progressRatio * 100}%` }]} />
          </View>
        </View>
      </View>

      {/* Server & Sync Settings Sheet */}
      <Modal
        visible={serverSheetOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setServerSheetOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <View style={styles.sheetCard}>
            <View style={styles.sheetHeader}>
              <Text style={styles.sheetTitle}>Library and Sync</Text>
              <Pressable
                accessibilityRole="button"
                style={styles.sheetCloseButton}
                onPress={() => setServerSheetOpen(false)}
              >
                <Text style={styles.sheetCloseText}>Done</Text>
              </Pressable>
            </View>

            <Text style={styles.fieldLabel}>Server URL</Text>
            <TextInput
              style={styles.sheetInput}
              value={state.serverUrl}
              onChangeText={(text) => controller.setServerUrl(text)}
              placeholder="https://music.c-137.me"
              placeholderTextColor={GRACE_TOKENS.color.inkMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <View style={styles.statsCard}>
              <View style={styles.statsRow}>
                <Text style={styles.statsLabel}>Local songs</Text>
                <Text style={styles.statsValue}>{state.trackCount}</Text>
              </View>
              <View style={styles.statsRow}>
                <Text style={styles.statsLabel}>Sync cursor</Text>
                <Text style={styles.statsValue}>{state.syncCursor}</Text>
              </View>
              <View style={styles.statsRow}>
                <Text style={styles.statsLabel}>Audio cache</Text>
                <Text style={styles.statsValue}>
                  {formatCacheMb(state.playback.cacheUsedBytes)}
                </Text>
              </View>
            </View>

            <View style={styles.networkRow}>
              <Pressable
                accessibilityRole="button"
                style={[
                  styles.segmentButton,
                  state.network === "lan-wifi" ? styles.segmentButtonActive : undefined,
                ]}
                onPress={() => controller.setNetworkProfile("lan-wifi")}
              >
                <Text
                  style={[
                    styles.segmentText,
                    state.network === "lan-wifi" ? styles.segmentTextActive : undefined,
                  ]}
                >
                  Wi-Fi (Lossless)
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={[
                  styles.segmentButton,
                  state.network === "cellular" ? styles.segmentButtonActive : undefined,
                ]}
                onPress={() => controller.setNetworkProfile("cellular")}
              >
                <Text
                  style={[
                    styles.segmentText,
                    state.network === "cellular" ? styles.segmentTextActive : undefined,
                  ]}
                >
                  Cellular (Opus)
                </Text>
              </Pressable>
            </View>

            <Pressable
              accessibilityRole="button"
              style={[styles.primaryButton, styles.sheetSyncButton]}
              onPress={() => void controller.syncLibrary()}
              disabled={state.isSyncing}
            >
              <Text style={styles.primaryButtonText}>
                {state.isSyncing ? "Syncing library..." : "Sync library now"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      {/* Full-Screen Metrolist / YT Music Now Playing Sheet */}
      <Modal visible={stageOpen} animationType="slide" onRequestClose={() => setStageOpen(false)}>
        <SafeAreaView style={styles.stageRoot}>
          <View style={styles.stageTopBar}>
            <Pressable
              accessibilityRole="button"
              style={styles.stageTopButton}
              onPress={() => setStageOpen(false)}
            >
              <Text style={styles.stageTopButtonText}>Close</Text>
            </Pressable>

            <View style={styles.stageTopCenter}>
              <Text style={styles.stageEyebrow}>PLAYING FROM LIBRARY</Text>
              {currentTrack !== null ? (
                <Text numberOfLines={1} style={styles.stageTopAlbum}>
                  {currentTrack.album}
                </Text>
              ) : null}
            </View>

            <Pressable
              accessibilityRole="button"
              style={styles.rgPill}
              onPress={() => controller.cycleReplayGain()}
            >
              <Text style={styles.rgPillText}>RG {state.replayGainMode}</Text>
            </Pressable>
          </View>

          {stageTab === "player" ? (
            <View style={styles.playerTabBody}>
              <View style={styles.heroArtWrap}>
                {currentCoverUri !== null ? (
                  <Image source={{ uri: currentCoverUri }} style={styles.heroArt} />
                ) : (
                  <View style={[styles.heroArt, styles.thumbPlaceholder]}>
                    <Text style={styles.heroMonogram}>
                      {(currentTrack?.album ?? "G").slice(0, 1).toUpperCase()}
                    </Text>
                  </View>
                )}
              </View>

              <View style={styles.heroMeta}>
                <Text numberOfLines={1} style={styles.stageTitle}>
                  {currentTrack?.title ?? "Nothing playing"}
                </Text>
                <Text numberOfLines={1} style={styles.stageArtist}>
                  {currentTrack?.artist ?? ""}
                </Text>
              </View>

              <View style={styles.stageProgressWrap}>
                <View style={styles.stageProgressTrack}>
                  <View style={[styles.stageProgressFill, { width: `${progressRatio * 100}%` }]} />
                </View>
                <View style={styles.stageTimeRow}>
                  <Text style={styles.stageTime}>{formatDuration(state.playback.positionMs)}</Text>
                  <Text style={styles.stageTime}>{formatDuration(state.playback.durationMs)}</Text>
                </View>
              </View>

              <View style={styles.stageButtonsRow}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.transportSmall}
                  onPress={() => controller.toggleShuffle()}
                >
                  <Text
                    style={[
                      styles.transportSmallText,
                      state.shuffle ? styles.transportActiveText : undefined,
                    ]}
                  >
                    Shuf
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={styles.transportSecondary}
                  onPress={() => controller.playPrevious()}
                >
                  <Text style={styles.transportSecondaryText}>Prev</Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={styles.transportPrimary}
                  onPress={() => controller.togglePlay()}
                >
                  <Text style={styles.transportPrimaryText}>{isPlaying ? "Pause" : "Play"}</Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={styles.transportSecondary}
                  onPress={() => controller.playNext()}
                >
                  <Text style={styles.transportSecondaryText}>Next</Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  style={styles.transportSmall}
                  onPress={() => controller.cycleRepeatMode()}
                >
                  <Text
                    style={[
                      styles.transportSmallText,
                      state.repeatMode !== "off" ? styles.transportActiveText : undefined,
                    ]}
                  >
                    {state.repeatMode === "one" ? "Rep 1" : "Rep"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : stageTab === "lyrics" ? (
            <ScrollView style={styles.lyricsScroll} contentContainerStyle={styles.lyricsContent}>
              {state.lyrics === null || state.lyrics.lines.length === 0 ? (
                <Text style={styles.lyricsEmpty}>No synced lyrics cached for this track.</Text>
              ) : (
                state.lyrics.lines.map((line, lineIdx) => {
                  const isActive = lineIdx === state.activeLyric.lineIndex;
                  const isPast =
                    state.activeLyric.lineIndex >= 0 && lineIdx < state.activeLyric.lineIndex;
                  const isDuet = line.voice === "duet";
                  const isBg = line.voice === "background";
                  return (
                    <Pressable
                      key={`${line.startMs}-${lineIdx}`}
                      accessibilityRole="button"
                      onPress={() => controller.seekTo(line.startMs)}
                      style={[
                        styles.lyricLineCard,
                        isDuet ? styles.lyricAlignRight : undefined,
                        isBg ? styles.lyricIndent : undefined,
                      ]}
                    >
                      {isDuet ? <Text style={styles.duetLabel}>DUET</Text> : null}
                      <Text
                        style={[
                          styles.lyricText,
                          isBg ? styles.lyricTextBg : undefined,
                          isActive
                            ? styles.lyricTextActive
                            : isPast
                              ? styles.lyricTextPast
                              : undefined,
                          isDuet ? styles.textRight : undefined,
                        ]}
                      >
                        {line.words.length > 0
                          ? line.words.map((word, wordIdx) => {
                              const nextWord = line.words[wordIdx + 1]?.text;
                              const addSpace = needsWordSpace(word.text, nextWord);
                              const sung =
                                isPast || (isActive && wordIdx <= state.activeLyric.wordIndex);
                              return (
                                <Text
                                  key={`${word.startMs}-${wordIdx}`}
                                  style={
                                    isActive && sung
                                      ? styles.lyricSungActive
                                      : isActive
                                        ? styles.lyricUpcomingActive
                                        : undefined
                                  }
                                >
                                  {word.text}
                                  {addSpace ? " " : ""}
                                </Text>
                              );
                            })
                          : line.text}
                      </Text>
                      {line.romanization !== undefined ? (
                        <Text
                          style={[styles.lyricRomanization, isDuet ? styles.textRight : undefined]}
                        >
                          {line.romanization}
                        </Text>
                      ) : null}
                      {line.translation !== undefined ? (
                        <Text
                          style={[styles.lyricTranslation, isDuet ? styles.textRight : undefined]}
                        >
                          {line.translation}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })
              )}
            </ScrollView>
          ) : (
            <FlatList
              data={state.tracks}
              keyExtractor={(item) => item.id}
              style={styles.list}
              contentContainerStyle={styles.queueContent}
              renderItem={({ item, index }) => {
                const isActive = currentTrack?.id === item.id;
                return (
                  <Pressable
                    accessibilityRole="button"
                    style={[styles.trackRow, isActive ? styles.trackRowActive : undefined]}
                    onPress={() => void controller.playTrackAt(index)}
                  >
                    <View style={styles.trackMeta}>
                      <Text
                        numberOfLines={1}
                        style={[styles.trackTitle, isActive ? styles.activeTrackTitle : undefined]}
                      >
                        {item.title}
                      </Text>
                      <Text numberOfLines={1} style={styles.trackSub}>
                        {item.artist}
                      </Text>
                    </View>
                    <Text style={styles.trackDuration}>{formatDuration(item.durationMs)}</Text>
                  </Pressable>
                );
              }}
            />
          )}

          {/* Metrolist Bottom Tab Switcher */}
          <View style={styles.stageBottomTabs}>
            {(
              [
                { id: "player", label: "Player" },
                { id: "lyrics", label: "Lyrics" },
                { id: "queue", label: "Up Next" },
              ] as const
            ).map((tab) => {
              const active = stageTab === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="button"
                  style={[styles.stageTabPill, active ? styles.stageTabPillActive : undefined]}
                  onPress={() => setStageTab(tab.id)}
                >
                  <Text
                    style={[styles.stageTabText, active ? styles.stageTabTextActive : undefined]}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: GRACE_TOKENS.color.canvas,
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 12,
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  brandDisc: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: GRACE_TOKENS.color.accent,
  },
  brand: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 21,
    fontWeight: "700",
    letterSpacing: -0.5,
  },
  statusPill: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: GRACE_TOKENS.radius.pill,
    backgroundColor: GRACE_TOKENS.color.surface,
    borderWidth: 1,
    borderColor: GRACE_TOKENS.color.border,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusDotReady: {
    backgroundColor: GRACE_TOKENS.color.live,
  },
  statusDotSyncing: {
    backgroundColor: GRACE_TOKENS.color.accent,
  },
  statusPillText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 13,
    fontWeight: "500",
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 10,
  },
  searchInput: {
    flex: 1,
    minHeight: 44,
    backgroundColor: GRACE_TOKENS.color.surface,
    borderColor: GRACE_TOKENS.color.border,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.pill,
    paddingHorizontal: 16,
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 14,
  },
  clearButton: {
    minHeight: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
  },
  clearButtonText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 13,
  },
  chipRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 12,
  },
  chip: {
    minHeight: 36,
    paddingHorizontal: 16,
    borderRadius: GRACE_TOKENS.radius.pill,
    backgroundColor: GRACE_TOKENS.color.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  chipActive: {
    backgroundColor: GRACE_TOKENS.color.accent,
  },
  chipText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 13,
    fontWeight: "600",
  },
  chipTextActive: {
    color: GRACE_TOKENS.color.accentInk,
  },
  noticeBanner: {
    backgroundColor: GRACE_TOKENS.color.surface,
    borderColor: GRACE_TOKENS.color.borderStrong,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.card,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 10,
  },
  noticeText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
  },
  list: {
    flex: 1,
  },
  listContent: {
    paddingBottom: 16,
  },
  albumsSection: {
    marginBottom: 8,
  },
  sectionHeading: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 18,
    fontWeight: "700",
    letterSpacing: -0.3,
    marginBottom: 10,
    marginTop: 4,
  },
  albumsCarousel: {
    gap: 12,
    paddingBottom: 14,
  },
  albumsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
  },
  albumCard: {
    width: 136,
  },
  albumGridCard: {
    width: "47%",
  },
  albumArt: {
    width: "100%",
    aspectRatio: 1,
    borderRadius: 12,
    backgroundColor: GRACE_TOKENS.color.elevated,
  },
  monogram: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 28,
    fontWeight: "700",
  },
  albumTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 13.5,
    fontWeight: "600",
    marginTop: 7,
  },
  albumArtist: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  emptyCard: {
    marginTop: 24,
    backgroundColor: GRACE_TOKENS.color.surface,
    borderColor: GRACE_TOKENS.color.border,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.sleeve,
    padding: 24,
    alignItems: "center",
  },
  emptyTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 16,
    fontWeight: "600",
    marginBottom: 6,
  },
  emptyBody: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 13,
    textAlign: "center",
    lineHeight: 19,
    marginBottom: 16,
  },
  trackRow: {
    minHeight: 60,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 8,
    paddingHorizontal: 8,
    borderRadius: GRACE_TOKENS.radius.card,
    marginBottom: 2,
  },
  trackRowActive: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  thumb: {
    width: 44,
    height: 44,
    borderRadius: 8,
    backgroundColor: GRACE_TOKENS.color.elevated,
  },
  thumbPlaceholder: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: GRACE_TOKENS.color.border,
  },
  thumbMonogram: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 16,
    fontWeight: "700",
  },
  trackMeta: {
    flex: 1,
  },
  trackTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 15,
    fontWeight: "500",
  },
  activeTrackTitle: {
    color: "#7dd3fc",
    fontWeight: "600",
  },
  trackSub: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12.5,
    marginTop: 2,
  },
  trackDuration: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  miniPlayerShell: {
    marginBottom: 8,
    backgroundColor: "#18181d",
    borderColor: GRACE_TOKENS.color.borderStrong,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.sleeve,
    overflow: "hidden",
  },
  miniPlayerBody: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  miniTrackTouch: {
    flex: 1,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  miniThumb: {
    width: 42,
    height: 42,
    borderRadius: 8,
    backgroundColor: GRACE_TOKENS.color.elevated,
  },
  miniMeta: {
    flex: 1,
  },
  miniTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 14,
    fontWeight: "600",
  },
  miniArtist: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    marginTop: 1,
  },
  miniIconButton: {
    minWidth: 48,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
  },
  miniIconText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 13,
    fontWeight: "700",
  },
  miniIconSecondary: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 13,
    fontWeight: "600",
  },
  miniProgressWrap: {
    paddingHorizontal: 12,
    paddingBottom: 6,
  },
  miniProgressTrack: {
    height: 2.5,
    borderRadius: 2,
    backgroundColor: "rgba(255, 255, 255, 0.12)",
    overflow: "hidden",
  },
  miniProgressFill: {
    height: 2.5,
    borderRadius: 2,
    backgroundColor: "#7dd3fc",
  },
  primaryButton: {
    minHeight: 44,
    backgroundColor: GRACE_TOKENS.color.accent,
    borderRadius: GRACE_TOKENS.radius.pill,
    paddingHorizontal: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryButtonText: {
    color: GRACE_TOKENS.color.accentInk,
    fontSize: 14,
    fontWeight: "700",
  },
  sheetBackdrop: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0, 0, 0, 0.72)",
  },
  sheetCard: {
    backgroundColor: GRACE_TOKENS.color.deck,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    borderColor: GRACE_TOKENS.color.borderStrong,
    padding: 20,
    paddingBottom: 32,
  },
  sheetHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 16,
  },
  sheetTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 18,
    fontWeight: "700",
  },
  sheetCloseButton: {
    minHeight: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
  },
  sheetCloseText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 14,
    fontWeight: "600",
  },
  fieldLabel: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    marginBottom: 6,
  },
  sheetInput: {
    minHeight: 44,
    backgroundColor: GRACE_TOKENS.color.surface,
    borderColor: GRACE_TOKENS.color.borderStrong,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.control,
    paddingHorizontal: 12,
    color: GRACE_TOKENS.color.inkPrimary,
    marginBottom: 14,
  },
  statsCard: {
    backgroundColor: GRACE_TOKENS.color.surface,
    borderColor: GRACE_TOKENS.color.border,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.card,
    padding: 12,
    gap: 8,
    marginBottom: 14,
  },
  statsRow: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  statsLabel: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 13,
  },
  statsValue: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 13,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  networkRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 16,
  },
  segmentButton: {
    flex: 1,
    minHeight: 44,
    borderRadius: GRACE_TOKENS.radius.control,
    borderWidth: 1,
    borderColor: GRACE_TOKENS.color.border,
    backgroundColor: GRACE_TOKENS.color.surface,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  segmentButtonActive: {
    borderColor: GRACE_TOKENS.color.accent,
    backgroundColor: GRACE_TOKENS.color.accentSoft,
  },
  segmentText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    fontWeight: "500",
  },
  segmentTextActive: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontWeight: "700",
  },
  sheetSyncButton: {
    width: "100%",
  },
  stageRoot: {
    flex: 1,
    backgroundColor: GRACE_TOKENS.color.canvas,
  },
  stageTopBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  stageTopButton: {
    minHeight: 44,
    minWidth: 56,
    justifyContent: "center",
  },
  stageTopButtonText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 14,
    fontWeight: "500",
  },
  stageTopCenter: {
    flex: 1,
    alignItems: "center",
  },
  stageEyebrow: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 1.2,
  },
  stageTopAlbum: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 12,
    fontWeight: "600",
    marginTop: 2,
  },
  rgPill: {
    minHeight: 40,
    paddingHorizontal: 10,
    justifyContent: "center",
  },
  rgPillText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    fontWeight: "600",
  },
  playerTabBody: {
    flex: 1,
    paddingHorizontal: 24,
    justifyContent: "space-between",
    paddingBottom: 16,
  },
  heroArtWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  heroArt: {
    width: 280,
    height: 280,
    borderRadius: 18,
    backgroundColor: GRACE_TOKENS.color.elevated,
  },
  heroMonogram: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 64,
    fontWeight: "700",
  },
  heroMeta: {
    marginBottom: 14,
  },
  stageTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 22,
    fontWeight: "700",
    letterSpacing: -0.4,
  },
  stageArtist: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 15,
    marginTop: 4,
  },
  stageProgressWrap: {
    marginBottom: 16,
  },
  stageProgressTrack: {
    height: 4,
    borderRadius: 2,
    backgroundColor: "rgba(255, 255, 255, 0.16)",
    overflow: "hidden",
  },
  stageProgressFill: {
    height: 4,
    borderRadius: 2,
    backgroundColor: GRACE_TOKENS.color.accent,
  },
  stageTimeRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 6,
  },
  stageTime: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
  stageButtonsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 8,
  },
  transportSmall: {
    minHeight: 44,
    minWidth: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  transportSmallText: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 12,
    fontWeight: "600",
  },
  transportActiveText: {
    color: "#7dd3fc",
  },
  transportSecondary: {
    minHeight: 48,
    minWidth: 56,
    alignItems: "center",
    justifyContent: "center",
  },
  transportSecondaryText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 15,
    fontWeight: "600",
  },
  transportPrimary: {
    minHeight: 58,
    minWidth: 96,
    borderRadius: GRACE_TOKENS.radius.pill,
    backgroundColor: GRACE_TOKENS.color.accent,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 22,
  },
  transportPrimaryText: {
    color: GRACE_TOKENS.color.accentInk,
    fontSize: 15,
    fontWeight: "700",
  },
  lyricsScroll: {
    flex: 1,
  },
  lyricsContent: {
    paddingHorizontal: 20,
    paddingVertical: 16,
    gap: 14,
  },
  lyricsEmpty: {
    color: GRACE_TOKENS.color.inkMuted,
    textAlign: "center",
    marginTop: 48,
    fontSize: 14,
  },
  lyricLineCard: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 12,
  },
  duetLabel: {
    color: "#7dd3fc",
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 1.4,
    marginBottom: 4,
  },
  lyricAlignRight: {
    alignItems: "flex-end",
  },
  lyricIndent: {
    paddingLeft: 24,
  },
  lyricText: {
    color: "rgba(255, 255, 255, 0.55)",
    fontSize: 18,
    fontWeight: "600",
    lineHeight: 26,
  },
  lyricTextBg: {
    fontSize: 15,
    fontStyle: "italic",
  },
  lyricTextActive: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 22,
    fontWeight: "700",
    lineHeight: 30,
  },
  lyricTextPast: {
    color: "rgba(255, 255, 255, 0.42)",
  },
  lyricSungActive: {
    color: "#ffffff",
  },
  lyricUpcomingActive: {
    color: "rgba(255, 255, 255, 0.55)",
  },
  lyricRomanization: {
    color: "rgba(255, 255, 255, 0.78)",
    fontSize: 13.5,
    marginTop: 5,
  },
  lyricTranslation: {
    color: "rgba(255, 255, 255, 0.58)",
    fontSize: 12.5,
    marginTop: 2,
  },
  textRight: {
    textAlign: "right",
  },
  queueContent: {
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  stageBottomTabs: {
    flexDirection: "row",
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 14,
    borderTopWidth: 1,
    borderTopColor: GRACE_TOKENS.color.border,
  },
  stageTabPill: {
    flex: 1,
    minHeight: 44,
    borderRadius: GRACE_TOKENS.radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  stageTabPillActive: {
    backgroundColor: "rgba(255, 255, 255, 0.14)",
  },
  stageTabText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 13,
    fontWeight: "600",
  },
  stageTabTextActive: {
    color: GRACE_TOKENS.color.inkPrimary,
  },
});
