import type { Track } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { GraceAudioHost, GraceAudioTrackRef } from "./host.ts";
import { GraceClientStore } from "./store.ts";
import { jsonResponse, makeFakeAudio, sampleTrack } from "./store-test-helpers.ts";
import { makeStorage } from "./test-utils.ts";

describe("GraceClientStore applyTrackMetadata native queue sync", () => {
  it("pushes refetched cover art and metadata to updateUpcomingQueue for the active track", async () => {
    const storage = makeStorage({
      "grace.connection.v1": JSON.stringify({
        serverUrl: "https://grace.c-137.me",
        token: "tok_test",
      }),
    });

    const fake = makeFakeAudio();
    const updateCalls: Array<{
      readonly tracks: ReadonlyArray<GraceAudioTrackRef>;
      readonly currentIndex: number;
    }> = [];
    const audio: GraceAudioHost = {
      ...fake.host,
      updateUpcomingQueue: (tracks, currentIndex) => {
        updateCalls.push({ tracks, currentIndex });
      },
    };

    const refetchedTrack: Track = {
      ...sampleTrack,
      title: "Refetched Title",
      coverHash: "new_cover_hash_123",
    };

    const store = new GraceClientStore({
      storage,
      audio,
      fetch: async (url, init) => {
        if (url.includes(`/api/tracks/${sampleTrack.id}/metadata`) && init?.method === "POST") {
          return jsonResponse({
            track: refetchedTrack,
            cursor: 42,
            retaggedOnDisk: true,
            formatStatus: "retagged",
            metadataSource: "manual",
          });
        }
        return jsonResponse({});
      },
    });

    store.playQueue([sampleTrack], 0, "Library", true);
    expect(updateCalls).toHaveLength(0);

    await store.applyTrackMetadata(sampleTrack.id, {
      title: "Refetched Title",
      album: sampleTrack.album,
      artworkUrl: "https://covers.example.test/new.jpg",
    });

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]!.currentIndex).toBe(0);
    expect(updateCalls[0]!.tracks[0]!.title).toBe("Refetched Title");
    expect(updateCalls[0]!.tracks[0]!.coverUrl).toContain("new_cover_hash_123");

    store.dispose();
  });
});
