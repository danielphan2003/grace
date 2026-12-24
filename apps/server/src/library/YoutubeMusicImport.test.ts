import {
  Track,
  TrackId,
  type YoutubeMusicCommit,
  type YoutubeMusicExport,
  type YoutubeMusicTrack,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect, it } from "../testing/effectTest.ts";
import { makeTestHttpLayer, testServicesLayer } from "../testing/app.testkit.ts";
import * as LibraryStore from "./LibraryStore.ts";
import { parseTakeout } from "./YoutubeMusicImport.ts";

const first = "2025-01-02T03:04:05Z";
const last = "2025-01-03T03:04:05Z";
const header = "Video ID,Playlist Video Creation Timestamp";

describe("YouTube Music import", () => {
  it("parses Takeout metadata, BOM, commas, multiline quotes and timestamps, enriching by video ID", () => {
    const data = parseTakeout(
      [
        {
          filename: "mix.csv",
          content: [
            "\uFEFFPlaylist ID,Channel ID,Time Created,Time Updated,Title,Description,Visibility",
            "PL1,channel," + first + ',,"Quiet, ""blue""","First line\r\nSecond",Private',
            "",
            header,
            "b," + last,
            "a," + first,
            "",
          ].join("\r\n"),
        },
        { filename: "Liked Music.csv", content: header + "\na," + first + "\nb," + last },
        {
          filename: "songs.csv",
          content: 'Video ID,Title,Artist,Album\na,"Sweet, sweet","An ""artist""",Blue\nb,Next,B,C',
        },
      ],
      0,
    );
    expect(data.playlists[0]).toMatchObject({
      name: 'Quiet, "blue"',
      externalId: "PL1",
      description: "First line\r\nSecond",
      createdAtMs: Date.parse(first),
    });
    expect(data.playlists[0]?.tracks.map((t) => t.videoId)).toEqual(["a", "b"]);
    expect(data.likedTracks.map((t) => t.videoId)).toEqual(["b", "a"]);
    expect(data.likedTracks[1]).toMatchObject({
      title: "Sweet, sweet",
      artists: ['An "artist"'],
      album: "Blue",
      addedAtMs: Date.parse(first),
      orderIndex: 1,
    });
    expect(JSON.stringify(data)).not.toContain("channel");
  });

  it("uses songs as the fallback for likes, preserves numbered artists, and rejects invalid files", () => {
    const data = parseTakeout(
      [
        {
          filename: "Songs.csv",
          content:
            '\uFEFFSong Title,Album Title,Artist Name 1,Artist Name 2\r\n"Track, 1",Album,One,Two\r\n',
        },
        { filename: "Road.csv", content: header + "\r\nb,\r\na," },
      ],
      0,
    );
    expect(data.likedTracks).toEqual([
      { title: "Track, 1", album: "Album", artists: ["One", "Two"], orderIndex: 0 },
    ]);
    expect(
      parseTakeout(
        [
          { filename: "Liked Music.csv", content: header },
          { filename: "Songs.csv", content: "Song Title,Artist Name 1\nSaved,Artist" },
        ],
        0,
      ).likedTracks,
    ).toEqual([]);
    expect(data.playlists[0]?.name).toBe("Road");
    expect(data.playlists[0]?.tracks.map((t) => t.videoId)).toEqual(["b", "a"]);
    expect(() => parseTakeout([{ filename: "x", content: 'Song Title\n"broken' }], 0)).toThrow();
    expect(() => parseTakeout([{ filename: "x", content: "unknown" }], 0)).toThrow();
  });

  it.effect(
    "previews without writes and commits scoped chronological likes and ordered playlists on retries",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "owner",
          displayName: "Owner",
          role: "member",
        });
        const other = yield* store.upsertUser({
          username: "other",
          displayName: "Other",
          role: "member",
        });
        for (const title of ["First", "Second", "Third", "Existing"]) {
          const track = Track.make({
            id: TrackId.make(title),
            title,
            artist: "Léa",
            album: "Album",
            durationMs: 100000,
            sizeBytes: 1,
            codec: "flac",
            hasLyrics: false,
            updatedAtMs: 1,
          });
          yield* store.upsertTrack({
            track,
            filePath: title === "Second" ? "youtube://id2" : title + ".flac",
          });
        }
        yield* store.setFavorite(user.id, TrackId.make("Existing"), true);
        const before = yield* store.getUserSyncCursor(user.id);
        const one = { title: "FIRST!", artists: ["lea"], durationMs: 102000, orderIndex: 0 };
        const two = { title: "no metadata", artists: [], videoId: "id2", orderIndex: 1 };
        const three = {
          title: "Third",
          artists: ["Lea"],
          orderIndex: 2,
          addedAtMs: Date.parse(first),
        };
        const missing = { ...one, durationMs: 109000, orderIndex: 3 };
        const data: YoutubeMusicExport = {
          schemaVersion: 1,
          source: "ytmusic-snippet",
          exportedAt: last,
          likedTracks: [three, two, one, missing],
          playlists: [
            { externalId: "PL1", name: "Road", orderIndex: 0, tracks: [two, one] },
            { externalId: "PL2", name: "Skip", orderIndex: 1, tracks: [three] },
          ],
        };
        const preview = yield* store.importYoutubeMusic(user.id, data);
        expect(preview.report.likedTracks).toEqual({ matched: 3, unmatched: 1 });
        expect(preview.report.playlists[0]).toEqual({
          id: "PL1",
          name: "Road",
          matched: 2,
          unmatched: 0,
          collision: false,
        });
        expect(yield* store.getUserSyncCursor(user.id)).toBe(before);
        expect(yield* store.listPlaylists(user.id)).toEqual([]);
        const options: YoutubeMusicCommit = {
          payload: data,
          importLiked: true,
          selectedPlaylists: ["PL1"],
          playlistCollisionMode: "merge",
          queueMissingForAcquisition: true,
        };
        const committed = yield* store.importYoutubeMusic(user.id, data, options);
        expect(committed.report.acquisitionCandidates).toEqual([missing]);
        expect(yield* store.listFavoriteEntries(user.id)).toEqual([
          { trackId: TrackId.make("First"), createdAtMs: Date.parse(last) },
          { trackId: TrackId.make("Second"), createdAtMs: Date.parse(last) - 1000 },
          { trackId: TrackId.make("Third"), createdAtMs: Date.parse(first) },
          { trackId: TrackId.make("Existing"), createdAtMs: 0 },
        ]);
        expect(yield* store.listPlaylists(user.id)).toEqual([
          { name: "Road", trackIds: [TrackId.make("First"), TrackId.make("Second")] },
        ]);
        expect(
          (yield* store.importYoutubeMusic(user.id, data)).report.playlists[0]?.collision,
        ).toBe(true);
        expect((yield* store.listSyncEvents(user.id, before)).events.map((e) => e._tag)).toEqual([
          "FavoritesChanged",
          "PlaylistsChanged",
        ]);
        expect((yield* store.listSyncEvents(other.id, before)).events).toEqual([]);
        expect(yield* store.listPlaylists(other.id)).toEqual([]);
        expect(yield* store.listFavorites(other.id)).toEqual([]);

        const importedCursor = yield* store.getUserSyncCursor(user.id);
        yield* store.importYoutubeMusic(user.id, data, options);
        expect(yield* store.getUserSyncCursor(user.id)).toBe(importedCursor);

        const retry = (
          mode: YoutubeMusicCommit["playlistCollisionMode"],
          tracks: YoutubeMusicTrack[],
        ) => {
          const payload = {
            ...data,
            playlists: [{ externalId: "PL1", name: "Road", orderIndex: 0, tracks }],
          };
          const run = store.importYoutubeMusic(user.id, payload, {
            ...options,
            payload,
            importLiked: false,
            playlistCollisionMode: mode,
          });
          return Effect.andThen(run, run);
        };
        yield* retry("merge", [two, three, three]);
        expect((yield* store.listPlaylists(user.id))[0]?.trackIds).toEqual([
          TrackId.make("First"),
          TrackId.make("Second"),
          TrackId.make("Third"),
        ]);
        yield* retry("replace", [two, three, { ...two, orderIndex: 3 }]);
        yield* retry("replace", [missing]);
        yield* retry("create_new", [one, three]);
        expect((yield* store.listPlaylists(user.id)).map((p) => [p.name, p.trackIds])).toEqual([
          ["Road", [TrackId.make("Second"), TrackId.make("Third"), TrackId.make("Second")]],
          ["Road (2)", [TrackId.make("First"), TrackId.make("Third")]],
        ]);
        const files = [
          { filename: "Songs.csv", content: "Song Title,Artist Name 1\nSecond,Lea\nFirst,Lea" },
        ] as const;
        const csvOptions = { ...options, payload: files, selectedPlaylists: [] };
        yield* store.importYoutubeMusic(other.id, parseTakeout(files, 10000), csvOptions);
        const initial = yield* store.listFavoriteEntries(other.id);
        expect(initial.map((e) => e.createdAtMs)).toEqual([10000, 9000]);
        yield* store.importYoutubeMusic(other.id, parseTakeout(files, 20000), csvOptions);
        expect(yield* store.listFavoriteEntries(other.id)).toEqual(initial);

        const sameNames = {
          ...data,
          playlists: [
            { externalId: "A", name: "Home", orderIndex: 0, tracks: [one, one] },
            { externalId: "B", name: "Home", orderIndex: 1, tracks: [two] },
          ],
        };
        const separate = {
          ...options,
          payload: sameNames,
          importLiked: false,
          selectedPlaylists: ["A", "B"],
        };
        yield* store.importYoutubeMusic(other.id, sameNames, separate);
        yield* store.importYoutubeMusic(other.id, sameNames, separate);
        expect(yield* store.listPlaylists(other.id)).toEqual([
          { name: "Home", trackIds: [TrackId.make("First")] },
          { name: "Home (2)", trackIds: [TrackId.make("Second")] },
        ]);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("authenticates both HTTP routes, validates schema and handles CSV commits", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer({ devUser: Option.none() }))),
      (web) =>
        Effect.gen(function* () {
          const post = (action: string, body: unknown, authenticated = true) =>
            Effect.promise(() =>
              web.handler(
                new Request("http://grace.local/api/library/import/ytmusic/" + action, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    ...(authenticated && { "Remote-User": "importer" }),
                  },
                  body: JSON.stringify(body),
                }),
              ),
            );
          const files = [
            { filename: "songs.csv", content: "Song Title,Artist Name 1\nUnknown,Artist" },
          ];
          expect((yield* post("preview", files, false)).status).toBe(401);
          expect((yield* post("commit", {}, false)).status).toBe(401);
          expect((yield* post("preview", { schemaVersion: 2 })).status).toBe(400);
          expect((yield* post("preview", [{ filename: "x", content: "invalid" }])).status).toBe(
            400,
          );
          const preview = yield* post("preview", files);
          expect(preview.status).toBe(200);
          const commit = yield* post("commit", {
            payload: files,
            importLiked: true,
            selectedPlaylists: [],
            playlistCollisionMode: "merge",
          });
          expect(commit.status).toBe(200);
          expect(yield* Effect.promise(() => commit.json())).toEqual(
            yield* Effect.promise(() => preview.json()),
          );

          // Unnamed CSV falls back to "Imported Playlist" and duplicate missing tracks are deduplicated.
          const unnamed = parseTakeout([{ filename: ".csv", content: header + "\nx," }], 0);
          expect(unnamed.playlists[0]?.name).toBe("Imported Playlist");

          const dupMissing: YoutubeMusicExport = {
            schemaVersion: 1,
            source: "ytmusic-snippet",
            exportedAt: last,
            likedTracks: [{ title: "Missing", artists: ["Ghost"], videoId: "m1", orderIndex: 0 }],
            playlists: [
              {
                externalId: "PL_DUP",
                name: "Dup",
                orderIndex: 0,
                tracks: [{ title: "Missing", artists: ["Ghost"], videoId: "m1", orderIndex: 0 }],
              },
            ],
          };
          const dupPreview = yield* post("preview", dupMissing);
          expect(dupPreview.status).toBe(200);
          const dupBody = (yield* Effect.promise(() => dupPreview.json())) as {
            unmatchedTracks: ReadonlyArray<{ videoId?: string }>;
          };
          expect(dupBody.unmatchedTracks.length).toBe(1);
        }),
      (web) => Effect.promise(() => web.dispose()),
    ),
  );
});
