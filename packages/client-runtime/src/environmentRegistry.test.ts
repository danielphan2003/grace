import { describe, expect, it } from "vite-plus/test";
import { MemoryId, TrackId, UserId, type MusicMemory } from "@grace/contracts";
import {
  defaultRemoteCapabilities,
  encodeTrackRef,
  filterTracksByEnvironment,
  LOCAL_ENVIRONMENT_CAPABILITIES,
  LOCAL_ENVIRONMENT_ID,
  mergeEnvironmentLibraries,
  resolveTrackOrigin,
  scopedTrackIdForEnvironment,
  selectEnvironmentForCapability,
  type EnvironmentSummary,
} from "./index.ts";
import { FIXED_TS_MS, makeTrack } from "./test-utils.ts";

const makeMemory = (id: string, trackId?: string): MusicMemory => ({
  id: MemoryId.make(id),
  userId: UserId.make("usr_1"),
  ...(trackId ? { trackId: TrackId.make(trackId) } : {}),
  recognizedTitle: "Song",
  recognizedArtist: "Artist",
  heardAtMs: FIXED_TS_MS,
  source: "playback",
});

describe("@grace/client-runtime environmentRegistry", () => {
  it("scopes and resolves track IDs across local, primary, secondary, and on-demand origins", () => {
    const rawId = TrackId.make("trk_42");
    const odId = TrackId.make("od_999");
    const ytId = TrackId.make("yt_abc");

    expect(scopedTrackIdForEnvironment(LOCAL_ENVIRONMENT_ID, rawId, "env_a")).toBe(rawId);
    expect(scopedTrackIdForEnvironment("env_a", rawId, "env_a")).toBe(rawId);
    expect(scopedTrackIdForEnvironment("env_b", odId, "env_a")).toBe(odId);
    expect(scopedTrackIdForEnvironment("env_b", ytId, "env_a")).toBe(ytId);

    const scopedB = scopedTrackIdForEnvironment("env_b", rawId, "env_a");
    expect(scopedB).toBe(encodeTrackRef("env_b", "trk_42"));
    expect(scopedB).not.toBe(rawId);

    const knownOrigins = new Map([
      [
        scopedB,
        {
          environmentId: "env_b",
          rawTrackId: rawId,
          scopedTrackId: scopedB,
        },
      ],
    ]);

    expect(resolveTrackOrigin(scopedB, knownOrigins, "env_a")).toEqual({
      environmentId: "env_b",
      rawTrackId: rawId,
      scopedTrackId: scopedB,
    });
    expect(resolveTrackOrigin(TrackId.make("local_99"), knownOrigins, "env_a")).toEqual({
      environmentId: LOCAL_ENVIRONMENT_ID,
      rawTrackId: TrackId.make("local_99"),
      scopedTrackId: TrackId.make("local_99"),
    });
    expect(
      resolveTrackOrigin(encodeTrackRef("env_c", "trk_7") as TrackId, knownOrigins, "env_a"),
    ).toEqual({
      environmentId: "env_c",
      rawTrackId: TrackId.make("trk_7"),
      scopedTrackId: encodeTrackRef("env_c", "trk_7") as TrackId,
    });
    expect(resolveTrackOrigin(rawId, knownOrigins, "env_a")).toEqual({
      environmentId: "env_a",
      rawTrackId: rawId,
      scopedTrackId: rawId,
    });
    expect(resolveTrackOrigin(rawId, knownOrigins, null)).toEqual({
      environmentId: LOCAL_ENVIRONMENT_ID,
      rawTrackId: rawId,
      scopedTrackId: rawId,
    });
  });

  it("merges local and multiple remote libraries with duplicate matching and availability tracking", () => {
    const localMatch = makeTrack("local_1", {
      title: "  Café   Del Mar ",
      artist: "Energy 52",
      album: "Classics",
      durationMs: 210_000,
    });
    const localMismatchDuration = makeTrack("local_2", {
      title: "Far Duration",
      artist: "Artist X",
      album: "Album X",
      durationMs: 180_000,
    });

    const primaryTrack = makeTrack("trk_1", {
      title: "Primary Song",
      coverHash: "cov_primary",
    });
    const secondaryDup = makeTrack("trk_1", {
      title: "Cafe Del Mar",
      artist: "energy 52",
      album: "Classics",
      durationMs: 211_500,
      coverHash: "cov_sec_1",
    });
    const secondaryPinned = makeTrack("trk_2", {
      title: "Pinned Remote",
      coverHash: "cov_sec_2",
    });
    const secondaryUnavailable = makeTrack("trk_3", {
      title: "Far Duration",
      artist: "Artist X",
      album: "Album X",
      durationMs: 185_000,
      coverHash: "cov_sec_3",
    });

    const scopedPinned = scopedTrackIdForEnvironment("env_b", secondaryPinned.id, "env_a");
    const scopedDup = scopedTrackIdForEnvironment("env_b", secondaryDup.id, "env_a");
    const scopedUnavailable = scopedTrackIdForEnvironment(
      "env_b",
      secondaryUnavailable.id,
      "env_a",
    );

    const merged = mergeEnvironmentLibraries(
      [
        {
          environmentId: "env_a",
          status: "connected",
          tracks: [primaryTrack],
          favoriteIds: new Set([primaryTrack.id]),
          favoriteAddedAtMs: new Map([[primaryTrack.id, FIXED_TS_MS - 1_000]]),
          memories: [makeMemory("mem_a", primaryTrack.id)],
        },
        {
          environmentId: "env_b",
          status: "offline",
          tracks: [secondaryDup, secondaryPinned, secondaryUnavailable],
          favoriteIds: new Set([secondaryPinned.id]),
          favoriteAddedAtMs: new Map([[secondaryPinned.id, FIXED_TS_MS]]),
          memories: [makeMemory("mem_b", secondaryPinned.id), makeMemory("mem_unlinked")],
        },
        {
          environmentId: LOCAL_ENVIRONMENT_ID,
          status: "local",
          tracks: [localMatch, localMismatchDuration],
          favoriteIds: new Set([localMatch.id]),
        },
      ],
      {
        primaryRemoteEnvId: "env_a",
        pinnedTrackIds: new Set([scopedPinned]),
      },
    );

    expect(merged.tracks).toHaveLength(6);
    expect(merged.tracks.find((t) => t.id === scopedDup)?.coverHash).toBe("cov_sec_1");
    expect(merged.trackEnvironments.get(primaryTrack.id)).toBe("env_a");
    expect(merged.trackEnvironments.get(scopedDup)).toBe("env_b");
    expect(merged.trackEnvironments.get(localMatch.id)).toBe(LOCAL_ENVIRONMENT_ID);

    expect(merged.localDuplicateMap.get(scopedDup)).toBe(localMatch.id);
    expect(merged.localDuplicateMap.has(scopedUnavailable)).toBe(false);

    expect(merged.unavailableTrackIds.has(scopedUnavailable)).toBe(true);
    expect(merged.unavailableTrackIds.has(scopedPinned)).toBe(false);
    expect(merged.unavailableTrackIds.has(scopedDup)).toBe(false);
    expect(merged.unavailableTrackIds.has(primaryTrack.id)).toBe(false);

    expect(merged.favoriteIds).toEqual(new Set([primaryTrack.id, scopedPinned, localMatch.id]));
    expect(merged.favoriteAddedAtMs.get(scopedPinned)).toBe(FIXED_TS_MS);
    expect(merged.memories.find((m) => m.id === "mem_b")?.trackId).toBe(scopedPinned);
    expect(merged.memories.find((m) => m.id === "mem_unlinked")?.trackId).toBeUndefined();

    expect(filterTracksByEnvironment(merged.tracks, merged.trackEnvironments, "all")).toHaveLength(
      6,
    );
    expect(
      filterTracksByEnvironment(merged.tracks, merged.trackEnvironments, "env_b").map((t) => t.id),
    ).toEqual([scopedDup, scopedPinned, scopedUnavailable]);
    expect(
      filterTracksByEnvironment(merged.tracks, merged.trackEnvironments, LOCAL_ENVIRONMENT_ID).map(
        (t) => t.id,
      ),
    ).toEqual([localMatch.id, localMismatchDuration.id]);
  });

  it("merges local-only libraries without remote indexing while preserving favorites and memories", () => {
    const localA = makeTrack("local_a", {
      title: "Same Title",
      artist: "Artist",
      album: "Album",
      durationMs: 200_000,
    });
    const localB = makeTrack("local_b", {
      title: "Same Title",
      artist: "Artist",
      album: "Album",
      durationMs: 200_000,
    });
    const merged = mergeEnvironmentLibraries([
      {
        environmentId: LOCAL_ENVIRONMENT_ID,
        status: "local",
        tracks: [localA, localB],
        favoriteIds: new Set([localA.id]),
        favoriteAddedAtMs: new Map([[localA.id, FIXED_TS_MS]]),
        memories: [makeMemory("mem_local", localA.id)],
      },
    ]);
    expect(merged.tracks).toEqual([localA, localB]);
    expect(merged.localDuplicateMap.size).toBe(0);
    expect(merged.unavailableTrackIds.size).toBe(0);
    expect(merged.favoriteIds).toEqual(new Set([localA.id]));
    expect(merged.favoriteAddedAtMs.get(localA.id)).toBe(FIXED_TS_MS);
    expect(merged.memories.find((memory) => memory.id === "mem_local")?.trackId).toBe(localA.id);
  });

  it("recomputes cached normalized keys when track title, artist, or album strings mutate", () => {
    const local = makeTrack("local_mut", {
      title: "Cafe Del Mar",
      artist: "Energy 52",
      album: "Classics",
      durationMs: 210_000,
    });
    const remote = makeTrack("trk_mut", {
      title: "Cafe Del Mar",
      artist: "Energy 52",
      album: "Classics",
      durationMs: 211_000,
    });
    const merge = () =>
      mergeEnvironmentLibraries(
        [
          { environmentId: "env_a", status: "connected", tracks: [remote] },
          { environmentId: LOCAL_ENVIRONMENT_ID, status: "local", tracks: [local] },
        ],
        { primaryRemoteEnvId: "env_a" },
      );

    expect(merge().localDuplicateMap.get(remote.id)).toBe(local.id);

    (local as { title: string }).title = "Different Local Title";
    expect(merge().localDuplicateMap.size).toBe(0);

    (local as { title: string }).title = "Cafe Del Mar";
    expect(merge().localDuplicateMap.get(remote.id)).toBe(local.id);

    (remote as { artist: string }).artist = "Other Artist";
    expect(merge().localDuplicateMap.size).toBe(0);

    (remote as { artist: string }).artist = "Energy 52";
    (remote as { album: string }).album = "Other Album";
    expect(merge().localDuplicateMap.size).toBe(0);

    (remote as { album: string }).album = "Classics";
    expect(merge().localDuplicateMap.get(remote.id)).toBe(local.id);
  });

  it("skips local duplicate matching when there is no local library", () => {
    const remote = makeTrack("trk_remote", {
      title: "Song",
      artist: "Artist",
      album: "Album",
    });
    const otherRemote = makeTrack("trk_other", {
      title: "Other",
      artist: "Artist",
      album: "Album",
    });
    const merged = mergeEnvironmentLibraries(
      [
        { environmentId: "env_a", status: "connected", tracks: [remote] },
        { environmentId: "env_b", status: "offline", tracks: [otherRemote] },
      ],
      { primaryRemoteEnvId: "env_a" },
    );
    expect(merged.localDuplicateMap.size).toBe(0);
    expect(merged.tracks).toHaveLength(2);
    expect(merged.unavailableTrackIds.size).toBe(1);
    expect(
      merged.unavailableTrackIds.has(scopedTrackIdForEnvironment("env_b", otherRemote.id, "env_a")),
    ).toBe(true);
  });

  it("selects best connected environment by capability preferring primary", () => {
    const localSummary: EnvironmentSummary = {
      id: LOCAL_ENVIRONMENT_ID,
      name: "Local",
      kind: "local",
      status: "local",
      capabilities: LOCAL_ENVIRONMENT_CAPABILITIES,
      trackCount: 2,
      isPrimary: false,
      error: null,
    };
    const primaryNoAcq: EnvironmentSummary = {
      id: "env_a",
      name: "Home",
      kind: "remote",
      serverUrl: "https://home.example.com",
      status: "connected",
      capabilities: {
        ...defaultRemoteCapabilities("env_a", "Home"),
        features: {
          ...defaultRemoteCapabilities("env_a", "Home").features,
          acquisition: false,
        },
      },
      trackCount: 10,
      isPrimary: true,
      error: null,
    };
    const secondaryWithAcq: EnvironmentSummary = {
      id: "env_b",
      name: "Cloud",
      kind: "remote",
      serverUrl: "https://cloud.example.com",
      status: "connected",
      capabilities: defaultRemoteCapabilities("env_b", "Cloud"),
      trackCount: 5,
      isPrimary: false,
      error: null,
    };
    const offlineWithAcq: EnvironmentSummary = {
      ...secondaryWithAcq,
      id: "env_c",
      status: "offline",
    };

    expect(
      selectEnvironmentForCapability(
        [localSummary, primaryNoAcq, offlineWithAcq, secondaryWithAcq],
        "acquisition",
      )?.id,
    ).toBe("env_b");
    expect(
      selectEnvironmentForCapability([localSummary, primaryNoAcq, secondaryWithAcq], "scan")?.id,
    ).toBe("env_a");
    expect(
      selectEnvironmentForCapability([localSummary, offlineWithAcq], "acquisition"),
    ).toBeNull();
  });
});
