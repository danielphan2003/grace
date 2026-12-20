import type { LyricLine } from "@grace/contracts";
import { ScrollView, ScrollViewContent, Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceClock, useGraceState } from "../state/graceStore.ts";
import { Pressable } from "../ui/Pressable.tsx";
import type { GracePalette } from "../ui/theme.ts";

function ToggleChip(props: {
  readonly label: string;
  readonly active: boolean;
  readonly palette: GracePalette;
  readonly onPress: () => void;
}) {
  const p = props.palette;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        paddingHorizontal: 14,
        paddingVertical: 8,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        borderWidth: 1,
      }}
      style={{
        background: props.active ? p.accent : undefined,
        borderColor: props.active ? p.accent : p.border,
        cornerRadius: 18,
      }}
    >
      {props.active ? (
        <Text fontSize={13} fontWeight="bold" color={p.onAccent}>
          ✓
        </Text>
      ) : null}
      <Text
        fontSize={13}
        fontWeight={props.active ? "semibold" : "medium"}
        color={props.active ? p.onAccent : p.inkMuted}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function ActiveWordLine(props: {
  readonly line: LyricLine;
  readonly nowMs: number;
  readonly syllableSync: boolean;
  readonly palette: GracePalette;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly alignRight: boolean;
}) {
  const words = props.line.words ?? [];
  const p = props.palette;

  return (
    <View
      layout={{
        flexDirection: "row",
        flexWrap: "wrap",
        justifyContent: props.alignRight ? "flex-end" : "flex-start",
      }}
    >
      {words.map((word, wi) => {
        const prefix = wi > 0 && word.spaceBefore !== false ? " " : "";
        const parts = word.parts;
        if (props.syllableSync && parts && parts.length > 1) {
          return (
            <View key={`${wi}:${word.startMs}`} layout={{ flexDirection: "row" }}>
              {parts.map((part, pi) => {
                const sung = props.nowMs >= part.startMs;
                const activePart = props.nowMs >= part.startMs && props.nowMs <= part.endMs;
                const color = activePart ? p.accent : sung ? p.ink : p.inkMuted;
                return (
                  <Text
                    key={`${wi}:${pi}:${part.startMs}`}
                    fontSize={props.fontSize}
                    fontWeight="bold"
                    color={color}
                    lineHeight={props.lineHeight}
                  >
                    {`${pi === 0 ? prefix : ""}${part.text}`}
                  </Text>
                );
              })}
            </View>
          );
        }
        const sung = props.nowMs >= word.startMs;
        const activeWord = props.nowMs >= word.startMs && props.nowMs <= word.endMs;
        const color = activeWord ? p.accent : sung ? p.ink : p.inkMuted;
        return (
          <Text
            key={`${wi}:${word.startMs}`}
            fontSize={props.fontSize}
            fontWeight="bold"
            color={color}
            lineHeight={props.lineHeight}
          >
            {`${prefix}${word.text}`}
          </Text>
        );
      })}
    </View>
  );
}

