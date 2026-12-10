import { useSyncExternalStore } from "react";
import { FlatList, Pressable, SafeAreaView, StyleSheet, Text, TextInput, View } from "react-native";

import { getMobileGraceController } from "./runtime/nativeController.ts";

const formatDuration = (ms: number): string => {
  const secs = Math.max(0, Math.floor(ms / 1_000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
};

export function App() {
  const controller = getMobileGraceController();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const currentTrack = state.currentTrack;

  return (
    <SafeAreaView style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.brand}>Grace</Text>
        <Text style={styles.meta}>
          {state.trackCount} local, cursor {state.syncCursor}
        </Text>
      </View>

      <View style={styles.syncRow}>
        <TextInput
          style={styles.input}
          value={state.serverUrl}
          onChangeText={(text) => controller.setServerUrl(text)}
          placeholder="https://music.c-137.me"
          placeholderTextColor="#6d7583"
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Pressable
          style={styles.primaryButton}
          onPress={() => void controller.syncLibrary()}
          disabled={state.isSyncing}
        >
          <Text style={styles.primaryButtonText}>{state.isSyncing ? "Syncing" : "Sync"}</Text>
        </Pressable>
      </View>

      <TextInput
        style={styles.searchInput}
        value={state.query}
        onChangeText={(text) => controller.searchLocal(text)}
        placeholder="Search offline FTS5 library"
        placeholderTextColor="#6d7583"
      />

      {state.statusMessage !== null ? (
        <Text style={styles.status}>{state.statusMessage}</Text>
      ) : null}

      <FlatList
        data={state.tracks}
        keyExtractor={(item) => item.id}
        style={styles.list}
        renderItem={({ item, index }) => {
          const isActive = currentTrack?.id === item.id;
          return (
            <Pressable
              style={[styles.trackRow, isActive ? styles.trackRowActive : undefined]}
              onPress={() => void controller.playTrackAt(index)}
            >
              <View style={styles.trackMeta}>
                <Text style={[styles.trackTitle, isActive ? styles.accentText : undefined]}>
                  {item.title}
                </Text>
                <Text style={styles.trackSub}>
                  {item.artist}, {item.album}
                </Text>
              </View>
              <Text style={styles.trackDuration}>{formatDuration(item.durationMs)}</Text>
            </Pressable>
          );
        }}
      />

      {state.lyrics !== null && state.lyrics.lines.length > 0 ? (
        <View style={styles.karaokeBox}>
          {state.lyrics.lines.slice(0, 3).map((line, lineIdx) => {
            const isActive = lineIdx === state.activeLyric.lineIndex;
            return (
              <View key={`${line.startMs}-${lineIdx}`} style={styles.lyricBlock}>
                <Text style={[styles.lyricLine, isActive ? styles.accentText : undefined]}>
                  {line.text}
                </Text>
                {line.romanization !== undefined ? (
                  <Text style={styles.lyricSub}>{line.romanization}</Text>
                ) : null}
                {line.translation !== undefined ? (
                  <Text style={styles.lyricSub}>{line.translation}</Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      <View style={styles.deck}>
        <Pressable style={styles.button} onPress={() => controller.playPrevious()}>
          <Text style={styles.buttonText}>Prev</Text>
        </Pressable>
        <Pressable style={styles.primaryButton} onPress={() => controller.togglePlay()}>
          <Text style={styles.primaryButtonText}>
            {state.playback.state === "playing" ? "Pause" : "Play"}
          </Text>
        </Pressable>
        <Pressable style={styles.button} onPress={() => controller.playNext()}>
          <Text style={styles.buttonText}>Next</Text>
        </Pressable>
        <Pressable style={styles.button} onPress={() => controller.cycleReplayGain()}>
          <Text style={styles.buttonText}>RG: {state.replayGainMode}</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#0c0e11",
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "baseline",
    marginBottom: 12,
  },
  brand: {
    color: "#f2eee6",
    fontSize: 26,
    fontWeight: "600",
  },
  meta: {
    color: "#939ba8",
    fontSize: 13,
  },
  syncRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 8,
  },
  input: {
    flex: 1,
    backgroundColor: "#13161b",
    borderColor: "#242a34",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: "#f2eee6",
  },
  searchInput: {
    backgroundColor: "#13161b",
    borderColor: "#242a34",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: "#f2eee6",
    marginBottom: 10,
  },
  status: {
    color: "#939ba8",
    fontSize: 12,
    marginBottom: 8,
  },
  list: {
    flex: 1,
  },
  trackRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 8,
    marginBottom: 4,
  },
  trackRowActive: {
    backgroundColor: "#1b2028",
  },
  trackMeta: {
    flex: 1,
  },
  trackTitle: {
    color: "#f2eee6",
    fontSize: 15,
    fontWeight: "500",
  },
  trackSub: {
    color: "#939ba8",
    fontSize: 13,
    marginTop: 2,
  },
  trackDuration: {
    color: "#939ba8",
    fontSize: 12,
    marginLeft: 8,
  },
  accentText: {
    color: "#e2a94b",
  },
  karaokeBox: {
    backgroundColor: "#13161b",
    borderColor: "#242a34",
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginVertical: 8,
  },
  lyricBlock: {
    marginBottom: 6,
  },
  lyricLine: {
    color: "#f2eee6",
    fontSize: 17,
    fontWeight: "500",
  },
  lyricSub: {
    color: "#939ba8",
    fontSize: 12,
  },
  deck: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingVertical: 12,
    borderTopColor: "#242a34",
    borderTopWidth: 1,
  },
  button: {
    backgroundColor: "#1b2028",
    borderColor: "#242a34",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  buttonText: {
    color: "#f2eee6",
    fontSize: 13,
  },
  primaryButton: {
    backgroundColor: "#e2a94b",
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  primaryButtonText: {
    color: "#101216",
    fontSize: 13,
    fontWeight: "600",
  },
});
