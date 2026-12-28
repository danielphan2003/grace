import {
  Track,
  TrackId,
  YoutubeMusicReport,
  type YoutubeMusicCommit,
  type YoutubeMusicExport,
  type YoutubeMusicTrack,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "../testing/effectTest.ts";
import { makeTestHttpLayer, testServicesLayer } from "../testing/app.testkit.ts";
import * as LibraryStore from "./LibraryStore.ts";
import { createMatcher, parseTakeout, readInput } from "./YoutubeMusicImport.ts";

const decodeYoutubeMusicReport = Schema.decodeUnknownEffect(YoutubeMusicReport);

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
        expect(
          (yield* store.listSyncEvents(user.id, before, 200, {
            favoriteEvents: "delta",
          })).events.map((e) => e._tag),
        ).toEqual(["FavoritesChanged", "PlaylistsChanged"]);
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
          const dupBody = yield* decodeYoutubeMusicReport(
            yield* Effect.promise(() => dupPreview.json()),
          );
          expect(dupBody.unmatchedTracks.length).toBe(1);
        }),
      (web) => Effect.promise(() => web.dispose()),
    ),
  );

  it("parses Vietnamese Takeout CSVs, manifest joins, collision suffixes, and watch history without shadowing library songs", () => {
    const t1 = "2024-03-10T08:00:00+00:00";
    const t2 = "2025-07-15T14:30:00+00:00";
    const play1 = "2024-01-05T19:00:00.123Z";
    const play2 = "2025-11-20T22:15:00.456Z";

    const data = parseTakeout(
      [
        {
          filename: "Takeout/YouTube và YouTube Music/danh sách phát/danh sách phát.csv",
          content: [
            "Mã nhận dạng danh sách phát,Nội dung mô tả gốc của danh sách phát,Tiêu đề gốc của danh sách phát,Dấu thời gian đã tạo danh sách phát",
            `PLUSER1,Personal list,Liked Songs,${t1}`,
            `PLDAN1,Weekly picks,Dan's Mix (Mar 20/22),${t1}`,
            `PLCOLL1,,Added from Youtube,${t1}`,
            `PLCOLL2,,Added From Youtube,${t2}`,
          ].join("\n"),
        },
        {
          filename:
            "Takeout/YouTube và YouTube Music/music (library and uploads)/music library songs.csv",
          content: [
            "Mã video,Song Title,Album Title,Artist Name 1,Artist Name 2",
            "vid1,Night Drive,Neon,Luna,Kai",
            "vidEmpty,,,",
          ].join("\n"),
        },
        {
          filename:
            "Takeout/YouTube và YouTube Music/danh sách phát/Video trong danh sách phát Liked Songs.csv",
          content: [
            "Mã video,Dấu thời gian đã tạo video trong danh sách phát",
            `vidUserOnly,${t2}`,
          ].join("\n"),
        },
        {
          filename:
            "Takeout/YouTube và YouTube Music/danh sách phát/Video trong danh sách phát Dan_s Mix (Mar 20_22).csv",
          content: [
            "Mã video,Dấu thời gian đã tạo video trong danh sách phát",
            `vidHistOnly,${t1}`,
            `vid1,${t2}`,
          ].join("\n"),
        },
        {
          filename:
            "Takeout/YouTube và YouTube Music/danh sách phát/Video trong danh sách phát Added from Youtube.csv",
          content: `Mã video,Dấu thời gian đã tạo video trong danh sách phát\nvid1,${t1}`,
        },
        {
          filename:
            "Takeout/YouTube và YouTube Music/danh sách phát/Video trong danh sách phát Added From Youtube(1).csv",
          content: `Mã video,Dấu thời gian đã tạo video trong danh sách phát\nvidHistOnly,${t2}`,
        },
        {
          filename: "Takeout/YouTube và YouTube Music/lịch sử/nhật ký xem.json",
          content: JSON.stringify([
            {
              header: "YouTube Âm nhạc",
              title: "Đã xem Night Drive",
              titleUrl: "https://music.youtube.com/watch?v=vid1",
              subtitles: [{ name: "Luna - Topic" }],
              time: play1,
            },
            {
              header: "YouTube Âm nhạc",
              title: "Đã xem Starlight",
              titleUrl: "https://music.youtube.com/watch?v=vidHistOnly",
              subtitles: [{ name: "Nova - Topic" }],
              time: play2,
            },
            {
              header: "YouTube",
              title: "Đã xem Random Gaming Video",
              titleUrl: "https://www.youtube.com/watch?v=vidNotMusic",
              subtitles: [{ name: "Gamer" }],
              time: play2,
            },
          ]),
        },
      ],
      Date.parse("2026-01-01T00:00:00Z"),
    );

    // User playlist PLUSER1 named "Liked Songs" must NOT shadow music library songs.csv.
    expect(data.likedTracks.map((t) => t.videoId)).toEqual(["vid1", "vidEmpty"]);
    expect(data.likedTracks[0]).toMatchObject({
      title: "Night Drive",
      artists: ["Luna", "Kai"],
      album: "Neon",
      addedAtMs: Date.parse(play1),
    });
    expect(data.likedTracks[1]?.title).toBe("vidEmpty");

    // Playlist manifest joins un-sanitized titles, externalIds, descriptions, createdAtMs, and collision pairs.
    expect(data.playlists.map((p) => [p.externalId, p.name])).toEqual([
      ["PLUSER1", "Liked Songs"],
      ["PLDAN1", "Dan's Mix (Mar 20/22)"],
      ["PLCOLL1", "Added from Youtube"],
      ["PLCOLL2", "Added From Youtube"],
    ]);
    expect(data.playlists[1]).toMatchObject({
      description: "Weekly picks",
      createdAtMs: Date.parse(t1),
    });
    // vidHistOnly was enriched from nhật ký xem.json with " - Topic" stripped.
    expect(data.playlists[1]?.tracks[0]).toMatchObject({
      videoId: "vidHistOnly",
      title: "Starlight",
      artists: ["Nova"],
    });
    // General YouTube entry was filtered out; only YouTube Music plays remain.
    expect(data.playHistory).toHaveLength(2);
    expect(data.playHistory?.map((p) => p.videoId)).toEqual(["vid1", "vidHistOnly"]);
  });

  it.effect(
    "commits YouTube Music play history idempotently into play_events, listening_history, and /api/history/ml-priors",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer({ devUser: Option.none() }))),
        (web) =>
          Effect.gen(function* () {
            const store = yield* LibraryStore.LibraryStore;
            const user = yield* store.upsertUser({
              username: "history_user",
              displayName: "History User",
              role: "member",
            });
            const track = Track.make({
              id: TrackId.make("trk_night"),
              title: "Night Drive",
              artist: "Luna",
              album: "Neon",
              durationMs: 210_000,
              sizeBytes: 1024,
              codec: "flac",
              hasLyrics: false,
              updatedAtMs: 1,
            });
            yield* store.upsertTrack({ track, filePath: "youtube://vid1" });

            const bundle = {
              schemaVersion: 1 as const,
              source: "ytmusic-takeout-bundle" as const,
              exportedAt: "2026-01-01T00:00:00Z",
              files: [],
              playHistory: [
                {
                  videoId: "vid1",
                  title: "Night Drive",
                  artists: ["Luna"],
                  playedAtMs: Date.parse("2025-05-01T10:00:00Z"),
                },
                {
                  videoId: "vid1",
                  title: "Night Drive",
                  artists: ["Luna"],
                  playedAtMs: Date.parse("2025-05-02T22:00:00Z"),
                },
                {
                  videoId: "vid_missing",
                  title: "Unmatched Song",
                  artists: ["Ghost"],
                  playedAtMs: Date.parse("2025-05-03T03:00:00Z"),
                },
              ],
            };

            const preview = yield* store.importYoutubeMusic(
              user.id,
              parseTakeout([], 0, bundle.playHistory),
            );
            expect(preview.report.playHistory).toEqual({
              matched: 2,
              unmatched: 1,
              inserted: 0,
              earliestAtMs: Date.parse("2025-05-01T10:00:00Z"),
              latestAtMs: Date.parse("2025-05-03T03:00:00Z"),
            });

            const commitOptions: YoutubeMusicCommit = {
              payload: bundle,
              importLiked: false,
              importHistory: true,
              selectedPlaylists: [],
              playlistCollisionMode: "merge",
            };
            const firstCommit = yield* store.importYoutubeMusic(
              user.id,
              parseTakeout([], 0, bundle.playHistory),
              commitOptions,
            );
            expect(firstCommit.report.playHistory?.inserted).toBe(3);

            // Second commit with identical payload must insert 0 duplicate rows.
            const retryCommit = yield* store.importYoutubeMusic(
              user.id,
              parseTakeout([], 0, bundle.playHistory),
              commitOptions,
            );
            expect(retryCommit.report.playHistory?.inserted).toBe(0);

            const history = yield* store.listHistory(user.id, 10);
            expect(history).toEqual([
              {
                trackId: TrackId.make("trk_night"),
                lastPlayedAtMs: Date.parse("2025-05-02T22:00:00Z"),
                lastPositionMs: 0,
                playCount: 2,
              },
            ]);

            const priors = yield* store.getHistoryMlPriors(user.id, 0);
            expect(priors.totalPlays).toBe(3);
            expect(priors.tracks).toHaveLength(1);
            expect(priors.tracks[0]).toMatchObject({
              trackId: TrackId.make("trk_night"),
              plays: 2,
              firstPlayedAtMs: Date.parse("2025-05-01T10:00:00Z"),
              lastPlayedAtMs: Date.parse("2025-05-02T22:00:00Z"),
            });
            expect(priors.artists.map((a) => [a.artist, a.plays])).toEqual([
              ["Luna", 2],
              ["Ghost", 1],
            ]);

            // Verify HTTP endpoint auth + response shape too.
            const unauth = yield* Effect.promise(() =>
              web.handler(new Request("http://grace.local/api/history/ml-priors")),
            );
            expect(unauth.status).toBe(401);
            const ok = yield* Effect.promise(() =>
              web.handler(
                new Request("http://grace.local/api/history/ml-priors?tzOffsetMin=420", {
                  headers: { "Remote-User": "history_user" },
                }),
              ),
            );
            expect(ok.status).toBe(200);
          }).pipe(Effect.provide(testServicesLayer)),
        (web) => Effect.promise(() => web.dispose()),
      ),
  );

  it.effect(
    "matches parenthetical artist aliases, multi-artist permutations, localized suffixes, and 10s duration tolerance",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "matcher_user",
          displayName: "Matcher User",
          role: "member",
        });
        const tracks = [
          {
            id: "trk_taeyeon",
            title: "I",
            artist: "TAEYEON (태연)",
            album: "I - EP",
            durationMs: 206_045,
          },
          {
            id: "trk_jay",
            title: "紅塵客棧",
            artist: "Jay Chou (周杰倫)",
            album: "Opus 12",
            durationMs: 274_067,
          },
          {
            id: "trk_hero",
            title: "A Real Hero",
            artist: "Electric Youth, COLLEGE",
            album: "Drive",
            durationMs: 267_693,
          },
          {
            id: "trk_med",
            title: "Medicine",
            artist: "Daughter",
            album: "Wild Youth",
            durationMs: 267_160,
          },
          {
            id: "trk_espresso",
            title: "Espresso",
            artist: "Sabrina Carpenter",
            album: "Short n' Sweet",
            durationMs: 175_459,
          },
        ];
        for (const t of tracks) {
          yield* store.upsertTrack({
            track: Track.make({
              id: TrackId.make(t.id),
              title: t.title,
              artist: t.artist,
              album: t.album,
              durationMs: t.durationMs,
              sizeBytes: 1024,
              codec: "flac",
              hasLyrics: false,
              updatedAtMs: 1,
            }),
            filePath: `${t.id}.flac`,
          });
        }

        const payload: YoutubeMusicExport = {
          schemaVersion: 1,
          source: "ytmusic-snippet",
          exportedAt: "2026-12-24T00:00:00Z",
          likedTracks: [
            {
              videoId: "vid_taeyeon1",
              title: "I (cùng với Verbal Jint)",
              artists: ["TAEYEON"],
              durationMs: 207_000,
              orderIndex: 0,
            },
            {
              videoId: "vid_jaychou1",
              title: "紅塵客棧",
              artists: ["周杰倫"],
              durationMs: 275_000,
              orderIndex: 1,
            },
            {
              videoId: "vid_hero1234",
              title: "A Real Hero",
              artists: ["College & Electric Youth"],
              durationMs: 268_000,
              orderIndex: 2,
            },
            {
              videoId: "vid_med12345",
              title: "Medicine",
              artists: ["Daughter"],
              durationMs: 259_000, // 8.16s diff: allowed on exact title + artist
              orderIndex: 3,
            },
            {
              videoId: "vid_espr1234",
              title: "Espresso (Espressooooo Version)",
              artists: ["Sabrina Carpenter"],
              durationMs: 296_000, // 120s diff: must NOT falsely match
              orderIndex: 4,
            },
          ],
          playlists: [],
        };

        const preview = yield* store.importYoutubeMusic(user.id, payload);
        expect(preview.report.likedTracks.matched).toBe(4);
        expect(preview.report.likedTracks.unmatched).toBe(1);
        expect(preview.report.unmatchedTracks[0]?.title).toBe("Espresso (Espressooooo Version)");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "creates playable on-demand youtube:// tracks for missing songs, merges Takeout + Snippet, and transfers playlists + history on lossless upgrade",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "ondemand_user",
          displayName: "On Demand User",
          role: "member",
        });

        const existingLocal = Track.make({
          id: TrackId.make("trk_local_1"),
          title: "Existing Local",
          artist: "Local Artist",
          album: "Album A",
          durationMs: 200_000,
          sizeBytes: 2048,
          codec: "flac",
          hasLyrics: false,
          updatedAtMs: 1,
        });
        yield* store.upsertTrack({ track: existingLocal, filePath: "local1.flac" });

        const snippetExport: YoutubeMusicExport = {
          schemaVersion: 1,
          source: "ytmusic-snippet",
          exportedAt: "2026-12-24T00:00:00Z",
          likedTracks: [
            {
              videoId: "dQw4w9WgXcQ",
              title: "Never Gonna Give You Up",
              artists: ["Rick Astley"],
              album: "Whenever You Need Somebody",
              durationMs: 213_000,
              orderIndex: 0,
            },
          ],
          playlists: [
            {
              externalId: "PL_OST",
              name: "Chinese OSTs",
              orderIndex: 0,
              tracks: [
                {
                  videoId: "AbCdEf12345",
                  title: "故梦",
                  artists: ["双笙"],
                  durationMs: 245_000,
                  orderIndex: 0,
                },
                {
                  videoId: "dQw4w9WgXcQ",
                  title: "Never Gonna Give You Up",
                  artists: ["Rick Astley"],
                  durationMs: 213_000,
                  orderIndex: 1,
                },
              ],
            },
          ],
        };

        // Combined Takeout + Snippet bundle: Takeout provides playlist timestamps + play history, Snippet provides metadata.
        const combinedInput = {
          schemaVersion: 1 as const,
          source: "ytmusic-takeout-bundle" as const,
          exportedAt: "2026-12-24T01:00:00Z",
          files: [
            {
              filename: "danh sách phát.csv",
              content: [
                "Mã nhận dạng danh sách phát,Tiêu đề gốc của danh sách phát,Dấu thời gian đã tạo danh sách phát",
                "PL_OST,Chinese OSTs,2024-01-01 00:00:00 UTC",
              ].join("\n"),
            },
            {
              filename: "Video trong danh sách phát Chinese OSTs.csv",
              content: [
                "Mã video,Dấu thời gian đã tạo video trong danh sách phát",
                "AbCdEf12345,2024-02-01 00:00:00 UTC",
                "dQw4w9WgXcQ,2024-02-02 00:00:00 UTC",
              ].join("\n"),
            },
            {
              filename: "Video trong danh sách phát UnresolvedOnly.csv",
              content: [
                "Mã video,Dấu thời gian đã tạo video trong danh sách phát",
                "ZyXwVu98765,2024-03-01 00:00:00 UTC",
              ].join("\n"),
            },
          ],
          playHistory: [
            {
              videoId: "AbCdEf12345",
              title: "故梦",
              artists: ["双笙"],
              playedAtMs: Date.parse("2025-06-01T12:00:00Z"),
            },
            {
              videoId: "AbCdEf12345",
              title: "故梦",
              artists: ["双笙"],
              playedAtMs: Date.parse("2025-06-02T12:00:00Z"),
            },
          ],
          snippetExport,
        };

        const mergedData = yield* readInput(combinedInput, Date.parse("2026-12-24T01:00:00Z"));
        const preview = yield* store.importYoutubeMusic(user.id, mergedData, undefined, {
          acquisitionAvailable: true,
        });
        expect(preview.report.acquisitionAvailable).toBe(true);
        expect(preview.report.likedTracks).toEqual({
          matched: 0,
          unmatched: 1,
          importableMissing: 1,
        });
        const ostPreview = preview.report.playlists.find((p) => p.name === "Chinese OSTs");
        expect(ostPreview).toMatchObject({ matched: 0, unmatched: 2, importableMissing: 2 });
        // Titleless Takeout-only playlist track must NOT be marked importable.
        const unresolvedPreview = preview.report.playlists.find((p) => p.name === "UnresolvedOnly");
        expect(unresolvedPreview).toMatchObject({ matched: 0, unmatched: 1 });
        expect(unresolvedPreview?.importableMissing).toBeUndefined();

        // Commit with queueMissingForAcquisition: true creates od_yt_<videoId> tracks, links playlists, likes, and play history!
        const commitOptions: YoutubeMusicCommit = {
          payload: combinedInput,
          importLiked: true,
          importHistory: true,
          selectedPlaylists: ["PL_OST", "UnresolvedOnly"],
          playlistCollisionMode: "merge",
          queueMissingForAcquisition: true,
        };
        const committed = yield* store.importYoutubeMusic(user.id, mergedData, commitOptions, {
          acquisitionAvailable: true,
        });
        expect(committed.report.createdTracks).toBe(2);
        expect(committed.libraryCursor).toBeGreaterThan(0);
        expect(committed.report.likedTracks.matched).toBe(1);
        expect(committed.report.playHistory?.matched).toBe(2);
        expect(committed.report.playHistory?.inserted).toBe(2);

        const odOstId = TrackId.make("od_yt_AbCdEf12345");
        const odRickId = TrackId.make("od_yt_dQw4w9WgXcQ");
        const odFile = yield* store.getTrackFile(odOstId);
        expect(odFile._tag).toBe("Some");
        if (odFile._tag === "Some") {
          expect(odFile.value.filePath).toBe("youtube://AbCdEf12345");
        }
        // Titleless track must NOT have been created.
        const missingFile = yield* store.getTrackFile(TrackId.make("od_yt_ZyXwVu98765"));
        expect(missingFile._tag).toBe("None");

        const playlistsBeforeUpgrade = yield* store.listPlaylists(user.id);
        expect(playlistsBeforeUpgrade).toHaveLength(1);
        expect(playlistsBeforeUpgrade[0]?.name).toBe("Chinese OSTs");
        expect(playlistsBeforeUpgrade[0]?.trackIds).toEqual([odOstId, odRickId]);

        // Retry must be idempotent (0 new tracks created, 0 duplicate history).
        const retry = yield* store.importYoutubeMusic(user.id, mergedData, commitOptions, {
          acquisitionAvailable: true,
        });
        expect(retry.report.createdTracks).toBeUndefined();
        expect(retry.report.playHistory?.inserted).toBe(0);

        // Now simulate LosslessUpgrader upgrading od_yt_AbCdEf12345 to a real local FLAC track!
        const upgradedFlacId = TrackId.make("trk_flac_ost");
        yield* store.upsertTrack({
          track: Track.make({
            id: upgradedFlacId,
            title: "故梦",
            artist: "双笙",
            album: "故梦",
            durationMs: 245_000,
            sizeBytes: 30_000_000,
            codec: "flac",
            hasLyrics: false,
            updatedAtMs: 2,
          }),
          filePath: "ost/gumeng.flac",
        });

        yield* store.saveQueue(user.id, {
          trackIds: [odOstId, odRickId],
          currentIndex: 0,
          positionMs: 42_000,
          isPlaying: true,
        });
        const swapped = yield* store.transferFavoritesAndRemoveTrack(odOstId, upgradedFlacId);
        expect(swapped.updatedQueues).toHaveLength(1);
        expect(swapped.updatedQueues[0]?.trackIds).toEqual([upgradedFlacId, odRickId]);
        expect(swapped.updatedQueues[0]?.currentIndex).toBe(0);
        const queueAfterUpgrade = yield* store.getQueue(user.id);
        expect(queueAfterUpgrade.trackIds).toEqual([upgradedFlacId, odRickId]);
        expect(queueAfterUpgrade.currentIndex).toBe(0);
        expect(swapped.updatedPlaylists).toHaveLength(1);
        expect(swapped.updatedPlaylists[0]?.playlists[0]?.trackIds).toEqual([
          upgradedFlacId,
          odRickId,
        ]);

        const playlistsAfterUpgrade = yield* store.listPlaylists(user.id);
        expect(playlistsAfterUpgrade[0]?.trackIds).toEqual([upgradedFlacId, odRickId]);

        // Verify listening_history and ML priors followed the upgraded FLAC track!
        const historyAfter = yield* store.listHistory(user.id, 10);
        expect(historyAfter).toEqual([
          {
            trackId: upgradedFlacId,
            lastPlayedAtMs: Date.parse("2025-06-02T12:00:00Z"),
            lastPositionMs: 0,
            playCount: 2,
          },
        ]);
        const priorsAfter = yield* store.getHistoryMlPriors(user.id, 0);
        expect(priorsAfter.tracks[0]?.trackId).toBe(upgradedFlacId);
        expect(priorsAfter.tracks[0]?.plays).toBe(2);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "preserves Snippet Liked Music chronological order when merged with Takeout history and keeps newer native favorites above imports",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "chrono",
          displayName: "Chrono",
          role: "member",
        });

        const seedTracks = [
          { id: "trk_native", title: "Native Grace Fav", artist: "Artist N", path: "native.flac" },
          {
            id: "trk_recent",
            title: "Newest Like",
            artist: "Artist 1",
            path: "youtube://vidRecent0001",
          },
          {
            id: "trk_mid",
            title: "Discovered Early Liked Late",
            artist: "Artist 2",
            path: "youtube://vidMid0000002",
          },
          {
            id: "trk_old",
            title: "Ancient Replayed Like",
            artist: "Artist 3",
            path: "youtube://vidOld0000003",
          },
          {
            id: "trk_csv_only",
            title: "Saved Album Track",
            artist: "Artist 4",
            path: "youtube://vidCsvOnly004",
          },
        ] as const;

        for (const item of seedTracks) {
          yield* store.upsertTrack({
            track: Track.make({
              id: TrackId.make(item.id),
              title: item.title,
              artist: item.artist,
              album: "Album",
              durationMs: 200_000,
              sizeBytes: 1_000,
              codec: "flac",
              hasLyrics: false,
              updatedAtMs: 1,
            }),
            filePath: item.path,
          });
        }

        // Simulate a native Grace favorite created on Dec 20 (after YouTube Music history ended on Nov 22)
        // AND a song previously mis-dated by an older broken import on Nov 17.
        const nativeTs = Date.parse("2026-12-20T15:00:00Z");
        yield* TestClock.setTime(Date.parse("2026-11-17T16:00:00Z"));
        yield* store.setFavorite(user.id, TrackId.make("trk_old"), true);
        yield* TestClock.setTime(nativeTs);
        yield* store.setFavorite(user.id, TrackId.make("trk_native"), true);

        const combinedInput = {
          schemaVersion: 1 as const,
          source: "ytmusic-takeout-bundle" as const,
          exportedAt: "2026-12-24T08:00:00Z",
          files: [
            {
              filename: "music library songs.csv",
              content: [
                "Mã video,Song Title,Album Title,Artist Name 1",
                "vidCsvOnly004,Saved Album Track,Album,Artist 4",
                "vidMid0000002,Discovered Early Liked Late,Album,Artist 2",
              ].join("\n"),
            },
          ],
          playHistory: [
            // Newest like first played Nov 1
            {
              videoId: "vidRecent0001",
              title: "Newest Like",
              artists: ["Artist 1"],
              playedAtMs: Date.parse("2026-11-01T22:00:00Z"),
            },
            // Second-newest like first played Oct 2 (earlier than index 0)
            {
              videoId: "vidMid0000002",
              title: "Discovered Early Liked Late",
              artists: ["Artist 2"],
              playedAtMs: Date.parse("2026-10-02T09:00:00Z"),
            },
            // Ancient like replayed Nov 17 (newer than both index 0 and 1, must NOT jump ahead!)
            {
              videoId: "vidOld0000003",
              title: "Ancient Replayed Like",
              artists: ["Artist 3"],
              playedAtMs: Date.parse("2026-11-17T16:00:00Z"),
            },
            // Takeout-only library track played Nov 20 (must stay strictly below Snippet likes!)
            {
              videoId: "vidCsvOnly004",
              title: "Saved Album Track",
              artists: ["Artist 4"],
              playedAtMs: Date.parse("2026-11-20T07:00:00Z"),
            },
            // Latest YouTube Music activity Nov 22
            {
              videoId: "vidRecent0001",
              title: "Newest Like",
              artists: ["Artist 1"],
              playedAtMs: Date.parse("2026-11-22T04:00:00Z"),
            },
          ],
          snippetExport: {
            schemaVersion: 1 as const,
            source: "ytmusic-snippet" as const,
            exportedAt: "2026-12-24T07:53:00Z",
            likedTracks: [
              {
                videoId: "vidRecent0001",
                title: "Newest Like",
                artists: ["Artist 1"],
                orderIndex: 0,
              },
              {
                videoId: "vidMid0000002",
                title: "Discovered Early Liked Late",
                artists: ["Artist 2"],
                orderIndex: 1,
              },
              {
                videoId: "vidOld0000003",
                title: "Ancient Replayed Like",
                artists: ["Artist 3"],
                orderIndex: 2,
              },
            ],
            playlists: [],
          },
        };

        const merged = yield* readInput(combinedInput, Date.parse("2026-12-24T08:00:00Z"));
        yield* store.importYoutubeMusic(user.id, merged, {
          payload: combinedInput,
          importLiked: true,
          importHistory: false,
          selectedPlaylists: [],
          playlistCollisionMode: "merge",
        });

        const entries = yield* store.listFavoriteEntries(user.id);
        expect(entries.map((e) => e.trackId)).toEqual([
          TrackId.make("trk_native"),
          TrackId.make("trk_recent"),
          TrackId.make("trk_mid"),
          TrackId.make("trk_old"),
          TrackId.make("trk_csv_only"),
        ]);
        // Native favorite timestamp was preserved untouched.
        expect(entries[0]?.createdAtMs).toBe(nativeTs);
        // Every imported favorite sits strictly below the Nov 22 YouTube activity ceiling and in exact order.
        for (let i = 1; i < entries.length; i++) {
          expect(entries[i]!.createdAtMs).toBeLessThan(entries[i - 1]!.createdAtMs);
        }
        expect(entries[1]!.createdAtMs).toBeLessThanOrEqual(Date.parse("2026-11-22T04:00:00Z"));
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "computes personal silence-gap windows, pre-silence counts, exposure, and momentum in getHistoryMlPriors",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "ml_priors_user",
          displayName: "ML Priors User",
          role: "member",
        });
        const dayMs = 86_400_000;
        const hourMs = 3_600_000;
        const startDay = Date.UTC(2026, 10, 1, 0, 0, 0);

        const windTrack = Track.make({
          id: TrackId.make("trk_priors_wind"),
          title: "Winddown Song",
          artist: "Wind Artist",
          album: "Wind Album",
          durationMs: 200_000,
          codec: "flac",
          sizeBytes: 1_000_000,
          hasLyrics: false,
          updatedAtMs: startDay,
        });
        const dayTrack = Track.make({
          id: TrackId.make("trk_priors_day"),
          title: "Daytime Song",
          artist: "Day Artist",
          album: "Day Album",
          durationMs: 200_000,
          codec: "flac",
          sizeBytes: 1_000_000,
          hasLyrics: false,
          updatedAtMs: startDay,
        });
        yield* store.upsertTrack({ track: windTrack, filePath: "youtube://vid_wind_01" });
        yield* store.upsertTrack({ track: dayTrack, filePath: "youtube://vid_day_002" });

        // 5 consecutive days: awake plays every ~4h (03:00, 07:00, 11:00), pre-silence play at 15:10,
        // then single daily 8h10m silence gap until 23:20.
        const playHistory = [];
        for (let d = 0; d < 5; d += 1) {
          const dayBase = startDay + d * dayMs;
          for (const awakeHour of [3, 7, 11]) {
            playHistory.push({
              videoId: "vid_day_002",
              title: dayTrack.title,
              artists: [dayTrack.artist],
              playedAtMs: dayBase + awakeHour * hourMs,
            });
          }
          playHistory.push(
            {
              videoId: "vid_wind_01",
              title: windTrack.title,
              artists: [windTrack.artist],
              playedAtMs: dayBase + 15 * hourMs + 10 * 60_000,
            },
            {
              videoId: "vid_day_002",
              title: dayTrack.title,
              artists: [dayTrack.artist],
              playedAtMs: dayBase + 23 * hourMs + 20 * 60_000,
            },
          );
        }
        const bundle = {
          schemaVersion: 1 as const,
          source: "ytmusic-takeout-bundle" as const,
          exportedAt: "2026-11-10T00:00:00Z",
          files: [],
          playHistory,
        };
        yield* store.importYoutubeMusic(user.id, parseTakeout([], 0, playHistory), {
          payload: bundle,
          importLiked: false,
          importHistory: true,
          selectedPlaylists: [],
          playlistCollisionMode: "merge",
        });

        const priors = yield* store.getHistoryMlPriors(user.id, 0);
        expect(priors.totalPlays).toBe(25);
        expect(priors.silenceOnsetByHour).toHaveLength(24);
        expect(priors.silenceGapWeight).toBeGreaterThan(4);
        expect(priors.totalPreSilencePlays).toBeGreaterThan(4.5);
        expect(priors.totalPreSilencePlays).toBeLessThanOrEqual(5);
        // Peak silence onset is around hour 15 (15:10 local).
        expect(priors.silenceOnsetByHour![15]!).toBeGreaterThan(priors.silenceOnsetByHour![10]!);

        const windPrior = priors.tracks.find((t) => t.trackId === windTrack.id)!;
        const dayPrior = priors.tracks.find((t) => t.trackId === dayTrack.id)!;
        expect(windPrior.preSilencePlays).toBeGreaterThan(4.5);
        expect(dayPrior.preSilencePlays ?? 0).toBe(0);
        expect(windPrior.recentMomentum).toBeGreaterThan(0);
        expect(dayPrior.recentExposure).toBeGreaterThan(0);

        const windArtistPrior = priors.artists.find((a) => a.artist === "Wind Artist")!;
        expect(windArtistPrior.preSilencePlays).toBeGreaterThan(4.5);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it("matches trailing member solo credits to a unique lossless library track without collapsing acoustic variants", () => {
    const matcher = createMatcher([
      {
        id: "trk_sugarcoat_flac",
        title: "Sugarcoat",
        artist: "KISS OF LIFE",
        album: "KISS OF LIFE",
        duration_ms: 180_893,
        file_path: "KISS OF LIFE/KISS OF LIFE/03 Sugarcoat.flac",
        codec: "flac",
      },
    ]);

    expect(
      matcher({
        videoId: "Tc0cvOLYsus",
        title: "Sugarcoat (NATTY Solo)",
        artists: ["KISS OF LIFE"],
        album: "KISS OF LIFE",
        durationMs: 180_000,
        orderIndex: 0,
      }),
    ).toBe(TrackId.make("trk_sugarcoat_flac"));

    expect(
      matcher({
        videoId: "Ac0ust1c001",
        title: "Sugarcoat (Acoustic)",
        artists: ["KISS OF LIFE"],
        album: "KISS OF LIFE",
        durationMs: 180_500,
        orderIndex: 1,
      }),
    ).toBeUndefined();
  });
});
