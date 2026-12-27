import type { Track } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  foldSearchText,
  LOCAL_ENVIRONMENT_ID,
  mergeEnvironmentLibraries,
  scopedStorageKey,
  setCollationSortKeysEnabled,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
} from "./index.ts";
import { GraceClientStore } from "./store.ts";
import { makeStorage, makeTrack } from "./test-utils.ts";
import {
  jsonResponse,
  makeCapabilitiesResponse,
  makeFakeAudio,
  makeStatsResponse,
  makeSyncResponse,
} from "./store-test-helpers.ts";

const referenceCollator = new Intl.Collator(undefined, { sensitivity: "variant" });

const compareReferenceTracks = (a: Track, b: Track): number => {
  const byTitle = referenceCollator.compare(a.title, b.title);
  if (byTitle !== 0) return byTitle;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

const sortReferenceTracks = (tracks: ReadonlyArray<Track>): Array<Track> =>
  [...tracks].sort(compareReferenceTracks);

const makeStoreWithCatalog = (catalog: ReadonlyArray<Track>) => {
  const storage = makeStorage({
    "grace.connection.v1": JSON.stringify({
      serverUrl: "https://grace.c-137.me",
      token: "tok_sort",
    }),
    "grace.catalog.v1": JSON.stringify(catalog),
  });
  const audio = makeFakeAudio();
  const store = new GraceClientStore({
    storage,
    audio: audio.host,
    fetch: async () => jsonResponse({}, 404),
  });
  return { store, storage };
};

const makeDeltaFetch =
  (envId: string, delta: Parameters<typeof makeSyncResponse>) => async (url: string) => {
    if (url.includes("/api/capabilities")) return makeCapabilitiesResponse(envId, "Delta");
    if (url.includes("/api/sync?")) return makeSyncResponse(delta[0], delta[1]);
    if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [], favoritedAtMs: {} });
    if (url.includes("/api/history")) return jsonResponse({ entries: [] });
    if (url.includes("/api/stats")) return makeStatsResponse();
    if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
    if (url.includes("/api/queue")) return jsonResponse({}, 404);
    return jsonResponse({}, 404);
  };