export function LyricsScreen(props: { readonly palette: GracePalette }) {
  const store = getGraceStore();
  const state = useGraceState();
  const clock = useGraceClock("lyrics");
  const insets = useSafeAreaInsets();
  const p = props.palette;

  const track = state.currentTrack;
  const lyrics = state.lyrics;
  const prefs = state.lyricsPrefs;
  const activeLineIndex = clock.activeLyric.lineIndex;
  const effectiveNowMs = clock.positionMs + state.lyricsOffsetMs;

  const hasWords = Boolean(lyrics?.lines.some((line) => (line.words?.length ?? 0) > 0));
  const hasBackground = Boolean(lyrics?.lines.some((line) => line.voice === "background"));
  const hasRomanized = Boolean(lyrics?.lines.some((line) => Boolean(line.romanization)));
  const hasTranslation = Boolean(lyrics?.lines.some((line) => Boolean(line.translation)));

  const offsetLabel =
    state.lyricsOffsetMs === 0
      ? "0.0s"
      : `${state.lyricsOffsetMs > 0 ? "+" : ""}${(state.lyricsOffsetMs / 1000).toFixed(1)}s`;

  return (
    <View
      layout={{ flex: 1, paddingTop: insets.top + 12 }}
      style={{
        background: {
          type: "linear-gradient",
          colors: [p.bgGradientTop, p.bgGradientBottom],
        },
      }}
    >
      <View
        layout={{
          paddingHorizontal: 18,
          paddingBottom: 12,
          gap: 10,
        }}
      >
        <View
          layout={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
        >
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={24} fontWeight="bold" color={p.ink}>
              Lyrics
            </Text>
            {track ? (
              <Text fontSize={13} color={p.inkMuted} numberOfLines={1}>
                {`${track.title} · ${track.artist}`}
              </Text>
            ) : null}
          </View>

          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Pressable
              onPress={() => store.setLyricsOffsetMs(state.lyricsOffsetMs - 100)}
              layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
              style={{ background: p.surfaceElevated, cornerRadius: 10 }}
            >
              <Text fontSize={12} color={p.inkMuted}>
                -0.1s
              </Text>
            </Pressable>
            <Pressable
              onPress={() => store.setLyricsOffsetMs(0)}
              layout={{ paddingHorizontal: 8, paddingVertical: 6 }}
              style={{ background: p.surface, cornerRadius: 10 }}
            >
              <Text fontSize={11} fontWeight="semibold" color={p.inkMuted}>
                {offsetLabel}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => store.setLyricsOffsetMs(state.lyricsOffsetMs + 100)}
              layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
              style={{ background: p.surfaceElevated, cornerRadius: 10 }}
            >
              <Text fontSize={12} color={p.inkMuted}>
                +0.1s
              </Text>
            </Pressable>
          </View>
        </View>

        <View layout={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
          {hasBackground ? (
            <ToggleChip
              label="Background"
              active={prefs.showBackgroundVoices}
              palette={p}
              onPress={() =>
                store.updateLyricsPrefs({ showBackgroundVoices: !prefs.showBackgroundVoices })
              }
            />
          ) : null}
          {hasWords ? (
            <ToggleChip
              label="Syllables"
              active={prefs.syllableSync}
              palette={p}
              onPress={() => store.updateLyricsPrefs({ syllableSync: !prefs.syllableSync })}
            />
          ) : null}
          {hasRomanized ? (
            <ToggleChip
              label="Romanize"
              active={prefs.showRomanization}
              palette={p}
              onPress={() => store.updateLyricsPrefs({ showRomanization: !prefs.showRomanization })}
            />
          ) : null}
          {hasTranslation ? (
            <ToggleChip
              label="Translation"
              active={prefs.showTranslation}
              palette={p}
              onPress={() => store.updateLyricsPrefs({ showTranslation: !prefs.showTranslation })}
            />
          ) : null}
        </View>
      </View>

      {state.lyricsStatus === "loading" ? (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Text fontSize={15} color={p.inkMuted}>
            Loading lyrics...
          </Text>
        </View>
      ) : state.lyricsStatus === "error" && track ? (
        <View
          layout={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: 32,
            gap: 14,
          }}
        >
          <Text fontSize={16} color={p.inkMuted} textAlign="center">
            Could not load lyrics.
          </Text>
          <Pressable
            onPress={() => void store.loadLyricsForTrack(track)}
            layout={{ paddingHorizontal: 18, paddingVertical: 10 }}
            style={{ background: p.accent, cornerRadius: 12 }}
          >
            <Text fontSize={14} fontWeight="semibold" color={p.onAccent}>
              Retry
            </Text>
          </Pressable>
        </View>
      ) : !lyrics || lyrics.lines.length === 0 ? (
        <View
          layout={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: 32,
          }}
        >
          <Text fontSize={16} color={p.inkMuted} textAlign="center">
            {track ? "No lyrics found for this track." : "Play a track to view lyrics."}
          </Text>
        </View>
      ) : (
        <ScrollView layout={{ flex: 1 }}>
          <ScrollViewContent
            layout={{
              paddingHorizontal: 20,
              paddingTop: 12,
              paddingBottom: insets.bottom + 48,
              gap: 18,
            }}
          >
            {lyrics.lines.map((line, index) => {
              if (!prefs.showBackgroundVoices && line.voice === "background") {
                return null;
              }
              const isActive = index === activeLineIndex;
              const isPast = activeLineIndex >= 0 && index < activeLineIndex;
              const isDuet = line.voice === "duet";
              const isBg = line.voice === "background";
              const lineColor = isActive ? p.ink : isPast ? p.inkDim : p.inkMuted;
              const lineOpacity = isActive ? 1 : isBg ? 0.55 : isPast ? 0.5 : 0.65;
              const baseSize = isBg ? (isActive ? 20 : 18) : isActive ? 25 : 22;
              const lineHeight = isBg ? 26 : isActive ? 32 : 29;
              const useWordRender = isActive && (line.words?.length ?? 0) > 0;

              return (
                <Pressable
                  key={`${index}:${line.startMs}`}
                  onPress={() => {
                    if (lyrics.format !== "plain") {
                      store.seek(Math.max(0, line.startMs - state.lyricsOffsetMs));
                    }
                  }}
                  layout={{
                    gap: 4,
                    paddingVertical: 2,
                    alignItems: isDuet ? "flex-end" : "flex-start",
                  }}
                  style={{ opacity: lineOpacity }}
                >
                  {useWordRender ? (
                    <ActiveWordLine
                      line={line}
                      nowMs={effectiveNowMs}
                      syllableSync={prefs.syllableSync}
                      palette={p}
                      fontSize={baseSize}
                      lineHeight={lineHeight}
                      alignRight={isDuet}
                    />
                  ) : (
                    <Text
                      fontSize={baseSize}
                      fontWeight={isActive ? "bold" : "semibold"}
                      color={lineColor}
                      lineHeight={lineHeight}
                      textAlign={isDuet ? "end" : "start"}
                    >
                      {line.text}
                    </Text>
                  )}
                  {prefs.showRomanization && line.romanization ? (
                    <Text
                      fontSize={15}
                      color={isActive ? p.accent : p.inkMuted}
                      textAlign={isDuet ? "end" : "start"}
                    >
                      {line.romanization}
                    </Text>
                  ) : null}
                  {prefs.showTranslation && line.translation ? (
                    <Text fontSize={14} color={p.inkDim} textAlign={isDuet ? "end" : "start"}>
                      {line.translation}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      )}
    </View>
  );
}
