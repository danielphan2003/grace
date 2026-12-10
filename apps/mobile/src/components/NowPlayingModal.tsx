import { coverGradientPalette, formatDuration, formatSampleRate } from "@grace/client-runtime";
import {
  ChevronDown,
  Heart,
  ListMusic,
  Maximize2,
  MicVocal,
  Minimize2,
  Moon,
  MoreVertical,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
} from "lucide-react-native";
import { useState } from "react";
import { Dimensions, Image, Modal, Pressable, Text, View } from "react-native";
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from "react-native-svg";

import type { MobileGraceState } from "../runtime/MobileGraceStore.ts";
import { buildAuthHeaders, buildCoverUri, CoverArt } from "./CoverArt.tsx";
import { KaraokeLyrics } from "./KaraokeLyrics.tsx";
import { WaveformScrubber } from "./WaveformScrubber.tsx";

export interface NowPlayingModalProps {
  readonly visible: boolean;
  readonly state: MobileGraceState;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly onClose: () => void;
  readonly onTogglePlay: () => void;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
  readonly onSeekTo: (positionMs: number) => void;
  readonly onToggleShuffle: () => void;
  readonly onCycleRepeat: () => void;
  readonly onToggleFavorite: () => void;
  readonly onOpenQueue: () => void;
  readonly onOpenDsp: () => void;
  readonly onOpenSleepTimer: () => void;
  readonly onOpenMoreActions: () => void;
  readonly onAdjustLyricsOffset: (deltaMs: number) => void;
}

