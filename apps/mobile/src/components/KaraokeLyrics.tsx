import type { ActiveLyricPosition } from "@grace/client-runtime";
import type { LyricLine, LyricsDocument } from "@grace/contracts";
import { memo, type ComponentRef, useEffect, useRef } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import { tickLight } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import type { MobileLyricsPrefs } from "../runtime/MobileGraceStore.ts";

export interface KaraokeLyricsProps {
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly accentColor: string;
  readonly prefs: MobileLyricsPrefs;
  readonly lyricsOffsetMs: number;
  readonly isLoading?: boolean;
  readonly onSeekToMs: (positionMs: number) => void;
  readonly onOpenOffsetDialog: () => void;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

const needsWordSpace = (current: string, next: string | undefined): boolean => {
  if (next === undefined) return false;
  if (CJK_CHAR_RE.test(current) && CJK_CHAR_RE.test(next)) return false;
  return true;
};

interface LyricLineRowProps {
  readonly line: LyricLine;
  readonly lineIdx: number;
  readonly isActive: boolean;
  readonly isPast: boolean;
  readonly activeWordIndex: number;
  readonly showVoiceTag: boolean;
  readonly accentColor: string;
  readonly showRomanization: boolean;
  readonly showTranslation: boolean;
  readonly onRecordLayout: (lineIdx: number, y: number) => void;
  readonly onSeekToMs: (positionMs: number) => void;
}

const LyricLineRow = memo(function LyricLineRow({
  line,
  lineIdx,
  isActive,
  isPast,
  activeWordIndex,
  showVoiceTag,
  accentColor,
  showRomanization,
  showTranslation,
  onRecordLayout,
  onSeekToMs,
}: LyricLineRowProps) {
  const isDuet = line.voice === "duet";
  const isBackground = line.voice === "background";
  const voiceColor = isDuet ? "#fcd34d" : accentColor;

  return (
    <Pressable
      accessibilityRole="button"
      android_ripple={undefined}
      onLayout={(event) => {
        onRecordLayout(lineIdx, event.nativeEvent.layout.y);
      }}
      onPress={() => {
        tickLight();
        onSeekToMs(line.startMs);
      }}
      className="min-h-[44px] w-full justify-center rounded-2xl px-1 py-1.5 active:bg-white/10"
    >
      {showVoiceTag ? (
        <View className="mb-1 flex-row items-center" style={{ gap: 6 }}>
          <View
            style={{
              width: 5,
              height: 5,
              borderRadius: 999,
              backgroundColor: voiceColor,
              opacity: isActive ? 1 : 0.7,
            }}
          />
          <Text
            style={{ color: voiceColor, opacity: isActive ? 1 : 0.7 }}
            className="font-grace-medium text-3xs"
          >
            {isDuet ? "Vocal 2" : "Vocal 1"}
          </Text>
        </View>
      ) : null}

      <Text
        style={
          isBackground
            ? {
                fontFamily: "DMSans_400Regular",
                fontSize: 14,
                lineHeight: 20,
                fontStyle: "italic",
                color: isActive ? "rgba(255,255,255,0.9)" : "rgba(255,255,255,0.5)",
              }
            : {
                fontFamily: isActive ? "DMSans_700Bold" : "DMSans_500Medium",
                fontSize: isActive ? 23 : 19,
                lineHeight: isActive ? 31 : 26,
                color: isActive
                  ? "#ffffff"
                  : isDuet
                    ? "rgba(254, 243, 199, 0.56)"
                    : isPast
                      ? "rgba(255, 255, 255, 0.36)"
                      : "rgba(255, 255, 255, 0.56)",
              }
        }
      >
        {/* Only split into per-word <Text> spans for the single active line (cuts mounted text nodes ~15x). */}
        {isActive && line.words.length > 0
          ? line.words.map((word, wordIdx) => {
              const nextWord = line.words[wordIdx + 1]?.text;
              const suffix = needsWordSpace(word.text, nextWord) ? " " : "";
              const color =
                wordIdx < activeWordIndex
                  ? "#ffffff"
                  : wordIdx === activeWordIndex
                    ? voiceColor
                    : "rgba(255, 255, 255, 0.42)";
              return (
                <Text key={`${word.startMs}-${wordIdx}`} style={{ color }}>
                  {word.text}
                  {suffix}
                </Text>
              );
            })
          : line.text}
      </Text>

      {showRomanization && line.romanization !== undefined ? (
        <Text
          style={{
            color: isActive ? "rgba(255, 255, 255, 0.8)" : "rgba(255, 255, 255, 0.44)",
          }}
          className="mt-1 font-grace-medium text-2xs"
        >
          {line.romanization}
        </Text>
      ) : null}

      {showTranslation && line.translation !== undefined ? (
        <Text
          style={{
            color: isActive ? "rgba(255, 255, 255, 0.72)" : "rgba(255, 255, 255, 0.38)",
            fontStyle: "italic",
          }}
          className="font-grace mt-0.5 text-2xs"
        >
          {line.translation}
        </Text>
      ) : null}
    </Pressable>
  );
});

export const KaraokeLyrics = memo(function KaraokeLyrics({
  lyrics,
  activeLyric,
  accentColor,
  prefs,
  lyricsOffsetMs,
  isLoading = false,
  onSeekToMs,
  onOpenOffsetDialog,
}: KaraokeLyricsProps) {
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const lineOffsetsRef = useRef<Record<number, number>>({});

  const lines = (lyrics?.lines ?? []).filter(
    (line) => prefs.showBackgroundVoices || line.voice !== "background",
  );
  const activeLineIndex = activeLyric.lineIndex;
  const activeWordIndex = activeLyric.wordIndex;
  const hasDuet = lines.some((line) => line.voice === "duet");

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- scrolls native ScrollView to keep active karaoke line centered in place
  useEffect(() => {
    if (activeLineIndex < 0) return;
    const y = lineOffsetsRef.current[activeLineIndex];
    if (y === undefined) return;
    scrollRef.current?.scrollTo({ y: Math.max(0, y - 92), animated: true });
  }, [activeLineIndex]);

  const recordLayout = (lineIdx: number, y: number) => {
    lineOffsetsRef.current[lineIdx] = y;
  };

  if (lines.length === 0) {
    return (
      <View className="flex-1 items-center justify-center px-6">
        <Text className="text-center font-grace-medium text-sm text-white/60">
          {isLoading ? "Loading synced lyrics..." : "No synced lyrics found for this track."}
        </Text>
      </View>
    );
  }

  let lastNonBgVoice: string | null = null;

  return (
    <View className="relative flex-1 overflow-hidden">
      <ScrollView
        ref={scrollRef}
        showsVerticalScrollIndicator={false}
        fadingEdgeLength={36}
        removeClippedSubviews
        contentContainerStyle={{ paddingTop: 18, paddingBottom: 42, gap: 16 }}
        className="flex-1"
      >
        {lines.map((line, lineIdx) => {
          const isActive = lineIdx === activeLineIndex;
          const isPast = activeLineIndex >= 0 && lineIdx < activeLineIndex;
          const isBackground = line.voice === "background";
          const showVoiceTag = hasDuet && !isBackground && lastNonBgVoice !== line.voice;
          if (!isBackground) {
            lastNonBgVoice = line.voice;
          }

          return (
            <LyricLineRow
              key={`${line.startMs}-${lineIdx}`}
              line={line}
              lineIdx={lineIdx}
              isActive={isActive}
              isPast={isPast}
              activeWordIndex={isActive ? activeWordIndex : -1}
              showVoiceTag={showVoiceTag}
              accentColor={accentColor}
              showRomanization={prefs.showRomanization}
              showTranslation={prefs.showTranslation}
              onRecordLayout={recordLayout}
              onSeekToMs={onSeekToMs}
            />
          );
        })}
      </ScrollView>

      {lyricsOffsetMs !== 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Adjust lyrics sync offset"
          android_ripple={undefined}
          onPress={() => {
            tickLight();
            onOpenOffsetDialog();
          }}
          className="absolute right-1 bottom-2 rounded-full bg-black/35 px-2.5 py-1 active:bg-black/55"
        >
          <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-3xs text-white/75">
            {lyricsOffsetMs > 0 ? `+${lyricsOffsetMs} ms` : `${lyricsOffsetMs} ms`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});
