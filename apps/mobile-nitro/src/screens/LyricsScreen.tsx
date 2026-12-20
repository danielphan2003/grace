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

  const hasWords = Boolean(lyrics?.lines.some((line) => (line.words?.length ?? 0) > 0));
  const hasRomanized = Boolean(lyrics?.lines.some((line) => Boolean(line.romanization)));
  const hasTranslation = Boolean(lyrics?.lines.some((line) => Boolean(line.translation)));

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
              const isActive = index === activeLineIndex;
              const isPast = activeLineIndex >= 0 && index < activeLineIndex;
              const lineColor = isActive ? p.ink : isPast ? p.inkDim : p.inkMuted;
              const lineOpacity = isActive ? 1 : isPast ? 0.5 : 0.65;

              return (
                <Pressable
                  key={`${index}:${line.startMs}`}
                  onPress={() => {
                    if (lyrics.format !== "plain") {
                      store.seek(line.startMs);
                    }
                  }}
                  layout={{ gap: 4, paddingVertical: 2 }}
                  style={{ opacity: lineOpacity }}
                >
                  <Text
                    fontSize={isActive ? 25 : 22}
                    fontWeight={isActive ? "bold" : "semibold"}
                    color={lineColor}
                    lineHeight={isActive ? 32 : 29}
                  >
                    {line.text}
                  </Text>
                  {prefs.showRomanization && line.romanization ? (
                    <Text fontSize={15} color={isActive ? p.accent : p.inkMuted}>
                      {line.romanization}
                    </Text>
                  ) : null}
                  {prefs.showTranslation && line.translation ? (
                    <Text fontSize={14} color={p.inkDim}>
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
