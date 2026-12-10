import { GRACE_TOKENS } from "@grace/client-runtime";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  FlatList,
  Image,
  Linking,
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

type MobileSection = "home" | "favorites" | "albums";

export function App() {
  const controller = getMobileGraceController();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [section, setSection] = useState<MobileSection>("home");
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [serverSheetOpen, setServerSheetOpen] = useState(false);
  const [stageOpen, setStageOpen] = useState(false);
  const [inlineLyricsOpen, setInlineLyricsOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [audioSheetOpen, setAudioSheetOpen] = useState(false);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to React Native Linking deep-link events for grace://auth/callback
  useEffect(() => {
    const handleCallbackUrl = (url: string | null | undefined) => {
      if (typeof url !== "string" || !url.startsWith("grace://auth/callback")) return;
      const match = /[?&]code=([^&]+)/u.exec(url);
      if (match?.[1] === undefined) return;
      const code = decodeURIComponent(match[1]);
      setServerSheetOpen(false);
      void controller.exchangeMobileLoginCode(code);
    };

    void Linking.getInitialURL().then(handleCallbackUrl);
    const sub = Linking.addEventListener("url", (event) => handleCallbackUrl(event.url));
    return () => {
      sub.remove();
    };
  }, [controller]);

  const openAutheliaLogin = () => {
    void Linking.openURL(controller.getMobileLoginUrl());
  };

  const currentTrack = state.currentTrack;
  const isPlaying = state.playback.state === "playing";
  const isFavorite = currentTrack !== null && state.favoriteIds.has(currentTrack.id);
  const progressRatio =
    state.playback.durationMs > 0
      ? Math.min(1, Math.max(0, state.playback.positionMs / state.playback.durationMs))
      : 0;
  const currentCoverUri = coverUriFor(state.serverUrl, currentTrack?.coverHash);
  const coverHeaders =
    state.authToken.trim().length > 0
      ? { Authorization: `Bearer ${state.authToken.trim()}` }
      : undefined;

  const favoriteTracks = state.tracks.filter((track) => state.favoriteIds.has(track.id));
  const albumMap = new Map<
    string,
    {
      readonly key: string;
      readonly album: string;
      readonly artist: string;
      readonly coverHash?: string | undefined;
    }
  >();
  for (const track of state.tracks) {
    const key = `${track.album}::${track.artist}`;
    if (!albumMap.has(key)) {
      albumMap.set(key, {
        key,
        album: track.album,
        artist: track.artist,
        coverHash: track.coverHash,
      });
    }
  }
  const albums = Array.from(albumMap.values());

  const visibleTracks = state.tracks.filter((track) => {
    if (selectedAlbumKey !== null) {
      return `${track.album}::${track.artist}` === selectedAlbumKey;
    }
    if (section === "favorites") {
      return state.favoriteIds.has(track.id);
    }
    return true;
  });

  return (
    <SafeAreaView style={styles.root}>
      {/* Symfonium-style Clean Header (search expands only on tap) */}
      <View style={styles.header}>
        {searchOpen ? (
          <View style={styles.searchBarRow}>
            <TextInput
              style={styles.searchInput}
              value={state.query}
              onChangeText={(text) => controller.searchLocal(text)}
              placeholder="Search songs, albums, artists"
              placeholderTextColor={GRACE_TOKENS.color.inkMuted}
              autoFocus
              returnKeyType="search"
            />
            <Pressable
              accessibilityRole="button"
              style={styles.headerAction}
              onPress={() => {
                setSearchOpen(false);
                controller.searchLocal("");
              }}
            >
              <Text style={styles.headerActionText}>Close</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <Pressable
              accessibilityRole="button"
              style={styles.brandRow}
              onPress={() => {
                setSection("home");
                setSelectedAlbumKey(null);
              }}
            >
              <View style={styles.brandDisc} />
              <Text style={styles.brand}>
                {selectedAlbumKey !== null
                  ? (albumMap.get(selectedAlbumKey)?.album ?? "Album")
                  : section === "favorites"
                    ? "Favorites"
                    : section === "albums"
                      ? "Albums"
                      : "Grace"}
              </Text>
            </Pressable>

            <View style={styles.topPill}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Search library"
                style={styles.topPillBtn}
                onPress={() => setSearchOpen(true)}
              >
                <Text style={styles.topPillText}>Search</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Library and sync settings"
                style={styles.topPillBtn}
                onPress={() => setServerSheetOpen(true)}
              >
                <Text style={styles.topPillText}>{state.isSyncing ? "..." : "Settings"}</Text>
              </Pressable>
            </View>
          </>
        )}
      </View>

      {state.statusMessage !== null ? (
        <View style={styles.noticeBanner}>
          <Text style={styles.noticeText}>{state.statusMessage}</Text>
        </View>
      ) : null}

      {/* Symfonium Single-Page Content */}
      <FlatList
        data={section === "albums" && selectedAlbumKey === null ? [] : visibleTracks}
        keyExtractor={(item) => item.id}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        ListHeaderComponent={
          section === "home" && selectedAlbumKey === null ? (
            <View style={styles.homeTop}>
              {/* 3 Symfonium Quick-Action Pills */}
              <View style={styles.quickRow}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.quickPill}
                  onPress={() => {
                    controller.toggleShuffle();
                    if (state.tracks.length > 0) void controller.playTrackAt(0);
                  }}
                >
                  <Text style={styles.quickPillText}>Shuffle</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.quickPill}
                  onPress={() => setSection("albums")}
                >
                  <Text style={styles.quickPillText}>Albums ({albums.length})</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.quickPill}
                  onPress={() => setSection("favorites")}
                >
                  <Text style={styles.quickPillText}>Favorites ({favoriteTracks.length})</Text>
                </Pressable>
              </View>
              <Text style={styles.sectionHeading}>Songs</Text>
            </View>
          ) : section === "albums" && selectedAlbumKey === null ? (
            <View style={styles.albumsGrid}>
              {albums.map((item) => {
                const uri = coverUriFor(state.serverUrl, item.coverHash);
                return (
                  <Pressable
                    key={item.key}
                    accessibilityRole="button"
                    style={styles.albumGridCard}
                    onPress={() => {
                      setSelectedAlbumKey(item.key);
                      setSection("home");
                    }}
                  >
                    {uri !== null ? (
                      <Image
                        source={
                          coverHeaders !== undefined ? { uri, headers: coverHeaders } : { uri }
                        }
                        style={styles.albumArt}
                      />
                    ) : (
                      <View style={[styles.albumArt, styles.thumbPlaceholder]}>
                        <Text style={styles.monogram}>{item.album.slice(0, 1).toUpperCase()}</Text>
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
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          section === "albums" ? undefined : (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>
                {state.query.length > 0 ? "No matching songs" : "No local songs yet"}
              </Text>
              <Text style={styles.emptyBody}>
                Connect to your Grace server to pull your lossless library and synced lyrics.
              </Text>
              {state.query.length === 0 ? (
                <Pressable
                  accessibilityRole="button"
                  style={styles.primaryButton}
                  onPress={() => {
                    if (state.authToken.trim().length > 0) {
                      void controller.syncLibrary();
                    } else {
                      openAutheliaLogin();
                    }
                  }}
                >
                  <Text style={styles.primaryButtonText}>
                    {state.authToken.trim().length > 0
                      ? "Sync library now"
                      : "Sign in with Authelia"}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )
        }
        renderItem={({ item }) => {
          const isActive = currentTrack?.id === item.id;
          const isFav = state.favoriteIds.has(item.id);
          const thumbUri = coverUriFor(state.serverUrl, item.coverHash);
          const originalIdx = state.tracks.findIndex((t) => t.id === item.id);
          return (
            <Pressable
              accessibilityRole="button"
              style={[styles.trackRow, isActive ? styles.trackRowActive : undefined]}
              onPress={() => void controller.playTrackAt(originalIdx >= 0 ? originalIdx : 0)}
            >
              {thumbUri !== null ? (
                <Image
                  source={
                    coverHeaders !== undefined
                      ? { uri: thumbUri, headers: coverHeaders }
                      : { uri: thumbUri }
                  }
                  style={styles.thumb}
                />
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

              {isFav ? <Text style={styles.favStar}>♥</Text> : null}
              <Text style={styles.trackDuration}>{formatDuration(item.durationMs)}</Text>
            </Pressable>
          );
        }}
      />

      {/* Symfonium Full-Bleed Tonal-Progress Mini-Player */}
      <View style={styles.miniPlayerShell}>
        <View style={[styles.miniTonalFill, { width: `${progressRatio * 100}%` }]} />
        <View style={styles.miniPlayerBody}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open now playing"
            disabled={currentTrack === null}
            style={styles.miniTrackTouch}
            onPress={() => setStageOpen(true)}
          >
            {currentCoverUri !== null ? (
              <Image
                source={
                  coverHeaders !== undefined
                    ? { uri: currentCoverUri, headers: coverHeaders }
                    : { uri: currentCoverUri }
                }
                style={styles.miniThumb}
              />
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
                {currentTrack !== null ? currentTrack.artist : "Tap any song to play"}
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
              <Text style={styles.sheetTitle}>Library & Sync</Text>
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
              placeholder="https://grace.c-137.me"
              placeholderTextColor={GRACE_TOKENS.color.inkMuted}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <Pressable
              accessibilityRole="button"
              style={[styles.primaryButton, styles.sheetSyncButton]}
              onPress={openAutheliaLogin}
            >
              <Text style={styles.primaryButtonText}>
                {state.authToken.trim().length > 0
                  ? "Re-authenticate with Authelia"
                  : "Sign in with Authelia"}
              </Text>
            </Pressable>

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

      {/* Audio & DSP Sheet (ReplayGain 2.0) */}
      <Modal
        visible={audioSheetOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setAudioSheetOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <View style={styles.sheetCard}>
            <View style={styles.sheetHeader}>
              <Text style={styles.sheetTitle}>Audio & DSP</Text>
              <Pressable
                accessibilityRole="button"
                style={styles.sheetCloseButton}
                onPress={() => setAudioSheetOpen(false)}
              >
                <Text style={styles.sheetCloseText}>Done</Text>
              </Pressable>
            </View>
            <Text style={styles.fieldLabel}>ReplayGain 2.0 (-18 LUFS)</Text>
            <Pressable
              accessibilityRole="button"
              style={[styles.primaryButton, styles.sheetSyncButton]}
              onPress={() => controller.cycleReplayGain()}
            >
              <Text style={styles.primaryButtonText}>ReplayGain mode: {state.replayGainMode}</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      {/* Unified Symfonium Now Playing (in-place Artwork <-> Synced Lyrics toggle) */}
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
              style={styles.stageTopButton}
              onPress={() => setAudioSheetOpen(true)}
            >
              <Text style={styles.stageTopButtonText}>DSP</Text>
            </Pressable>
          </View>

          {/* Hero Slot: Artwork OR In-Place Synced Lyrics */}
          <View style={styles.heroSlot}>
            {inlineLyricsOpen ? (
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
                          isDuet ? styles.lyricDuetBar : undefined,
                          isBg ? styles.lyricIndent : undefined,
                        ]}
                      >
                        <Text
                          style={[
                            styles.lyricText,
                            isBg ? styles.lyricTextBg : undefined,
                            isActive
                              ? styles.lyricTextActive
                              : isPast
                                ? styles.lyricTextPast
                                : undefined,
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
                          <Text style={styles.lyricRomanization}>{line.romanization}</Text>
                        ) : null}
                        {line.translation !== undefined ? (
                          <Text style={styles.lyricTranslation}>{line.translation}</Text>
                        ) : null}
                      </Pressable>
                    );
                  })
                )}
              </ScrollView>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Show inline lyrics"
                style={styles.heroArtWrap}
                onPress={() => setInlineLyricsOpen(true)}
              >
                {currentCoverUri !== null ? (
                  <Image
                    source={
                      coverHeaders !== undefined
                        ? { uri: currentCoverUri, headers: coverHeaders }
                        : { uri: currentCoverUri }
                    }
                    style={styles.heroArt}
                  />
                ) : (
                  <View style={[styles.heroArt, styles.thumbPlaceholder]}>
                    <Text style={styles.heroMonogram}>
                      {(currentTrack?.album ?? "G").slice(0, 1).toUpperCase()}
                    </Text>
                  </View>
                )}
              </Pressable>
            )}
          </View>

          {/* Unified Bottom Control Stack */}
          <View style={styles.stageControls}>
            <View style={styles.heroMetaRow}>
              <View style={styles.heroMetaText}>
                <Text numberOfLines={1} style={styles.stageTitle}>
                  {currentTrack?.title ?? "Nothing playing"}
                </Text>
                <Text numberOfLines={1} style={styles.stageArtist}>
                  {currentTrack?.artist ?? ""}
                </Text>
                {currentTrack !== null ? (
                  <Text numberOfLines={1} style={styles.stageAlbum}>
                    {currentTrack.album}
                  </Text>
                ) : null}
              </View>
              {currentTrack !== null ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isFavorite ? "Remove favorite" : "Add favorite"}
                  style={styles.heartBtn}
                  onPress={() => controller.toggleFavorite(currentTrack.id)}
                >
                  <Text style={[styles.heartText, isFavorite ? styles.heartActive : undefined]}>
                    {isFavorite ? "♥" : "♡"}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            <View style={styles.stageProgressWrap}>
              <View style={styles.stageProgressTrack}>
                <View style={[styles.stageProgressFill, { width: `${progressRatio * 100}%` }]} />
              </View>
              <View style={styles.stageTimeRow}>
                <Text style={styles.stageTime}>{formatDuration(state.playback.positionMs)}</Text>
                <Text style={styles.losslessPill}>Lossless</Text>
                <Text style={styles.stageTime}>{formatDuration(state.playback.durationMs)}</Text>
              </View>
            </View>

            <View style={styles.stageButtonsRow}>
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
            </View>

            {/* Symfonium Bottom Utility Row */}
            <View style={styles.utilityRow}>
              <Pressable
                accessibilityRole="button"
                style={styles.utilityBtn}
                onPress={() => controller.adjustLyricsOffset(-100)}
              >
                <Text style={styles.utilityText}>-100ms</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={styles.utilityBtn}
                onPress={() => setQueueOpen(true)}
              >
                <Text style={styles.utilityText}>Up next ({state.queue.length})</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={styles.utilityBtn}
                onPress={() => setInlineLyricsOpen((prev) => !prev)}
              >
                <Text
                  style={[
                    styles.utilityText,
                    inlineLyricsOpen ? styles.transportActiveText : undefined,
                  ]}
                >
                  {inlineLyricsOpen ? "Artwork" : "Lyrics"}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={styles.utilityBtn}
                onPress={() => controller.adjustLyricsOffset(100)}
              >
                <Text style={styles.utilityText}>+100ms</Text>
              </Pressable>
            </View>
          </View>
        </SafeAreaView>
      </Modal>

      {/* Up Next Queue Modal */}
      <Modal visible={queueOpen} animationType="slide" onRequestClose={() => setQueueOpen(false)}>
        <SafeAreaView style={styles.stageRoot}>
          <View style={styles.stageTopBar}>
            <Text style={styles.sheetTitle}>Up next ({state.queue.length})</Text>
            <Pressable
              accessibilityRole="button"
              style={styles.sheetCloseButton}
              onPress={() => setQueueOpen(false)}
            >
              <Text style={styles.sheetCloseText}>Done</Text>
            </Pressable>
          </View>
          <FlatList
            data={state.queue}
            keyExtractor={(item, idx) => `${item.id}-${idx}`}
            contentContainerStyle={styles.queueContent}
            renderItem={({ item, index }) => {
              const isActive = index === state.currentIndex;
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
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: GRACE_TOKENS.color.canvas,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 10,
  },
  searchBarRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    minHeight: 42,
    backgroundColor: GRACE_TOKENS.color.surface,
    borderColor: GRACE_TOKENS.color.borderStrong,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.pill,
    paddingHorizontal: 14,
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 14,
  },
  headerAction: {
    minHeight: 42,
    paddingHorizontal: 10,
    justifyContent: "center",
  },
  headerActionText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 13,
    fontWeight: "600",
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 42,
  },
  brandDisc: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "#7dd3fc",
  },
  brand: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 20,
    fontWeight: "700",
    letterSpacing: -0.4,
  },
  topPill: {
    flexDirection: "row",
    backgroundColor: GRACE_TOKENS.color.surface,
    borderRadius: GRACE_TOKENS.radius.pill,
    borderWidth: 1,
    borderColor: GRACE_TOKENS.color.border,
    padding: 2,
  },
  topPillBtn: {
    minHeight: 38,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  topPillText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12.5,
    fontWeight: "600",
  },
  noticeBanner: {
    marginHorizontal: 16,
    backgroundColor: GRACE_TOKENS.color.surface,
    borderColor: GRACE_TOKENS.color.borderStrong,
    borderWidth: 1,
    borderRadius: GRACE_TOKENS.radius.card,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 8,
  },
  noticeText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
  },
  list: {
    flex: 1,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 16,
  },
  homeTop: {
    marginBottom: 8,
  },
  quickRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 14,
  },
  quickPill: {
    flex: 1,
    minHeight: 42,
    borderRadius: 12,
    backgroundColor: "rgba(125, 211, 252, 0.16)",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  quickPillText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 12.5,
    fontWeight: "600",
  },
  sectionHeading: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 16,
    fontWeight: "700",
    marginBottom: 8,
  },
  albumsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
    paddingTop: 6,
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
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 7,
    paddingHorizontal: 8,
    borderRadius: GRACE_TOKENS.radius.card,
    marginBottom: 2,
  },
  trackRowActive: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  thumb: {
    width: 42,
    height: 42,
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
    fontSize: 14.5,
    fontWeight: "500",
  },
  activeTrackTitle: {
    color: "#7dd3fc",
    fontWeight: "600",
  },
  trackSub: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  favStar: {
    color: "#7dd3fc",
    fontSize: 13,
  },
  trackDuration: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  miniPlayerShell: {
    position: "relative",
    backgroundColor: "#141519",
    borderTopColor: GRACE_TOKENS.color.border,
    borderTopWidth: 1,
    overflow: "hidden",
  },
  miniTonalFill: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(125, 211, 252, 0.16)",
  },
  miniPlayerBody: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 10,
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
    minWidth: 54,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  miniIconText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 13.5,
    fontWeight: "700",
  },
  primaryButton: {
    minHeight: 44,
    backgroundColor: "#7dd3fc",
    borderRadius: GRACE_TOKENS.radius.pill,
    paddingHorizontal: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryButtonText: {
    color: "#09090b",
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
    color: "#7dd3fc",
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
    borderColor: "#7dd3fc",
    backgroundColor: "rgba(125, 211, 252, 0.16)",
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
    minWidth: 52,
    justifyContent: "center",
  },
  stageTopButtonText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 14,
    fontWeight: "500",
  },
  stageEyebrow: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 10.5,
    fontWeight: "700",
    letterSpacing: 1.3,
  },
  heroSlot: {
    flex: 1,
    paddingHorizontal: 24,
    justifyContent: "center",
  },
  heroArtWrap: {
    alignItems: "center",
    justifyContent: "center",
  },
  heroArt: {
    width: 300,
    height: 300,
    borderRadius: 18,
    backgroundColor: GRACE_TOKENS.color.elevated,
  },
  heroMonogram: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 64,
    fontWeight: "700",
  },
  stageControls: {
    paddingHorizontal: 24,
    paddingBottom: 16,
    gap: 12,
  },
  heroMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  heroMetaText: {
    flex: 1,
  },
  stageTitle: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 21,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  stageArtist: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 14.5,
    marginTop: 2,
  },
  stageAlbum: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 12,
    marginTop: 1,
  },
  heartBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  heartText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 22,
  },
  heartActive: {
    color: "#7dd3fc",
  },
  stageProgressWrap: {
    marginTop: 2,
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
    backgroundColor: "#7dd3fc",
  },
  stageTimeRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: 6,
  },
  stageTime: {
    color: GRACE_TOKENS.color.inkMuted,
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
  losslessPill: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 10.5,
    fontWeight: "600",
    backgroundColor: "rgba(255, 255, 255, 0.08)",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    overflow: "hidden",
  },
  stageButtonsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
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
    minWidth: 54,
    alignItems: "center",
    justifyContent: "center",
  },
  transportSecondaryText: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 15,
    fontWeight: "600",
  },
  transportPrimary: {
    minHeight: 60,
    minWidth: 92,
    borderRadius: GRACE_TOKENS.radius.pill,
    backgroundColor: "#7dd3fc",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 22,
  },
  transportPrimaryText: {
    color: "#09090b",
    fontSize: 15,
    fontWeight: "700",
  },
  utilityRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    borderTopWidth: 1,
    borderTopColor: GRACE_TOKENS.color.border,
    paddingTop: 8,
  },
  utilityBtn: {
    minHeight: 40,
    paddingHorizontal: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  utilityText: {
    color: GRACE_TOKENS.color.inkSecondary,
    fontSize: 12,
    fontWeight: "600",
  },
  lyricsScroll: {
    flex: 1,
  },
  lyricsContent: {
    paddingVertical: 12,
    gap: 14,
  },
  lyricsEmpty: {
    color: GRACE_TOKENS.color.inkMuted,
    textAlign: "center",
    marginTop: 48,
    fontSize: 14,
  },
  lyricLineCard: {
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  lyricDuetBar: {
    borderLeftWidth: 3,
    borderLeftColor: "#7dd3fc",
    paddingLeft: 12,
  },
  lyricIndent: {
    paddingLeft: 18,
  },
  lyricText: {
    color: "rgba(255, 255, 255, 0.55)",
    fontSize: 18,
    fontWeight: "600",
    lineHeight: 26,
  },
  lyricTextBg: {
    fontSize: 14,
    fontStyle: "italic",
  },
  lyricTextActive: {
    color: GRACE_TOKENS.color.inkPrimary,
    fontSize: 22,
    fontWeight: "700",
    lineHeight: 30,
  },
  lyricTextPast: {
    color: "rgba(255, 255, 255, 0.44)",
  },
  lyricSungActive: {
    color: "#ffffff",
  },
  lyricUpcomingActive: {
    color: "rgba(255, 255, 255, 0.55)",
  },
  lyricRomanization: {
    color: "rgba(255, 255, 255, 0.8)",
    fontSize: 13.5,
    marginTop: 4,
  },
  lyricTranslation: {
    color: "rgba(255, 255, 255, 0.6)",
    fontSize: 12.5,
    marginTop: 2,
  },
  queueContent: {
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
});
