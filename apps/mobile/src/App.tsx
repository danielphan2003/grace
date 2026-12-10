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

export function App() {
  const controller = getMobileGraceController();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [serverSheetOpen, setServerSheetOpen] = useState(false);
  const [stageOpen, setStageOpen] = useState(false);

  const currentTrack = state.currentTrack;
  const isPlaying = state.playback.state === "playing";
  const progressRatio =
    state.playback.durationMs > 0
      ? Math.min(1, Math.max(0, state.playback.positionMs / state.playback.durationMs))
      : 0;
  const currentCoverUri = coverUriFor(state.serverUrl, currentTrack?.coverHash);

  return (
    <SafeAreaView style={styles.root}>
      {/* Clean Topbar */}
      <View style={styles.header}>
        <View style={styles.brandRow}>
          <View style={styles.brandDisc} />
          <View>
            <Text style={styles.brand}>Grace</Text>
            <Text style={styles.meta}>{state.trackCount} local tracks</Text>
          </View>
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
          <Text style={styles.statusPillText}>{state.isSyncing ? "Syncing" : "Server"}</Text>
        </Pressable>
      </View>

      {/* Instant FTS5 Search */}
      <View style={styles.searchWrap}>
        <TextInput
          style={styles.searchInput}
          value={state.query}
          onChangeText={(text) => controller.searchLocal(text)}
          placeholder="Search offline library"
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

      {state.statusMessage !== null ? (
        <View style={styles.noticeBanner}>
          <Text style={styles.noticeText}>{state.statusMessage}</Text>
        </View>
      ) : null}

      {/* Track Library */}
      <FlatList
        data={state.tracks}
        keyExtractor={(item) => item.id}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>
              {state.query.length > 0 ? "No matching tracks" : "No local tracks yet"}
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
        }
        renderItem={({ item, index }) => {
          const isActive = currentTrack?.id === item.id;
          const thumbUri = coverUriFor(state.serverUrl, item.coverHash);
          return (
            <Pressable
              accessibilityRole="button"
              style={[styles.trackRow, isActive ? styles.trackRowActive : undefined]}
              onPress={() => void controller.playTrackAt(index)}
            >
              {thumbUri !== null ? (
                <Image source={{ uri: thumbUri }} style={styles.thumb} />
              ) : (
                <View style={[styles.thumb, styles.thumbPlaceholder]}>
                  <View style={styles.thumbSpindle} />
                </View>
              )}

              <View style={styles.trackMeta}>
                <Text
                  numberOfLines={1}
                  style={[styles.trackTitle, isActive ? styles.accentText : undefined]}
                >
                  {item.title}
                </Text>
                <Text numberOfLines={1} style={styles.trackSub}>
                  {item.artist} · {item.album}
                </Text>
              </View>

              <Text style={styles.trackDuration}>{formatDuration(item.durationMs)}</Text>
            </Pressable>
          );
        }}
      />

      {/* Floating Glass Mini-Player */}
      <View style={styles.miniPlayerShell}>
        <View style={styles.miniProgressTrack}>
          <View style={[styles.miniProgressFill, { width: `${progressRatio * 100}%` }]} />
        </View>

        <View style={styles.miniPlayerBody}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open now playing and karaoke stage"
            disabled={currentTrack === null}
            style={styles.miniTrackTouch}
            onPress={() => setStageOpen(true)}
          >
            {currentCoverUri !== null ? (
              <Image source={{ uri: currentCoverUri }} style={styles.miniThumb} />
            ) : (
              <View style={[styles.miniThumb, styles.thumbPlaceholder]}>
                <View style={styles.thumbSpindle} />
              </View>
            )}
            <View style={styles.miniMeta}>
              <Text numberOfLines={1} style={styles.miniTitle}>
                {currentTrack !== null ? currentTrack.title : "Nothing playing"}
              </Text>
              <Text numberOfLines={1} style={styles.miniArtist}>
                {currentTrack !== null ? currentTrack.artist : "Tap any track to listen"}
              </Text>
            </View>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isPlaying ? "Pause" : "Play"}
            style={styles.miniPlayButton}
            onPress={() => controller.togglePlay()}
            disabled={state.tracks.length === 0}
          >
            <Text style={styles.miniPlayButtonText}>{isPlaying ? "Pause" : "Play"}</Text>
          </Pressable>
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
              <Text style={styles.sheetTitle}>Server and Sync</Text>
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
                <Text style={styles.statsLabel}>Local SQLite tracks</Text>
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
                  LAN / Wi-Fi (Lossless)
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

      {/* Full-Screen Now Playing & 120 fps Karaoke Stage */}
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

            <Text style={styles.stageEyebrow}>NOW PLAYING</Text>

            <Pressable
              accessibilityRole="button"
              style={[
                styles.rgPill,
                state.replayGainMode !== "off" ? styles.rgPillActive : undefined,
              ]}
              onPress={() => controller.cycleReplayGain()}
            >
              <Text
                style={[
                  styles.rgPillText,
                  state.replayGainMode !== "off" ? styles.accentText : undefined,
                ]}
              >
                RG {state.replayGainMode}
              </Text>
            </Pressable>
          </View>

          {currentTrack !== null ? (
            <View style={styles.stageTrackHeader}>
              {currentCoverUri !== null ? (
                <Image source={{ uri: currentCoverUri }} style={styles.stageSleeve} />
              ) : (
                <View style={[styles.stageSleeve, styles.thumbPlaceholder]}>
                  <View style={styles.thumbSpindle} />
                </View>
              )}
              <View style={styles.stageMeta}>
                <Text numberOfLines={2} style={styles.stageTitle}>
                  {currentTrack.title}
                </Text>
                <Text numberOfLines={1} style={styles.stageArtist}>
                  {currentTrack.artist}
                </Text>
                <Text numberOfLines={1} style={styles.stageAlbum}>
                  {currentTrack.album}
                </Text>
              </View>
            </View>
          ) : null}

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
                      isActive ? styles.lyricLineCardActive : undefined,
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
                                    ? styles.accentText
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

          <View style={styles.stageTransport}>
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
            </View>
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
    paddingTop: 12,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 14,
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
    backgroundColor: GRACE_TOKENS.color.amber,
  },
  brand: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 22,
    fontWeight: "600",
    letterSpacing: -0.4,
  },
  meta: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 12,
  },
  statusPill: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: GRACE_TOKENS.radius.pill,
    backgroundColor: GRACE_TOKENS.color.surface,
    borderWidth: 1,
    borderColor: GRACE_TOKENS.color.borderStrong,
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
    backgroundColor: GRACE_TOKENS.color.amber,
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
  noticeBanner: {
    backgroundColor: GRACE_TOKENS.color.amberSoft,
    borderColor: "rgba(230, 172, 76, 0.25)",
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.card,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 10,
  },
  noticeText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 12,
  },
  list: {
    flex: 1,
  },
  listContent: {
    paddingBottom: 16,
  },
  emptyCard: {
    marginTop: 20,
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
    minHeight: 62,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 9,
    paddingHorizontal: 10,
    borderRadius: GRACE_TOKENS.radius.card,
    marginBottom: 4,
  },
  trackRowActive: {
    backgroundColor: GRACE_TOKENS.color.amberSoft,
    borderWidth: 1,
    borderColor: "rgba(230, 172, 76, 0.24)",
  },
  thumb: {
    width: 44,
    height: 44,
    borderRadius: 9,
    backgroundColor: GRACE_TOKENS.color.elevated,
  },
  thumbPlaceholder: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: GRACE_TOKENS.color.borderStrong,
  },
  thumbSpindle: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: GRACE_TOKENS.color.inkMuted,
  },
  trackMeta: {
    flex: 1,
  },
  trackTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 15,
    fontWeight: "500",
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
  accentText: {
    color: GRACE_TOKENS.color.amber,
  },
  miniPlayerShell: {
    marginBottom: 8,
    backgroundColor: GRACE_TOKENS.color.deck,
    borderColor: GRACE_TOKENS.color.borderStrong,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.sleeve,
    overflow: "hidden",
  },
  miniProgressTrack: {
    height: 2,
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  miniProgressFill: {
    height: 2,
    backgroundColor: GRACE_TOKENS.color.amber,
  },
  miniPlayerBody: {
    flexDirection: "row",
    alignItems: "center",
    padding: 8,
    gap: 8,
  },
  miniTrackTouch: {
    flex: 1,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  miniThumb: {
    width: 40,
    height: 40,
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
  miniPlayButton: {
    minWidth: 64,
    minHeight: 44,
    borderRadius: GRACE_TOKENS.radius.pill,
    backgroundColor: GRACE_TOKENS.color.amber,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  miniPlayButtonText: {
    color: GRACE_TOKENS.color.amberInk,
    fontSize: 13,
    fontWeight: "700",
  },
  primaryButton: {
    minHeight: 44,
    backgroundColor: GRACE_TOKENS.color.amber,
    borderRadius: GRACE_TOKENS.radius.control,
    paddingHorizontal: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryButtonText: {
    color: GRACE_TOKENS.color.amberInk,
    fontSize: 14,
    fontWeight: "600",
  },
  sheetBackdrop: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0, 0, 0, 0.7)",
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
    fontWeight: "600",
  },
  sheetCloseButton: {
    minHeight: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
  },
  sheetCloseText: {
    color: GRACE_TOKENS.color.amber,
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
    borderColor: GRACE_TOKENS.color.amber,
    backgroundColor: GRACE_TOKENS.color.amberSoft,
  },
  segmentText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    fontWeight: "500",
  },
  segmentTextActive: {
    color: GRACE_TOKENS.color.amber,
    fontWeight: "600",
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
  stageEyebrow: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 1.4,
  },
  rgPill: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: GRACE_TOKENS.radius.pill,
    borderWidth: 1,
    borderColor: GRACE_TOKENS.color.border,
    justifyContent: "center",
  },
  rgPillActive: {
    borderColor: "rgba(230, 172, 76, 0.35)",
    backgroundColor: GRACE_TOKENS.color.amberSoft,
  },
  rgPillText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    fontWeight: "600",
  },
  stageTrackHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: GRACE_TOKENS.color.border,
  },
  stageSleeve: {
    width: 68,
    height: 68,
    borderRadius: 12,
    backgroundColor: GRACE_TOKENS.color.elevated,
  },
  stageMeta: {
    flex: 1,
  },
  stageTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 20,
    fontWeight: "600",
    letterSpacing: -0.3,
  },
  stageArtist: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 14,
    marginTop: 2,
  },
  stageAlbum: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 12,
    marginTop: 1,
  },
  lyricsScroll: {
    flex: 1,
  },
  lyricsContent: {
    paddingHorizontal: 20,
    paddingVertical: 20,
    gap: 12,
  },
  lyricsEmpty: {
    color: GRACE_TOKENS.color.inkMuted,
    textAlign: "center",
    marginTop: 48,
    fontSize: 14,
  },
  lyricLineCard: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 14,
    borderLeftWidth: 3,
    borderLeftColor: "transparent",
  },
  lyricLineCardActive: {
    backgroundColor: "rgba(236, 169, 68, 0.09)",
    borderLeftColor: GRACE_TOKENS.color.amber,
  },
  duetLabel: {
    color: "#e39d86",
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 1.4,
    marginBottom: 4,
  },
  lyricAlignRight: {
    alignItems: "flex-end",
  },
  lyricIndent: {
    paddingLeft: 26,
  },
  lyricText: {
    color: "#b4aa9c",
    fontSize: 18,
    fontWeight: "500",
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
    color: "#988f82",
  },
  lyricUpcomingActive: {
    color: "#e9e1d4",
  },
  lyricRomanization: {
    color: "#c8bfb1",
    fontSize: 13.5,
    marginTop: 5,
  },
  lyricTranslation: {
    color: "#998f82",
    fontSize: 12.5,
    fontStyle: "italic",
    marginTop: 2,
  },
  textRight: {
    textAlign: "right",
  },
  stageTransport: {
    backgroundColor: GRACE_TOKENS.color.deck,
    borderTopWidth: 1,
    borderTopColor: GRACE_TOKENS.color.border,
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 22,
  },
  stageProgressWrap: {
    marginBottom: 14,
  },
  stageProgressTrack: {
    height: 4,
    borderRadius: 2,
    backgroundColor: "rgba(255, 255, 255, 0.12)",
    overflow: "hidden",
  },
  stageProgressFill: {
    height: 4,
    borderRadius: 2,
    backgroundColor: GRACE_TOKENS.color.amber,
  },
  stageTimeRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 6,
  },
  stageTime: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  stageButtonsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 20,
  },
  transportSecondary: {
    minHeight: 48,
    minWidth: 68,
    borderRadius: GRACE_TOKENS.radius.pill,
    backgroundColor: GRACE_TOKENS.color.surface,
    borderWidth: 1,
    borderColor: GRACE_TOKENS.color.border,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  transportSecondaryText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 14,
    fontWeight: "500",
  },
  transportPrimary: {
    minHeight: 54,
    minWidth: 96,
    borderRadius: GRACE_TOKENS.radius.pill,
    backgroundColor: GRACE_TOKENS.color.amber,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 22,
  },
  transportPrimaryText: {
    color: GRACE_TOKENS.color.amberInk,
    fontSize: 15,
    fontWeight: "700",
  },
});
