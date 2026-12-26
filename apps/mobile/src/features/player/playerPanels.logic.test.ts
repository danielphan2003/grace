import { DEFAULT_LYRICS_PREFS, type GraceClientSnapshot } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import { selectPlayerLyricsViewState, selectPlayerQueueListState } from "./playerPanels.logic.ts";

function makeTrack(id: string): Track {
  return {
    id: id as TrackId,
    title: `Song ${id}`,
    artist: "Artist",
    album: "Album",
    durationMs: 200_000,
    sizeBytes: 30_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_000,
  };
}

function makeSnapshot(overrides: Partial<GraceClientSnapshot> = {}): GraceClientSnapshot {
  return {
    favoriteIds: new Set<TrackId>(),
    environments: [],
    lyrics: null,
    lyricsStatus: "idle",
    lyricsOffsetMs: 0,
    lyricsPrefs: DEFAULT_LYRICS_PREFS,
    audio: { isPlaying: false } as GraceClientSnapshot["audio"],
    ...overrides,
  } as GraceClientSnapshot;
}

function shallowEqualRecord<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a) as Array<keyof T>;
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.is(a[key], b[key]));
}

describe("playerPanels selectors", () => {
  it("keeps the queue selection stable across unrelated snapshot fields", () => {
    const favoriteIds = new Set<TrackId>(["t1" as TrackId]);
    const environments: GraceClientSnapshot["environments"] = [];
    const first = makeSnapshot({ favoriteIds, environments });
    const unrelated = makeSnapshot({
      favoriteIds,
      environments,
      queue: [makeTrack("t1")],
      queueIndex: 0,
      currentTrack: makeTrack("t1"),
      lyricsStatus: "loading",
      telemetryRevision: 3,
    });

    expect(
      shallowEqualRecord(selectPlayerQueueListState(first), selectPlayerQueueListState(unrelated)),
    ).toBe(true);

    const favoriteChanged = makeSnapshot({
      favoriteIds: new Set<TrackId>(["t1" as TrackId, "t2" as TrackId]),
      environments,
    });
    expect(
      shallowEqualRecord(
        selectPlayerQueueListState(first),
        selectPlayerQueueListState(favoriteChanged),
      ),
    ).toBe(false);

    const environmentsChanged = makeSnapshot({
      favoriteIds,
      environments: [...environments],
    });
    expect(
      shallowEqualRecord(
        selectPlayerQueueListState(first),
        selectPlayerQueueListState(environmentsChanged),
      ),
    ).toBe(false);
  });

  it("keeps the lyrics selection stable across unrelated snapshot fields", () => {
    const prefs = DEFAULT_LYRICS_PREFS;
    const first = makeSnapshot({ lyricsPrefs: prefs });
    const unrelated = makeSnapshot({
      lyricsPrefs: prefs,
      tracks: [makeTrack("t1")],
      queue: [makeTrack("t2")],
      favoriteIds: new Set<TrackId>(["t1" as TrackId]),
      telemetryRevision: 7,
      audio: { isPlaying: false, positionMs: 90_000 } as GraceClientSnapshot["audio"],
    });

    expect(
      shallowEqualRecord(
        selectPlayerLyricsViewState(first),
        selectPlayerLyricsViewState(unrelated),
      ),
    ).toBe(true);

    const playing = makeSnapshot({
      lyricsPrefs: prefs,
      audio: { isPlaying: true } as GraceClientSnapshot["audio"],
    });
    expect(
      shallowEqualRecord(selectPlayerLyricsViewState(first), selectPlayerLyricsViewState(playing)),
    ).toBe(false);

    const offsetChanged = makeSnapshot({ lyricsPrefs: prefs, lyricsOffsetMs: 250 });
    expect(
      shallowEqualRecord(
        selectPlayerLyricsViewState(first),
        selectPlayerLyricsViewState(offsetChanged),
      ),
    ).toBe(false);

    const statusChanged = makeSnapshot({ lyricsPrefs: prefs, lyricsStatus: "error" });
    expect(
      shallowEqualRecord(
        selectPlayerLyricsViewState(first),
        selectPlayerLyricsViewState(statusChanged),
      ),
    ).toBe(false);
  });
});
