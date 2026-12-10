import type { ActiveLyricPosition } from "@grace/client-runtime";
import type { LyricsDocument } from "@grace/contracts";
import { type ComponentRef, useEffect, useRef } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import type { MobileLyricsPrefs } from "../runtime/MobileGraceStore.ts";

export interface KaraokeLyricsProps {
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly accentColor: string;
  readonly prefs: MobileLyricsPrefs;
  readonly fullScreen?: boolean;
  readonly onSeekToMs: (positionMs: number) => void;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

const needsWordSpace = (current: string, next: string | undefined): boolean => {
  if (next === undefined) return false;
  if (CJK_CHAR_RE.test(current) && CJK_CHAR_RE.test(next)) return false;
  return true;
};

export function KaraokeLyrics({
  lyrics,
  activeLyric,
  accentColor,
  prefs,
  fullScreen = false,
  onSeekToMs,
}: KaraokeLyricsProps) {
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const lineOffsetsRef = useRef<Record<number, number>>({});

  const lines = (lyrics?.lines ?? []).filter(
    (line) => prefs.showBackgroundVoices || line.voice !== "background",
  );
  const activeLineIndex = activeLyric.lineIndex;
  const activeWordIndex = activeLyric.wordIndex;
  const hasDuet = lines.some((line) => line.voice === "duet");

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- scrolls native ScrollView to keep active karaoke line centered
  useEffect(() => {
    if (activeLineIndex < 0) return;
    const y = lineOffsetsRef.current[activeLineIndex];
    if (y === undefined) return;
    scrollRef.current?.scrollTo({ y: Math.max(0, y - 96), animated: true });
  }, [activeLineIndex]);

  if (lines.length === 0) {
    return (
      <View className="min-h-[160px] flex-1 items-center justify-center px-6">
        <Text className="text-center text-sm text-white/55">
          No synced lyrics found for this track.
        </Text>
      </View>
    );
  }

  const activeFontSize = fullScreen ? 27 : 23;
  const inactiveFontSize = fullScreen ? 21 : 18;

  return (
    <ScrollView
      ref={scrollRef}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{ paddingTop: 12, paddingBottom: 48, gap: fullScreen ? 20 : 16 }}
      className="flex-1"
    >
      {lines.map((line, lineIdx) => {
        const isActive = lineIdx === activeLineIndex;
        const isPast = activeLineIndex >= 0 && lineIdx < activeLineIndex;
        const isDuet = line.voice === "duet";
        const isBackground = line.voice === "background";

        let prevNonBgVoice: string | null = null;
        for (let i = lineIdx - 1; i >= 0; i -= 1) {
          const prev = lines[i];
          if (prev !== undefined && prev.voice !== "background") {
            prevNonBgVoice = prev.voice;
            break;
          }
        }
        const showVoiceTag = hasDuet && !isBackground && prevNonBgVoice !== line.voice;
        const voiceColor = isDuet ? "#fcd34d" : accentColor;

        return (
          <Pressable
            key={`${line.startMs}-${lineIdx}`}
            accessibilityRole="button"
            onLayout={(event) => {
              lineOffsetsRef.current[lineIdx] = event.nativeEvent.layout.y;
            }}
            onPress={() => onSeekToMs(line.startMs)}
            className="min-h-[44px] w-full justify-center rounded-xl px-2 py-1.5 active:bg-white/5"
          >
            {showVoiceTag ? (
              <View className="mb-1 flex-row items-center" style={{ gap: 6 }}>
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 999,
                    backgroundColor: voiceColor,
                    opacity: isActive ? 1 : 0.75,
                  }}
                />
                <Text
                  style={{ color: voiceColor, opacity: isActive ? 1 : 0.75 }}
                  className="text-[11px] font-medium"
                >
                  {isDuet ? "Vocal 2" : "Vocal 1"}
                </Text>
              </View>
            ) : null}

            <Text
              style={
                isBackground
                  ? {
                      fontSize: 14,
                      lineHeight: 20,
                      fontStyle: "italic",
                      color: isActive ? "rgba(255,255,255,0.88)" : "rgba(255,255,255,0.58)",
                    }
                  : {
                      fontSize: isActive ? activeFontSize : inactiveFontSize,
                      lineHeight: Math.round((isActive ? activeFontSize : inactiveFontSize) * 1.32),
                      fontWeight: isActive ? "700" : "600",
                      color: isActive
                        ? "#ffffff"
                        : isDuet
                          ? "rgba(254, 243, 199, 0.64)"
                          : isPast
                            ? "rgba(255, 255, 255, 0.48)"
                            : "rgba(255, 255, 255, 0.68)",
                    }
              }
            >
              {line.words.length > 0
                ? line.words.map((word, wordIdx) => {
                    const nextWord = line.words[wordIdx + 1]?.text;
                    const suffix = needsWordSpace(word.text, nextWord) ? " " : "";
                    const color = !isActive
                      ? undefined
                      : wordIdx < activeWordIndex
                        ? "#ffffff"
                        : wordIdx === activeWordIndex
                          ? voiceColor
                          : "rgba(255, 255, 255, 0.42)";
                    return (
                      <Text
                        key={`${word.startMs}-${wordIdx}`}
                        style={color !== undefined ? { color } : undefined}
                      >
                        {word.text}
                        {suffix}
                      </Text>
                    );
                  })
                : line.text}
            </Text>

            {prefs.showRomanization && line.romanization !== undefined ? (
              <Text
                style={{
                  color: isActive ? "rgba(255, 255, 255, 0.78)" : "rgba(255, 255, 255, 0.48)",
                }}
                className="mt-1 text-xs font-medium"
              >
                {line.romanization}
              </Text>
            ) : null}

            {prefs.showTranslation && line.translation !== undefined ? (
              <Text
                style={{
                  color: isActive ? "rgba(255, 255, 255, 0.68)" : "rgba(255, 255, 255, 0.4)",
                  fontStyle: "italic",
                }}
                className="mt-0.5 text-xs"
              >
                {line.translation}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