describe("GraceClientStore catalog sorting", () => {
  it("preserves verified sorted persisted catalogs and repairs legacy unsorted ones", () => {
    const catalog: Array<Track> = [
      makeTrack("t1", { title: "Alpha" }),
      makeTrack("t2", { title: "alpha" }),
      makeTrack("t3", { title: "A0" }),
      makeTrack("t4", { title: "aa" }),
      makeTrack("t5", { title: "Café Del Mar" }),
      makeTrack("t6", { title: "Cafe Del Mar" }),
      makeTrack("t7", { title: "東京" }),
      makeTrack("t8", { title: "東京 Live" }),
      makeTrack("t9", { title: "😀" }),
      makeTrack("t10", { title: "Same Title" }),
      makeTrack("t11", { title: "Same Title" }),
      makeTrack("t12", { title: "Same Title" }),
    ];
    const expectedIds = sortReferenceTracks(catalog).map((track) => track.id);

    const sortedStore = makeStoreWithCatalog(sortReferenceTracks(catalog));
    expect(sortedStore.store.getSnapshot().tracks.map((track) => track.id)).toEqual(expectedIds);
    sortedStore.store.dispose();

    const legacyStore = makeStoreWithCatalog([...catalog].reverse());
    expect(legacyStore.store.getSnapshot().tracks.map((track) => track.id)).toEqual(expectedIds);
    legacyStore.store.dispose();
  });

  it("merges local and multi-environment catalogs in reference collation order", () => {
    const primaryTracks = [
      makeTrack("trk_p_b", { title: "Beta" }),
      makeTrack("trk_p_a", { title: "Alpha" }),
      makeTrack("trk_p_c", { title: "Café" }),
    ];
    const secondaryTracks = [
      makeTrack("trk_s_b", { title: "Bravo" }),
      makeTrack("trk_s_a", { title: "Alpha" }),
      makeTrack("trk_s_c", { title: "東京" }),
    ];
    const localTracks = [
      makeTrack("local_2", { title: "Zulu" }),
      makeTrack("local_1", { title: "Alpha", artist: "Local" }),
      makeTrack("local_3", { title: "aa" }),
    ];
    const linkedConfigs = [
      {
        id: "env_a",
        name: "A",
        serverUrl: "https://a.test",
        authKind: "bearer",
        token: "tok_a",
        addedAtMs: 1,
      },
      {
        id: "env_b",
        name: "B",
        serverUrl: "https://b.test",
        authKind: "bearer",
        token: "tok_b",
        addedAtMs: 2,
      },
    ];
    const storage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: JSON.stringify(linkedConfigs),
      "grace.catalog.v1": JSON.stringify(primaryTracks),
      [scopedStorageKey("env_b", "catalog.v1")]: JSON.stringify(secondaryTracks),
    });
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => jsonResponse({}, 404),
    });
    store.setLocalTracks(localTracks);

    const merged = mergeEnvironmentLibraries(
      [
        { environmentId: LOCAL_ENVIRONMENT_ID, status: "local", tracks: localTracks },
        { environmentId: "env_a", status: "connected", tracks: primaryTracks },
        { environmentId: "env_b", status: "connected", tracks: secondaryTracks },
      ],
      { primaryRemoteEnvId: "env_a", pinnedTrackIds: new Set() },
    );
    const expectedIds = sortReferenceTracks(merged.tracks).map((track) => track.id);
    expect(store.getSnapshot().tracks.map((track) => track.id)).toEqual(expectedIds);
    store.dispose();
  });

  it("applies small deltas with binary insertion in reference order", async () => {
    const initialTracks = Array.from({ length: 40 }, (_, index) =>
      makeTrack(`trk_${String(index).padStart(2, "0")}`, {
        title: index === 10 ? "Middle" : `Track ${String(index).padStart(2, "0")}`,
      }),
    );
    const sortedInitial = sortReferenceTracks(initialTracks);
    const storage = makeStorage({
      "grace.connection.v1": JSON.stringify({
        serverUrl: "https://grace.c-137.me",
        token: "tok_delta",
      }),
      "grace.catalog.v1": JSON.stringify(sortedInitial),
      "grace.cursor.v1": "1",
    });
    const audio = makeFakeAudio();
    const updatedTrack = makeTrack("trk_10", { title: "zzz Updated" });
    const newTracks = [
      makeTrack("trk_new_a", { title: "Aardvark" }),
      makeTrack("trk_new_b", { title: "Café" }),
      makeTrack("trk_new_c", { title: "東京 Night" }),
      makeTrack("trk_new_d", { title: " a-b " }),
      makeTrack("trk_new_e", { title: "A0" }),
      makeTrack("trk_new_f", { title: "a  b" }),
      makeTrack("trk_new_g", { title: "A".repeat(513) }),
    ];
    const removedId = "trk_05" as Track["id"];
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: makeDeltaFetch("env_delta", [
        [updatedTrack, ...newTracks],
        { fromCursor: 1, cursor: 2, removedTrackIds: [removedId] },
      ]),
    });

    await store.syncAll();

    const expectedById = new Map(initialTracks.map((track) => [track.id, track]));
    expectedById.delete(removedId);
    expectedById.set(updatedTrack.id, updatedTrack);
    for (const track of newTracks) expectedById.set(track.id, track);
    const expectedIds = sortReferenceTracks([...expectedById.values()]).map((track) => track.id);
    expect(store.getSnapshot().tracks.map((track) => track.id)).toEqual(expectedIds);
    expect(store.getSnapshot().searchIndex.get(updatedTrack.id)).toBe(
      foldSearchText(`${updatedTrack.title} ${updatedTrack.artist} ${updatedTrack.album}`),
    );
    store.dispose();
  });

  it("rebuilds large deltas above the threshold in reference order", async () => {
    const existingTracks = [
      makeTrack("trk_existing_1", { title: "Existing Alpha" }),
      makeTrack("trk_existing_2", { title: "Existing Zebra" }),
    ];
    const storage = makeStorage({
      "grace.connection.v1": JSON.stringify({
        serverUrl: "https://grace.c-137.me",
        token: "tok_large_delta",
      }),
      "grace.catalog.v1": JSON.stringify(sortReferenceTracks(existingTracks)),
      "grace.cursor.v1": "1",
    });
    const audio = makeFakeAudio();
    const largeUpserts = Array.from({ length: 1030 }, (_, index) =>
      makeTrack(`trk_large_${index}`, {
        title:
          index % 3 === 0 ? `Track ${index}` : index % 3 === 1 ? `東京 ${index}` : `Café ${index}`,
      }),
    );
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: makeDeltaFetch("env_large_delta", [largeUpserts, { fromCursor: 1, cursor: 2 }]),
    });

    await store.syncAll();

    const allTracks = [...existingTracks, ...largeUpserts];
    const expectedIds = sortReferenceTracks(allTracks).map((track) => track.id);
    const actualTracks = store.getSnapshot().tracks;
    expect(actualTracks).toHaveLength(1032);
    expect(actualTracks.map((track) => track.id)).toEqual(expectedIds);
    store.dispose();
  });

  it("replaces a track with remove-and-insert on metadata refetch", async () => {
    const catalog = Array.from({ length: 12 }, (_, index) =>
      makeTrack(`trk_meta_${index}`, {
        title: `Title ${String(index).padStart(2, "0")}`,
        artist: "Artist",
        album: "Album",
      }),
    );
    const sortedCatalog = sortReferenceTracks(catalog);
    const target = catalog[5]!;
    const updatedTrack: Track = { ...target, title: "Zzz Finale", album: "Album" };
    const storage = makeStorage({
      "grace.connection.v1": JSON.stringify({
        serverUrl: "https://grace.c-137.me",
        token: "tok_meta_sort",
      }),
      "grace.catalog.v1": JSON.stringify(sortedCatalog),
    });
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async (url, init) => {
        if (url.includes(`/api/tracks/${target.id}/metadata`) && init?.method === "POST") {
          return jsonResponse({
            track: updatedTrack,
            cursor: 42,
            retaggedOnDisk: true,
            formatStatus: "retagged",
            metadataSource: "manual",
          });
        }
        return jsonResponse({}, 404);
      },
    });

    await store.applyTrackMetadata(target.id, {
      title: "Zzz Finale",
      album: "Album",
    });

    const expectedIds = sortReferenceTracks(
      catalog.map((track) => (track.id === target.id ? updatedTrack : track)),
    ).map((track) => track.id);
    const snapshot = store.getSnapshot();
    expect(snapshot.tracks.map((track) => track.id)).toEqual(expectedIds);
    expect(snapshot.tracks[snapshot.tracks.length - 1]!.id).toBe(target.id);
    expect(snapshot.searchIndex.get(target.id)).toBe(
      foldSearchText(`${updatedTrack.title} ${updatedTrack.artist} ${updatedTrack.album}`),
    );
    store.dispose();
  });

  it("matches exact collator across randomized tricky ASCII catalogs and kill-switch fallback", () => {
    const tokens = [
      " ",
      "  ",
      "-",
      "--",
      "_",
      ".",
      ",",
      "'",
      '"',
      "(",
      ")",
      "!",
      "?",
      "~",
      "#",
      "+",
      "=",
      "/",
      "\\",
      "0",
      "1",
      "9",
      "00",
      "a",
      "A",
      "b",
      "B",
      "z",
      "Z",
      "aa",
      "aA",
      "Aa",
      "ab",
      "a-b",
      "a b",
    ] as const;
    let state = 0x172c0de;
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const randomText = (maxTokens: number): string => {
      const count = 1 + Math.floor(random() * maxTokens);
      let text = "";
      for (let i = 0; i < count; i += 1) {
        text += tokens[Math.floor(random() * tokens.length)]!;
      }
      return text;
    };
    const titles: Array<string> = [
      " ",
      "-",
      "a",
      "A",
      "a b",
      "a-b",
      "A_b",
      "-Z=",
      "Z+z",
      "Café",
      "東京",
      "A".repeat(512),
      "A".repeat(513),
    ];
    for (let i = 0; i < 320; i += 1) titles.push(randomText(8));
    titles.push(titles[0]!, titles[1]!, titles[2]!);
    const catalog = titles.map((title, index) =>
      makeTrack(`trk_tricky_${index}`, { title, artist: "Artist", album: "Album" }),
    );
    const expectedIds = sortReferenceTracks(catalog).map((track) => track.id);

    const sortedStore = makeStoreWithCatalog(sortReferenceTracks(catalog));
    expect(sortedStore.store.getSnapshot().tracks.map((track) => track.id)).toEqual(expectedIds);
    sortedStore.store.dispose();

    const shuffled: Array<Track> = [...catalog];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      const swap = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = swap;
    }
    const unorderedStore = makeStoreWithCatalog(shuffled);
    expect(unorderedStore.store.getSnapshot().tracks.map((track) => track.id)).toEqual(expectedIds);
    unorderedStore.store.dispose();

    try {
      setCollationSortKeysEnabled(false);
      const fallbackStore = makeStoreWithCatalog([...catalog].reverse());
      expect(fallbackStore.store.getSnapshot().tracks.map((track) => track.id)).toEqual(
        expectedIds,
      );
      fallbackStore.store.dispose();
    } finally {
      setCollationSortKeysEnabled(true);
    }
  });
});