export function NowPlayingModal({
  visible,
  state,
  topInset,
  bottomInset,
  onClose,
  onTogglePlay,
  onPrevious,
  onNext,
  onSeekTo,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onOpenQueue,
  onOpenDsp,
  onOpenSleepTimer,
  onOpenMoreActions,
  onAdjustLyricsOffset,
}: NowPlayingModalProps) {
  const [inlineLyricsOpen, setInlineLyricsOpen] = useState(false);
  const [fullLyricsOpen, setFullLyricsOpen] = useState(false);

  const track = state.currentTrack;
  const isPlaying = state.playback.state === "playing";
  const isFavorite = track !== null && state.favoriteIds.has(track.id);
  const sampleRateLabel = formatSampleRate(track?.sampleRateHz);
  const qualityBadge =
    track !== null
      ? track.codec === "flac"
        ? sampleRateLabel !== null
          ? `Lossless · ${sampleRateLabel}`
          : "Lossless"
        : track.codec.toUpperCase()
      : null;

  const palette = coverGradientPalette(track?.album ?? track?.title ?? "Grace");
  const coverUri = buildCoverUri(state.serverUrl, track?.coverHash);
  const headers = buildAuthHeaders(state.authToken);
  const canNext =
    track !== null &&
    (state.repeatMode !== "off" ||
      state.currentIndex < Math.max(state.queue.length, state.tracks.length) - 1);

  const screenWidth = Dimensions.get("window").width;
  const artworkSize = Math.min(352, Math.max(240, screenWidth - 48));

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={() => {
        if (fullLyricsOpen) setFullLyricsOpen(false);
        else onClose();
      }}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: "#09090b",
          paddingTop: topInset + 4,
          paddingBottom: Math.max(bottomInset, 12),
        }}
        className="relative overflow-hidden"
      >
        {/* Atmospheric ambient radial gradient glow derived from album seed */}
        <Svg
          width="100%"
          height="100%"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        >
          <Defs>
            <RadialGradient id="npGlowTop" cx="25%" cy="18%" r="68%">
              <Stop offset="0%" stopColor={palette.backdropHex} stopOpacity="0.92" />
              <Stop offset="100%" stopColor="#09090b" stopOpacity="0" />
            </RadialGradient>
            <RadialGradient id="npGlowBot" cx="82%" cy="85%" r="65%">
              <Stop offset="0%" stopColor={palette.backdropHex} stopOpacity="0.52" />
              <Stop offset="100%" stopColor="#09090b" stopOpacity="0" />
            </RadialGradient>
            <LinearGradient id="npScrim" x1="0%" y1="0%" x2="0%" y2="100%">
              <Stop offset="0%" stopColor="#09090b" stopOpacity="0.32" />
              <Stop offset="48%" stopColor="#09090b" stopOpacity="0.24" />
              <Stop offset="100%" stopColor="#09090b" stopOpacity="0.9" />
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="100" height="100" fill="#09090b" />
          <Rect x="0" y="0" width="100" height="100" fill="url(#npGlowTop)" />
          <Rect x="0" y="0" width="100" height="100" fill="url(#npGlowBot)" />
        </Svg>

        {/* Blurred real cover artwork layer matching web .grace-now-playing-backdrop */}
        {coverUri !== null ? (
          <Image
            source={headers !== undefined ? { uri: coverUri, headers } : { uri: coverUri }}
            blurRadius={60}
            resizeMode="cover"
            style={{
              position: "absolute",
              top: -48,
              left: -48,
              right: -48,
              bottom: -48,
              opacity: 0.36,
            }}
          />
        ) : null}

        {/* Readability dark scrim */}
        <Svg
          width="100%"
          height="100%"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          pointerEvents="none"
        >
          <Rect x="0" y="0" width="100" height="100" fill="url(#npScrim)" />
        </Svg>

        {/* Top Bar */}
        <View className="z-10 h-12 flex-row items-center justify-between px-3">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close now playing"
            onPress={() => {
              if (fullLyricsOpen) setFullLyricsOpen(false);
              else onClose();
            }}
            className="h-11 w-11 items-center justify-center rounded-full active:bg-white/10"
          >
            <ChevronDown size={24} color="rgba(255,255,255,0.88)" strokeWidth={2} />
          </Pressable>

          <Text numberOfLines={1} className="max-w-[60%] text-xs font-medium text-white/60">
            {fullLyricsOpen ? "Synced lyrics" : state.queueSourceLabel}
          </Text>

          {inlineLyricsOpen || fullLyricsOpen ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={fullLyricsOpen ? "Exit full-screen lyrics" : "Expand lyrics"}
              onPress={() => setFullLyricsOpen((prev) => !prev)}
              className="h-11 w-11 items-center justify-center rounded-full active:bg-white/10"
            >
              {fullLyricsOpen ? (
                <Minimize2 size={18} color="rgba(255,255,255,0.88)" strokeWidth={1.9} />
              ) : (
                <Maximize2 size={18} color="rgba(255,255,255,0.88)" strokeWidth={1.9} />
              )}
            </Pressable>
          ) : (
            <View className="h-11 w-11" />
          )}
        </View>

        {/* Hero Slot: Artwork OR Inline/Full-Screen Karaoke Lyrics */}
        <View className="z-10 flex-1 justify-center px-5">
          {inlineLyricsOpen || fullLyricsOpen ? (
            <View className="flex-1">
              <KaraokeLyrics
                lyrics={state.lyrics}
                activeLyric={state.activeLyric}
                accentColor={palette.accentHex}
                prefs={state.lyricsPrefs}
                fullScreen={fullLyricsOpen}
                onSeekToMs={onSeekTo}
              />
              {/* Compact inline lyrics offset adjuster */}
              <View className="mb-1 flex-row items-center justify-end" style={{ gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onAdjustLyricsOffset(-100)}
                  className="rounded-lg bg-white/10 px-2.5 py-1 active:bg-white/20"
                >
                  <Text className="text-[11px] font-medium text-white/80">-100ms</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onAdjustLyricsOffset(0)}
                  className="rounded-lg bg-white/10 px-2.5 py-1 active:bg-white/20"
                >
                  <Text className="text-[11px] font-medium text-white/80">
                    Sync{" "}
                    {state.lyricsOffsetMs >= 0 ? `+${state.lyricsOffsetMs}` : state.lyricsOffsetMs}{" "}
                    ms
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onAdjustLyricsOffset(100)}
                  className="rounded-lg bg-white/10 px-2.5 py-1 active:bg-white/20"
                >
                  <Text className="text-[11px] font-medium text-white/80">+100ms</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View className="items-center justify-center py-2">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Show synced lyrics"
                onPress={() => setInlineLyricsOpen(true)}
                style={{
                  width: artworkSize,
                  height: artworkSize,
                  borderColor: "rgba(255,255,255,0.14)",
                  borderWidth: 1,
                }}
                className="overflow-hidden rounded-2xl bg-[#141418] active:opacity-95"
              >
                <CoverArt
                  serverUrl={state.serverUrl}
                  authToken={state.authToken}
                  coverHash={track?.coverHash}
                  seedText={track?.album ?? track?.title ?? "Grace"}
                  size={artworkSize}
                  monogramClassName="text-6xl"
                />
              </Pressable>
            </View>
          )}
        </View>

        {/* Bottom Unified Control Stack */}
        {!fullLyricsOpen ? (
          <View className="z-10 shrink-0 px-5 pt-2">
            {/* Title + Artist + Album + Favorite + More */}
            <View className="flex-row items-start justify-between" style={{ gap: 8 }}>
              <View className="min-w-0 flex-1">
                <Text
                  numberOfLines={inlineLyricsOpen ? 1 : 2}
                  className={
                    inlineLyricsOpen
                      ? "text-base font-bold tracking-tight text-white"
                      : "text-[19px] font-bold tracking-tight text-white"
                  }
                >
                  {track?.title ?? "Nothing playing"}
                </Text>
                <Text numberOfLines={1} className="mt-0.5 text-sm text-white/75">
                  {track?.artist ?? "Choose a song"}
                </Text>
                {track !== null && !inlineLyricsOpen ? (
                  <Text numberOfLines={1} className="mt-0.5 text-xs text-white/50">
                    {track.album}
                  </Text>
                ) : null}
              </View>

              <View className="flex-row items-center">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isFavorite ? "Remove from favorites" : "Add to favorites"}
                  onPress={onToggleFavorite}
                  className="h-11 w-11 items-center justify-center rounded-full active:bg-white/10"
                >
                  <Heart
                    size={21}
                    color={isFavorite ? palette.accentHex : "rgba(255,255,255,0.75)"}
                    fill={isFavorite ? palette.accentHex : "none"}
                    strokeWidth={1.9}
                  />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="More actions"
                  onPress={onOpenMoreActions}
                  className="h-11 w-11 items-center justify-center rounded-full active:bg-white/10"
                >
                  <MoreVertical size={21} color="rgba(255,255,255,0.75)" strokeWidth={1.9} />
                </Pressable>
              </View>
            </View>

            {/* Symfonium Waveform Scrubber + Elapsed / Lossless Pill / Duration */}
            <View className={inlineLyricsOpen ? "mt-2" : "mt-3"}>
              <WaveformScrubber
                seed={track?.id ?? "grace-idle"}
                value={state.playback.positionMs}
                max={Math.max(1, state.playback.durationMs || track?.durationMs || 1)}
                accentColor={palette.accentHex}
                disabled={track === null}
                compact={inlineLyricsOpen}
                onChange={onSeekTo}
              />
              <View className="mt-0.5 flex-row items-center justify-between">
                <Text className="text-[11px] font-medium text-white/60">
                  {formatDuration(state.playback.positionMs)}
                </Text>
                {qualityBadge !== null && !inlineLyricsOpen ? (
                  <View className="rounded-md bg-white/10 px-2 py-0.5">
                    <Text className="text-[10px] font-medium text-white/75">{qualityBadge}</Text>
                  </View>
                ) : null}
                <Text className="text-[11px] font-medium text-white/60">
                  {formatDuration(state.playback.durationMs || track?.durationMs || 0)}
                </Text>
              </View>
            </View>

            {/* Transport Row */}
            <View
              className={
                inlineLyricsOpen
                  ? "mt-2 flex-row items-center justify-between"
                  : "mt-4 flex-row items-center justify-between"
              }
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
                onPress={onToggleShuffle}
                className="h-11 w-11 items-center justify-center rounded-full active:bg-white/10"
              >
                <Shuffle
                  size={20}
                  color={state.shuffle ? palette.accentHex : "rgba(255,255,255,0.65)"}
                  strokeWidth={1.9}
                />
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Previous track"
                disabled={track === null}
                onPress={onPrevious}
                className="h-11 w-11 items-center justify-center rounded-full active:bg-white/10"
              >
                <SkipBack size={25} color="#ffffff" strokeWidth={1.9} />
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isPlaying ? "Pause" : "Play"}
                onPress={onTogglePlay}
                style={{
                  width: inlineLyricsOpen ? 54 : 64,
                  height: inlineLyricsOpen ? 54 : 64,
                  borderRadius: 999,
                  backgroundColor: palette.accentHex,
                }}
                className="items-center justify-center active:opacity-90"
              >
                {isPlaying ? (
                  <Pause size={inlineLyricsOpen ? 24 : 28} color="#09090b" fill="#09090b" />
                ) : (
                  <Play
                    size={inlineLyricsOpen ? 24 : 28}
                    color="#09090b"
                    fill="#09090b"
                    style={{ marginLeft: 2 }}
                  />
                )}
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Next track"
                disabled={!canNext}
                onPress={onNext}
                style={{ opacity: canNext ? 1 : 0.35 }}
                className="h-11 w-11 items-center justify-center rounded-full active:bg-white/10"
              >
                <SkipForward size={25} color="#ffffff" strokeWidth={1.9} />
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Repeat: ${state.repeatMode}`}
                onPress={onCycleRepeat}
                className="h-11 w-11 items-center justify-center rounded-full active:bg-white/10"
              >
                {state.repeatMode === "one" ? (
                  <Repeat1 size={20} color={palette.accentHex} strokeWidth={1.9} />
                ) : (
                  <Repeat
                    size={20}
                    color={
                      state.repeatMode !== "off" ? palette.accentHex : "rgba(255,255,255,0.65)"
                    }
                    strokeWidth={1.9}
                  />
                )}
              </Pressable>
            </View>

            {/* Clean Labeled 4-Action Bottom Utility Row matching Grace Web */}
            <View
              style={{ borderTopColor: "rgba(255,255,255,0.08)", borderTopWidth: 1 }}
              className={
                inlineLyricsOpen
                  ? "mt-3 flex-row items-center justify-around pt-1.5"
                  : "mt-4 flex-row items-center justify-around pt-2"
              }
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Sleep timer"
                onPress={onOpenSleepTimer}
                className="min-h-[44px] flex-1 items-center justify-center rounded-xl active:bg-white/10"
                style={{ gap: 2 }}
              >
                <Moon
                  size={18}
                  color={
                    state.sleepTimerMode !== "off" ? palette.accentHex : "rgba(255,255,255,0.65)"
                  }
                  strokeWidth={1.85}
                />
                <Text
                  style={{
                    color:
                      state.sleepTimerMode !== "off" ? palette.accentHex : "rgba(255,255,255,0.65)",
                  }}
                  className="text-[10px] font-medium"
                >
                  Sleep
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Up next queue"
                onPress={onOpenQueue}
                className="min-h-[44px] flex-1 items-center justify-center rounded-xl active:bg-white/10"
                style={{ gap: 2 }}
              >
                <ListMusic size={18} color="rgba(255,255,255,0.75)" strokeWidth={1.85} />
                <Text className="text-[10px] font-medium text-white/75">Queue</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={inlineLyricsOpen ? "Show album artwork" : "Show synced lyrics"}
                onPress={() => setInlineLyricsOpen((prev) => !prev)}
                className="min-h-[44px] flex-1 items-center justify-center rounded-xl active:bg-white/10"
                style={{ gap: 2 }}
              >
                <MicVocal
                  size={18}
                  color={inlineLyricsOpen ? palette.accentHex : "rgba(255,255,255,0.65)"}
                  strokeWidth={1.85}
                />
                <Text
                  style={{
                    color: inlineLyricsOpen ? palette.accentHex : "rgba(255,255,255,0.65)",
                  }}
                  className="text-[10px] font-medium"
                >
                  Lyrics
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Audio and DSP settings"
                onPress={onOpenDsp}
                className="min-h-[44px] flex-1 items-center justify-center rounded-xl active:bg-white/10"
                style={{ gap: 2 }}
              >
                <SlidersHorizontal size={18} color="rgba(255,255,255,0.65)" strokeWidth={1.85} />
                <Text className="text-[10px] font-medium text-white/65">DSP</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          /* Minimal compact transport bar in full-screen lyrics mode */
          <View className="z-10 flex-row items-center justify-between px-5 pt-2">
            <View className="min-w-0 flex-1 pr-3">
              <Text numberOfLines={1} className="text-sm font-semibold text-white">
                {track?.title ?? "Nothing playing"}
              </Text>
              <Text numberOfLines={1} className="text-xs text-white/60">
                {track?.artist ?? ""}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isPlaying ? "Pause" : "Play"}
              onPress={onTogglePlay}
              style={{
                width: 44,
                height: 44,
                borderRadius: 999,
                backgroundColor: palette.accentHex,
              }}
              className="items-center justify-center"
            >
              {isPlaying ? (
                <Pause size={20} color="#09090b" fill="#09090b" />
              ) : (
                <Play size={20} color="#09090b" fill="#09090b" style={{ marginLeft: 2 }} />
              )}
            </Pressable>
          </View>
        )}
      </View>
    </Modal>
  );
}
