import { findActiveLyricPosition } from "@grace/client-runtime";
import { LyricsDocument, TrackId } from "@grace/contracts";
import type { AudioPlaybackSnapshot } from "@grace/mobile-audio-native";
import { StyleSheet, Text, View } from "react-native";

const PREVIEW_LYRICS = LyricsDocument.make({
  trackId: TrackId.make("trk_grace_note"),
  format: "ttml",
  language: "ja",
  lines: [
    {
      startMs: 0,
      endMs: 2_000,
      text: "星を聴く",
      romanization: "hoshi o kiku",
      translation: "listening to the stars",
      voice: "lead",
      words: [
        { startMs: 0, endMs: 1_000, text: "星を", romanization: "hoshi o" },
        { startMs: 1_000, endMs: 2_000, text: "聴く", romanization: "kiku" },
      ],
    },
  ],
});

const INITIAL_SNAPSHOT: AudioPlaybackSnapshot = {
  state: "idle",
  currentIndex: -1,
  positionMs: 600,
  durationMs: 2_000,
  bufferedMs: 0,
  cacheUsedBytes: 0,
};

export function App() {
  const active = findActiveLyricPosition(PREVIEW_LYRICS, INITIAL_SNAPSHOT.positionMs);
  const currentLine = active.lineIndex >= 0 ? PREVIEW_LYRICS.lines[active.lineIndex] : undefined;

  return (
    <View style={styles.root}>
      <Text style={styles.eyebrow}>GRACE</Text>
      <Text style={styles.title}>{currentLine?.text ?? "Ready"}</Text>
      <Text style={styles.subtitle}>{currentLine?.romanization ?? "Nitro audio ready"}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#0d0f12",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  eyebrow: {
    color: "#e2b45a",
    fontSize: 12,
    letterSpacing: 2,
    marginBottom: 8,
  },
  title: {
    color: "#f3efe6",
    fontSize: 28,
    fontWeight: "600",
    marginBottom: 6,
  },
  subtitle: {
    color: "#a6adb9",
    fontSize: 15,
  },
});
