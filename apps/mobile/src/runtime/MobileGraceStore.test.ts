import { describe, expect, it } from "@effect/vitest";
import { LyricsDocument, Track, TrackId } from "@grace/contracts";
import type {
  AudioPlaybackSnapshot,
  AudioQueueItem,
  GraceAudio,
  ReplayGainMode,
} from "@grace/mobile-audio-native";
import type { GraceStore } from "@grace/mobile-store-native";

import { createMobileGraceController } from "./MobileGraceStore.ts";

class FakeGraceAudio implements GraceAudio {
  readonly name = "GraceAudio";
  readonly equals = () => false;
  readonly dispose = () => {};

  queue: Array<AudioQueueItem> = [];
  prefetched: Array<AudioQueueItem> = [];
  replayGainMode: ReplayGainMode = "track";
  authHeader = "";
  clockMs = 0;
  private listeners = new Set<(snapshot: AudioPlaybackSnapshot) => void>();
  private snapshot: AudioPlaybackSnapshot = {
    state: "idle",
    currentIndex: -1,
    positionMs: 0,
    durationMs: 0,
    bufferedMs: 0,
    cacheUsedBytes: 0,
  };

  async loadQueue(items: AudioQueueItem[], startIndex: number): Promise<void> {
    this.queue = items;
    const active = items[startIndex];
    this.snapshot = {
      ...this.snapshot,
      state: "paused",
      currentIndex: startIndex,
      positionMs: 0,
      durationMs: active?.durationMs ?? 0,
    };
    this.emit();
  }

  play(): void {
    this.snapshot = { ...this.snapshot, state: "playing" };
    this.emit();
  }

  pause(): void {
    this.snapshot = { ...this.snapshot, state: "paused" };
    this.emit();
  }

  seekTo(positionMs: number): void {
    this.clockMs = positionMs;
    this.snapshot = { ...this.snapshot, positionMs };
    this.emit();
  }

  skipToIndex(index: number): void {
    const active = this.queue[index];
    this.clockMs = 0;
    this.snapshot = {
      ...this.snapshot,
      currentIndex: index,
      positionMs: 0,
      durationMs: active?.durationMs ?? 0,
    };
    this.emit();
  }

  setReplayGain(mode: ReplayGainMode): void {
    this.replayGainMode = mode;
  }

  setAuthHeader(headerValue: string): void {
    this.authHeader = headerValue;
  }

  configurePrefetch(): void {}

  async prefetchTracks(items: AudioQueueItem[]): Promise<void> {
    this.prefetched = items;
  }

  getPlaybackClockMs(): number {
    return this.clockMs;
  }

  getSnapshot(): AudioPlaybackSnapshot {
    return this.snapshot;
  }

  onStateChange(listener: (snapshot: AudioPlaybackSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }
}

class FakeGraceStore implements GraceStore {
  readonly name = "GraceStore";
  readonly equals = () => false;
  readonly dispose = () => {};

  private tracks = new Map<string, Track>();
  private lyrics = new Map<string, string>();
  private meta = new Map<string, string>();
  private cursor = 0;

  open(): void {}

  upsertTracksJson(tracksJson: string): number {
    const parsed = JSON.parse(tracksJson) as ReadonlyArray<Track>;
    for (const track of parsed) {
      this.tracks.set(track.id, track);
    }
    return parsed.length;
  }

  removeTrackIds(trackIds: string[]): number {
    let count = 0;
    for (const id of trackIds) {
      if (this.tracks.delete(id)) count += 1;
    }
    return count;
  }

  searchTracksJson(query: string, limit: number): string {
    const q = query.trim().toLowerCase();
    const all = [...this.tracks.values()];
    const matched =
      q.length === 0
        ? all
        : all.filter(
            (track) =>
              track.title.toLowerCase().includes(q) ||
              track.artist.toLowerCase().includes(q) ||
              track.album.toLowerCase().includes(q),
          );
    return JSON.stringify(matched.slice(0, limit));
  }

  saveLyricsJson(trackId: string, lyricsJson: string): void {
    this.lyrics.set(trackId, lyricsJson);
  }

  getLyricsJson(trackId: string): string | undefined {
    return this.lyrics.get(trackId);
  }

  getSyncCursor(): number {
    return this.cursor;
  }

  setSyncCursor(cursor: number): void {
    this.cursor = cursor;
  }

  getMeta(key: string): string | undefined {
    return this.meta.get(key);
  }

  setMeta(key: string, value: string): void {
    this.meta.set(key, value);
  }

  getTrackCount(): number {
    return this.tracks.size;
  }

  close(): void {}
}

describe("@grace/mobile runtime", () => {
  it("syncs delta library into native store, plans lookahead prefetch, and samples 120fps karaoke clock", async () => {
    const track1 = Track.make({
      id: TrackId.make("trk_01"),
      title: "Grace Note",
      artist: "Erid Ensemble",
      album: "Tau Ceti Sessions",
      durationMs: 2_000,
      sizeBytes: 30_000_000,
      codec: "flac",
      replayGainTrackDb: -6.1,
      hasLyrics: true,
      updatedAtMs: 1_796_880_000_000,
    });
    const track2 = Track.make({
      id: TrackId.make("trk_02"),
      title: "Tau Ceti Dawn",
      artist: "Erid Ensemble",
      album: "Tau Ceti Sessions",
      durationMs: 2_000,
      sizeBytes: 30_000_000,
      codec: "flac",
      hasLyrics: false,
      updatedAtMs: 1_796_880_000_000,
    });
    const lyrics1 = LyricsDocument.make({
      trackId: track1.id,
      format: "ttml",
      language: "ja",
      lines: [
        {
          startMs: 100,
          endMs: 1_000,
          text: "星を 聴く",
          romanization: "hoshi o kiku",
          translation: "listening to the stars",
          voice: "lead",
          words: [
            { startMs: 100, endMs: 500, text: "星を" },
            { startMs: 500, endMs: 1_000, text: "聴く" },
          ],
        },
      ],
    });

    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();

    const fakeFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/sync")) {
        return new Response(
          JSON.stringify({
            fromCursor: 0,
            cursor: 2,
            hasMore: false,
            upsertedTracks: [track1, track2],
            removedTrackIds: [],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/lyrics")) {
        return new Response(JSON.stringify(lyrics1), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: fakeFetch,
      enableAnimationClock: false,
    });
    controller.initialize();
    await controller.syncLibrary();

    expect(controller.getSnapshot().trackCount).toBe(2);
    expect(controller.getSnapshot().syncCursor).toBe(2);

    controller.searchLocal("Dawn");
    expect(controller.getSnapshot().tracks).toHaveLength(1);
    controller.searchLocal("");
    expect(controller.getSnapshot().tracks).toHaveLength(2);

    await controller.playTrackAt(0);
    expect(audio.queue).toHaveLength(2);
    expect(audio.prefetched.map((item) => item.trackId)).toEqual(["trk_02"]);

    await controller.loadLyrics(track1);
    audio.clockMs = 600;
    const pos = controller.sampleKaraokeClock();
    expect(pos.lineIndex).toBe(0);
    expect(pos.wordIndex).toBe(1);

    controller.cycleReplayGain();
    expect(audio.replayGainMode).toBe("album");

    controller.dispose();
  });
});
