import type { ActiveLyricPosition } from "@grace/client-runtime";
import type { LyricsDocument } from "@grace/contracts";
import { SlidersHorizontal } from "lucide-react-native";
import { type ComponentRef, useEffect, useRef, useState } from "react";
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
  readonly fullScreen?: boolean;
  readonly onSeekToMs: (positionMs: number) => void;
  readonly onAdjustLyricsOffset: (deltaMs: number) => void;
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
  lyricsOffsetMs,
  fullScreen = false,
  onSeekToMs,
  onAdjustLyricsOffset,
}: KaraokeLyricsProps) {
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const lineOffsetsRef = useRef<Record<number, number>>({});
  const [syncExpanded, setSyncExpanded] = useState(false);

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

  const offsetLabel = lyricsOffsetMs >= 0 ? `+${lyricsOffsetMs} ms` : `${lyricsOffsetMs} ms`;

  return (
    <View className="flex-1">
      {/* Collapsible sync offset chip in header */}
      <View className="mb-2 flex-row items-center justify-end" style={{ gap: 6 }}>
        {syncExpanded ? (
          <View className="flex-row items-center rounded-full bg-white/10 p-1" style={{ gap: 4 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Shift lyrics 100ms earlier"
              onPress={() => {
                tickLight();
                onAdjustLyricsOffset(-100);
              }}
              className="h-8 items-center justify-center rounded-full px-3 active:bg-white/15"
            >
              <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-2xs text-white">
                -100ms
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Reset lyrics offset"
              onPress={() => {
                tickLight();
                onAdjustLyricsOffset(0);
              }}
              className="h-8 items-center justify-center rounded-full bg-white/15 px-3 active:bg-white/25"
            >
              <Text style={TABULAR_NUMS_STYLE} className="font-grace-bold text-2xs text-white">
                {offsetLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Shift lyrics 100ms later"
              onPress={() => {
                tickLight();
                onAdjustLyricsOffset(100);
              }}
              className="h-8 items-center justify-center rounded-full px-3 active:bg-white/15"
            >
              <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-2xs text-white">
                +100ms
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Collapse sync offset controls"
              onPress={() => setSyncExpanded(false)}
              className="h-8 items-center justify-center rounded-full px-2.5 active:bg-white/15"
            >
              <Text className="font-grace-medium text-2xs text-white/75">Done</Text>
            </Pressable>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Adjust lyrics sync offset"
            onPress={() => {
              tickLight();
              setSyncExpanded(true);
            }}
            className="h-8 flex-row items-center rounded-full bg-white/10 px-3 active:bg-white/20"
            style={{ gap: 6 }}
          >
            <SlidersHorizontal size={12} color="rgba(255,255,255,0.8)" strokeWidth={2} />
            <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-3xs text-white/85">
              Sync {offsetLabel}
            </Text>
          </Pressable>
        )}
      </View>

      {lines.length === 0 ? (
        <View className="min-h-[160px] flex-1 items-center justify-center px-6">
          <Text className="text-center font-grace-medium text-sm text-white/60">
            No synced lyrics found for this track.
          </Text>
        </View>
      ) : (
        <ScrollView
          ref={scrollRef}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingTop: 8, paddingBottom: 48, gap: fullScreen ? 20 : 16 }}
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

            const activeFontSize = fullScreen ? 26 : 22;
            const inactiveFontSize = fullScreen ? 20 : 17;

            return (
              <Pressable
                key={`${line.startMs}-${lineIdx}`}
                accessibilityRole="button"
                onLayout={(event) => {
                  lineOffsetsRef.current[lineIdx] = event.nativeEvent.layout.y;
                }}
                onPress={() => {
                  tickLight();
                  onSeekToMs(line.startMs);
                }}
                className="min-h-[48px] w-full justify-center rounded-2xl px-2 py-2 active:bg-white/10"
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
                          color: isActive ? "rgba(255,255,255,0.9)" : "rgba(255,255,255,0.58)",
                        }
                      : {
                          fontFamily: isActive ? "DMSans_700Bold" : "DMSans_500Medium",
                          fontSize: isActive ? activeFontSize : inactiveFontSize,
                          lineHeight: Math.round(
                            (isActive ? activeFontSize : inactiveFontSize) * 1.32,
                          ),
                          color: isActive
                            ? "#ffffff"
                            : isDuet
                              ? "rgba(254, 243, 199, 0.64)"
                              : isPast
                                ? "rgba(255, 255, 255, 0.45)"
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
                      color: isActive ? "rgba(255, 255, 255, 0.8)" : "rgba(255, 255, 255, 0.48)",
                    }}
                    className="mt-1 font-grace-medium text-2xs"
                  >
                    {line.romanization}
                  </Text>
                ) : null}

                {prefs.showTranslation && line.translation !== undefined ? (
                  <Text
                    style={{
                      color: isActive ? "rgba(255, 255, 255, 0.7)" : "rgba(255, 255, 255, 0.4)",
                      fontStyle: "italic",
                    }}
                    className="mt-0.5 text-2xs"
                  >
                    {line.translation}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}
