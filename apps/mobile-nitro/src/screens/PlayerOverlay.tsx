import { useMemo } from "react";
import {
  findActiveLyricPosition,
  formatDuration,
  formatSampleRate,
  generateWaveformHeights,
} from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { ScrollView, ScrollViewContent, Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceClock, useGraceState } from "../state/graceStore.ts";
import { FavoriteHeartButton, Glass, GlyphButton, Hairline, SheetHandle } from "../ui/Glass.tsx";
import { M3EButton, M3EToggleIconButton } from "../ui/M3E.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { RemoteImage } from "../ui/RemoteImage.tsx";
import { CONTENT_GUTTER, CONTROL_GUTTER, type GracePalette } from "../ui/theme.ts";
import type { MenuPanel } from "./CollectionScreen.tsx";

export type PlayerPage = "mini" | "cover" | "queue" | "lyrics";

function trackQualityBadge(track: Track): string {
  const parts: Array<string> = [track.codec.toUpperCase()];
  if (track.bitDepth) parts.push(`${track.bitDepth}-bit`);
  const sr = formatSampleRate(track.sampleRateHz);
  if (sr) parts.push(sr);
  return parts.join(" · ");
}

function upcomingSummary(songs: ReadonlyArray<Track>): string {
  const totalMs = songs.reduce((sum, s) => sum + Math.max(0, s.durationMs), 0);
  const minutes = Math.round(totalMs / 60_000);
  const duration =
    minutes === 0
      ? formatDuration(totalMs)
      : minutes < 60
        ? `${minutes} min`
        : `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
  return `${songs.length} ${songs.length === 1 ? "song" : "songs"} · ${duration}`;
}

export function PlayerOverlay({
  palette,
  page,
  onChangePage,
  onOpenAlbum,
  onOpenArtist,
  onShowPanel,
}: {
  readonly palette: GracePalette;
  readonly page: Exclude<PlayerPage, "mini">;
  readonly onChangePage: (page: PlayerPage) => void;
  readonly onOpenAlbum: (album: string, artist: string, seed: Track) => void;
  readonly onOpenArtist: (artist: string) => void;
  readonly onShowPanel: (panel: MenuPanel) => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const clock = useGraceClock(page === "lyrics" ? "lyrics" : "timeline");
  const insets = useSafeAreaInsets();

  const track = state.currentTrack;
  if (!track) return null;

  const duration = state.audio.durationMs > 0 ? state.audio.durationMs : track.durationMs;
  const position = Math.min(clock.positionMs, duration || clock.positionMs);
  const fraction = duration > 0 ? Math.max(0, Math.min(1, position / duration)) : 0;
  const favorite = state.favoriteIds.has(track.id);
  const hasNext = state.queueIndex + 1 < state.queue.length || state.repeatMode === "all";
  const coverUrl = store.getTrackCoverUrl(track, 512);
  const smallCoverUrl = store.getTrackCoverUrl(track, 128);
  const authHeader = store.api.getAuthHeader();
  const onDemandEntry = state.onDemand[track.id];

  const bars = useMemo(() => generateWaveformHeights(track.id, 44), [track.id]);

  // Secondary sheet (Queue or Lyrics) matching Listen.kt + Queue.kt + Lyrics.kt
  if (page === "queue" || page === "lyrics") {
    const startIdx = Math.max(0, state.queueIndex + 1);
    const upcoming = state.queue.slice(startIdx);
    const doc = state.lyrics;
    const activeLyric =
      page === "lyrics" && doc && doc.lines.length > 0
        ? findActiveLyricPosition(doc, position + state.lyricsOffsetMs)
        : null;
    const isTimed =
      doc?.lines.some((line) => line.startMs > 0 || (line.words && line.words.length > 0)) ?? false;

    const hasRoman = doc?.lines.some((l) => Boolean(l.romanization)) ?? false;
    const hasTranslation = doc?.lines.some((l) => Boolean(l.translation)) ?? false;
    const hasBackground = doc?.lines.some((l) => l.voice === "background") ?? false;

    return (
      <View
        layout={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          paddingTop: Math.max(8, insets.top),
          paddingBottom: Math.max(12, insets.bottom),
        }}
        style={{ background: palette.base }}
      >
        <View
          layout={{ position: "absolute", top: 0, left: 0, right: 0, height: 260 }}
          style={{
            background: { type: "linear-gradient", colors: [palette.hazeTop, palette.base] },
          }}
        />

        <SheetHandle palette={palette} />

        {/* Compact Now Playing Header matching Listen.kt secondary sheet */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            minHeight: 62,
            paddingHorizontal: CONTROL_GUTTER,
            gap: 4,
          }}
        >
          <GlyphButton
            icon="⌄"
            color={palette.ink}
            iconSize={22}
            onPress={() => onChangePage("cover")}
          />
          <Pressable
            onPress={() => onChangePage("cover")}
            layout={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingVertical: 6,
            }}
          >
            <RemoteImage
              url={smallCoverUrl}
              authHeader={authHeader}
              seed={`${track.artist}:${track.album}`}
              label={track.album || track.title}
              size={44}
              cornerRadius={10}
            />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="bold" color={palette.ink} numberOfLines={1}>
                {track.title}
              </Text>
              <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                {track.artist}
              </Text>
            </View>
          </Pressable>
          <GlyphButton
            icon={state.audio.isPlaying ? "❚❚" : "▶"}
            color={palette.ink}
            size={44}
            iconSize={17}
            onPress={() => store.togglePlayPause()}
          />
          <GlyphButton
            icon="⏭"
            color={palette.ink}
            size={44}
            iconSize={18}
            disabled={!hasNext}
            onPress={() => store.next()}
          />
        </View>

        <Hairline palette={palette} marginHorizontal={CONTENT_GUTTER} />

        {page === "queue" ? (
          <View layout={{ flex: 1 }}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: CONTENT_GUTTER,
                paddingVertical: 14,
              }}
            >
              <Text fontSize={24} fontWeight="bold" color={palette.ink}>
                Up next
              </Text>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <Text fontSize={13} color={palette.quiet}>
                  {upcomingSummary(upcoming)}
                </Text>
                {upcoming.length > 0 ? (
                  <Pressable
                    onPress={() => store.clearQueue()}
                    layout={{ paddingHorizontal: 10, paddingVertical: 5 }}
                    style={{ background: palette.panel, cornerRadius: 12 }}
                  >
                    <Text fontSize={12} fontWeight="semibold" color={palette.danger}>
                      Clear
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
              <ScrollViewContent
                layout={{ paddingHorizontal: CONTENT_GUTTER, paddingBottom: 24, gap: 6 }}
              >
                {upcoming.length === 0 ? (
                  <Text fontSize={14} color={palette.quiet} layout={{ paddingVertical: 14 }}>
                    End of queue
                  </Text>
                ) : (
                  upcoming.map((item, idx) => {
                    const realIndex = startIdx + idx;
                    return (
                      <View
                        key={`${item.id}_${realIndex}`}
                        layout={{
                          flexDirection: "row",
                          alignItems: "center",
                          minHeight: 60,
                          gap: 8,
                        }}
                      >
                        <Pressable
                          onPress={() => store.jumpToQueueIndex(realIndex)}
                          layout={{
                            flex: 1,
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 12,
                            paddingVertical: 6,
                          }}
                        >
                          <RemoteImage
                            url={store.getTrackCoverUrl(item, 128)}
                            authHeader={authHeader}
                            seed={`${item.artist}:${item.album}`}
                            label={item.album || item.title}
                            size={44}
                            cornerRadius={10}
                          />
                          <View layout={{ flex: 1, gap: 2 }}>
                            <Text
                              fontSize={15}
                              fontWeight="semibold"
                              color={palette.ink}
                              numberOfLines={1}
                            >
                              {item.title}
                            </Text>
                            <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                              {item.artist}
                            </Text>
                          </View>
                          <Text fontSize={12} color={palette.quiet}>
                            {formatDuration(item.durationMs)}
                          </Text>
                        </Pressable>

                        <GlyphButton
                          icon="↑"
                          color={palette.quiet}
                          size={34}
                          iconSize={15}
                          disabled={realIndex <= startIdx}
                          onPress={() => store.moveQueueItem(realIndex, realIndex - 1)}
                        />
                        <GlyphButton
                          icon="↓"
                          color={palette.quiet}
                          size={34}
                          iconSize={15}
                          disabled={realIndex >= state.queue.length - 1}
                          onPress={() => store.moveQueueItem(realIndex, realIndex + 1)}
                        />
                        <GlyphButton
                          icon="✕"
                          color={palette.quiet}
                          size={36}
                          iconSize={14}
                          onPress={() => store.removeFromQueue(realIndex)}
                        />
                      </View>
                    );
                  })
                )}
              </ScrollViewContent>
            </ScrollView>
          </View>
        ) : (
          /* Lyrics Sheet matching Lyrics.kt */
          <View layout={{ flex: 1 }}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: CONTENT_GUTTER,
                paddingVertical: 14,
                gap: 8,
              }}
            >
              <Text fontSize={24} fontWeight="bold" color={palette.ink}>
                Lyrics
              </Text>
              <View layout={{ flexDirection: "row", gap: 6 }}>
                {hasTranslation ? (
                  <Pressable
                    onPress={() =>
                      store.updateLyricsPrefs({
                        showTranslation: !state.lyricsPrefs.showTranslation,
                      })
                    }
                    layout={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderWidth: state.lyricsPrefs.showTranslation ? 0 : 1,
                    }}
                    style={{
                      background: state.lyricsPrefs.showTranslation ? palette.tint : undefined,
                      cornerRadius: 18,
                      cornerCurve: "continuous",
                      borderColor: palette.outline,
                    }}
                  >
                    <Text
                      fontSize={12}
                      fontWeight="semibold"
                      color={state.lyricsPrefs.showTranslation ? palette.onPrimary : palette.quiet}
                    >
                      Translation
                    </Text>
                  </Pressable>
                ) : null}
                {hasRoman ? (
                  <Pressable
                    onPress={() =>
                      store.updateLyricsPrefs({
                        showRomanization: !state.lyricsPrefs.showRomanization,
                      })
                    }
                    layout={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderWidth: state.lyricsPrefs.showRomanization ? 0 : 1,
                    }}
                    style={{
                      background: state.lyricsPrefs.showRomanization ? palette.tint : undefined,
                      cornerRadius: 18,
                      cornerCurve: "continuous",
                      borderColor: palette.outline,
                    }}
                  >
                    <Text
                      fontSize={12}
                      fontWeight="semibold"
                      color={state.lyricsPrefs.showRomanization ? palette.onPrimary : palette.quiet}
                    >
                      Rōmaji
                    </Text>
                  </Pressable>
                ) : null}
                {hasBackground ? (
                  <Pressable
                    onPress={() =>
                      store.updateLyricsPrefs({
                        showBackgroundVoices: !state.lyricsPrefs.showBackgroundVoices,
                      })
                    }
                    layout={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderWidth: state.lyricsPrefs.showBackgroundVoices ? 0 : 1,
                    }}
                    style={{
                      background: state.lyricsPrefs.showBackgroundVoices ? palette.tint : undefined,
                      cornerRadius: 18,
                      cornerCurve: "continuous",
                      borderColor: palette.outline,
                    }}
                  >
                    <Text
                      fontSize={12}
                      fontWeight="semibold"
                      color={
                        state.lyricsPrefs.showBackgroundVoices ? palette.onPrimary : palette.quiet
                      }
                    >
                      Background
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
              <ScrollViewContent
                layout={{ paddingHorizontal: CONTENT_GUTTER, paddingBottom: 96, gap: 18 }}
              >
                {state.lyricsStatus === "loading" ? (
                  <Text fontSize={15} color={palette.quiet} layout={{ paddingVertical: 32 }}>
                    Loading lyrics...
                  </Text>
                ) : !doc || doc.lines.length === 0 ? (
                  <View layout={{ paddingVertical: 32, gap: 12 }}>
                    <Text fontSize={15} color={palette.quiet}>
                      {state.lyricsStatus === "error"
                        ? "Lyrics unavailable right now."
                        : "No lyrics for this song."}
                    </Text>
                    {state.lyricsStatus === "error" ? (
                      <Pressable
                        onPress={() => void store.loadLyricsForTrack(track)}
                        layout={{
                          alignSelf: "flex-start",
                          paddingHorizontal: 14,
                          paddingVertical: 8,
                        }}
                        style={{ background: palette.secondaryContainer, cornerRadius: 14 }}
                      >
                        <Text
                          fontSize={13}
                          fontWeight="semibold"
                          color={palette.onSecondaryContainer}
                        >
                          Retry
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : (
                  doc.lines
                    .filter(
                      (line) =>
                        state.lyricsPrefs.showBackgroundVoices || line.voice !== "background",
                    )
                    .map((line, idx) => {
                      const isActive = activeLyric?.lineIndex === idx;
                      const isBackground = line.voice === "background";
                      const isDuet = line.voice === "duet";
                      const align = isDuet ? "end" : "start";
                      const lineColor = !isTimed
                        ? palette.ink
                        : isActive
                          ? palette.accent
                          : palette.softer;
                      return (
                        <Pressable
                          key={`${line.startMs}_${idx}`}
                          onPress={() => {
                            if (isTimed)
                              store.seek(Math.max(0, line.startMs - state.lyricsOffsetMs));
                          }}
                          layout={{ gap: 4, paddingVertical: 4 }}
                        >
                          <Text
                            fontSize={isBackground ? 17 : 22}
                            fontWeight="bold"
                            color={isBackground ? palette.quiet : lineColor}
                            textAlign={align}
                          >
                            {isBackground ? `(${line.text})` : line.text}
                          </Text>
                          {state.lyricsPrefs.showRomanization && line.romanization ? (
                            <Text
                              fontSize={14}
                              color={isActive ? palette.quiet : palette.softer}
                              textAlign={align}
                            >
                              {line.romanization}
                            </Text>
                          ) : null}
                          {state.lyricsPrefs.showTranslation && line.translation ? (
                            <Text
                              fontSize={15}
                              color={isActive ? palette.ink : palette.softer}
                              textAlign={align}
                            >
                              {line.translation}
                            </Text>
                          ) : null}
                        </Pressable>
                      );
                    })
                )}
              </ScrollViewContent>
            </ScrollView>
          </View>
        )}
      </View>
    );
  }

  // Full-Screen Cover Player matching Listen.kt CoverScreen
  return (
    <View
      layout={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        paddingTop: Math.max(8, insets.top),
        paddingBottom: Math.max(12, insets.bottom),
      }}
      style={{ background: palette.base }}
    >
      {/* Strong ambient artwork Haze matching Theme.kt */}
      <View
        layout={{ position: "absolute", top: 0, left: 0, right: 0, height: 480 }}
        style={{
          background: { type: "linear-gradient", colors: [palette.hazeTop, palette.base] },
        }}
      />

      <SheetHandle palette={palette} />

      {/* Header bar: Minimize | Album pill | Playback settings */}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          height: 50,
          paddingHorizontal: CONTROL_GUTTER,
        }}
      >
        <GlyphButton
          icon="⌄"
          color={palette.ink}
          iconSize={22}
          onPress={() => onChangePage("mini")}
        />
        <Pressable
          onPress={() => {
            onChangePage("mini");
            onOpenAlbum(track.album, track.artist, track);
          }}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            height: 44,
            gap: 6,
            paddingHorizontal: 8,
          }}
        >
          <Text fontSize={14} color={palette.quiet}>
            ◎
          </Text>
          <Text fontSize={14} fontWeight="semibold" color={palette.ink} numberOfLines={1}>
            {track.album || "Album"}
          </Text>
        </Pressable>
        <GlyphButton
          icon="⚙"
          color={palette.ink}
          iconSize={20}
          onPress={() => onShowPanel({ kind: "playback" })}
        />
      </View>

      {/* Main vertical layout */}
      <View layout={{ flex: 1, justifyContent: "space-between", paddingBottom: 4 }}>
        {/* Centered Cover Art (22dp radius, subtle border) */}
        <View layout={{ alignItems: "center", justifyContent: "center", paddingVertical: 10 }}>
          <RemoteImage
            url={coverUrl}
            authHeader={authHeader}
            seed={`${track.artist}:${track.album}`}
            label={track.album || track.title}
            size={292}
            cornerRadius={22}
            borderColor={palette.glassBorder}
          />
        </View>

        {/* Title + Artist + Favorite + Lyrics + Menu matching Listen.kt */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 22,
            gap: 2,
          }}
        >
          <Pressable
            onPress={() => {
              onChangePage("mini");
              onOpenArtist(track.artist);
            }}
            layout={{ flex: 1, paddingRight: 4, gap: 2 }}
          >
            <Text fontSize={24} fontWeight="bold" color={palette.ink} numberOfLines={2}>
              {track.title}
            </Text>
            <Text fontSize={16} color={palette.quiet} numberOfLines={1}>
              {track.artist}
            </Text>
          </Pressable>
          <FavoriteHeartButton
            favorite={favorite}
            palette={palette}
            onPress={() => void store.toggleFavorite(track.id)}
          />
          <GlyphButton
            icon="≡"
            color={palette.quiet}
            size={44}
            iconSize={22}
            onPress={() => onChangePage("lyrics")}
          />
          <GlyphButton
            icon="···"
            color={palette.quiet}
            size={44}
            iconSize={20}
            onPress={() => onShowPanel({ kind: "track", track })}
          />
        </View>

        {/* Error banner if playback failed */}
        {state.audio.error ? (
          <Pressable
            onPress={() => store.togglePlayPause()}
            layout={{
              alignSelf: "center",
              paddingHorizontal: 14,
              paddingVertical: 6,
            }}
            style={{ background: palette.panel, cornerRadius: 16 }}
          >
            <Text fontSize={12} fontWeight="semibold" color={palette.accent}>
              {`${state.audio.error} · Retry`}
            </Text>
          </Pressable>
        ) : null}

        {/* Waveform Seek Bar & Quality Pill matching Listen.kt GraceSeekBar */}
        <View layout={{ paddingHorizontal: 22, gap: 8 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              height: 40,
              gap: 2,
            }}
          >
            {bars.map((height, idx) => {
              const barFraction = (idx + 0.5) / bars.length;
              const played = barFraction <= fraction;
              const barHeight = Math.max(6, Math.round(height * 34));
              return (
                <Pressable
                  key={idx}
                  onPress={() => {
                    if (duration > 0) {
                      store.seek(Math.round((idx / Math.max(1, bars.length - 1)) * duration));
                    }
                  }}
                  layout={{
                    flex: 1,
                    height: 40,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <View
                    layout={{ width: 3, height: barHeight }}
                    style={{
                      background: played ? palette.accent : palette.outline,
                      cornerRadius: 2,
                    }}
                  />
                </Pressable>
              );
            })}
          </View>

          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Text fontSize={12} fontWeight="medium" color={palette.quiet}>
              {formatDuration(position)}
            </Text>
            <Pressable
              disabled={!onDemandEntry}
              onPress={() => {
                if (onDemandEntry) onShowPanel({ kind: "audioSource", track });
              }}
              layout={{ paddingHorizontal: 10, paddingVertical: 4 }}
              style={{
                background: palette.panelSoft,
                cornerRadius: 12,
              }}
            >
              <Text fontSize={11} fontWeight="semibold" color={palette.quiet}>
                {onDemandEntry
                  ? onDemandEntry.upgradeStatus === "ready"
                    ? "FLAC ready · Switch"
                    : "On Demand"
                  : trackQualityBadge(track)}
              </Text>
            </Pressable>
            <Text fontSize={12} fontWeight="medium" color={palette.quiet}>
              {`-${formatDuration(Math.max(0, duration - position))}`}
            </Text>
          </View>
        </View>

        {/* M3E Expressive Glass Transport Bar matching Listen.kt Transport */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            height: 74,
            paddingHorizontal: 14,
            gap: 6,
          }}
        >
          {/* M3E Expressive Toggle Shuffle Button */}
          <M3EToggleIconButton
            palette={palette}
            icon="⇄"
            selected={state.shuffle}
            size={46}
            iconSize={20}
            onPress={() => store.toggleShuffle()}
          />

          {/* Center M3E Expressive Pill Cluster: Prev | Morphing Play/Pause | Next */}
          <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Glass palette={palette} radius={34} layout={{ width: 62, height: 68 }}>
              <Pressable
                onPress={() => store.previous()}
                layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
              >
                <Text fontSize={22} color={palette.ink}>
                  ⏮
                </Text>
              </Pressable>
            </Glass>

            <Glass
              palette={palette}
              radius={state.audio.isPlaying ? 22 : 34}
              primary
              layout={{ flex: 1, height: 68 }}
            >
              <Pressable
                onPress={() => store.togglePlayPause()}
                layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
              >
                <Text fontSize={28} fontWeight="bold" color={palette.onPrimary}>
                  {state.audio.isPlaying ? "❚❚" : "▶"}
                </Text>
              </Pressable>
            </Glass>

            <Glass palette={palette} radius={34} layout={{ width: 62, height: 68 }}>
              <Pressable
                disabled={!hasNext}
                onPress={() => store.next()}
                layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
                style={{ opacity: hasNext ? 1 : 0.4 }}
              >
                <Text fontSize={22} color={palette.ink}>
                  ⏭
                </Text>
              </Pressable>
            </Glass>
          </View>

          {/* M3E Expressive Toggle Repeat Button */}
          <M3EToggleIconButton
            palette={palette}
            icon={state.repeatMode === "one" ? "↻1" : "↻"}
            selected={state.repeatMode !== "off"}
            size={46}
            iconSize={state.repeatMode === "one" ? 16 : 20}
            onPress={() => store.cycleRepeatMode()}
          />
        </View>

        {/* Bottom M3E Tonal Pill "Up next" trigger */}
        <View layout={{ alignItems: "center" }}>
          <M3EButton
            palette={palette}
            icon="⌃"
            label="Up next"
            variant="text"
            size="small"
            onPress={() => onChangePage("queue")}
          />
        </View>
      </View>
    </View>
  );
}
