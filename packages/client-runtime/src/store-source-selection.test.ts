import { expect, it, vi } from "vite-plus/test";
import type { Track, TrackId } from "@grace/contracts";
import { GraceClientStore } from "./store.ts";
import { makeStorage } from "./test-utils.ts";
import { makeFakeAudio, jsonResponse, sampleTrack } from "./store-test-helpers.ts";

it("switches away from the downloaded original when choosing another YouTube source", async () => {
  const storage = makeStorage();
  storage.setItem(
    "grace.connection.v1",
    JSON.stringify({ serverUrl: "https://grace.test", token: "test" }),
  );
  const track: Track = {
    ...sampleTrack,
    id: "od_yt_original001" as TrackId,
    title: "Source test",
    codec: "opus",
    sizeBytes: 0,
  };
  const pins = new Set<string>([track.id]);
  const pinUrls: string[] = [];
  const audio = makeFakeAudio();
  const store = new GraceClientStore({
    storage,
    audio: audio.host,
    offline: {
      isTrackPinned: (id) => pins.has(id),
      getLocalAudioUri: (id) => (pins.has(id) ? "file:///original.audio" : null),
      listPinnedTrackIds: () => [...pins],
      pinTrack: async (ref) => {
        pinUrls.push(ref.streamUrl);
        pins.add(ref.id);
      },
      unpinTrack: async (id) => {
        pins.delete(id);
      },
    },
    fetch: async () => jsonResponse({}),
  });
  try {
    store.playQueue([track], 0, "Test", true);
    expect(audio.getQueue()[0]?.streamUrl).toBe("file:///original.audio");
    expect(await store.selectOnDemandCandidate(track.id, "replacement")).toBeNull();
    expect(audio.getQueue()[0]?.streamUrl).toBe(
      "https://grace.test/api/discovery/youtube/replacement/stream",
    );
    expect(pins.has(track.id)).toBe(true);
    expect(pinUrls).toEqual(["https://grace.test/api/discovery/youtube/replacement/stream"]);
  } finally {
    store.dispose();
  }
});

it("reloads the active occurrence when the same song appears earlier in the queue", async () => {
  const storage = makeStorage();
  storage.setItem(
    "grace.connection.v1",
    JSON.stringify({ serverUrl: "https://grace.test", token: "test" }),
  );
  const track: Track = {
    ...sampleTrack,
    id: "od_yt_original001" as TrackId,
    title: "Source test",
    codec: "opus",
    sizeBytes: 0,
  };
  const audio = makeFakeAudio();
  const setQueue = vi.fn(audio.host.setQueue);
  const updateUpcomingQueue = vi.fn();
  const store = new GraceClientStore({
    storage,
    audio: { ...audio.host, setQueue, updateUpcomingQueue },
    fetch: async () => jsonResponse({}),
  });
  try {
    store.playQueue([track, sampleTrack, track], 2, "Test", true);
    setQueue.mockClear();
    expect(await store.selectOnDemandCandidate(track.id, "replacement")).toBeNull();
    expect(setQueue).toHaveBeenCalled();
    expect(audio.getQueue()[2]?.streamUrl).toBe(
      "https://grace.test/api/discovery/youtube/replacement/stream",
    );
    expect(store.getSnapshot().queueIndex).toBe(2);
  } finally {
    store.dispose();
  }
});

it("keeps the new source paused while the native pause acknowledgement is pending", async () => {
  const storage = makeStorage();
  storage.setItem(
    "grace.connection.v1",
    JSON.stringify({ serverUrl: "https://grace.test", token: "test" }),
  );
  const audio = makeFakeAudio();
  const track: Track = {
    ...sampleTrack,
    id: "od_yt_original001" as TrackId,
    title: "Source test",
    codec: "opus",
    sizeBytes: 0,
  };
  const store = new GraceClientStore({
    storage,
    audio: { ...audio.host, pause: () => undefined },
    fetch: async () => jsonResponse({}),
  });
  try {
    store.playQueue([track], 0, "Test", true);
    store.togglePlayPause();
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    await store.selectOnDemandCandidate(track.id, "replacement");
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    expect(audio.getQueue()[0]?.streamUrl).toBe(
      "https://grace.test/api/discovery/youtube/replacement/stream",
    );
  } finally {
    store.dispose();
  }
});
