import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  parseYoutubeMusicCommit,
  parseYoutubeMusicExport,
  parseYoutubeMusicInput,
  YoutubeMusicCommit,
  YoutubeMusicExport,
  YoutubeMusicInput,
} from "./youtubeMusic.ts";

const decodeExport = Schema.decodeUnknownSync(YoutubeMusicExport);
const decodeInput = Schema.decodeUnknownSync(YoutubeMusicInput);
const decodeCommit = Schema.decodeUnknownSync(YoutubeMusicCommit);

const validTrack = {
  videoId: "vid_1",
  title: "Song One",
  artists: ["Artist A", "Artist B"],
  album: "Album A",
  durationMs: 210_000,
  addedAtMs: 1_700_000_000_000,
  orderIndex: 0,
};

const minimalTrack = {
  title: "Song Two",
  artists: ["Artist C"],
  orderIndex: 1,
};

const validPlaylist = {
  externalId: "pl_1",
  name: "Favorites",
  description: "My favorites",
  createdAtMs: 1_700_000_000_000,
  orderIndex: 0,
  tracks: [validTrack, minimalTrack],
};

const validEvent = {
  videoId: "vid_1",
  title: "Song One",
  artists: ["Artist A"],
  playedAtMs: 1_750_000_000_000,
};

const validExport = {
  schemaVersion: 1,
  source: "ytmusic-snippet",
  exportedAt: "2026-01-01T00:00:00.000Z",
  likedTracks: [validTrack, minimalTrack],
  playlists: [validPlaylist],
  playHistory: [validEvent],
};

const validTakeoutFile = {
  filename: "Takeout/Music/library/songs.csv",
  content: "Title,Artist\nSong One,Artist A\n",
};

const validBundle = {
  schemaVersion: 1,
  source: "ytmusic-takeout-bundle",
  exportedAt: "2026-01-01T00:00:00.000Z",
  files: [validTakeoutFile],
  playHistory: [validEvent],
  snippetExport: validExport,
};

const validCommit = {
  payload: validExport,
  importLiked: true,
  importHistory: false,
  selectedPlaylists: ["pl_1"],
  playlistCollisionMode: "merge",
  queueMissingForAcquisition: true,
};

function expectSameDecode<T>(
  manual: (value: unknown) => T,
  reference: (value: unknown) => T,
  input: unknown,
): T {
  const expected = reference(input);
  const actual = manual(input);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  expect(actual).toEqual(expected);
  expect(Object.keys(actual as Record<string, unknown>)).toEqual(
    Object.keys(expected as Record<string, unknown>),
  );
  return actual;
}

