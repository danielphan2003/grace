import {
  defaultRemoteCapabilities,
  filterTracksByEnvironment,
  foldSearchText,
  type GraceClientSnapshot,
  LOCAL_ENVIRONMENT_CAPABILITIES,
  LOCAL_ENVIRONMENT_ID,
  type EnvironmentSummary,
} from "@grace/client-runtime";
import type { MemoryId, MusicMemory, Track, TrackId, UserId } from "@grace/contracts";
import type { ListItem } from "nitro-ui-renderer";
import { describe, expect, it } from "vite-plus/test";
import type { LibraryFilter, LibrarySort } from "../../state/graceStore.ts";
import {
  type AlbumSummary,
  buildSearchListItems,
  buildTrackMenuActions,
  chunkPairs,
  collectChangedTrackRowIds,
  createLibraryListRowState,
  createMemoryTrackResolver,
  dedupeTracksById,
  filterAlbumTracks,
  filterAndSortTracks,
  filterMemories,
  filterMemoriesByEnvironment,
  findSearchTrackActionIndex,
  getFilterableEnvironments,
  groupAlbums,
  isOnDemandResultFavorite,
  type LibraryListRowState,
  type LibraryListTypes,
  type LibrarySuggestedCard,
  reconcileLibraryListRows,
  resolveLatestSearchTrack,
  sameTrackRowFlags,
  selectDetailTrackState,
  selectSearchScreenState,
  selectTrackRowFlags,
  trackRowFlags,
  tracksByIdFor,
  type TrackRowFlagInputs,
} from "./libraryList.logic.ts";

function makeTrack(overrides: Omit<Partial<Track>, "id"> & { readonly id: string }): Track {
  return {
    title: "Track",
    artist: "Artist",
    album: "Album",
    durationMs: 180_000,
    sizeBytes: 4_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_000,
    ...overrides,
    id: overrides.id as TrackId,
  };
}