function expectBothReject(
  manual: (value: unknown) => unknown,
  reference: (value: unknown) => unknown,
  input: unknown,
): void {
  expect(() => reference(input)).toThrow();
  let thrown: unknown;
  try {
    manual(input);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect(Schema.isSchemaError(thrown)).toBe(true);
}

describe("@grace/contracts youtubeMusic manual validators", () => {
  it("matches Effect Schema output and key order for every valid union variant", () => {
    expectSameDecode(parseYoutubeMusicExport, decodeExport, validExport);
    expectSameDecode(parseYoutubeMusicInput, decodeInput, validExport);
    expectSameDecode(parseYoutubeMusicInput, decodeInput, {
      ...validExport,
      source: "ytmusic-takeout",
    });
    expectSameDecode(parseYoutubeMusicInput, decodeInput, validBundle);
    expectSameDecode(parseYoutubeMusicInput, decodeInput, [validTakeoutFile]);
    expectSameDecode(parseYoutubeMusicCommit, decodeCommit, validCommit);
  });

  it("omits absent optional keys, strips excess keys, and emits schema key order", () => {
    const scrambledTrack = {
      orderIndex: 4,
      addedAtMs: 5,
      durationMs: 123,
      album: "A",
      artists: ["B"],
      title: "T",
      videoId: "v",
      unexpected: true,
    };
    const scrambledExport = {
      playHistory: [
        {
          playedAtMs: 7,
          artists: ["X"],
          title: "E",
          videoId: "v2",
          extra: "drop",
        },
      ],
      playlists: [
        {
          tracks: [scrambledTrack, { ...minimalTrack, ignored: 1 }],
          orderIndex: 2,
          createdAtMs: 3,
          description: "d",
          name: "P",
          externalId: "e",
          extra: "drop",
        },
      ],
      likedTracks: [{ ...minimalTrack, ignored: 1 }],
      exportedAt: "now",
      source: "ytmusic-snippet",
      schemaVersion: 1,
      extraTop: "drop",
    };
    const decoded = expectSameDecode(parseYoutubeMusicExport, decodeExport, scrambledExport);
    expect(Object.keys(decoded)).toEqual([
      "schemaVersion",
      "source",
      "exportedAt",
      "likedTracks",
      "playlists",
      "playHistory",
    ]);
    expect(Object.keys(decoded.likedTracks[0]!)).toEqual(["title", "artists", "orderIndex"]);
    expect(Object.keys(decoded.playlists[0]!.tracks[0]!)).toEqual([
      "videoId",
      "title",
      "artists",
      "album",
      "durationMs",
      "addedAtMs",
      "orderIndex",
    ]);

    const minimalBundle = {
      schemaVersion: 1,
      source: "ytmusic-takeout-bundle",
      exportedAt: "now",
      files: [{ content: "c", filename: "f", extra: 1 }],
      ignored: true,
    };
    const bundle = expectSameDecode(parseYoutubeMusicInput, decodeInput, minimalBundle);
    expect(Object.keys(bundle)).toEqual(["schemaVersion", "source", "exportedAt", "files"]);
    expect(Object.keys((bundle as typeof validBundle).files[0]!)).toEqual(["filename", "content"]);

    const minimalCommit = {
      queueMissingForAcquisition: undefined,
      playlistCollisionMode: "replace",
      selectedPlaylists: [],
      importLiked: false,
      payload: [validTakeoutFile],
      extra: 1,
    };
    expectBothReject(parseYoutubeMusicCommit, decodeCommit, minimalCommit);
    expectBothReject(parseYoutubeMusicCommit, decodeCommit, {
      ...validCommit,
      importHistory: undefined,
      extra: 1,
    });
    const cleanCommit = {
      playlistCollisionMode: "create_new",
      selectedPlaylists: [],
      importLiked: false,
      payload: [validTakeoutFile],
      extra: 1,
    };
    const commit = expectSameDecode(parseYoutubeMusicCommit, decodeCommit, cleanCommit);
    expect(Object.keys(commit)).toEqual([
      "payload",
      "importLiked",
      "selectedPlaylists",
      "playlistCollisionMode",
    ]);
  });

  it("rejects every malformed payload exactly like Effect Schema", () => {
    const badExports: Array<unknown> = [
      null,
      undefined,
      1,
      "x",
      [],
      {},
      { ...validExport, schemaVersion: 2 },
      { ...validExport, schemaVersion: "1" },
      { ...validExport, source: "other" },
      { ...validExport, source: "ytmusic-takeout-bundle" },
      { ...validExport, exportedAt: "" },
      { ...validExport, exportedAt: 1 },
      { ...validExport, likedTracks: null },
      { ...validExport, likedTracks: {} },
      { ...validExport, likedTracks: [{ ...validTrack, title: "" }] },
      { ...validExport, likedTracks: [{ ...validTrack, title: 1 }] },
      { ...validExport, likedTracks: [{ ...validTrack, artists: ["ok", ""] }] },
      { ...validExport, likedTracks: [{ ...validTrack, artists: "Artist" }] },
      { ...validExport, likedTracks: [{ ...validTrack, videoId: "" }] },
      { ...validExport, likedTracks: [{ ...validTrack, videoId: undefined }] },
      { ...validExport, likedTracks: [{ ...validTrack, album: undefined }] },
      { ...validExport, likedTracks: [{ ...validTrack, album: 1 }] },
      { ...validExport, likedTracks: [{ ...validTrack, durationMs: -1 }] },
      { ...validExport, likedTracks: [{ ...validTrack, durationMs: 1.5 }] },
      { ...validExport, likedTracks: [{ ...validTrack, durationMs: Number.MAX_SAFE_INTEGER + 1 }] },
      { ...validExport, likedTracks: [{ ...validTrack, addedAtMs: Number.NaN }] },
      { ...validExport, likedTracks: [{ ...validTrack, orderIndex: -1 }] },
      { ...validExport, likedTracks: [{ title: "x", artists: [] }] },
      { ...validExport, playlists: [null] },
      { ...validExport, playlists: [{ ...validPlaylist, name: "" }] },
      { ...validExport, playlists: [{ ...validPlaylist, externalId: "" }] },
      { ...validExport, playlists: [{ ...validPlaylist, description: 1 }] },
      { ...validExport, playlists: [{ ...validPlaylist, createdAtMs: 0.1 }] },
      { ...validExport, playlists: [{ ...validPlaylist, tracks: null }] },
      { ...validExport, playHistory: null },
      { ...validExport, playHistory: [{ ...validEvent, playedAtMs: -5 }] },
      { ...validExport, playHistory: [{ ...validEvent, title: "" }] },
      { ...validExport, playHistory: [{ ...validEvent, artists: [""] }] },
    ];
    for (const input of badExports) {
      expectBothReject(parseYoutubeMusicExport, decodeExport, input);
      expectBothReject(parseYoutubeMusicInput, decodeInput, input);
    }

    const badInputs: Array<unknown> = [
      null,
      undefined,
      1,
      "x",
      {},
      [],
      [null],
      [{}],
      [{ filename: "", content: "" }],
      [{ filename: "f", content: 1 }],
      [{ filename: "f" }],
      { ...validBundle, schemaVersion: 0 },
      { ...validBundle, source: "ytmusic-snippet" },
      { ...validBundle, exportedAt: "" },
      { ...validBundle, files: null },
      { ...validBundle, files: "f" },
      { ...validBundle, files: [validTakeoutFile, { filename: "", content: "x" }] },
      { ...validBundle, playHistory: [{ ...validEvent, videoId: "" }] },
      { ...validBundle, snippetExport: null },
      { ...validBundle, snippetExport: { ...validExport, exportedAt: "" } },
      { ...validBundle, snippetExport: { ...validBundle } },
    ];
    for (const input of badInputs) {
      expectBothReject(parseYoutubeMusicInput, decodeInput, input);
    }

    const badCommits: Array<unknown> = [
      null,
      undefined,
      "x",
      [],
      {},
      { ...validCommit, payload: null },
      { ...validCommit, payload: [] },
      { ...validCommit, importLiked: "true" },
      { ...validCommit, importLiked: undefined },
      { ...validCommit, importHistory: null },
      { ...validCommit, selectedPlaylists: null },
      { ...validCommit, selectedPlaylists: [""] },
      { ...validCommit, selectedPlaylists: [1] },
      { ...validCommit, playlistCollisionMode: "invalid" },
      { ...validCommit, playlistCollisionMode: undefined },
      { ...validCommit, queueMissingForAcquisition: 1 },
    ];
    for (const input of badCommits) {
      expectBothReject(parseYoutubeMusicCommit, decodeCommit, input);
    }
  });

  it("matches sparse arrays and accepts negative zero and safe integer bounds", () => {
    const sparse: Array<unknown> = [];
    sparse.length = 1;
    expectBothReject(parseYoutubeMusicInput, decodeInput, sparse);

    const boundary = expectSameDecode(parseYoutubeMusicExport, decodeExport, {
      ...validExport,
      likedTracks: [
        {
          ...minimalTrack,
          durationMs: Number.MAX_SAFE_INTEGER,
          addedAtMs: -0,
        },
      ],
    });
    expect(boundary.likedTracks[0]!.addedAtMs).toBe(-0);
  });
});