describe("libraryList.logic", () => {
  it("sorts favorites by when they were favorited, regardless of set insertion order", () => {
    const old = makeTrack({ id: "old", updatedAtMs: 100 });
    const newest = makeTrack({ id: "new", updatedAtMs: 1 });
    const input = {
      tracks: [old, newest],
      favoriteIds: new Set(["old", "new"]),
      favoriteAddedAtMs: new Map([
        ["old", 100],
        ["new", 200],
      ]),
      pinnedTrackIds: new Set<string>(),
      filter: "Favorites" as const,
      query: "",
    };
    expect(filterAndSortTracks({ ...input, sort: "Newest" }).map((track) => track.id)).toEqual([
      "new",
      "old",
    ]);
    expect(filterAndSortTracks({ ...input, sort: "Oldest" }).map((track) => track.id)).toEqual([
      "old",
      "new",
    ]);
  });
  it("reflects On Demand favorites, including upgraded library tracks", () => {
    const virtualId = "od_yt_abcdefghijk" as TrackId;
    const upgraded = makeTrack({ id: "library-track" });
    const empty = { favoriteIds: new Set<TrackId>(), onDemand: {} };
    expect(isOnDemandResultFavorite(empty, "yt_abcdefghijk")).toBe(false);
    expect(
      isOnDemandResultFavorite({ ...empty, favoriteIds: new Set([virtualId]) }, "yt_abcdefghijk"),
    ).toBe(true);
    const onDemand = {
      [virtualId]: { upgradedTrack: upgraded },
    } as GraceClientSnapshot["onDemand"];
    expect(
      isOnDemandResultFavorite({ onDemand, favoriteIds: new Set([upgraded.id]) }, "yt_abcdefghijk"),
    ).toBe(true);
    expect(
      isOnDemandResultFavorite({ onDemand, favoriteIds: new Set<TrackId>() }, "yt_abcdefghijk"),
    ).toBe(false);
  });
  const tracks = [
    makeTrack({ id: "t1", title: "Zebra", artist: "Beta", album: "First", updatedAtMs: 100 }),
    makeTrack({ id: "t2", title: "Alpha", artist: "Alpha", album: "First", updatedAtMs: 300 }),
    makeTrack({ id: "t3", title: "Middle", artist: "Gamma", album: "Second", updatedAtMs: 200 }),
  ];

  it("filters by Favorites, Offline, and query, and sorts predictably", () => {
    const favorites = new Set<string>(["t1", "t3"]);
    const pinned = new Set<string>(["t2"]);

    // Favorites Newest/Oldest follows favoriteIds recency (index 0 = most recently favorited),
    // even when t1 was scanned into the library earlier than t3.
    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: favorites,
        pinnedTrackIds: pinned,
        filter: "Favorites",
        sort: "Newest",
        query: "",
      }).map((t) => t.id),
    ).toEqual(["t1", "t3"]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: favorites,
        pinnedTrackIds: pinned,
        filter: "Favorites",
        sort: "Oldest",
        query: "",
      }).map((t) => t.id),
    ).toEqual(["t3", "t1"]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: favorites,
        pinnedTrackIds: pinned,
        filter: "Offline",
        sort: "Title",
        query: "",
      }).map((t) => t.id),
    ).toEqual(["t2"]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: favorites,
        pinnedTrackIds: pinned,
        filter: "Songs",
        sort: "Artist",
        query: "alp",
      }).map((t) => t.id),
    ).toEqual(["t2"]);
  });

  it("groups albums and chunks pairs for 2-column grid", () => {
    const albums = groupAlbums(tracks, "", "Title");
    expect(albums).toHaveLength(3);
    expect(albums[0]?.album).toBe("First");
    const pairs = chunkPairs(albums);
    expect(pairs).toHaveLength(2);
    expect(pairs[1]?.[1]).toBeNull();
  });

  it("filters listening memories across title, artist, place, and note", () => {
    const memories: MusicMemory[] = [
      {
        id: "m1" as MemoryId,
        userId: "u1" as UserId,
        recognizedTitle: "Night Drive",
        recognizedArtist: "Chromatics",
        heardAtMs: 1_000,
        placeLabel: "Tokyo Station",
        note: "Rainy evening",
        source: "playback",
      },
    ];
    expect(filterMemories(memories, "tokyo")).toHaveLength(1);
    expect(filterMemories(memories, "rainy")).toHaveLength(1);
    expect(filterMemories(memories, "night")).toHaveLength(1);
    expect(filterMemories(memories, "chromatics")).toHaveLength(1);
    expect(filterMemories(memories, "nomatch")).toHaveLength(0);
  });

  it("filters album tracks by album and artist identity", () => {
    expect(filterAlbumTracks(tracks, "First", "Beta").map((t) => t.id)).toEqual(["t1"]);
    expect(filterAlbumTracks(tracks, "First", "Alpha").map((t) => t.id)).toEqual(["t2"]);
    const blankAlbum = makeTrack({
      id: "t_blank",
      album: "",
      artist: "",
      updatedAtMs: 400,
    });
    expect(filterAlbumTracks([...tracks, blankAlbum], "", "").map((t) => t.id)).toEqual([
      "t_blank",
    ]);
  });

  it("builds track context menu actions matching current state", () => {
    const actions = buildTrackMenuActions({
      isFavorite: true,
      isPinned: false,
      hasAlbum: true,
      hasArtist: false,
      includeQueueActions: true,
      canRefetchMetadata: true,
    });
    expect(actions.map((a) => a.id)).toEqual([
      "play_next",
      "add_queue",
      "favorite",
      "pin",
      "refetch_metadata",
      "memory",
      "album",
    ]);
    expect(actions.find((a) => a.id === "favorite")?.title).toBe("Remove from favorites");
    expect(actions.find((a) => a.id === "refetch_metadata")?.title).toBe("Refetch song info");

    const localActions = buildTrackMenuActions({
      isFavorite: false,
      isPinned: false,
      hasAlbum: false,
      hasArtist: false,
      isLocal: true,
      canRefetchMetadata: true,
    });
    expect(localActions.some((a) => a.id === "refetch_metadata")).toBe(false);
  });

  it("matches diacritics and accents across tracks, albums, and memories", () => {
    const accented = makeTrack({
      id: "t_fr",
      title: "L'Étoile du Café d'Orléans",
      artist: "Céline",
      album: "Nocturne Électrique",
    });
    expect(
      filterAndSortTracks({
        tracks: [...tracks, accented],
        favoriteIds: new Set(),
        pinnedTrackIds: new Set(),
        filter: "Songs",
        sort: "Newest",
        query: "etoile",
      }).map((t) => t.id),
    ).toEqual(["t_fr"]);
    expect(groupAlbums([accented], "electrique", "Title")).toHaveLength(1);
    const memory: MusicMemory = {
      id: "m2" as MemoryId,
      userId: "u1" as UserId,
      recognizedTitle: "L'Étoile",
      recognizedArtist: "Céline",
      heardAtMs: 1_000,
      placeLabel: "Café d'Orléans",
      source: "playback",
    };
    expect(filterMemories([memory], "cafe dorleans")).toHaveLength(0);
    expect(filterMemories([memory], "cafe d'orleans")).toHaveLength(1);
  });

  it("filters tracks, memories, and filterable environments across local and remote environments", () => {
    const trackEnvironments = new Map<TrackId, string>([
      ["t1" as TrackId, "env-home"],
      ["t2" as TrackId, "env-office"],
      ["t3" as TrackId, LOCAL_ENVIRONMENT_ID],
    ]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: new Set(),
        pinnedTrackIds: new Set(),
        filter: "Songs",
        sort: "Title",
        query: "",
        environmentFilter: "all",
        trackEnvironments,
      }).map((t) => t.id),
    ).toEqual(["t2", "t3", "t1"]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: new Set(),
        pinnedTrackIds: new Set(),
        filter: "Songs",
        sort: "Title",
        query: "",
        environmentFilter: LOCAL_ENVIRONMENT_ID,
        trackEnvironments,
      }).map((t) => t.id),
    ).toEqual(["t3"]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: new Set(),
        pinnedTrackIds: new Set(),
        filter: "Songs",
        sort: "Title",
        query: "",
        environmentFilter: "env-home",
        trackEnvironments,
      }).map((t) => t.id),
    ).toEqual(["t1"]);

    const memories: MusicMemory[] = [
      {
        id: "m1" as MemoryId,
        userId: "u1" as UserId,
        trackId: "t1" as TrackId,
        recognizedTitle: "Home Song",
        recognizedArtist: "Alpha",
        heardAtMs: 1_000,
        source: "playback",
      },
      {
        id: "m2" as MemoryId,
        userId: "u1" as UserId,
        trackId: "t2" as TrackId,
        recognizedTitle: "Office Song",
        recognizedArtist: "Beta",
        heardAtMs: 2_000,
        source: "playback",
      },
    ];
    expect(filterMemoriesByEnvironment(memories, "all", trackEnvironments, "")).toHaveLength(2);
    expect(
      filterMemoriesByEnvironment(memories, LOCAL_ENVIRONMENT_ID, trackEnvironments, ""),
    ).toHaveLength(0);
    expect(
      filterMemoriesByEnvironment(memories, "env-home", trackEnvironments, "").map((m) => m.id),
    ).toEqual(["m1"]);

    const envs: EnvironmentSummary[] = [
      {
        id: LOCAL_ENVIRONMENT_ID,
        name: "Local",
        kind: "local",
        status: "local",
        capabilities: LOCAL_ENVIRONMENT_CAPABILITIES,
        trackCount: 0,
        isPrimary: false,
        error: null,
      },
      {
        id: "env-home",
        name: "Home",
        kind: "remote",
        serverUrl: "https://grace.c-137.me",
        status: "connected",
        capabilities: defaultRemoteCapabilities("env-home", "Home"),
        trackCount: 100,
        isPrimary: true,
        error: null,
      },
    ];
    expect(getFilterableEnvironments(envs).map((e) => e.id)).toEqual(["env-home"]);
    const withLocal = [{ ...envs[0]!, trackCount: 5 }, envs[1]!];
    expect(getFilterableEnvironments(withLocal).map((e) => e.id)).toEqual([
      LOCAL_ENVIRONMENT_ID,
      "env-home",
    ]);
  });

  it("omits server-only track actions when local or capabilities are disabled", () => {
    const localActions = buildTrackMenuActions({
      isFavorite: false,
      isPinned: false,
      hasAlbum: true,
      hasArtist: true,
      isLocal: true,
      canMemory: false,
    });
    expect(localActions.map((a) => a.id)).toEqual(["favorite", "album", "artist"]);
  });

  it("uses precomputed searchIndex for track and album filtering", () => {
    const searchIndex = new Map<TrackId, string>([
      ["t1" as TrackId, "zebra beta first"],
      ["t2" as TrackId, "alpha alpha first"],
      ["t3" as TrackId, "middle gamma second"],
    ]);
    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: new Set(),
        pinnedTrackIds: new Set(),
        filter: "Songs",
        sort: "Title",
        query: "beta first",
        searchIndex,
      }).map((t) => t.id),
    ).toEqual(["t1"]);

    expect(groupAlbums(tracks, "gamma", "Title", searchIndex).map((a) => a.album)).toEqual([
      "Second",
    ]);
  });

  it("caches tracksById per tracks reference and invalidates on a new array", () => {
    const first = tracksByIdFor(tracks);
    expect(tracksByIdFor(tracks)).toBe(first);
    expect(first.get("t2" as TrackId)?.title).toBe("Alpha");

    const replacement = [...tracks];
    const second = tracksByIdFor(replacement);
    expect(second).not.toBe(first);
    expect(second.get("t2" as TrackId)).toBe(tracks[1]);
  });

  it("caches album grouping per tracks reference and preserves query counts and seeds", () => {
    const albumTracks = [
      makeTrack({
        id: "a1",
        title: "Night Drive",
        artist: "Artist A",
        album: "Same Album",
        updatedAtMs: 100,
      }),
      makeTrack({
        id: "a2",
        title: "Morning Drive",
        artist: "Artist A",
        album: "Same Album",
        updatedAtMs: 300,
      }),
      makeTrack({
        id: "a3",
        title: "Other Song",
        artist: "Artist B",
        album: "Second Album",
        updatedAtMs: 200,
      }),
      makeTrack({
        id: "a4",
        title: "Lonely",
        artist: "",
        album: "",
        updatedAtMs: 400,
      }),
    ];
    const searchIndex = new Map<TrackId, string>(
      albumTracks.map((track) => [
        track.id,
        `${track.title} ${track.artist} ${track.album}`.toLowerCase(),
      ]),
    );

    const base = groupAlbums(albumTracks, "", "Title");
    expect(groupAlbums(albumTracks, "", "Title")).toBe(base);
    expect(base.map((album) => [album.album, album.trackCount])).toEqual([
      ["Same Album", 2],
      ["Second Album", 1],
      ["Singles", 1],
    ]);

    const byTitle = groupAlbums(albumTracks, "drive", "Newest", searchIndex);
    expect(byTitle.map((album) => [album.album, album.trackCount, album.seed.id])).toEqual([
      ["Same Album", 2, "a2"],
    ]);

    const byArtist = groupAlbums(albumTracks, "artist b", "Title");
    expect(byArtist.map((album) => [album.album, album.trackCount, album.seed.id])).toEqual([
      ["Second Album", 1, "a3"],
    ]);

    const defaultAlbum = groupAlbums(albumTracks, "singles", "Title", searchIndex);
    expect(defaultAlbum.map((album) => [album.album, album.artist])).toEqual([
      ["Singles", "Unknown artist"],
    ]);

    const replacement = [...albumTracks];
    expect(groupAlbums(replacement, "", "Title")).not.toBe(base);
  });

  it("collects only changed track row ids for incremental list updates", () => {
    const favoriteIds = new Set<TrackId>(["t1" as TrackId]);
    const pinnedTrackIds = new Set<TrackId>();
    const pinningTrackIds = new Set<TrackId>();
    const unavailableTrackIds = new Set<TrackId>();
    const previous = {
      activeTrackId: "t1",
      isPlaying: false,
      favoriteIds,
      pinnedTrackIds,
      pinningTrackIds,
      unavailableTrackIds,
    };
    expect(collectChangedTrackRowIds(previous, previous)).toEqual([]);

    const next = {
      activeTrackId: "t2",
      isPlaying: true,
      favoriteIds: new Set<TrackId>(["t1" as TrackId, "t3" as TrackId]),
      pinnedTrackIds: new Set<TrackId>(["t2" as TrackId]),
      pinningTrackIds,
      unavailableTrackIds,
    };
    expect(new Set(collectChangedTrackRowIds(previous, next))).toEqual(
      new Set<TrackId>(["t1" as TrackId, "t2" as TrackId, "t3" as TrackId]),
    );

    const flagsA = trackRowFlags(previous, "t1" as TrackId);
    const flagsB = trackRowFlags(previous, "t1" as TrackId);
    expect(sameTrackRowFlags(flagsA, flagsB)).toBe(true);
    const flagsC = trackRowFlags(next, "t1" as TrackId);
    expect(sameTrackRowFlags(flagsA, flagsC)).toBe(false);
  });

  it("reconciles empty, structural, and flag-only transitions exactly like a full rebuild", () => {
    const makeFlags = (overrides: Partial<TrackRowFlagInputs> = {}): TrackRowFlagInputs => ({
      activeTrackId: overrides.activeTrackId ?? null,
      isPlaying: overrides.isPlaying ?? false,
      favoriteIds: overrides.favoriteIds ?? new Set<TrackId>(),
      pinnedTrackIds: overrides.pinnedTrackIds ?? new Set<TrackId>(),
      pinningTrackIds: overrides.pinningTrackIds ?? new Set<TrackId>(),
      unavailableTrackIds: overrides.unavailableTrackIds ?? new Set<TrackId>(),
    });
    const makeMemory = (track: Track): MusicMemory => ({
      id: "mem_1" as MemoryId,
      userId: "user_1" as UserId,
      trackId: track.id,
      recognizedTitle: track.title,
      recognizedArtist: track.artist,
      heardAtMs: 1_000,
      source: "playback",
    });
    const makeSuggestedCard = (track: Track, subtitle = "Suggested"): LibrarySuggestedCard => ({
      title: "Suggested for now",
      subtitle,
      first: track,
      second: track,
    });
    interface StructuralState {
      readonly tracks: ReadonlyArray<Track>;
      readonly filter: LibraryListTypes["top"]["filter"];
      readonly suggestedCard: LibrarySuggestedCard | null;
      readonly memory: MusicMemory | null;
      readonly bottomSpacerHeight: number;
      readonly themeKey: string;
    }
    const makeStructural = (
      overrides: Partial<StructuralState> & Pick<StructuralState, "tracks" | "filter">,
    ): StructuralState => ({
      tracks: overrides.tracks,
      filter: overrides.filter,
      suggestedCard: overrides.suggestedCard ?? null,
      memory: overrides.memory ?? null,
      bottomSpacerHeight: overrides.bottomSpacerHeight ?? 20,
      themeKey: overrides.themeKey ?? "theme",
    });
    const buildRows = (
      structural: StructuralState,
      rowFlags: TrackRowFlagInputs,
    ): ReadonlyArray<ListItem<LibraryListTypes>> => {
      const rows: Array<ListItem<LibraryListTypes>> = [
        {
          key: `top:${structural.filter}`,
          type: "top",
          data: { filter: structural.filter },
        },
      ];
      if (structural.memory !== null) {
        const linkedTrack =
          structural.tracks.find((track) => track.id === structural.memory?.trackId) ?? null;
        const isActive = linkedTrack !== null && linkedTrack.id === rowFlags.activeTrackId;
        rows.push({
          key: `mem:${structural.memory.id}`,
          type: "memory",
          data: {
            memory: structural.memory,
            linkedTrack,
            isActive,
            isPlaying: isActive && rowFlags.isPlaying,
            isFavorite: linkedTrack !== null && rowFlags.favoriteIds.has(linkedTrack.id),
            themeKey: structural.themeKey,
          },
        });
      }
      if (structural.suggestedCard !== null) {
        rows.push({
          key: "suggestions:1",
          type: "suggestions",
          data: {
            title: structural.suggestedCard.title,
            subtitle: structural.suggestedCard.subtitle,
            first: structural.suggestedCard.first,
            second: structural.suggestedCard.second,
            themeKey: structural.themeKey,
          },
        });
      }
      for (let index = 0; index < structural.tracks.length; index += 1) {
        const track = structural.tracks[index]!;
        rows.push({
          key: `trk:${track.id}`,
          type: "track",
          data: {
            track,
            index,
            ...trackRowFlags(rowFlags, track.id),
            themeKey: structural.themeKey,
          },
        });
      }
      rows.push({
        key: "bottom-spacer",
        type: "spacer",
        data: { height: structural.bottomSpacerHeight },
      });
      return rows;
    };

    const t1 = makeTrack({ id: "t1", title: "Alpha" });
    const t2 = makeTrack({ id: "t2", title: "Beta" });
    const t3 = makeTrack({ id: "t3", title: "Gamma" });
    const initialStructural = makeStructural({ tracks: [t1, t2, t3], filter: "Songs" });
    const initialFlags = makeFlags({
      activeTrackId: "t1",
      favoriteIds: new Set<TrackId>(["t1" as TrackId]),
    });
    const initialItems = buildRows(initialStructural, initialFlags);
    let state: LibraryListRowState = createLibraryListRowState({
      baseItems: initialItems,
      flags: initialFlags,
      suggestedCard: initialStructural.suggestedCard,
      bottomSpacerHeight: initialStructural.bottomSpacerHeight,
      themeKey: initialStructural.themeKey,
    });
    let structural = initialStructural;
    let baseItems = initialItems;

    const apply = (
      nextStructural: StructuralState,
      nextFlags: TrackRowFlagInputs,
      expectedKind: "replace" | "incremental",
      options: { readonly rebuildBase?: boolean } = {},
    ) => {
      const rebuildBase = options.rebuildBase ?? true;
      if (nextStructural !== structural && rebuildBase) {
        baseItems = buildRows(nextStructural, nextFlags);
      }
      structural = nextStructural;
      const previousRows = [...state.rowsIndex.rows];
      const operation = reconcileLibraryListRows(state, {
        baseItems,
        flags: nextFlags,
        suggestedCard: nextStructural.suggestedCard,
        bottomSpacerHeight: nextStructural.bottomSpacerHeight,
        themeKey: nextStructural.themeKey,
      });
      state = operation.state;
      expect(operation.kind).toBe(expectedKind);
      const expectedRows = buildRows(nextStructural, nextFlags);
      if (operation.kind === "replace") {
        expect(operation.items).toEqual(expectedRows);
      } else {
        expect(previousRows).toHaveLength(expectedRows.length);
        const updatedIndices = operation.updates.map((update) => update.index);
        expect(new Set(updatedIndices).size).toBe(updatedIndices.length);
        for (const update of operation.updates) {
          expect(update.item).toEqual(expectedRows[update.index]);
          expect(JSON.stringify(update.item)).not.toBe(JSON.stringify(previousRows[update.index]));
        }
      }
      expect(operation.state.rowsIndex.rows).toEqual(expectedRows);
    };

    // empty -> non-empty -> empty
    const emptyStructural = makeStructural({ tracks: [], filter: "Songs" });
    const emptyFlags = makeFlags();
    const emptyItems = buildRows(emptyStructural, emptyFlags);
    state = createLibraryListRowState({
      baseItems: emptyItems,
      flags: emptyFlags,
      suggestedCard: null,
      bottomSpacerHeight: 20,
      themeKey: "theme",
    });
    structural = emptyStructural;
    baseItems = emptyItems;
    apply(emptyStructural, makeFlags({ activeTrackId: "t1" }), "incremental");
    const populatedStructural = makeStructural({ tracks: [t1, t2], filter: "Songs" });
    apply(populatedStructural, makeFlags({ activeTrackId: "t1" }), "replace");
    apply(populatedStructural, makeFlags({ activeTrackId: "t2", isPlaying: true }), "incremental");
    apply(
      makeStructural({ tracks: [], filter: "Songs" }),
      makeFlags({ activeTrackId: "t2" }),
      "replace",
    );

    // Reset to the populated fixture for the remaining sequences.
    structural = initialStructural;
    baseItems = initialItems;
    state = createLibraryListRowState({
      baseItems: initialItems,
      flags: initialFlags,
      suggestedCard: initialStructural.suggestedCard,
      bottomSpacerHeight: initialStructural.bottomSpacerHeight,
      themeKey: initialStructural.themeKey,
    });

    // filter change simultaneously with favorite toggle
    const favoritesStructural = makeStructural({ tracks: [t1], filter: "Favorites" });
    apply(
      favoritesStructural,
      makeFlags({
        activeTrackId: "t1",
        favoriteIds: new Set<TrackId>(["t1" as TrackId, "t2" as TrackId]),
      }),
      "replace",
    );

    // rapid play/pause + track deletion + reorder
    const songsStructural = makeStructural({ tracks: [t1, t2, t3], filter: "Songs" });
    apply(songsStructural, initialFlags, "replace");
    apply(songsStructural, makeFlags({ activeTrackId: "t2", isPlaying: true }), "incremental");
    apply(songsStructural, makeFlags({ activeTrackId: "t2", isPlaying: false }), "incremental");
    apply(songsStructural, makeFlags({ activeTrackId: "t2", isPlaying: true }), "incremental");
    const deletedStructural = makeStructural({ tracks: [t1, t3], filter: "Songs" });
    apply(deletedStructural, makeFlags({ activeTrackId: "t3", isPlaying: true }), "replace");
    const reorderedStructural = makeStructural({ tracks: [t3, t1], filter: "Songs" });
    apply(reorderedStructural, makeFlags({ activeTrackId: "t3", isPlaying: true }), "replace");
    apply(reorderedStructural, makeFlags({ activeTrackId: "t3", isPlaying: false }), "incremental");
    apply(reorderedStructural, makeFlags({ activeTrackId: "t1", isPlaying: true }), "incremental");

    // pinned / pinning / unavailable / favorite / active / suggestion / spacer transitions
    const richStructural = makeStructural({
      tracks: [t1, t2],
      filter: "Songs",
      memory: makeMemory(t1),
      suggestedCard: makeSuggestedCard(t2),
      bottomSpacerHeight: 24,
    });
    const richBaseFlags = makeFlags();
    const richBaseItems = buildRows(richStructural, richBaseFlags);
    structural = richStructural;
    baseItems = richBaseItems;
    state = createLibraryListRowState({
      baseItems: richBaseItems,
      flags: richBaseFlags,
      suggestedCard: richStructural.suggestedCard,
      bottomSpacerHeight: richStructural.bottomSpacerHeight,
      themeKey: richStructural.themeKey,
    });
    apply(
      richStructural,
      makeFlags({ pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]) }),
      "incremental",
    );
    apply(
      richStructural,
      makeFlags({
        pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]),
        pinningTrackIds: new Set<TrackId>(["t2" as TrackId]),
      }),
      "incremental",
    );
    apply(
      richStructural,
      makeFlags({
        pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]),
        pinningTrackIds: new Set<TrackId>(["t2" as TrackId]),
        unavailableTrackIds: new Set<TrackId>(["t1" as TrackId]),
      }),
      "incremental",
    );
    apply(
      richStructural,
      makeFlags({
        activeTrackId: "t1",
        isPlaying: true,
        pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]),
        pinningTrackIds: new Set<TrackId>(["t2" as TrackId]),
        unavailableTrackIds: new Set<TrackId>(["t1" as TrackId]),
        favoriteIds: new Set<TrackId>(["t1" as TrackId]),
      }),
      "incremental",
    );
    const updatedSuggestion = makeStructural({
      tracks: [t1, t2],
      filter: "Songs",
      memory: makeMemory(t1),
      suggestedCard: makeSuggestedCard(t2, "Updated"),
      bottomSpacerHeight: 32,
    });
    apply(
      updatedSuggestion,
      makeFlags({
        activeTrackId: "t1",
        isPlaying: true,
        pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]),
        pinningTrackIds: new Set<TrackId>(["t2" as TrackId]),
        unavailableTrackIds: new Set<TrackId>(["t1" as TrackId]),
        favoriteIds: new Set<TrackId>(["t1" as TrackId]),
      }),
      "incremental",
      { rebuildBase: false },
    );
  });

  it("createMemoryTrackResolver reuses tracksByIdFor and lazily builds signature index", () => {
    let titleReads = 0;
    const trackWithReadCounter = (id: string, title: string, artist: string): Track => ({
      ...makeTrack({ id, artist }),
      get title() {
        titleReads += 1;
        return title;
      },
    });
    const t1 = trackWithReadCounter("t1", "Café Résumé", "Érid");
    const t2 = trackWithReadCounter("t2", "Same Title", "Same Artist");
    const t3 = trackWithReadCounter("t3", "Same Title", "Same Artist");
    const library = [t1, t2, t3];

    const mem = (
      overrides: Omit<Partial<MusicMemory>, "id"> & { readonly id: string },
    ): MusicMemory => ({
      userId: "u1" as UserId,
      recognizedTitle: "Unknown",
      recognizedArtist: "Nobody",
      heardAtMs: 1_000,
      source: "listen",
      ...overrides,
      id: overrides.id as MemoryId,
    });

    // All resolved by trackId: never touches title/artist getters to build signature map.
    const directResolver = createMemoryTrackResolver(library);
    expect(directResolver(mem({ id: "m1", trackId: "t1" as TrackId }))).toBe(t1);
    expect(directResolver(mem({ id: "m2", trackId: "t3" as TrackId }))).toBe(t3);
    expect(titleReads).toBe(0);

    // Fallback by folded signature builds index once and preserves first-wins semantics.
    const fallbackResolver = createMemoryTrackResolver(library);
    expect(
      fallbackResolver(
        mem({
          id: "m3",
          recognizedTitle: "cafe resume",
          recognizedArtist: "erid",
        }),
      ),
    ).toBe(t1);
    expect(titleReads).toBe(3);
    expect(
      fallbackResolver(
        mem({
          id: "m4",
          trackId: "missing" as TrackId,
          recognizedTitle: "same title",
          recognizedArtist: "same artist",
        }),
      ),
    ).toBe(t2);
    // Index is reused, not rebuilt.
    expect(titleReads).toBe(3);
    expect(
      fallbackResolver(
        mem({
          id: "m5",
          recognizedTitle: "No Match",
          recognizedArtist: "No Match",
        }),
      ),
    ).toBeNull();
    expect(titleReads).toBe(3);

    // Mixed: direct hits plus fallback reuse the WeakMap-cached signature index.
    const mixedResolver = createMemoryTrackResolver(library);
    expect(mixedResolver(mem({ id: "m6", trackId: "t2" as TrackId }))).toBe(t2);
    expect(titleReads).toBe(3);
    expect(
      mixedResolver(
        mem({
          id: "m7",
          recognizedTitle: "Café Résumé",
          recognizedArtist: "Érid",
        }),
      ),
    ).toBe(t1);
    expect(titleReads).toBe(3);

    // Replacement catalog array reference builds a fresh signature index.
    const replacementLibrary = [t3, t2, t1];
    const replacementResolver = createMemoryTrackResolver(replacementLibrary);
    expect(
      replacementResolver(
        mem({
          id: "m8",
          recognizedTitle: "same title",
          recognizedArtist: "same artist",
        }),
      ),
    ).toBe(t3);
    expect(titleReads).toBe(6);

    // Confirm tracksByIdFor cache is populated and reused for the same array reference.
    const cachedMap = tracksByIdFor(library);
    expect(tracksByIdFor(library)).toBe(cachedMap);
    expect(cachedMap.get("t1" as TrackId)).toBe(t1);
  });

  it("reuses groupAlbums WeakMap cache when env-filtered tracks keep reference across query and sort changes", () => {
    let albumReads = 0;
    const makeCounted = (id: string, title: string, artist: string, album: string): Track => {
      const base = makeTrack({ id, title, artist, album });
      Object.defineProperty(base, "album", {
        enumerable: true,
        configurable: true,
        get() {
          albumReads += 1;
          return album;
        },
      });
      return base;
    };
    const t1 = makeCounted("t1", "Alpha", "Artist A", "Album One");
    const t2 = makeCounted("t2", "Beta", "Artist B", "Album Two");
    const t3 = makeCounted("t3", "Gamma", "Artist C", "Album Three");
    const catalog = [t1, t2, t3];
    const trackEnvironments = new Map<TrackId, string>([
      [t1.id, "env-a"],
      [t2.id, "env-a"],
      [t3.id, "env-b"],
    ]);

    const stableEnvTracks = filterTracksByEnvironment(catalog, trackEnvironments, "env-a");
    expect(groupAlbums(stableEnvTracks, "", "Title").map((a) => a.album)).toEqual([
      "Album One",
      "Album Two",
    ]);
    const readsAfterBuild = albumReads;
    expect(readsAfterBuild).toBeGreaterThan(0);

    expect(groupAlbums(stableEnvTracks, "beta", "Artist").map((a) => a.album)).toEqual([
      "Album Two",
    ]);
    expect(groupAlbums(stableEnvTracks, "alpha", "Newest").map((a) => a.album)).toEqual([
      "Album One",
    ]);
    expect(albumReads).toBe(readsAfterBuild);
  });

  it("narrows detail and search selectors to rendered fields only", () => {
    const shallowEqual = <T extends object>(a: T, b: T): boolean => {
      const keys = Object.keys(a) as Array<keyof T>;
      if (keys.length !== Object.keys(b).length) return false;
      return keys.every((key) => Object.is(a[key], b[key]));
    };
    const trackA = makeTrack({ id: "t1", title: "One" });
    const trackB = makeTrack({ id: "t2", title: "Two" });
    const baseTracks = [trackA, trackB];
    const recentTrackIds: ReadonlyArray<TrackId> = ["t1" as TrackId];
    const searchIndex: ReadonlyMap<TrackId, string> = new Map();
    const favoriteIds = new Set<TrackId>(["t1" as TrackId]);
    const pinnedTrackIds = new Set<TrackId>();
    const pinningTrackIds = new Set<TrackId>();
    const unavailableTrackIds = new Set<TrackId>();
    const environments: GraceClientSnapshot["environments"] = [];
    const onDemandResults: GraceClientSnapshot["onDemandResults"] = [];

    const makeSnap = (overrides: Partial<GraceClientSnapshot> = {}): GraceClientSnapshot =>
      ({
        tracks: baseTracks,
        recentTrackIds,
        searchIndex,
        favoriteIds,
        pinnedTrackIds,
        pinningTrackIds,
        unavailableTrackIds,
        environments,
        currentTrack: trackA,
        audio: { isPlaying: false } as GraceClientSnapshot["audio"],
        effectiveCapabilities: defaultRemoteCapabilities("env-home", "Home").features,
        onDemandQuery: "",
        onDemandSearching: false,
        onDemandResults,
        telemetryRevision: 1,
        syncStatus: "idle",
        connected: true,
        localTrackCount: 0,
        memories: [],
        ...overrides,
      }) as GraceClientSnapshot;

    const base = makeSnap();
    const unrelated = makeSnap({
      telemetryRevision: 99,
      syncStatus: "syncing",
      connected: false,
      localTrackCount: 12,
      memories: [
        {
          id: "m1" as MemoryId,
          userId: "u1" as UserId,
          recognizedTitle: "Other",
          recognizedArtist: "Artist",
          heardAtMs: 1_000,
          source: "playback",
        },
      ],
      currentTrack: makeTrack({ id: "t1", title: "One (refreshed object)" }),
      audio: { isPlaying: false, positionMs: 42_000 } as GraceClientSnapshot["audio"],
      effectiveCapabilities: defaultRemoteCapabilities("env-home", "Home").features,
      onDemandQuery: "changed",
      onDemandSearching: true,
      onDemandResults: [],
    });

    const detailBase = selectDetailTrackState(base);
    expect(shallowEqual(detailBase, selectDetailTrackState(unrelated))).toBe(true);
    expect(
      shallowEqual(detailBase, selectDetailTrackState(makeSnap({ currentTrack: trackB }))),
    ).toBe(false);
    expect(
      shallowEqual(
        detailBase,
        selectDetailTrackState(
          makeSnap({ audio: { isPlaying: true } as GraceClientSnapshot["audio"] }),
        ),
      ),
    ).toBe(false);
    expect(
      shallowEqual(
        detailBase,
        selectDetailTrackState(makeSnap({ favoriteIds: new Set<TrackId>() })),
      ),
    ).toBe(false);
    expect(
      shallowEqual(
        detailBase,
        selectDetailTrackState(makeSnap({ pinnedTrackIds: new Set<TrackId>(["t1" as TrackId]) })),
      ),
    ).toBe(false);
    expect(
      shallowEqual(
        detailBase,
        selectDetailTrackState(makeSnap({ pinningTrackIds: new Set<TrackId>(["t1" as TrackId]) })),
      ),
    ).toBe(false);
    expect(
      shallowEqual(
        detailBase,
        selectDetailTrackState(
          makeSnap({ unavailableTrackIds: new Set<TrackId>(["t1" as TrackId]) }),
        ),
      ),
    ).toBe(false);
    expect(shallowEqual(detailBase, selectDetailTrackState(makeSnap({ tracks: [trackA] })))).toBe(
      false,
    );

    const searchBase = selectSearchScreenState(base);
    const searchUnrelated = makeSnap({
      telemetryRevision: 99,
      syncStatus: "syncing",
      connected: false,
      localTrackCount: 12,
      memories: [],
      currentTrack: makeTrack({ id: "t1", title: "One (refreshed object)" }),
      audio: { isPlaying: false, positionMs: 42_000 } as GraceClientSnapshot["audio"],
      effectiveCapabilities: defaultRemoteCapabilities("env-home", "Home").features,
    });
    expect(shallowEqual(searchBase, selectSearchScreenState(searchUnrelated))).toBe(true);
    expect(
      shallowEqual(
        searchBase,
        selectSearchScreenState(
          makeSnap({
            environments: [
              {
                id: "env-home" as GraceClientSnapshot["environments"][number]["id"],
                name: "Home",
                kind: "remote",
                status: "offline",
                capabilities: defaultRemoteCapabilities("env-home", "Home"),
                trackCount: 2,
                isPrimary: true,
                error: null,
              },
            ],
          }),
        ),
      ),
    ).toBe(true);
    expect(
      shallowEqual(
        searchBase,
        selectSearchScreenState(makeSnap({ recentTrackIds: ["t2" as TrackId] })),
      ),
    ).toBe(false);
    expect(
      shallowEqual(searchBase, selectSearchScreenState(makeSnap({ onDemandQuery: "bjork" }))),
    ).toBe(false);
    expect(
      shallowEqual(searchBase, selectSearchScreenState(makeSnap({ onDemandSearching: true }))),
    ).toBe(false);
    expect(
      shallowEqual(searchBase, selectSearchScreenState(makeSnap({ onDemandResults: [] }))),
    ).toBe(false);
    expect(
      shallowEqual(
        searchBase,
        selectSearchScreenState(
          makeSnap({
            effectiveCapabilities: {
              ...defaultRemoteCapabilities("env-home", "Home").features,
              acquisition: false,
            },
          }),
        ),
      ),
    ).toBe(false);

    // Favorites, pins, play state, and active-track switches are row-local; they must not
    // invalidate the screen selector.
    const flagSnapshots = [
      makeSnap({ favoriteIds: new Set<TrackId>(["t2" as TrackId]) }),
      makeSnap({ pinnedTrackIds: new Set<TrackId>(["t2" as TrackId]) }),
      makeSnap({ pinningTrackIds: new Set<TrackId>(["t2" as TrackId]) }),
      makeSnap({ unavailableTrackIds: new Set<TrackId>(["t2" as TrackId]) }),
      makeSnap({ audio: { isPlaying: true } as GraceClientSnapshot["audio"] }),
      makeSnap({ currentTrack: trackB }),
    ];
    for (const snapshot of flagSnapshots) {
      expect(shallowEqual(searchBase, selectSearchScreenState(snapshot))).toBe(true);
    }
    expect(
      shallowEqual(searchBase, selectSearchScreenState(makeSnap({ currentTrack: null }))),
    ).toBe(false);

    // Per-row selectors update immediately when favorite, pin, play, or active state changes.
    const t1Flags = selectTrackRowFlags("t1" as TrackId);
    const t2Flags = selectTrackRowFlags("t2" as TrackId);
    const baseT1 = t1Flags(base);
    const baseT2 = t2Flags(base);
    expect(baseT1).toMatchObject({
      isActive: true,
      isPlaying: false,
      isFavorite: true,
      isPinned: false,
    });
    expect(baseT2).toMatchObject({ isActive: false, isPlaying: false, isFavorite: false });

    const otherFavorite = makeSnap({
      favoriteIds: new Set<TrackId>(["t1" as TrackId, "t2" as TrackId]),
    });
    expect(sameTrackRowFlags(baseT1, t1Flags(otherFavorite))).toBe(true);
    expect(sameTrackRowFlags(baseT2, t2Flags(otherFavorite))).toBe(false);
    expect(t2Flags(otherFavorite)).toMatchObject({ isFavorite: true, isPinned: false });

    const playing = makeSnap({
      audio: { isPlaying: true } as GraceClientSnapshot["audio"],
    });
    expect(sameTrackRowFlags(baseT1, t1Flags(playing))).toBe(false);
    expect(t1Flags(playing)).toMatchObject({ isActive: true, isPlaying: true });
    expect(sameTrackRowFlags(baseT2, t2Flags(playing))).toBe(true);

    const pinned = makeSnap({ pinnedTrackIds: new Set<TrackId>(["t2" as TrackId]) });
    expect(sameTrackRowFlags(baseT2, t2Flags(pinned))).toBe(false);
    expect(t2Flags(pinned)).toMatchObject({ isFavorite: false, isPinned: true });

    const pinning = makeSnap({ pinningTrackIds: new Set<TrackId>(["t2" as TrackId]) });
    expect(t2Flags(pinning)).toMatchObject({ isPinning: true });

    const unavailable = makeSnap({ unavailableTrackIds: new Set<TrackId>(["t2" as TrackId]) });
    expect(t2Flags(unavailable)).toMatchObject({ isUnavailable: true });

    const activeT2 = makeSnap({ currentTrack: trackB });
    expect(t1Flags(activeT2)).toMatchObject({ isActive: false, isPlaying: false });
    expect(t2Flags(activeT2)).toMatchObject({ isActive: true, isPlaying: false });
  });

  it("builds search rows without per-row flags and updates rows on query changes", () => {
    const t1 = makeTrack({ id: "t1", title: "Alpha", artist: "Artist A", album: "Album One" });
    const t2 = makeTrack({ id: "t2", title: "Beta", artist: "Artist B", album: "Album Two" });
    const album: AlbumSummary = {
      key: "album-one",
      album: "Album One",
      artist: "Artist A",
      trackCount: 1,
      seed: t1,
    };
    const recent = buildSearchListItems({
      trimmed: "",
      matchingTracks: [t1, t2],
      matchingAlbums: [],
      canAcquisition: false,
      onDemandQuery: "",
      onDemandSearching: false,
      onDemandResults: [],
      bottomSpacerHeight: 20,
    });
    expect(recent.map((item) => item.key)).toEqual(["hdr-recent", "rec:t1", "rec:t2", "spacer"]);
    for (const item of recent) {
      if (item.type !== "track") continue;
      expect(Object.keys(item.data).sort()).toEqual(["index", "track"]);
      expect("isActive" in item.data).toBe(false);
      expect("isPlaying" in item.data).toBe(false);
      expect("isFavorite" in item.data).toBe(false);
      expect("isPinned" in item.data).toBe(false);
      expect("isPinning" in item.data).toBe(false);
      expect("isUnavailable" in item.data).toBe(false);
    }

    const query = buildSearchListItems({
      trimmed: "beta",
      matchingTracks: [t2],
      matchingAlbums: [album],
      canAcquisition: true,
      onDemandQuery: "beta",
      onDemandSearching: false,
      onDemandResults: [
        {
          id: "od1",
          title: "Beta Live",
          artist: "Artist B",
          album: "Live",
          durationMs: 123_000,
        },
      ],
      bottomSpacerHeight: 48,
    });
    expect(query.map((item) => item.key)).toEqual([
      "hdr-albums",
      "albums-strip:beta",
      "hdr-library",
      "lib:t2",
      "hdr-ondemand",
      "od:od1",
      "spacer",
    ]);
    const libraryTrack = query.find((item) => item.key === "lib:t2");
    expect(libraryTrack?.type).toBe("track");
    if (libraryTrack?.type === "track") {
      expect(Object.keys(libraryTrack.data).sort()).toEqual(["index", "track"]);
      expect(libraryTrack.data.track).toBe(t2);
    }
  });

  it("dedupes search tracks and builds empty result rows", () => {
    const t1 = makeTrack({ id: "t1", title: "Alpha" });
    const t2 = makeTrack({ id: "t2", title: "Beta" });
    const duplicateT1 = makeTrack({ id: "t1", title: "Alpha (duplicate)" });
    const input = {
      trimmed: "a",
      matchingTracks: [t1, duplicateT1, t2],
      matchingAlbums: [],
      canAcquisition: false,
      onDemandQuery: "",
      onDemandSearching: false,
      onDemandResults: [],
      bottomSpacerHeight: 20,
    } as const;
    expect(dedupeTracksById([t1, duplicateT1, t2])).toEqual([t1, t2]);
    const unique = [t1, t2];
    expect(dedupeTracksById(unique)).toBe(unique);
    const deduped = dedupeTracksById(input.matchingTracks);
    expect(deduped).toEqual([t1, t2]);
    const rows = buildSearchListItems({ ...input, matchingTracks: deduped });
    expect(rows.map((item) => item.key)).toEqual(["hdr-library", "lib:t1", "lib:t2", "spacer"]);
    expect(
      buildSearchListItems({ ...input, matchingTracks: [t1, duplicateT1, t2] }).map(
        (item) => item.key,
      ),
    ).toEqual(["hdr-library", "lib:t1", "lib:t2", "spacer"]);
    const t2Row = rows.find((item) => item.key === "lib:t2");
    expect(t2Row?.type).toBe("track");
    if (t2Row?.type === "track") expect(t2Row.data.index).toBe(1);

    expect(
      buildSearchListItems({ ...input, trimmed: "", matchingTracks: [] }).map((item) => item.key),
    ).toEqual(["hdr-recent", "empty-recent", "spacer"]);
    expect(buildSearchListItems({ ...input, matchingTracks: [] }).map((item) => item.key)).toEqual([
      "hdr-library",
      "empty-library",
      "spacer",
    ]);
    expect(
      buildSearchListItems({
        ...input,
        trimmed: "ab",
        matchingTracks: [],
        canAcquisition: true,
        onDemandQuery: "ab",
      }).map((item) => item.key),
    ).toEqual(["hdr-library", "empty-library", "hdr-ondemand", "empty-ondemand", "spacer"]);
  });

  it("resolves latest track and action index after reorder, refresh, or removal", () => {
    const t1 = makeTrack({ id: "t1", title: "Alpha" });
    const t2 = makeTrack({ id: "t2", title: "Beta" });
    const refreshedT2 = makeTrack({ id: "t2", title: "Beta (refreshed)" });
    const reordered = [t2, t1];
    expect(findSearchTrackActionIndex(reordered, t1, 0)).toBe(1);
    expect(findSearchTrackActionIndex(reordered, t2, 0)).toBe(0);
    expect(findSearchTrackActionIndex([refreshedT2, t1], t2, 0)).toBe(0);
    expect(findSearchTrackActionIndex([t1], t2, 5)).toBe(-1);

    const libraryById = new Map<TrackId, Track>([
      [t1.id, t1],
      [t2.id, refreshedT2],
    ]);
    expect(resolveLatestSearchTrack([t2], libraryById, t2)).toBe(refreshedT2);
    expect(resolveLatestSearchTrack([], new Map(), t1)).toBe(t1);
    const lyricOnly = makeTrack({ id: "lyric1", title: "Lyric" });
    expect(resolveLatestSearchTrack([lyricOnly], null, lyricOnly)).toBe(lyricOnly);
  });

  it("matches reference search across randomized catalogs, queries, and index mutations", () => {
    let seed = 0x51ea5eed;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const alphabet = [
      "a",
      "b",
      "c",
      "d",
      "e",
      "g",
      "h",
      "i",
      "m",
      "n",
      "r",
      "t",
      " ",
      "\t",
      "\n",
      "é",
      "\u0301",
      "Đ",
      "Ł",
      "ß",
      "İ",
      "東",
      "'",
      "’",
      "“",
      "-",
      ".",
      ",",
      "_",
      ":",
      "1",
      "9",
      "😀",
    ];
    const randomText = (maxLength: number) => {
      const length = Math.floor(random() * (maxLength + 1));
      let text = "";
      for (let i = 0; i < length; i += 1) {
        text += alphabet[Math.floor(random() * alphabet.length)]!;
      }
      return text;
    };
    const makeRandomTrack = (id: string): Track =>
      makeTrack({
        id,
        title: randomText(14),
        artist: randomText(10),
        album: randomText(12),
        updatedAtMs: Math.floor(random() * 5000),
      });
    let catalog: ReadonlyArray<Track> = Array.from({ length: 36 }, (_, index) =>
      makeRandomTrack(`r${index}`),
    );
    const buildIndex = (tracks: ReadonlyArray<Track>) => {
      const index = new Map<TrackId, string>();
      for (let i = 0; i < tracks.length; i += 1) {
        const track = tracks[i]!;
        if (i % 9 === 0) continue;
        if (i % 13 === 0) {
          index.set(track.id, "");
          continue;
        }
        index.set(track.id, foldSearchText(`${track.title} ${track.artist} ${track.album}`));
      }
      return index;
    };
    let searchIndex = buildIndex(catalog);
    const favoriteIds = new Set<string>(["r1", "r4", "r7", "r20"]);
    const pinnedTrackIds = new Set<string>(["r2", "r5", "r9"]);
    const queries = [
      "",
      "   ",
      "\t\n",
      "a",
      "A",
      "ab",
      "a b",
      "a  b",
      "a\tb",
      "a\n\nb",
      "é",
      "é\u0301",
      "Đ",
      "Ł",
      "ß",
      "İstanbul",
      "東",
      "😀",
      "é 東",
      "Don’t café",
      "don't",
      "--",
      "a a a a",
      "aa bb",
      "zzz",
      "missing query",
      "a".repeat(40),
      "a".repeat(120),
      "東京 café",
      ...Array.from({ length: 32 }, () => randomText(12)),
    ];
    const collator = new Intl.Collator(undefined, { sensitivity: "variant" });
    const referenceSearch = (
      tracks: ReadonlyArray<Track>,
      index: ReadonlyMap<TrackId, string>,
      query: string,
      filter: LibraryFilter,
      sort: LibrarySort,
      alreadySortedByTitle: boolean,
    ) => {
      const q = foldSearchText(query);
      const needsFilter = filter === "Favorites" || filter === "Offline" || q.length > 0;
      const filtered = needsFilter
        ? tracks.filter((track) => {
            if (filter === "Favorites" && !favoriteIds.has(track.id)) return false;
            if (filter === "Offline" && !pinnedTrackIds.has(track.id)) return false;
            if (!q) return true;
            const indexed = index.get(track.id);
            if (indexed !== undefined) return indexed.includes(q);
            return (
              foldSearchText(track.title).includes(q) ||
              foldSearchText(track.artist).includes(q) ||
              foldSearchText(track.album).includes(q)
            );
          })
        : tracks;
      if (sort === "Title" && alreadySortedByTitle && filter !== "Favorites") return filtered;
      const favoriteOrder =
        filter === "Favorites"
          ? new Map([...favoriteIds].map((id, position) => [id, position]))
          : undefined;
      const copy = [...filtered];
      copy.sort((a, b) => {
        if (sort === "Title") return collator.compare(a.title, b.title);
        if (sort === "Artist") {
          const byArtist = collator.compare(a.artist, b.artist);
          return byArtist !== 0 ? byArtist : collator.compare(a.title, b.title);
        }
        if (favoriteOrder) {
          const orderA = favoriteOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER;
          const orderB = favoriteOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER;
          if (orderA !== orderB) return sort === "Oldest" ? orderB - orderA : orderA - orderB;
        }
        if (sort === "Oldest") return a.updatedAtMs - b.updatedAtMs;
        return b.updatedAtMs - a.updatedAtMs;
      });
      return copy;
    };
    const assertParity = () => {
      const cases: ReadonlyArray<readonly [LibraryFilter, LibrarySort, boolean]> = [
        ["Songs", "Title", true],
        ["Songs", "Newest", false],
        ["Favorites", "Newest", false],
        ["Offline", "Title", true],
      ];
      for (const [filter, sort, alreadySortedByTitle] of cases) {
        for (const query of queries) {
          const actual = filterAndSortTracks({
            tracks: catalog,
            favoriteIds,
            pinnedTrackIds,
            filter,
            sort,
            query,
            searchIndex,
            alreadySortedByTitle,
          });
          const expected = referenceSearch(
            catalog,
            searchIndex,
            query,
            filter,
            sort,
            alreadySortedByTitle,
          );
          expect(actual.map((track) => track.id)).toEqual(expected.map((track) => track.id));
        }
      }
    };

    assertParity();
    searchIndex.set("r1" as TrackId, foldSearchText("cafe 東 night"));
    assertParity();
    searchIndex.set("r1" as TrackId, foldSearchText("zzz no match"));
    assertParity();
    const swappedValue = searchIndex.get("r2" as TrackId);
    searchIndex.delete("r2" as TrackId);
    searchIndex.set("r0" as TrackId, swappedValue ?? "");
    assertParity();

    catalog = catalog.map((track, index) =>
      index % 4 === 0
        ? makeTrack({
            id: track.id,
            title: `${track.title} night`,
            artist: track.artist,
            album: track.album,
            updatedAtMs: track.updatedAtMs,
          })
        : track,
    );
    searchIndex = buildIndex(catalog);
    assertParity();

    const mutableIndex = new Map(searchIndex);
    mutableIndex.set("r1" as TrackId, foldSearchText("cafe 東"));
    catalog = [...catalog];
    searchIndex = mutableIndex;
    assertParity();

    searchIndex.set("r1" as TrackId, foldSearchText("café 東京"));
    assertParity();

    catalog = [
      ...catalog,
      makeTrack({ id: "r36", title: "Night Dream", artist: "Artist 1999", album: "Late" }),
    ];
    searchIndex = buildIndex(catalog);
    assertParity();

    catalog = catalog.slice(0, 20);
    searchIndex = buildIndex(catalog);
    assertParity();
  });

  it("invalidates mobile fallback search entries when track fields mutate in place", () => {
    const track = makeTrack({
      id: "f1",
      title: "Old Thing",
      artist: "Artist",
      album: "Album",
    });
    const tracks = [track];
    const missingIndex = new Map<TrackId, string>();
    const query = (value: string) =>
      filterAndSortTracks({
        tracks,
        favoriteIds: new Set(),
        pinnedTrackIds: new Set(),
        filter: "Songs",
        sort: "Title",
        query: value,
        searchIndex: missingIndex,
      }).map((row) => row.id);
    expect(query("new thing")).toEqual([]);
    (track as unknown as { title: string }).title = "New Thing";
    expect(query("new thing")).toEqual(["f1"]);
    expect(query("old thing")).toEqual([]);

    const emptyEntry = new Map<TrackId, string>([["f1" as TrackId, ""]]);
    const withEmpty = (value: string) =>
      filterAndSortTracks({
        tracks,
        favoriteIds: new Set(),
        pinnedTrackIds: new Set(),
        filter: "Songs",
        sort: "Title",
        query: value,
        searchIndex: emptyEntry,
      }).map((row) => row.id);
    expect(withEmpty("new thing")).toEqual([]);
  });

  it("invalidates cached album grouping when searchIndex mutates in place", () => {
    const albumTracks = [
      makeTrack({
        id: "g1",
        title: "Alpha",
        artist: "Artist A",
        album: "Same Album",
        updatedAtMs: 100,
      }),
      makeTrack({
        id: "g2",
        title: "Beta",
        artist: "Artist A",
        album: "Same Album",
        updatedAtMs: 300,
      }),
      makeTrack({
        id: "g3",
        title: "Gamma",
        artist: "Artist B",
        album: "Other Album",
        updatedAtMs: 200,
      }),
      makeTrack({
        id: "g4",
        title: "Lonely",
        artist: "",
        album: "",
        updatedAtMs: 400,
      }),
    ];
    const searchIndex = new Map<TrackId, string>([
      ["g1" as TrackId, foldSearchText("alpha artist a same album")],
      ["g2" as TrackId, foldSearchText("beta artist a same album")],
      ["g3" as TrackId, foldSearchText("gamma artist b other album")],
      ["g4" as TrackId, foldSearchText("lonely")],
    ]);
    const queries = ["alpha", "beta", "gamma", "singles", "unknown artist", "東京"];
    for (const sort of ["Newest", "Oldest", "Title", "Artist"] as const) {
      for (const query of queries) {
        expect(
          groupAlbums(albumTracks, query, sort, searchIndex).map((album) => [
            album.album,
            album.artist,
            album.trackCount,
            album.seed.id,
          ]),
        ).toEqual(
          groupAlbums(albumTracks, query, sort, new Map(searchIndex)).map((album) => [
            album.album,
            album.artist,
            album.trackCount,
            album.seed.id,
          ]),
        );
      }
    }
    searchIndex.set("g2" as TrackId, foldSearchText("東京 night"));
    searchIndex.set("g4" as TrackId, "");
    for (const sort of ["Newest", "Title"] as const) {
      for (const query of queries) {
        expect(
          groupAlbums(albumTracks, query, sort, searchIndex).map((album) => [
            album.album,
            album.artist,
            album.trackCount,
            album.seed.id,
          ]),
        ).toEqual(
          groupAlbums(albumTracks, query, sort, new Map(searchIndex)).map((album) => [
            album.album,
            album.artist,
            album.trackCount,
            album.seed.id,
          ]),
        );
      }
    }
  });

  it("keeps Songs filter output invariant to favoriteIds and pinnedTrackIds", () => {
    const emptySet: ReadonlySet<string> = new Set();
    const populatedFavorites = new Set<string>(["t3", "t1"]);
    const populatedPinned = new Set<string>(["t2"]);
    const searchIndex = new Map<TrackId, string>(
      tracks.map((t) => [t.id, `${t.title}\u0000${t.artist}\u0000${t.album}`.toLowerCase()]),
    );
    const sorts = ["Newest", "Oldest", "Title", "Artist"] as const;
    const queries = ["", "alp", "first", "zebra"];
    const alreadySortedOptions = [false, true] as const;

    for (const sort of sorts) {
      for (const query of queries) {
        for (const alreadySortedByTitle of alreadySortedOptions) {
          const withSets = filterAndSortTracks({
            tracks,
            favoriteIds: populatedFavorites,
            pinnedTrackIds: populatedPinned,
            filter: "Songs",
            sort,
            query,
            searchIndex,
            alreadySortedByTitle,
          }).map((t) => t.id);
          const withEmpty = filterAndSortTracks({
            tracks,
            favoriteIds: emptySet,
            pinnedTrackIds: emptySet,
            filter: "Songs",
            sort,
            query,
            searchIndex,
            alreadySortedByTitle,
          }).map((t) => t.id);
          expect(withEmpty).toEqual(withSets);
        }
      }
    }
  });

  it("keeps the suggested card row untouched when only active track and play state change", () => {
    const t1 = makeTrack({ id: "t1", title: "Alpha" });
    const t2 = makeTrack({ id: "t2", title: "Beta" });
    const card: LibrarySuggestedCard = {
      title: "Suggested for now",
      subtitle: "Fresh spin · Alpha",
      first: t1,
      second: t2,
    };
    const initialFlags: TrackRowFlagInputs = {
      activeTrackId: null,
      isPlaying: false,
      favoriteIds: new Set<TrackId>(),
      pinnedTrackIds: new Set<TrackId>(),
      pinningTrackIds: new Set<TrackId>(),
      unavailableTrackIds: new Set<TrackId>(),
    };
    const baseItems: ReadonlyArray<ListItem<LibraryListTypes>> = [
      { key: "top:Songs", type: "top", data: { filter: "Songs" } },
      {
        key: "suggestions:1",
        type: "suggestions",
        data: {
          title: card.title,
          subtitle: card.subtitle,
          first: card.first,
          second: card.second,
          themeKey: "theme",
        },
      },
      {
        key: "trk:t1",
        type: "track",
        data: { track: t1, index: 0, ...trackRowFlags(initialFlags, t1.id), themeKey: "theme" },
      },
      {
        key: "trk:t2",
        type: "track",
        data: { track: t2, index: 1, ...trackRowFlags(initialFlags, t2.id), themeKey: "theme" },
      },
      { key: "bottom-spacer", type: "spacer", data: { height: 20 } },
    ];
    const state = createLibraryListRowState({
      baseItems,
      flags: initialFlags,
      suggestedCard: card,
      bottomSpacerHeight: 20,
      themeKey: "theme",
    });
    const nextFlags: TrackRowFlagInputs = {
      ...initialFlags,
      activeTrackId: t1.id,
      isPlaying: true,
    };
    const operation = reconcileLibraryListRows(state, {
      baseItems,
      flags: nextFlags,
      suggestedCard: card,
      bottomSpacerHeight: 20,
      themeKey: "theme",
    });
    expect(operation.kind).toBe("incremental");
    if (operation.kind !== "incremental") return;
    expect(operation.state.rowsIndex.rows[1]).toBe(baseItems[1]);
    expect(operation.updates.map((update) => update.index)).toEqual([2]);
  });
});
