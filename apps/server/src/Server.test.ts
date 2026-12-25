// @effect-diagnostics nodeBuiltinImport:off -- computes PKCE S256 code_challenge and preserves mtime in tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { describe, expect, it } from "./testing/effectTest.ts";
import {
  decodeDeviceCodeApproveResponse,
  decodeDeviceCodePollResponse,
  decodeDeviceCodeResponse,
  decodeEnvironmentCapabilities,
  decodeFederatedGlobalModelResponse,
  decodeHealthResponse,
  decodeLibraryStats,
  decodeListeningHistoryResponse,
  decodeListeningStatsResponse,
  decodeLyricsDocument,
  decodeMobilePairResponse,
  decodeMusicMemoriesResponse,
  decodeMusicMemory,
  decodeMutationReceipt,
  decodePlaybackQueueState,
  decodePlaybackQueueStatePatch,
  decodeScanSummary,
  decodeSimilarTracksResponse,
  decodeSyncDeltaResponse,
  decodeSyncEventsResponse,
  decodeTrackSearchResponse,
  decodeUserIdentity,
  decodeWsServerMessage,
  decodeWsTicketResponse,
  MemoryId,
  MusicMemory,
  Track,
  TrackId,
  UserId,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as AuthService from "./auth/AuthService.ts";
import * as Cli from "./cli.ts";
import * as ServerConfig from "./config/ServerConfig.ts";
import * as AudioMuseClient from "./library/AudioMuseClient.ts";
import * as CoverVariants from "./library/CoverVariants.ts";
import * as LibraryStore from "./library/LibraryStore.ts";
import * as Main from "./Main.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as LibraryScanner from "./scanner/LibraryScanner.ts";
import * as LyricsParser from "./scanner/LyricsParser.ts";
import * as SyncHub from "./sync/SyncHub.ts";
import {
  FIXTURES_TRACKS_DIR,
  makeTestHttpLayer,
  makeTestServicesLayer,
  testHttpLayer,
  testServicesLayer,
} from "./testing/app.testkit.ts";

const sampleTrack = Track.make({
  id: TrackId.make("trk_grace_note"),
  title: "Grace Note",
  artist: "Erid Ensemble",
  album: "Tau Ceti Sessions",
  trackNumber: 1,
  discNumber: 1,
  durationMs: 2_000,
  sizeBytes: 6_400,
  sampleRateHz: 44_100,
  bitDepth: 16,
  codec: "flac",
  replayGainTrackDb: -6.1,
  hasLyrics: true,
  updatedAtMs: 1_796_880_000_000,
});

describe("@grace/server", () => {
  it.effect(
    "persists tracks, indexes FTS5 search, and tracks Music Memories deterministically",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;

        const cursor1 = yield* store.upsertTrack({
          track: sampleTrack,
          filePath: "01-grace-note.flac",
        });
        expect(cursor1).toBe(1);

        const found = yield* store.getTrack(sampleTrack.id);
        expect(Option.isSome(found)).toBe(true);
        if (Option.isSome(found)) {
          expect(found.value.title).toBe("Grace Note");
        }

        const ftsMatches = yield* store.searchTracks("Erid");
        expect(ftsMatches).toHaveLength(1);
        expect(ftsMatches[0]?.id).toBe(sampleTrack.id);

        const noMatches = yield* store.searchTracks("NonexistentArtist");
        expect(noMatches).toHaveLength(0);

        const cursor2 = yield* store.recordMemory(
          MusicMemory.make({
            id: MemoryId.make("mem_01"),
            userId: UserId.make("danie"),
            trackId: sampleTrack.id,
            recognizedTitle: "Grace Note",
            recognizedArtist: "Erid Ensemble",
            heardAtMs: 1_796_880_000_000,
            placeLabel: "District 1 Coffee",
            note: "Rainy morning espresso",
            source: "listen",
          }),
        );
        expect(cursor2).toBe(2);

        const memories = yield* store.listMemories("danie");
        expect(memories).toHaveLength(1);
        expect(memories[0]?.placeLabel).toBe("District 1 Coffee");

        const stats = yield* store.stats();
        expect(stats).toEqual({
          trackCount: 1,
          albumCount: 1,
          artistCount: 1,
          memoryCount: 1,
          syncCursor: 2,
        });
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "scans, streams FLAC with byte ranges, serves lyrics/covers/delta sync, queue, and OpenSubsonic /rest",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(testHttpLayer)),
        (webHandler) =>
          Effect.gen(function* () {
            const healthRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/health")),
            );
            expect(healthRes.status).toBe(200);
            const health = yield* decodeHealthResponse(
              yield* Effect.promise(() => healthRes.json()),
            );
            expect(health.status).toBe("ok");
            expect(health.fts5Enabled).toBe(true);

            // Trigger scan via HTTP.
            const scanRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
            );
            expect(scanRes.status).toBe(200);
            const scan = yield* decodeScanSummary(yield* Effect.promise(() => scanRes.json()));
            expect(scan.indexedTracks).toBe(2);
            expect(scan.lyricsIndexed).toBe(2);

            const statsRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/stats")),
            );
            const stats = yield* decodeLibraryStats(yield* Effect.promise(() => statsRes.json()));
            expect(stats.trackCount).toBe(2);

            const searchRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/tracks?q=Grace")),
            );
            const search = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => searchRes.json()),
            );
            expect(search.tracks).toHaveLength(1);
            const graceTrack = search.tracks[0];
            expect(graceTrack).toBeDefined();
            if (graceTrack === undefined) return;

            // Byte-range FLAC streaming (206 Partial Content) + 416 out-of-range.
            const rangeRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/stream`, {
                  headers: { range: "bytes=0-127" },
                }),
              ),
            );
            expect(rangeRes.status).toBe(206);
            expect(rangeRes.headers.get("content-type")).toBe("audio/flac");
            expect(rangeRes.headers.get("content-range")).toMatch(/^bytes 0-127\//u);
            const chunk = new Uint8Array(yield* Effect.promise(() => rangeRes.arrayBuffer()));
            expect(chunk.byteLength).toBe(128);
            // FLAC magic bytes: fLaC.
            expect(
              String.fromCharCode(chunk[0] ?? 0, chunk[1] ?? 0, chunk[2] ?? 0, chunk[3] ?? 0),
            ).toBe("fLaC");

            const badRangeRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/stream`, {
                  headers: { range: "bytes=99999999-999999999" },
                }),
              ),
            );
            expect(badRangeRes.status).toBe(416);

            // Karaoke lyrics endpoint.
            const lyricsRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/lyrics`),
              ),
            );
            expect(lyricsRes.status).toBe(200);
            const lyrics = yield* decodeLyricsDocument(
              yield* Effect.promise(() => lyricsRes.json()),
            );
            expect(lyrics.format).toBe("ttml");
            expect(lyrics.lines[0]?.romanization).toBe("hoshi o kiku");

            // Cover art endpoint: GET, HEAD, and If-None-Match 304.
            expect(graceTrack.coverHash).toBeDefined();
            if (graceTrack.coverHash !== undefined) {
              const coverRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/covers/${graceTrack.coverHash}`),
                ),
              );
              expect(coverRes.status).toBe(200);
              expect(coverRes.headers.get("content-type")).toBe("image/png");
              const coverEtag = coverRes.headers.get("etag");
              expect(coverEtag).toBe(`"${graceTrack.coverHash}"`);

              const coverNotModRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/covers/${graceTrack.coverHash}`, {
                    headers: { "if-none-match": coverEtag ?? "" },
                  }),
                ),
              );
              expect(coverNotModRes.status).toBe(304);

              const coverHeadRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/covers/${graceTrack.coverHash}`, {
                    method: "HEAD",
                  }),
                ),
              );
              expect(coverHeadRes.status).toBe(200);
              expect(Number(coverHeadRes.headers.get("content-length"))).toBeGreaterThan(0);
              expect((yield* Effect.promise(() => coverHeadRes.arrayBuffer())).byteLength).toBe(0);
            }

            // Conditional stream: HEAD, If-None-Match 304, and If-Range matching vs mismatched.
            const streamHeadRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/stream`, {
                  method: "HEAD",
                }),
              ),
            );
            expect(streamHeadRes.status).toBe(200);
            const streamEtag = streamHeadRes.headers.get("etag") ?? "";
            expect(streamEtag.length).toBeGreaterThan(0);
            expect(Number(streamHeadRes.headers.get("content-length"))).toBeGreaterThan(0);
            expect((yield* Effect.promise(() => streamHeadRes.arrayBuffer())).byteLength).toBe(0);

            const streamNotModRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/stream`, {
                  headers: { "if-none-match": streamEtag },
                }),
              ),
            );
            expect(streamNotModRes.status).toBe(304);

            const matchingIfRangeRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/stream`, {
                  headers: { range: "bytes=0-63", "if-range": streamEtag },
                }),
              ),
            );
            expect(matchingIfRangeRes.status).toBe(206);
            expect((yield* Effect.promise(() => matchingIfRangeRes.arrayBuffer())).byteLength).toBe(
              64,
            );

            const staleIfRangeRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/stream`, {
                  headers: { range: "bytes=0-63", "if-range": '"stale-etag"' },
                }),
              ),
            );
            expect(staleIfRangeRes.status).toBe(200);
            expect((yield* Effect.promise(() => staleIfRangeRes.arrayBuffer())).byteLength).toBe(
              graceTrack.sizeBytes,
            );

            // Delta sync from cursor 0.
            const syncRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/sync?cursor=0&limit=10")),
            );
            expect(syncRes.status).toBe(200);
            const delta = yield* decodeSyncDeltaResponse(
              yield* Effect.promise(() => syncRes.json()),
            );
            expect(delta.upsertedTracks).toHaveLength(2);
            expect(delta.cursor).toBe(scan.syncCursor);
            expect(delta.serverMaxCursor).toBe(scan.syncCursor);

            // Queue PUT + GET persistence.
            const putQueueRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue", {
                  method: "PUT",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    trackIds: [graceTrack.id],
                    currentIndex: 0,
                    positionMs: 450,
                    isPlaying: true,
                  }),
                }),
              ),
            );
            expect(putQueueRes.status).toBe(200);
            const savedQueue = yield* decodePlaybackQueueState(
              yield* Effect.promise(() => putQueueRes.json()),
            );
            expect(savedQueue.revision).toBe(1);
            expect(savedQueue.trackIds).toEqual([graceTrack.id]);

            // Favorites PUT + GET + DELETE persistence (including favoritedAtMs timestamps).
            const addFavRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/favorite`, {
                  method: "PUT",
                }),
              ),
            );
            expect(addFavRes.status).toBe(200);
            const addFavJson = (yield* Effect.promise(() => addFavRes.json())) as {
              readonly trackIds: ReadonlyArray<string>;
              readonly favoritedAtMs: Readonly<Record<string, number>>;
            };
            expect(addFavJson.trackIds).toEqual([graceTrack.id]);
            const putTimestamp = addFavJson.favoritedAtMs[graceTrack.id];
            expect(typeof putTimestamp).toBe("number");
            expect(putTimestamp).toBeGreaterThan(0);

            const listFavRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/favorites")),
            );
            expect(listFavRes.status).toBe(200);
            const listFavJson = (yield* Effect.promise(() => listFavRes.json())) as {
              readonly trackIds: ReadonlyArray<string>;
              readonly favoritedAtMs: Readonly<Record<string, number>>;
            };
            expect(listFavJson.trackIds).toEqual([graceTrack.id]);
            expect(listFavJson.favoritedAtMs[graceTrack.id]).toBe(putTimestamp);

            const delFavRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${graceTrack.id}/favorite`, {
                  method: "DELETE",
                }),
              ),
            );
            expect(delFavRes.status).toBe(200);
            const delFavJson = (yield* Effect.promise(() => delFavRes.json())) as {
              readonly trackIds: ReadonlyArray<string>;
              readonly favoritedAtMs: Readonly<Record<string, number>>;
            };
            expect(delFavJson.trackIds).toEqual([]);
            expect(delFavJson.favoritedAtMs).toEqual({});

            // OpenSubsonic /rest endpoints.
            const pingRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/rest/ping.view?f=json")),
            );
            expect(pingRes.status).toBe(200);
            const pingJson = (yield* Effect.promise(() => pingRes.json())) as {
              readonly "subsonic-response": {
                readonly status: string;
                readonly openSubsonic: boolean;
              };
            };
            expect(pingJson["subsonic-response"].status).toBe("ok");
            expect(pingJson["subsonic-response"].openSubsonic).toBe(true);

            const subLyricsRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/rest/getLyricsBySongId?f=json&id=${graceTrack.id}`),
              ),
            );
            const subLyricsJson = (yield* Effect.promise(() => subLyricsRes.json())) as {
              readonly "subsonic-response": {
                readonly lyricsList: { readonly structuredLyrics: ReadonlyArray<unknown> };
              };
            };
            expect(
              subLyricsJson["subsonic-response"].lyricsList.structuredLyrics.length,
            ).toBeGreaterThanOrEqual(2);
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect("enforces Authelia reverse-proxy roles and rejects unauthenticated requests", () =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          makeTestHttpLayer({ trustProxyAuth: true, devUser: Option.none() }),
        ),
      ),
      (webHandler) =>
        Effect.gen(function* () {
          const anon = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://grace.local/api/me")),
          );
          expect(anon.status).toBe(401);

          const memberMe = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/me", {
                headers: {
                  "remote-user": "katt",
                  "remote-name": "Katt",
                  "remote-groups": "music",
                },
              }),
            ),
          );
          expect(memberMe.status).toBe(200);
          const member = yield* decodeUserIdentity(yield* Effect.promise(() => memberMe.json()));
          expect(member.role).toBe("member");

          const memberScan = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/scan", {
                method: "POST",
                headers: {
                  "remote-user": "katt",
                  "remote-groups": "music",
                },
              }),
            ),
          );
          expect(memberScan.status).toBe(403);

          const anonStats = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://grace.local/api/stats")),
          );
          expect(anonStats.status).toBe(401);

          const mintRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/tokens", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "remote-user": "katt",
                  "remote-name": "Katt",
                  "remote-groups": "music",
                },
                body: JSON.stringify({ label: "Pixel 9" }),
              }),
            ),
          );
          expect(mintRes.status).toBe(201);
          const minted = (yield* Effect.promise(() => mintRes.json())) as {
            readonly token: string;
            readonly id: string;
            readonly label: string;
          };
          expect(minted.token.startsWith("grc_")).toBe(true);
          expect(minted.label).toBe("Pixel 9");

          const bearerMe = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/me", {
                headers: { authorization: `Bearer ${minted.token}` },
              }),
            ),
          );
          expect(bearerMe.status).toBe(200);
          const bearerUser = yield* decodeUserIdentity(
            yield* Effect.promise(() => bearerMe.json()),
          );
          expect(bearerUser.username).toBe("katt");

          // Invalid Bearer token must fail even if Remote-User is also present.
          const badBearer = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/me", {
                headers: {
                  authorization: "Bearer grc_invalid",
                  "remote-user": "katt",
                  "remote-groups": "admins",
                },
              }),
            ),
          );
          expect(badBearer.status).toBe(401);

          const revokeRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://grace.local/api/tokens/${minted.id}`, {
                method: "DELETE",
                headers: { authorization: `Bearer ${minted.token}` },
              }),
            ),
          );
          expect(revokeRes.status).toBe(200);

          const afterRevoke = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/me", {
                headers: { authorization: `Bearer ${minted.token}` },
              }),
            ),
          );
          expect(afterRevoke.status).toBe(401);

          // 1-tap mobile Authelia login -> single-use code exchange
          const mobileLoginRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/mobile-login", {
                headers: {
                  "remote-user": "katt",
                  "remote-name": "Katt",
                  "remote-groups": "music",
                },
              }),
            ),
          );
          expect(mobileLoginRes.status).toBe(200);
          const loginHtml = yield* Effect.promise(() => mobileLoginRes.text());
          expect(loginHtml).not.toContain("#1f5e5b");
          expect(loginHtml).toContain("#384FAD");
          expect(loginHtml).toContain("#B4C3FF");
          expect(loginHtml).toContain("#F7F8FF");
          expect(loginHtml).toContain("#191A21");
          expect(loginHtml).toContain("#152352");
          const codeMatch = /grace:\/\/auth\/callback\?code=([^"&']+)/u.exec(loginHtml);
          expect(codeMatch).not.toBeNull();
          const code = decodeURIComponent(codeMatch?.[1] ?? "");

          const exchangeRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/mobile-exchange", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ code, label: "Pixel 9" }),
              }),
            ),
          );
          expect(exchangeRes.status).toBe(200);
          const exchanged = (yield* Effect.promise(() => exchangeRes.json())) as {
            readonly token: string;
          };
          expect(exchanged.token.startsWith("grc_")).toBe(true);

          // Code must be single-use.
          const replayRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/mobile-exchange", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ code }),
              }),
            ),
          );
          expect(replayRes.status).toBe(401);

          const mobileMe = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/me", {
                headers: { authorization: `Bearer ${exchanged.token}` },
              }),
            ),
          );
          expect(mobileMe.status).toBe(200);

          // PKCE S256 mobile login + state verification + wrong-verifier rejection.
          const verifier = "verifier_secret_value_0123456789_abcdef";
          const challenge = NodeCrypto.createHash("sha256")
            .update(verifier, "utf8")
            .digest("base64url");
          const pkceState = "csrf_state_42";

          const pkceBadLoginRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://grace.local/api/auth/mobile-login?code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=${encodeURIComponent(pkceState)}`,
                {
                  headers: {
                    "remote-user": "katt",
                    "remote-name": "Katt",
                    "remote-groups": "music",
                  },
                },
              ),
            ),
          );
          expect(pkceBadLoginRes.status).toBe(200);
          const pkceBadHtml = yield* Effect.promise(() => pkceBadLoginRes.text());
          const pkceBadUrl = /grace:\/\/auth\/callback\?[^"']+/u.exec(pkceBadHtml)?.[0] ?? "";
          const pkceBadParams = new URL(pkceBadUrl).searchParams;
          expect(pkceBadParams.get("state")).toBe(pkceState);
          const badPkceCode = pkceBadParams.get("code") ?? "";

          const wrongVerifierRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/mobile-exchange", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  code: badPkceCode,
                  codeVerifier: "wrong_verifier",
                  state: pkceState,
                }),
              }),
            ),
          );
          expect(wrongVerifierRes.status).toBe(401);

          // PKCE S256 success path.
          const pkceLoginRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://grace.local/api/auth/mobile-login?code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=${encodeURIComponent(pkceState)}`,
                {
                  headers: {
                    "remote-user": "katt",
                    "remote-name": "Katt",
                    "remote-groups": "music",
                  },
                },
              ),
            ),
          );
          expect(pkceLoginRes.status).toBe(200);
          const pkceHtml = yield* Effect.promise(() => pkceLoginRes.text());
          const pkceUrl = /grace:\/\/auth\/callback\?[^"']+/u.exec(pkceHtml)?.[0] ?? "";
          const pkceCode = new URL(pkceUrl).searchParams.get("code") ?? "";

          const pkceExchangeRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/mobile-exchange", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  code: pkceCode,
                  label: "PKCE Phone",
                  codeVerifier: verifier,
                  state: pkceState,
                }),
              }),
            ),
          );
          expect(pkceExchangeRes.status).toBe(200);
          const pkceExchanged = (yield* Effect.promise(() => pkceExchangeRes.json())) as {
            readonly token: string;
          };
          expect(pkceExchanged.token.startsWith("grc_")).toBe(true);

          // POST /api/auth/logout revokes the presenting Bearer token.
          const logoutRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/logout", {
                method: "POST",
                headers: { authorization: `Bearer ${pkceExchanged.token}` },
              }),
            ),
          );
          expect(logoutRes.status).toBe(200);
          expect(yield* Effect.promise(() => logoutRes.json())).toEqual({ ok: true });

          const afterLogout = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/me", {
                headers: { authorization: `Bearer ${pkceExchanged.token}` },
              }),
            ),
          );
          expect(afterLogout.status).toBe(401);

          // POST /api/auth/pair issues a short 6-character single-use pairing code and pairUri.
          const pairRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/pair", {
                method: "POST",
                headers: { authorization: `Bearer ${exchanged.token}` },
              }),
            ),
          );
          expect(pairRes.status).toBe(200);
          const pair = yield* decodeMobilePairResponse(yield* Effect.promise(() => pairRes.json()));
          expect(pair.code).toMatch(
            /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{3}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{3}$/u,
          );
          expect(pair.pairUri).toContain("grace://pair?server=");
          expect(pair.pairUri).toContain(`code=${encodeURIComponent(pair.code)}`);

          // Exchange accepts lowercase without dash.
          const pairExchangeRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/mobile-exchange", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  code: pair.code.replace("-", "").toLowerCase(),
                  label: "Paired Device",
                }),
              }),
            ),
          );
          expect(pairExchangeRes.status).toBe(200);

          // Jellyfin-style Quick Connect flow: initiate -> poll (pending) -> approve -> poll (approved) -> replay expired.
          const deviceStartRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/device-code", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ label: "Pixel 9" }),
              }),
            ),
          );
          expect(deviceStartRes.status).toBe(200);
          const deviceCode = yield* decodeDeviceCodeResponse(
            yield* Effect.promise(() => deviceStartRes.json()),
          );
          expect(deviceCode.code).toMatch(
            /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{3}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{3}$/u,
          );

          const pendingPollRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/device-code/poll", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ secret: deviceCode.secret }),
              }),
            ),
          );
          expect(pendingPollRes.status).toBe(200);
          const pendingPoll = yield* decodeDeviceCodePollResponse(
            yield* Effect.promise(() => pendingPollRes.json()),
          );
          expect(pendingPoll.status).toBe("pending");

          const approveRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/device-code/approve", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${exchanged.token}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  code: deviceCode.code.replace("-", "").toLowerCase(),
                }),
              }),
            ),
          );
          expect(approveRes.status).toBe(200);
          const approvedBody = yield* decodeDeviceCodeApproveResponse(
            yield* Effect.promise(() => approveRes.json()),
          );
          expect(approvedBody.ok).toBe(true);
          expect(approvedBody.label).toBe("Pixel 9");

          const approvedPollRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/device-code/poll", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ secret: deviceCode.secret }),
              }),
            ),
          );
          expect(approvedPollRes.status).toBe(200);
          const approvedPoll = yield* decodeDeviceCodePollResponse(
            yield* Effect.promise(() => approvedPollRes.json()),
          );
          expect(approvedPoll.status).toBe("approved");
          expect(approvedPoll.token?.startsWith("grc_")).toBe(true);

          const replayPollRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/device-code/poll", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ secret: deviceCode.secret }),
              }),
            ),
          );
          expect(replayPollRes.status).toBe(410);

          // POST /api/auth/ws-ticket + single-use /api/ws?ticket=...
          const ticketRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/ws-ticket", {
                method: "POST",
                headers: { authorization: `Bearer ${exchanged.token}` },
              }),
            ),
          );
          expect(ticketRes.status).toBe(200);
          const wsTicket = yield* decodeWsTicketResponse(
            yield* Effect.promise(() => ticketRes.json()),
          );

          // Without a real WebSocket upgrade header, an authenticated /api/ws reaches 426 Upgrade Required.
          const wsWithTicket = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://grace.local/api/ws?ticket=${encodeURIComponent(wsTicket.ticket)}`,
              ),
            ),
          );
          expect(wsWithTicket.status).toBe(426);

          // Replaying the same ticket must fail with 401.
          const wsReplay = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(
                `http://grace.local/api/ws?ticket=${encodeURIComponent(wsTicket.ticket)}`,
              ),
            ),
          );
          expect(wsReplay.status).toBe(401);
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    ),
  );

  it.effect(
    "supports folded accent/stroke/apostrophe FTS5 search, WS ticket service, and FavoritesUpdated broadcasts",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const auth = yield* AuthService.AuthService;
        const hub = yield* SyncHub.SyncHub;

        const track = Track.make({
          id: TrackId.make("trk_folded_01"),
          title: "Đêm Café",
          artist: "O’Connor & Søren",
          album: "Łódź Große",
          durationMs: 180_000,
          sizeBytes: 12_000_000,
          codec: "flac",
          hasLyrics: false,
          updatedAtMs: 1_796_880_000_000,
        });
        yield* store.upsertTrack({ track, filePath: "folded/dem-cafe.flac" });

        expect(yield* store.searchTracks("dem")).toHaveLength(1);
        expect(yield* store.searchTracks("cafe")).toHaveLength(1);
        expect(yield* store.searchTracks("o'connor")).toHaveLength(1);
        expect(yield* store.searchTracks("O’Connor")).toHaveLength(1);
        expect(yield* store.searchTracks("soren")).toHaveLength(1);
        expect(yield* store.searchTracks("lodz")).toHaveLength(1);
        expect(yield* store.searchTracks("grosse")).toHaveLength(1);

        const user = yield* store.upsertUser({
          username: "danie",
          displayName: "Daniel",
          role: "admin",
        });
        const userIdentity = yield* decodeUserIdentity(user);
        const ticket = yield* auth.issueWsTicket(userIdentity);
        const consumedUser = yield* auth.consumeWsTicket(ticket.ticket);
        expect(consumedUser.id).toBe(userIdentity.id);

        const collected = yield* hub
          .streamForUser(userIdentity.id)
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* hub.publishFavorites(userIdentity.id, [track.id]);
        const messages = yield* Fiber.join(collected);
        expect(messages).toEqual([{ _tag: "FavoritesUpdated", trackIds: [track.id] }]);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "applies idempotent mutations, records listening history, and replays durable events",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer())),
        (webHandler) =>
          Effect.gen(function* () {
            const scanRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
            );
            expect(scanRes.status).toBe(200);
            const scan = yield* decodeScanSummary(yield* Effect.promise(() => scanRes.json()));

            const listRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/tracks")),
            );
            const list = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => listRes.json()),
            );
            const track = list.tracks[0];
            expect(track).toBeDefined();
            if (track === undefined) return;

            const favEnvelope = {
              version: 1,
              mutationId: "mut_fav_001",
              userId: "usr_danie",
              issuedAtMs: 1_796_880_000_000,
              mutation: {
                _tag: "Favorite",
                mutation: { _tag: "SetFavorite", trackId: track.id, favorite: true },
              },
            };

            const mut1Res = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/mutations", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(favEnvelope),
                }),
              ),
            );
            expect(mut1Res.status).toBe(200);
            const receipt1 = yield* decodeMutationReceipt(
              yield* Effect.promise(() => mut1Res.json()),
            );
            expect(receipt1.applied).toBe(true);
            expect(receipt1.cursor).toBeGreaterThan(scan.syncCursor);

            const mut2Res = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/mutations", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(favEnvelope),
                }),
              ),
            );
            expect(mut2Res.status).toBe(200);
            const receipt2 = yield* decodeMutationReceipt(
              yield* Effect.promise(() => mut2Res.json()),
            );
            expect(receipt2.applied).toBe(false);
            expect(receipt2.cursor).toBe(receipt1.cursor);

            const playRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/history/play", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    trackId: track.id,
                    positionMs: 42_000,
                    playedAtMs: 1_796_880_050_000,
                  }),
                }),
              ),
            );
            expect(playRes.status).toBe(200);

            const historyRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/history?limit=10")),
            );
            expect(historyRes.status).toBe(200);
            const history = yield* decodeListeningHistoryResponse(
              yield* Effect.promise(() => historyRes.json()),
            );
            expect(history.entries).toHaveLength(1);
            expect(history.entries[0]?.trackId).toBe(track.id);
            expect(history.entries[0]?.lastPositionMs).toBe(42_000);
            expect(history.entries[0]?.playCount).toBe(1);

            const eventsRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/sync/events?cursor=${scan.syncCursor}`),
              ),
            );
            expect(eventsRes.status).toBe(200);
            const feed = yield* decodeSyncEventsResponse(
              yield* Effect.promise(() => eventsRes.json()),
            );
            expect(feed.events.map((e) => e._tag)).toEqual(["FavoritesChanged", "HistoryChanged"]);
            expect(feed.serverMaxCursor).toBe(feed.cursor);
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect(
    "serves cover variants, conditional 304 JSON, coalesced QueueChanged sync events, and Subsonic XML/scrobble/opus",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer())),
        (webHandler) =>
          Effect.gen(function* () {
            const scanRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
            );
            expect(scanRes.status).toBe(200);
            const scan = yield* decodeScanSummary(yield* Effect.promise(() => scanRes.json()));

            const listRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/tracks")),
            );
            const list = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => listRes.json()),
            );
            const track = list.tracks[0];
            expect(track).toBeDefined();
            if (track === undefined) return;

            // Cover variants: WebP + JPEG fallback + snapped width + HEAD + 304.
            expect(track.coverHash).toBeDefined();
            if (track.coverHash !== undefined) {
              const headRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/covers/${track.coverHash}?w=128`, {
                    method: "HEAD",
                    headers: { accept: "image/webp" },
                  }),
                ),
              );
              expect(headRes.status).toBe(200);
              expect(headRes.headers.get("content-type")).toBe("image/webp");
              expect(headRes.headers.get("vary")).toBe("Accept");
              expect(headRes.headers.get("etag")).toBe(`"${track.coverHash}-w128-webp"`);
              expect((yield* Effect.promise(() => headRes.arrayBuffer())).byteLength).toBe(0);

              const jpegRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/covers/${track.coverHash}?w=200`, {
                    headers: { accept: "image/png" },
                  }),
                ),
              );
              expect(jpegRes.status).toBe(200);
              expect(jpegRes.headers.get("content-type")).toBe("image/jpeg");
              expect(jpegRes.headers.get("vary")).toBe("Accept");
              expect(jpegRes.headers.get("etag")).toBe(`"${track.coverHash}-w256-jpeg"`);

              const subCoverRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://grace.local/rest/getCoverArt?id=${track.coverHash}&size=128`,
                    { headers: { accept: "image/webp" } },
                  ),
                ),
              );
              expect(subCoverRes.status).toBe(200);
              expect(subCoverRes.headers.get("content-type")).toBe("image/webp");
              expect(subCoverRes.headers.get("vary")).toBe("Accept");
            }

            // Conditional 304 on /api/stats, /api/favorites, /api/queue, /api/history.
            for (const endpoint of ["/api/stats", "/api/favorites", "/api/queue", "/api/history"]) {
              const firstRes = yield* Effect.promise(() =>
                webHandler.handler(new Request(`http://grace.local${endpoint}`)),
              );
              expect(firstRes.status).toBe(200);
              expect(firstRes.headers.get("cache-control")).toBe("private, no-cache");
              const etag = firstRes.headers.get("etag") ?? "";
              expect(etag.length).toBeGreaterThan(0);

              const notModRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local${endpoint}`, {
                    headers: { "if-none-match": etag },
                  }),
                ),
              );
              expect(notModRes.status).toBe(304);
              expect((yield* Effect.promise(() => notModRes.arrayBuffer())).byteLength).toBe(0);
            }

            // Queue PUT 5 times -> listSyncEvents coalesces to the latest QueueChanged snapshot.
            for (let step = 1; step <= 5; step += 1) {
              const putRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/queue", {
                    method: "PUT",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                      trackIds: [track.id],
                      currentIndex: 0,
                      positionMs: step * 1_000,
                      isPlaying: true,
                    }),
                  }),
                ),
              );
              expect(putRes.status).toBe(200);
            }

            const coalescedRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/sync/events?cursor=${scan.syncCursor}`),
              ),
            );
            expect(coalescedRes.status).toBe(200);
            const coalescedFeed = yield* decodeSyncEventsResponse(
              yield* Effect.promise(() => coalescedRes.json()),
            );
            const queueEvents = coalescedFeed.events.filter((ev) => ev._tag === "QueueChanged");
            expect(queueEvents).toHaveLength(1);
            if (queueEvents[0]?._tag === "QueueChanged") {
              expect(queueEvents[0].queue.positionMs).toBe(5_000);
              expect(queueEvents[0].queue.revision).toBe(5);
            }
            expect(coalescedFeed.cursor).toBe(coalescedFeed.serverMaxCursor);

            // Subsonic f=xml serialization for getSong, getArtists, getAlbumList2, getPlayQueue.
            const xmlSongRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/rest/getSong?f=xml&id=${track.id}`),
              ),
            );
            expect(xmlSongRes.status).toBe(200);
            expect(xmlSongRes.headers.get("content-type")).toContain("application/xml");
            const xmlSong = yield* Effect.promise(() => xmlSongRes.text());
            expect(xmlSong).toContain(`<song id="${track.id}"`);
            expect(xmlSong).toContain(`title="${track.title}"`);

            const xmlArtistsRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/rest/getArtists?f=xml")),
            );
            const xmlArtists = yield* Effect.promise(() => xmlArtistsRes.text());
            expect(xmlArtists).toContain("<artists>");
            expect(xmlArtists).toContain("<artist ");

            const xmlQueueRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/rest/getPlayQueue?f=xml")),
            );
            const xmlQueue = yield* Effect.promise(() => xmlQueueRes.text());
            expect(xmlQueue).toContain("<playQueue ");
            expect(xmlQueue).toContain(`<entry id="${track.id}"`);

            // Subsonic scrobble -> records play in listening history.
            const scrobbleRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://grace.local/rest/scrobble?f=xml&id=${track.id}&time=1796880099000`,
                ),
              ),
            );
            expect(scrobbleRes.status).toBe(200);
            expect(yield* Effect.promise(() => scrobbleRes.text())).toContain('status="ok"');

            const histRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/history?limit=10")),
            );
            const hist = yield* decodeListeningHistoryResponse(
              yield* Effect.promise(() => histRes.json()),
            );
            expect(hist.entries).toHaveLength(1);
            expect(hist.entries[0]?.trackId).toBe(track.id);
            expect(hist.entries[0]?.lastPlayedAtMs).toBe(1_796_880_099_000);

            // Subsonic stream with format=opus&maxBitRate=128.
            const subOpusRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://grace.local/rest/stream?id=${track.id}&format=opus&maxBitRate=128`,
                ),
              ),
            );
            expect(subOpusRes.status).toBe(200);
            expect(subOpusRes.headers.get("content-type")).toBe("audio/ogg");
            const subOpusBytes = new Uint8Array(
              yield* Effect.promise(() => subOpusRes.arrayBuffer()),
            );
            expect(String.fromCharCode(...subOpusBytes.subarray(0, 4))).toBe("OggS");

            // Uncached Opus HEAD returns 200 immediately without transcoding; satisfiable multi-range returns 200 full body.
            const uncachedHeadRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://grace.local/api/tracks/${track.id}/stream?format=opus&bitrate=96`,
                  { method: "HEAD" },
                ),
              ),
            );
            expect(uncachedHeadRes.status).toBe(200);
            expect(uncachedHeadRes.headers.get("content-type")).toBe("audio/ogg");
            expect(uncachedHeadRes.headers.get("accept-ranges")).toBe("bytes");
            expect(uncachedHeadRes.headers.get("etag")).toBeTruthy();

            const multiRangeRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${track.id}/stream`, {
                  headers: { range: "bytes=0-15, 32-47" },
                }),
              ),
            );
            expect(multiRangeRes.status).toBe(200);
            expect((yield* Effect.promise(() => multiRangeRes.arrayBuffer())).byteLength).toBe(
              track.sizeBytes,
            );
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect("skips reading unchanged FLAC files completely on no-op rescans", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* realFs.makeTempDirectoryScoped({ prefix: "grace-noop-scan-" });
      const fixtures = yield* realFs.readDirectory(FIXTURES_TRACKS_DIR);
      for (const name of fixtures) {
        const src = path.join(FIXTURES_TRACKS_DIR, name);
        const info = yield* realFs.stat(src);
        if (info.type === "File") {
          yield* realFs.copyFile(src, path.join(tmpDir, name));
        }
      }

      let flacOpenCount = 0;
      let flacReadFileCount = 0;
      const spyFs: FileSystem.FileSystem = {
        ...realFs,
        open: (filePath, options) => {
          if (filePath.endsWith(".flac")) flacOpenCount += 1;
          return realFs.open(filePath, options);
        },
        readFile: (filePath) => {
          if (filePath.endsWith(".flac")) flacReadFileCount += 1;
          return realFs.readFile(filePath);
        },
      };

      const scannerTestLayer = LibraryScanner.layer.pipe(
        Layer.provideMerge(AudioMuseClient.layer),
        Layer.provideMerge(LibraryStore.layer),
        Layer.provideMerge(
          Sqlite.makeLayer(
            { open: (options) => SqliteClient.make(options) },
            { filename: ":memory:", backgroundMaintenance: false },
          ),
        ),
        Layer.provideMerge(Reactivity.layer),
        Layer.provideMerge(
          Layer.succeed(ServerConfig.ServerConfig, {
            host: "127.0.0.1",
            port: 0,
            unixSocket: Option.none(),
            dbPath: ":memory:",
            musicDir: tmpDir,
            webDistDir: Option.none(),
            version: "0.1.0-test",
            trustProxyAuth: true,
            adminGroups: ["admins"],
            devUser: Option.some("danie"),
            scanOnStart: false,
            scanIntervalSec: 0,
            audioMuseUrl: Option.none(),
            audioMuseApiToken: Option.none(),
            subsonicServiceUser: Option.none(),
            subsonicServicePassword: Option.none(),
          }),
        ),
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, spyFs)),
        Layer.provideMerge(BunServices.layer),
      );

      yield* Effect.gen(function* () {
        const scanner = yield* LibraryScanner.LibraryScanner;
        const firstScan = yield* scanner.scanNow();
        expect(firstScan.indexedTracks).toBe(2);
        expect(flacOpenCount).toBe(2);
        expect(flacReadFileCount).toBe(0);

        flacOpenCount = 0;
        flacReadFileCount = 0;
        const secondScan = yield* scanner.scanNow();
        expect(secondScan.indexedTracks).toBe(0);
        expect(secondScan.removedTracks).toBe(0);
        expect(flacOpenCount).toBe(0);
        expect(flacReadFileCount).toBe(0);
      }).pipe(Effect.provide(scannerTestLayer));
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "preserves play position on Subsonic scrobble, rejects missing tracks, and scopes/coalesces sync events",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const danie = yield* store.upsertUser({
          username: "danie",
          displayName: "Daniel",
          role: "admin",
        });
        const katt = yield* store.upsertUser({
          username: "katt",
          displayName: "Katt",
          role: "member",
        });

        const trackA = sampleTrack;
        const trackB = Track.make({
          ...sampleTrack,
          id: TrackId.make("trk_second_note"),
          title: "Second Note",
        });

        const baseCursor = yield* store.upsertTrack({
          track: trackA,
          filePath: "01-grace-note.flac",
        });
        yield* store.upsertTrack({ track: trackA, filePath: "01-grace-note.flac" });
        yield* store.upsertTrack({ track: trackB, filePath: "02-second-note.flac" });
        yield* store.removeTrackById(trackB.id);

        yield* store.setFavorite(danie.id, trackA.id, true);
        yield* store.setFavorite(danie.id, trackA.id, false);
        yield* store.setFavorite(danie.id, trackA.id, true);

        const danieFeedBeforeKatt = yield* store.listSyncEvents(danie.id, baseCursor - 1, 50);
        expect(danieFeedBeforeKatt.events.map((ev) => ev._tag)).toEqual([
          "TrackUpserted",
          "TrackRemoved",
          "FavoritesChanged",
        ]);
        const danieMaxBeforeKatt = danieFeedBeforeKatt.serverMaxCursor;
        expect(yield* store.getUserSyncCursor(danie.id)).toBe(danieMaxBeforeKatt);

        // Another user's private events must not advance danie's serverMaxCursor.
        yield* store.setFavorite(katt.id, trackA.id, true);
        const danieFeedAfterKatt = yield* store.listSyncEvents(danie.id, danieMaxBeforeKatt, 50);
        expect(danieFeedAfterKatt.events).toHaveLength(0);
        expect(danieFeedAfterKatt.serverMaxCursor).toBe(danieMaxBeforeKatt);
        expect(yield* store.getUserSyncCursor(danie.id)).toBe(danieMaxBeforeKatt);
        expect(yield* store.getUserSyncCursor(katt.id)).toBeGreaterThan(danieMaxBeforeKatt);

        // Preserving position on Subsonic scrobble without erasing saved positionMs,
        // and coalescing HistoryChanged events per (user_id, entity_id).
        const historyCursorBase = yield* store.getUserSyncCursor(danie.id);
        yield* store.recordPlay(danie.id, {
          trackId: trackA.id,
          positionMs: 42_000,
          playedAtMs: 1_796_880_050_000,
        });
        const latestTrackAPlay = yield* store.recordPlay(
          danie.id,
          {
            trackId: trackA.id,
            positionMs: 0,
            playedAtMs: 1_796_880_099_000,
          },
          { preservePosition: true },
        );
        const latestTrackBPlay = yield* store.recordPlay(danie.id, {
          trackId: trackB.id,
          positionMs: 12_000,
          playedAtMs: 1_796_880_120_000,
        });
        yield* store.recordPlay(katt.id, {
          trackId: trackA.id,
          positionMs: 5_000,
          playedAtMs: 1_796_880_130_000,
        });

        const coalescedHistoryFeed = yield* store.listSyncEvents(danie.id, historyCursorBase, 50);
        const historyEvents = coalescedHistoryFeed.events.filter(
          (ev) => ev._tag === "HistoryChanged",
        );
        expect(historyEvents).toHaveLength(2);
        expect(historyEvents[0]?.cursor).toBe(latestTrackAPlay.cursor);
        if (historyEvents[0]?._tag === "HistoryChanged") {
          expect(historyEvents[0].entry.trackId).toBe(trackA.id);
          expect(historyEvents[0].entry.playCount).toBe(2);
        }
        expect(historyEvents[1]?.cursor).toBe(latestTrackBPlay.cursor);
        if (historyEvents[1]?._tag === "HistoryChanged") {
          expect(historyEvents[1].entry.trackId).toBe(trackB.id);
          expect(historyEvents[1].entry.playCount).toBe(1);
        }

        const history = yield* store.listHistory(danie.id, 10);
        expect(history).toHaveLength(2);
        const histA = history.find((entry) => entry.trackId === trackA.id);
        expect(histA?.lastPositionMs).toBe(42_000);
        expect(histA?.playCount).toBe(2);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "rejects Subsonic scrobble for nonexistent tracks and preserves existing position over HTTP",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer())),
        (webHandler) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
            );
            const listRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/tracks")),
            );
            const list = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => listRes.json()),
            );
            const track = list.tracks[0];
            expect(track).toBeDefined();
            if (track === undefined) return;

            const missingScrobble = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/rest/scrobble?f=json&id=trk_does_not_exist"),
              ),
            );
            expect(missingScrobble.status).toBe(200);
            const missingPayload = (yield* Effect.promise(() => missingScrobble.json())) as {
              readonly "subsonic-response": {
                readonly status: string;
                readonly error?: { readonly code: number };
              };
            };
            expect(missingPayload["subsonic-response"].status).toBe("failed");
            expect(missingPayload["subsonic-response"].error?.code).toBe(70);

            yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/history/play", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    trackId: track.id,
                    positionMs: 55_500,
                    playedAtMs: 1_796_880_050_000,
                  }),
                }),
              ),
            );
            const okScrobble = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://grace.local/rest/scrobble?f=json&id=${track.id}&time=1796880099000`,
                ),
              ),
            );
            expect(okScrobble.status).toBe(200);
            const histRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/history?limit=10")),
            );
            const hist = yield* decodeListeningHistoryResponse(
              yield* Effect.promise(() => histRes.json()),
            );
            expect(hist.entries[0]?.lastPositionMs).toBe(55_500);
            expect(hist.entries[0]?.playCount).toBe(2);
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect("enforces case-sensitive OpenSubsonic p= password verification", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-subsonic-auth-" });
      const dbPath = path.join(tmpDir, "grace.sqlite");

      const sqliteLayer = Sqlite.makeLayer(
        { open: (options) => SqliteClient.make(options) },
        { filename: dbPath, backgroundMaintenance: false },
      );
      const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
        host: "127.0.0.1",
        port: 0,
        unixSocket: Option.none(),
        dbPath,
        musicDir: FIXTURES_TRACKS_DIR,
        webDistDir: Option.none(),
        version: "0.1.0-test",
        trustProxyAuth: false,
        adminGroups: ["admins"],
        devUser: Option.none(),
        scanOnStart: false,
        scanIntervalSec: 0,
        audioMuseUrl: Option.none(),
        audioMuseApiToken: Option.none(),
        subsonicServiceUser: Option.none(),
        subsonicServicePassword: Option.none(),
      });

      const servicesLayer = LibraryStore.layer.pipe(
        Layer.provideMerge(sqliteLayer),
        Layer.provideMerge(Reactivity.layer),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(BunServices.layer),
      );

      yield* Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        yield* store.upsertUser({
          username: "katt",
          displayName: "Katt",
          role: "member",
          subsonicPassword: "MixedCasePassword123",
        });
      }).pipe(Effect.provide(servicesLayer));

      const routerLayer = Main.router.pipe(
        Layer.provideMerge(
          Sqlite.makeLayer(
            { open: (options) => SqliteClient.make(options) },
            { filename: dbPath, backgroundMaintenance: false },
          ),
        ),
        Layer.provideMerge(Reactivity.layer),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(Layer.merge(HttpServer.layerServices, BunServices.layer)),
      );

      yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routerLayer)),
        (webHandler) =>
          Effect.gen(function* () {
            const exactRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/rest/ping?f=json&u=katt&p=MixedCasePassword123"),
              ),
            );
            expect(exactRes.status).toBe(200);
            const exactJson = (yield* Effect.promise(() => exactRes.json())) as {
              readonly "subsonic-response": { readonly status: string };
            };
            expect(exactJson["subsonic-response"].status).toBe("ok");

            const wrongCaseRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/rest/ping?f=json&u=katt&p=mixedcasepassword123"),
              ),
            );
            expect(wrongCaseRes.status).toBe(200);
            const wrongCaseJson = (yield* Effect.promise(() => wrongCaseRes.json())) as {
              readonly "subsonic-response": {
                readonly status: string;
                readonly error?: { readonly code: number };
              };
            };
            expect(wrongCaseJson["subsonic-response"].status).toBe("failed");
            expect(wrongCaseJson["subsonic-response"].error?.code).toBe(40);

            const encExact = `enc:${Buffer.from("MixedCasePassword123", "utf8").toString("hex")}`;
            const encExactRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/rest/ping?f=json&u=katt&p=${encExact}`),
              ),
            );
            const encExactJson = (yield* Effect.promise(() => encExactRes.json())) as {
              readonly "subsonic-response": { readonly status: string };
            };
            expect(encExactJson["subsonic-response"].status).toBe("ok");

            const encWrongCase = `enc:${Buffer.from("mixedcasepassword123", "utf8").toString("hex")}`;
            const encWrongCaseRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/rest/ping?f=json&u=katt&p=${encWrongCase}`),
              ),
            );
            const encWrongCaseJson = (yield* Effect.promise(() => encWrongCaseRes.json())) as {
              readonly "subsonic-response": {
                readonly status: string;
                readonly error?: { readonly code: number };
              };
            };
            expect(encWrongCaseJson["subsonic-response"].status).toBe("failed");
            expect(encWrongCaseJson["subsonic-response"].error?.code).toBe(40);
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("expires verifiedUsersCache after 60s TTL and invalidates on user mutation", () =>
    Effect.gen(function* () {
      let getUserCalls = 0;
      const baseStoreLayer = LibraryStore.layer.pipe(
        Layer.provideMerge(
          Sqlite.makeLayer(
            { open: (options) => SqliteClient.make(options) },
            { filename: ":memory:", backgroundMaintenance: false },
          ),
        ),
        Layer.provideMerge(Reactivity.layer),
      );

      const spyStoreLayer = Layer.effect(
        LibraryStore.LibraryStore,
        Effect.gen(function* () {
          const inner = yield* LibraryStore.LibraryStore;
          return LibraryStore.LibraryStore.of({
            ...inner,
            getUserByUsername: (username) => {
              getUserCalls += 1;
              return inner.getUserByUsername(username);
            },
          });
        }),
      ).pipe(Layer.provideMerge(baseStoreLayer));

      const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
        host: "127.0.0.1",
        port: 0,
        unixSocket: Option.none(),
        dbPath: ":memory:",
        musicDir: FIXTURES_TRACKS_DIR,
        webDistDir: Option.none(),
        version: "0.1.0-test",
        trustProxyAuth: true,
        adminGroups: ["admins"],
        devUser: Option.none(),
        scanOnStart: false,
        scanIntervalSec: 0,
        audioMuseUrl: Option.none(),
        audioMuseApiToken: Option.none(),
        subsonicServiceUser: Option.none(),
        subsonicServicePassword: Option.none(),
      });

      const testLayer = AuthService.layer.pipe(
        Layer.provideMerge(spyStoreLayer),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(BunServices.layer),
      );

      yield* Effect.gen(function* () {
        const auth = yield* AuthService.AuthService;
        const store = yield* LibraryStore.LibraryStore;
        const req = HttpServerRequest.fromWeb(
          new Request("http://grace.local/api/me", {
            headers: {
              "remote-user": "katt",
              "remote-name": "Katt",
              "remote-groups": "music",
            },
          }),
        );

        yield* auth.authenticateRequest(req);
        expect(getUserCalls).toBe(1);

        yield* TestClock.adjust("30 seconds");
        yield* auth.authenticateRequest(req);
        expect(getUserCalls).toBe(1);

        yield* TestClock.adjust("31 seconds");
        yield* auth.authenticateRequest(req);
        expect(getUserCalls).toBe(2);

        yield* store.upsertUser({
          username: "katt",
          displayName: "Katt",
          role: "member",
        });
        yield* auth.authenticateRequest(req);
        expect(getUserCalls).toBe(3);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it("emits zero startMs and endMs for every plain unsynced lyric line", () => {
    const doc = LyricsParser.parseLyricsByFormat(
      TrackId.make("trk_plain_01"),
      "plain",
      "First line of verse\n\nSecond line of verse\r\nThird line of chorus\n",
    );
    expect(doc.format).toBe("plain");
    expect(doc.lines).toHaveLength(3);
    for (const line of doc.lines) {
      expect(line.startMs).toBe(0);
      expect(line.endMs).toBe(0);
      expect(line.words).toEqual([]);
    }
  });

  it.effect(
    "backfills null audio_updated_at_ms on existing databases and detects size-only audio edits without advancing on sidecar edits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-audio-updated-" });
        const dbPath = path.join(tmpDir, "grace.sqlite");
        const musicDir = path.join(tmpDir, "music");
        yield* fs.makeDirectory(musicDir, { recursive: true });

        // Simulate a legacy DB that has tracks rows with NULL audio_updated_at_ms.
        const sqliteOnlyLayer = Sqlite.makeLayer(
          { open: (options) => SqliteClient.make(options) },
          { filename: dbPath, backgroundMaintenance: false },
        ).pipe(Layer.provideMerge(Reactivity.layer), Layer.provideMerge(BunServices.layer));

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO tracks (
              id, title, artist, album, duration_ms, size_bytes, codec,
              has_lyrics, file_path, mtime_ms, updated_at_ms
            ) VALUES
              ('trk_legacy_mtime', 'Legacy Mtime', 'Artist', 'Album', 1000, 500, 'flac', 0, 'legacy1.flac', 1700000001000, 1700000009999),
              ('trk_legacy_nomtime', 'Legacy NoMtime', 'Artist', 'Album', 1000, 500, 'flac', 0, 'legacy2.flac', 0, 1700000005555)
          `;
        }).pipe(Effect.provide(sqliteOnlyLayer));

        const reopenedStoreLayer = LibraryStore.layer.pipe(
          Layer.provideMerge(
            Sqlite.makeLayer(
              { open: (options) => SqliteClient.make(options) },
              { filename: dbPath, backgroundMaintenance: false },
            ),
          ),
          Layer.provideMerge(Reactivity.layer),
          Layer.provideMerge(BunServices.layer),
        );

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const legacyMtime = yield* store.getTrack(TrackId.make("trk_legacy_mtime"));
          const legacyNoMtime = yield* store.getTrack(TrackId.make("trk_legacy_nomtime"));
          expect(Option.isSome(legacyMtime)).toBe(true);
          expect(Option.isSome(legacyNoMtime)).toBe(true);
          if (Option.isSome(legacyMtime)) {
            expect(legacyMtime.value.audioUpdatedAtMs).toBe(1_700_000_001_000);
          }
          if (Option.isSome(legacyNoMtime)) {
            expect(legacyNoMtime.value.audioUpdatedAtMs).toBe(1_700_000_005_555);
          }
        }).pipe(Effect.provide(reopenedStoreLayer));

        // Now verify size-only audio edits (same mtimeMs, changed sizeBytes) vs sidecar edits.
        const flacPath = path.join(musicDir, "01-grace-note.flac");
        const sidecarPath = path.join(musicDir, "01-grace-note.lrc");
        yield* fs.copyFile(path.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"), flacPath);
        const pinnedTimeSec = 1_700_000_010;
        NodeFS.utimesSync(flacPath, pinnedTimeSec, pinnedTimeSec);

        const scannerLayer = makeTestServicesLayer({ musicDir });
        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const first = yield* scanner.scanNow();
          expect(first.indexedTracks).toBe(1);
          const initial = (yield* store.searchTracks(""))[0]!;
          const originalStat = NodeFS.statSync(flacPath);
          const initialAudioUpdatedAt = initial.audioUpdatedAtMs!;

          // Append trailing bytes while restoring exact original mtimeMs.
          const origBytes = yield* fs.readFile(flacPath);
          const grown = new Uint8Array(origBytes.length + 128);
          grown.set(origBytes);
          yield* fs.writeFile(flacPath, grown);
          NodeFS.utimesSync(flacPath, pinnedTimeSec, pinnedTimeSec);
          expect(Math.trunc(NodeFS.statSync(flacPath).mtimeMs)).toBe(
            Math.trunc(originalStat.mtimeMs),
          );
          expect(NodeFS.statSync(flacPath).size).toBe(originalStat.size + 128);

          const afterSizeChange = yield* scanner.scanNow();
          expect(afterSizeChange.indexedTracks).toBe(1);
          expect(afterSizeChange.skippedUnchanged).toBe(0);

          const updatedOpt = yield* store.getTrack(initial.id);
          expect(Option.isSome(updatedOpt)).toBe(true);
          if (Option.isSome(updatedOpt)) {
            expect(updatedOpt.value.sizeBytes).toBe(originalStat.size + 128);
            expect(updatedOpt.value.audioUpdatedAtMs).toBeGreaterThan(initialAudioUpdatedAt);

            // Sidecar edit with unchanged audio mtimeMs and sizeBytes must preserve audioUpdatedAtMs.
            const bumpedAudioUpdatedAt = updatedOpt.value.audioUpdatedAtMs!;
            yield* TestClock.adjust("10 millis");
            yield* fs.writeFileString(sidecarPath, "[00:00.50]Sidecar line\n");
            const afterSidecar = yield* scanner.scanNow();
            expect(afterSidecar.indexedTracks).toBe(1);

            const afterSidecarTrack = yield* store.getTrack(initial.id);
            expect(Option.isSome(afterSidecarTrack)).toBe(true);
            if (Option.isSome(afterSidecarTrack)) {
              expect(afterSidecarTrack.value.hasLyrics).toBe(true);
              expect(afterSidecarTrack.value.audioUpdatedAtMs).toBe(bumpedAudioUpdatedAt);
            }
          }
        }).pipe(Effect.provide(scannerLayer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "scans libraries exceeding SCAN_BATCH_SIZE in bounded batches with exact summary metrics",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-batch-scan-" });
        const srcFlac = path.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac");
        const srcFolderFlac = path.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac");
        yield* fs.copyFile(
          path.join(FIXTURES_TRACKS_DIR, "cover.png"),
          path.join(tmpDir, "cover.png"),
        );

        const totalFiles = 40;
        for (let i = 1; i <= totalFiles; i += 1) {
          const name = `${String(i).padStart(2, "0")}-track.flac`;
          yield* fs.copyFile(i % 2 === 0 ? srcFlac : srcFolderFlac, path.join(tmpDir, name));
        }
        yield* fs.writeFileString(path.join(tmpDir, "01-track.lrc"), "[00:00.00]Batch line 1\n");
        yield* fs.writeFileString(path.join(tmpDir, "35-track.txt"), "Plain batch lyric\n");

        const layer = makeTestServicesLayer({ musicDir: tmpDir });
        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const first = yield* scanner.scanNow();
          expect(first.scannedFiles).toBe(totalFiles);
          expect(first.indexedTracks).toBe(totalFiles);
          expect(first.skippedUnchanged).toBe(0);
          expect(first.removedTracks).toBe(0);
          expect(first.lyricsIndexed).toBe(2);
          // 20 tracks with embedded covers + 1 folder cover extracted once across batches.
          expect(first.coversExtracted).toBe(21);

          const stats1 = yield* store.stats();
          expect(stats1.trackCount).toBe(totalFiles);

          const second = yield* scanner.scanNow();
          expect(second.scannedFiles).toBe(totalFiles);
          expect(second.indexedTracks).toBe(0);
          expect(second.skippedUnchanged).toBe(totalFiles);

          // Remove two tracks (one from batch 1, one from batch 2) and verify cleanup.
          yield* fs.remove(path.join(tmpDir, "02-track.flac"));
          yield* fs.remove(path.join(tmpDir, "38-track.flac"));
          const third = yield* scanner.scanNow();
          expect(third.scannedFiles).toBe(totalFiles - 2);
          expect(third.skippedUnchanged).toBe(totalFiles - 2);
          expect(third.removedTracks).toBe(2);

          const stats3 = yield* store.stats();
          expect(stats3.trackCount).toBe(totalFiles - 2);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "scopes GET /api/sync serverMaxCursor per user so another user's private events do not advance it",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            makeTestHttpLayer({ trustProxyAuth: true, devUser: Option.none() }),
          ),
        ),
        (webHandler) =>
          Effect.gen(function* () {
            const adminHeaders = {
              "remote-user": "danie",
              "remote-name": "Daniel",
              "remote-groups": "admins",
            };
            const kattHeaders = {
              "remote-user": "katt",
              "remote-name": "Katt",
              "remote-groups": "music",
            };

            const scanRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/scan", {
                  method: "POST",
                  headers: adminHeaders,
                }),
              ),
            );
            expect(scanRes.status).toBe(200);
            const scan = yield* decodeScanSummary(yield* Effect.promise(() => scanRes.json()));

            const tracksRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/tracks", { headers: adminHeaders }),
              ),
            );
            const tracks = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => tracksRes.json()),
            );
            const trackId = tracks.tracks[0]!.id;

            // Another user (katt) generates private favorite + queue sync events after the scan.
            const favRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${trackId}/favorite`, {
                  method: "PUT",
                  headers: kattHeaders,
                }),
              ),
            );
            expect(favRes.status).toBe(200);

            const kattQueueRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue", {
                  method: "PUT",
                  headers: { ...kattHeaders, "content-type": "application/json" },
                  body: JSON.stringify({
                    trackIds: [trackId],
                    currentIndex: 0,
                    positionMs: 1_500,
                    isPlaying: true,
                  }),
                }),
              ),
            );
            expect(kattQueueRes.status).toBe(200);

            const danieSyncRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/sync?cursor=0&limit=50", {
                  headers: adminHeaders,
                }),
              ),
            );
            expect(danieSyncRes.status).toBe(200);
            const danieDelta = yield* decodeSyncDeltaResponse(
              yield* Effect.promise(() => danieSyncRes.json()),
            );
            expect(danieDelta.cursor).toBe(scan.syncCursor);
            expect(danieDelta.serverMaxCursor).toBe(scan.syncCursor);

            const kattSyncRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/sync?cursor=0&limit=50", {
                  headers: kattHeaders,
                }),
              ),
            );
            expect(kattSyncRes.status).toBe(200);
            const kattDelta = yield* decodeSyncDeltaResponse(
              yield* Effect.promise(() => kattSyncRes.json()),
            );
            expect(kattDelta.cursor).toBe(scan.syncCursor);
            expect(kattDelta.serverMaxCursor).toBeGreaterThan(scan.syncCursor);

            // GET /api/stats must also scope syncCursor per authenticated user and avoid ETag collisions.
            const danieStatsRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/stats", { headers: adminHeaders }),
              ),
            );
            expect(danieStatsRes.status).toBe(200);
            const danieStats = yield* decodeLibraryStats(
              yield* Effect.promise(() => danieStatsRes.json()),
            );
            expect(danieStats.syncCursor).toBe(scan.syncCursor);

            const kattStatsRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/stats", { headers: kattHeaders }),
              ),
            );
            expect(kattStatsRes.status).toBe(200);
            const kattStats = yield* decodeLibraryStats(
              yield* Effect.promise(() => kattStatsRes.json()),
            );
            expect(kattStats.syncCursor).toBeGreaterThan(scan.syncCursor);
            expect(danieStatsRes.headers.get("etag")).not.toBe(kattStatsRes.headers.get("etag"));
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect(
    "supports compact playback-state updates via HTTP, durable mutations, and WebSocket with membershipRevision and stale-revision protection",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer())),
        (webHandler) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
            );
            const listRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/tracks")),
            );
            const list = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => listRes.json()),
            );
            const trackA = list.tracks[0]!;
            const trackB = list.tracks[1]!;

            // Initial state update before any queue exists -> 409 mismatch.
            const emptyStateRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue/state", {
                  method: "PATCH",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    baseRevision: 0,
                    currentIndex: 0,
                    positionMs: 100,
                    isPlaying: true,
                  }),
                }),
              ),
            );
            expect(emptyStateRes.status).toBe(409);

            // ReplaceQueue creates row with revision=1, membershipRevision=1.
            const put1Res = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue", {
                  method: "PUT",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    trackIds: [trackA.id, trackB.id],
                    currentIndex: 0,
                    positionMs: 500,
                    isPlaying: true,
                  }),
                }),
              ),
            );
            expect(put1Res.status).toBe(200);
            const q1 = yield* decodePlaybackQueueState(yield* Effect.promise(() => put1Res.json()));
            expect(q1.revision).toBe(1);
            expect(q1.membershipRevision).toBe(1);

            // PUT /api/queue with identical trackIds increments revision=2, preserves membershipRevision=1.
            const put2Res = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue", {
                  method: "PUT",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    trackIds: [trackA.id, trackB.id],
                    currentIndex: 0,
                    positionMs: 1_000,
                    isPlaying: true,
                  }),
                }),
              ),
            );
            const q2 = yield* decodePlaybackQueueState(yield* Effect.promise(() => put2Res.json()));
            expect(q2.revision).toBe(2);
            expect(q2.membershipRevision).toBe(1);

            const q2StatsRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/stats")),
            );
            const q2Stats = yield* decodeLibraryStats(
              yield* Effect.promise(() => q2StatsRes.json()),
            );

            // PATCH /api/queue/state matching membershipRevision=1 succeeds, increments revision=3, keeps membershipRevision=1, and returns compact patch (no trackIds).
            const patchRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue/state", {
                  method: "PATCH",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    baseRevision: 1,
                    currentIndex: 1,
                    positionMs: 2_500,
                    isPlaying: false,
                  }),
                }),
              ),
            );
            expect(patchRes.status).toBe(200);
            const patchText = yield* Effect.promise(() => patchRes.text());
            expect(Buffer.byteLength(patchText, "utf8")).toBeLessThan(300);
            const patchJson = JSON.parse(patchText) as Record<string, unknown>;
            expect("trackIds" in patchJson).toBe(false);
            const q3 = yield* decodePlaybackQueueStatePatch(patchJson);
            expect(q3.revision).toBe(3);
            expect(q3.membershipRevision).toBe(1);
            expect(q3.currentIndex).toBe(1);
            expect(q3.positionMs).toBe(2_500);
            expect(q3.isPlaying).toBe(false);

            // PUT /api/queue/state matching revision=3 succeeds -> revision=4, membershipRevision=1, compact patch.
            const putStateRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue/state", {
                  method: "PUT",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    baseRevision: 3,
                    currentIndex: 0,
                    positionMs: 3_200,
                    isPlaying: true,
                  }),
                }),
              ),
            );
            expect(putStateRes.status).toBe(200);
            const putStateText = yield* Effect.promise(() => putStateRes.text());
            expect(Buffer.byteLength(putStateText, "utf8")).toBeLessThan(300);
            const putStateJson = JSON.parse(putStateText) as Record<string, unknown>;
            expect("trackIds" in putStateJson).toBe(false);
            const q4 = yield* decodePlaybackQueueStatePatch(putStateJson);
            expect(q4.revision).toBe(4);
            expect(q4.membershipRevision).toBe(1);

            // /api/sync/events after q2 (only QueueStateChanged rows) coalesces to single QueueStateChanged with no trackIds.
            const patchOnlyEventsRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/sync/events?cursor=${q2Stats.syncCursor}`),
              ),
            );
            expect(patchOnlyEventsRes.status).toBe(200);
            const patchOnlyFeed = yield* decodeSyncEventsResponse(
              yield* Effect.promise(() => patchOnlyEventsRes.json()),
            );
            const stateEvents = patchOnlyFeed.events.filter(
              (ev) => ev._tag === "QueueStateChanged",
            );
            expect(stateEvents).toHaveLength(1);
            if (stateEvents[0]?._tag === "QueueStateChanged") {
              expect(stateEvents[0].state.revision).toBe(4);
              expect(stateEvents[0].state.membershipRevision).toBe(1);
              expect(stateEvents[0].state.positionMs).toBe(3_200);
              expect("trackIds" in stateEvents[0].state).toBe(false);
            }

            // ReplaceQueue with different trackIds bumps membershipRevision=5.
            const put3Res = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue", {
                  method: "PUT",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    trackIds: [trackB.id],
                    currentIndex: 0,
                    positionMs: 0,
                    isPlaying: true,
                  }),
                }),
              ),
            );
            const q5 = yield* decodePlaybackQueueState(yield* Effect.promise(() => put3Res.json()));
            expect(q5.revision).toBe(5);
            expect(q5.membershipRevision).toBe(5);

            // Stale PATCH /api/queue/state with baseRevision=1 returns 409 with current queue.
            const stalePatchRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/queue/state", {
                  method: "PATCH",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    baseRevision: 1,
                    currentIndex: 1,
                    positionMs: 9_999,
                    isPlaying: false,
                  }),
                }),
              ),
            );
            expect(stalePatchRes.status).toBe(409);
            const staleBody = (yield* Effect.promise(() => stalePatchRes.json())) as {
              readonly error: string;
              readonly queue: unknown;
            };
            expect(staleBody.error).toBe("queue revision mismatch");
            const reconciled = yield* decodePlaybackQueueState(staleBody.queue);
            expect(reconciled.revision).toBe(5);
            expect(reconciled.trackIds).toEqual([trackB.id]);

            // Durable mutation QueueMutation.UpdatePlaybackState (valid baseRevision -> applied: true, includes queueMembershipRevision).
            const mutOkRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/mutations", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    version: 1,
                    mutationId: "mut_queue_state_ok",
                    userId: "usr_danie",
                    issuedAtMs: 1_796_880_000_000,
                    mutation: {
                      _tag: "Queue",
                      mutation: {
                        _tag: "UpdatePlaybackState",
                        input: {
                          baseRevision: 5,
                          currentIndex: 0,
                          positionMs: 4_400,
                          isPlaying: false,
                        },
                      },
                    },
                  }),
                }),
              ),
            );
            expect(mutOkRes.status).toBe(200);
            const receiptOk = yield* decodeMutationReceipt(
              yield* Effect.promise(() => mutOkRes.json()),
            );
            expect(receiptOk.applied).toBe(true);
            expect(receiptOk.queueRevision).toBe(6);
            expect(receiptOk.queueMembershipRevision).toBe(5);

            // /api/sync/events across ReplaceQueue (put3Res) + UpdatePlaybackState (mutOkRes) folds into single QueueChanged with updated cursor and state.
            const foldedEventsRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/sync/events?cursor=${patchOnlyFeed.cursor}`),
              ),
            );
            expect(foldedEventsRes.status).toBe(200);
            const foldedFeed = yield* decodeSyncEventsResponse(
              yield* Effect.promise(() => foldedEventsRes.json()),
            );
            const foldedQueueEvents = foldedFeed.events.filter(
              (ev) => ev._tag === "QueueChanged" || ev._tag === "QueueStateChanged",
            );
            expect(foldedQueueEvents).toHaveLength(1);
            expect(foldedQueueEvents[0]?._tag).toBe("QueueChanged");
            if (foldedQueueEvents[0]?._tag === "QueueChanged") {
              expect(foldedQueueEvents[0].cursor).toBe(receiptOk.cursor);
              expect(foldedQueueEvents[0].queue.trackIds).toEqual([trackB.id]);
              expect(foldedQueueEvents[0].queue.revision).toBe(6);
              expect(foldedQueueEvents[0].queue.membershipRevision).toBe(5);
              expect(foldedQueueEvents[0].queue.positionMs).toBe(4_400);
              expect(foldedQueueEvents[0].queue.isPlaying).toBe(false);
            }

            // Durable mutation QueueMutation.UpdatePlaybackState (stale baseRevision -> applied: false, includes queueMembershipRevision).
            const mutStaleRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/mutations", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    version: 1,
                    mutationId: "mut_queue_state_stale",
                    userId: "usr_danie",
                    issuedAtMs: 1_796_880_001_000,
                    mutation: {
                      _tag: "Queue",
                      mutation: {
                        _tag: "UpdatePlaybackState",
                        input: {
                          baseRevision: 1,
                          currentIndex: 0,
                          positionMs: 12_345,
                          isPlaying: true,
                        },
                      },
                    },
                  }),
                }),
              ),
            );
            expect(mutStaleRes.status).toBe(200);
            const receiptStale = yield* decodeMutationReceipt(
              yield* Effect.promise(() => mutStaleRes.json()),
            );
            expect(receiptStale.applied).toBe(false);
            expect(receiptStale.queueRevision).toBe(6);
            expect(receiptStale.queueMembershipRevision).toBe(5);

            // Durable mutation QueueMutation.ReplaceQueue includes queueMembershipRevision on both initial apply and idempotent replay.
            const replaceEnvelope = {
              version: 1,
              mutationId: "mut_queue_replace_1",
              userId: "usr_danie",
              issuedAtMs: 1_796_880_002_000,
              mutation: {
                _tag: "Queue",
                mutation: {
                  _tag: "ReplaceQueue",
                  input: {
                    trackIds: [trackA.id, trackB.id],
                    currentIndex: 1,
                    positionMs: 750,
                    isPlaying: true,
                  },
                },
              },
            };
            const mutReplaceRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/mutations", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(replaceEnvelope),
                }),
              ),
            );
            expect(mutReplaceRes.status).toBe(200);
            const receiptReplace = yield* decodeMutationReceipt(
              yield* Effect.promise(() => mutReplaceRes.json()),
            );
            expect(receiptReplace.applied).toBe(true);
            expect(receiptReplace.queueRevision).toBe(7);
            expect(receiptReplace.queueMembershipRevision).toBe(7);

            const mutReplaceReplayRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/mutations", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(replaceEnvelope),
                }),
              ),
            );
            expect(mutReplaceReplayRes.status).toBe(200);
            const receiptReplaceReplay = yield* decodeMutationReceipt(
              yield* Effect.promise(() => mutReplaceReplayRes.json()),
            );
            expect(receiptReplaceReplay.applied).toBe(false);
            expect(receiptReplaceReplay.cursor).toBe(receiptReplace.cursor);
            expect(receiptReplaceReplay.queueRevision).toBe(7);
            expect(receiptReplaceReplay.queueMembershipRevision).toBe(7);

            // /api/sync/events from cursor=0 across ReplaceQueue + QueueStateChanged + newer ReplaceQueue supersedes earlier queue events.
            const supersedeFeedRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/sync/events?cursor=0")),
            );
            expect(supersedeFeedRes.status).toBe(200);
            const supersedeFeed = yield* decodeSyncEventsResponse(
              yield* Effect.promise(() => supersedeFeedRes.json()),
            );
            const supersededQueueEvents = supersedeFeed.events.filter(
              (ev) => ev._tag === "QueueChanged" || ev._tag === "QueueStateChanged",
            );
            expect(supersededQueueEvents).toHaveLength(1);
            expect(supersededQueueEvents[0]?._tag).toBe("QueueChanged");
            if (supersededQueueEvents[0]?._tag === "QueueChanged") {
              expect(supersededQueueEvents[0].cursor).toBe(receiptReplace.cursor);
              expect(supersededQueueEvents[0].queue.revision).toBe(7);
              expect(supersededQueueEvents[0].queue.membershipRevision).toBe(7);
            }

            const afterMutQueueRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/queue")),
            );
            const afterMutQueue = yield* decodePlaybackQueueState(
              yield* Effect.promise(() => afterMutQueueRes.json()),
            );
            expect(afterMutQueue.revision).toBe(7);
            expect(afterMutQueue.membershipRevision).toBe(7);
            expect(afterMutQueue.positionMs).toBe(750);
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.live(
    "handles WsClientMessage.UpdatePlaybackState over WebSocket and reconciles stale revisions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const serverLayer = HttpRouter.serve(Main.router, { disableLogger: true }).pipe(
            Layer.provideMerge(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })),
            Layer.provideMerge(
              Sqlite.makeLayer(
                { open: (options) => SqliteClient.make(options) },
                { filename: ":memory:", backgroundMaintenance: false },
              ),
            ),
            Layer.provideMerge(Reactivity.layer),
            Layer.provideMerge(
              Layer.succeed(ServerConfig.ServerConfig, {
                host: "127.0.0.1",
                port: 0,
                unixSocket: Option.none(),
                dbPath: ":memory:",
                musicDir: FIXTURES_TRACKS_DIR,
                webDistDir: Option.none(),
                version: "0.1.0-test",
                trustProxyAuth: true,
                adminGroups: ["admins"],
                devUser: Option.some("danie"),
                scanOnStart: false,
                scanIntervalSec: 0,
                audioMuseUrl: Option.none(),
                audioMuseApiToken: Option.none(),
                subsonicServiceUser: Option.none(),
                subsonicServicePassword: Option.none(),
              }),
            ),
            Layer.provideMerge(BunServices.layer),
          );

          const ctx = yield* Layer.build(serverLayer);
          const httpServer = yield* Effect.service(HttpServer.HttpServer).pipe(Effect.provide(ctx));
          const scanner = yield* Effect.service(LibraryScanner.LibraryScanner).pipe(
            Effect.provide(ctx),
          );
          const store = yield* Effect.service(LibraryStore.LibraryStore).pipe(Effect.provide(ctx));
          const address = httpServer.address;
          if (address._tag !== "InetAddressV4" && address._tag !== "InetAddressV6") {
            return yield* Effect.die(new Error(`Expected Inet address, got ${address._tag}`));
          }
          const wsUrl = `ws://127.0.0.1:${address.port}/api/ws`;

          // Seed user, library, and initial queue.
          const user = yield* store.upsertUser({
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });
          yield* scanner.scanNow();
          const tracks = yield* store.searchTracks("");
          const trackId = tracks[0]!.id;
          const initialQueue = yield* store.saveQueue(user.id, {
            trackIds: [trackId],
            currentIndex: 0,
            positionMs: 500,
            isPlaying: true,
          });
          expect(initialQueue.revision).toBe(1);
          expect(initialQueue.membershipRevision).toBe(1);

          const wsResults = yield* Effect.callback<ReadonlyArray<string>, string>((resume) => {
            const received: Array<string> = [];
            const ws = new WebSocket(wsUrl);
            ws.addEventListener("message", (event) => {
              const text = String(event.data);
              received.push(text);
              if (received.length === 1) {
                ws.send(
                  JSON.stringify({
                    _tag: "UpdatePlaybackState",
                    input: {
                      baseRevision: 1,
                      currentIndex: 0,
                      positionMs: 2_200,
                      isPlaying: false,
                    },
                  }),
                );
              } else if (received.length === 2) {
                ws.send(
                  JSON.stringify({
                    _tag: "UpdatePlaybackState",
                    input: {
                      baseRevision: 99,
                      currentIndex: 0,
                      positionMs: 9_999,
                      isPlaying: true,
                    },
                  }),
                );
              } else if (received.length >= 3) {
                ws.close();
                resume(Effect.succeed(received));
              }
            });
            ws.addEventListener("error", () => {
              resume(Effect.fail("WebSocket client error"));
            });
            return Effect.sync(() => {
              ws.close();
            });
          }).pipe(Effect.timeout("5 seconds"));

          const hello = yield* decodeWsServerMessage(JSON.parse(wsResults[0]!));
          expect(hello._tag).toBe("Hello");
          if (hello._tag === "Hello") {
            expect(hello.queue.revision).toBe(1);
            expect(hello.queue.membershipRevision).toBe(1);
            expect(hello.environmentId).toMatch(/^env_[0-9a-f-]+$/u);
            expect(hello.capabilities?.environmentId).toBe(hello.environmentId);
            expect(hello.capabilities?.kind).toBe("remote");
            expect(hello.capabilities?.features.streaming).toBe(true);
          }

          const rawUpdated = JSON.parse(wsResults[1]!) as Record<string, unknown>;
          expect(Buffer.byteLength(wsResults[1]!, "utf8")).toBeLessThan(300);
          const updated = yield* decodeWsServerMessage(rawUpdated);
          expect(updated._tag).toBe("QueueStateUpdated");
          if (updated._tag === "QueueStateUpdated") {
            expect("trackIds" in updated.state).toBe(false);
            expect(updated.state.revision).toBe(2);
            expect(updated.state.membershipRevision).toBe(1);
            expect(updated.state.positionMs).toBe(2_200);
            expect(updated.state.isPlaying).toBe(false);
          }

          const reconciled = yield* decodeWsServerMessage(JSON.parse(wsResults[2]!));
          expect(reconciled._tag).toBe("QueueUpdated");
          if (reconciled._tag === "QueueUpdated") {
            expect(reconciled.queue.revision).toBe(2);
            expect(reconciled.queue.membershipRevision).toBe(1);
            expect(reconciled.queue.positionMs).toBe(2_200);
          }
        }),
      ),
  );

  it.effect(
    "keeps external-content FTS5 triggers and browse summaries exact with indexed query plans",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;

        const t1 = Track.make({
          ...sampleTrack,
          id: TrackId.make("trk_perf_1"),
          title: "Solstice Drift",
          artist: "Artist Alpha",
          album: "Album One",
          durationMs: 120_000,
          coverHash: "cov_b",
          updatedAtMs: 100,
        });
        const t2 = Track.make({
          ...sampleTrack,
          id: TrackId.make("trk_perf_2"),
          title: "Midnight Harbour",
          artist: "Artist Alpha",
          album: "Album One",
          durationMs: 180_000,
          coverHash: "cov_a",
          updatedAtMs: 100,
        });
        const t3 = Track.make({
          ...sampleTrack,
          id: TrackId.make("trk_perf_3"),
          title: "Northern Lantern",
          artist: "Artist Beta",
          album: "Album Two",
          durationMs: 200_000,
          updatedAtMs: 100,
        });

        yield* store.upsertTrack({ track: t1, filePath: "a1.flac", mtimeMs: 1 });
        yield* store.upsertTrack({ track: t2, filePath: "a2.flac", mtimeMs: 1 });
        yield* store.upsertTrack({ track: t3, filePath: "b1.flac", mtimeMs: 1 });

        expect(yield* store.listArtists()).toEqual([
          { name: "Artist Alpha", albumCount: 1, trackCount: 2, coverHash: "cov_a" },
          { name: "Artist Beta", albumCount: 1, trackCount: 1, coverHash: undefined },
        ]);
        expect(yield* store.listAlbums()).toEqual([
          {
            name: "Album One",
            artist: "Artist Alpha",
            trackCount: 2,
            durationMs: 300_000,
            coverHash: "cov_a",
          },
          {
            name: "Album Two",
            artist: "Artist Beta",
            trackCount: 1,
            durationMs: 200_000,
            coverHash: undefined,
          },
        ]);

        // Move t2 to a new artist and album, rename title, and drop coverHash.
        const t2Moved = Track.make({
          ...sampleTrack,
          id: t2.id,
          title: "Dawn Signals",
          artist: "Artist Gamma",
          album: "Album Three",
          durationMs: t2.durationMs,
          updatedAtMs: 200,
        });
        yield* store.upsertTrack({ track: t2Moved, filePath: "a2.flac", mtimeMs: 2 });

        // Old title no longer matches FTS; new title does.
        expect((yield* store.searchTracks("Harbour")).map((t) => t.id)).toEqual([]);
        expect((yield* store.searchTracks("Dawn")).map((t) => t.id)).toEqual([t2.id]);

        // Non-text update keeps FTS intact and refreshes cover_hash in summaries.
        const t1NoCover = Track.make({
          ...sampleTrack,
          id: t1.id,
          title: t1.title,
          artist: t1.artist,
          album: t1.album,
          durationMs: t1.durationMs,
          updatedAtMs: 300,
        });
        yield* store.upsertTrack({ track: t1NoCover, filePath: "a1.flac", mtimeMs: 3 });
        expect((yield* store.searchTracks("Solstice")).map((t) => t.id)).toEqual([t1.id]);

        expect(yield* store.listArtists()).toEqual([
          { name: "Artist Alpha", albumCount: 1, trackCount: 1, coverHash: undefined },
          { name: "Artist Beta", albumCount: 1, trackCount: 1, coverHash: undefined },
          { name: "Artist Gamma", albumCount: 1, trackCount: 1, coverHash: undefined },
        ]);

        // Deleting a track removes its FTS entry and prunes empty artist/album summary rows.
        yield* store.removeTrackById(t3.id);
        expect((yield* store.searchTracks("Lantern")).map((t) => t.id)).toEqual([]);
        expect((yield* store.listArtists()).map((a) => a.name)).toEqual([
          "Artist Alpha",
          "Artist Gamma",
        ]);
        expect((yield* store.listAlbums("Artist Gamma")).map((a) => a.name)).toEqual([
          "Album Three",
        ]);

        // Verify FTS5 external-content index integrity matches tracks with zero drift.
        yield* sql`INSERT INTO tracks_fts(tracks_fts) VALUES('integrity-check')`;

        // Verify query plans avoid scanning tracks for browse summaries and join search by rowid.
        const artistsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT artist AS name, album_count, track_count, cover_hash
          FROM artist_summary
          ORDER BY artist ASC
        `;
        expect(artistsPlan.map((r) => r.detail).join(" | ")).toContain("artist_summary");
        expect(artistsPlan.map((r) => r.detail).join(" | ")).not.toContain("tracks");

        const albumsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT album AS name, artist, track_count, duration_ms, cover_hash
          FROM album_summary
          ORDER BY album ASC, artist ASC
          LIMIT 50
        `;
        expect(albumsPlan.map((r) => r.detail).join(" | ")).toContain(
          "idx_album_summary_album_artist",
        );

        const searchPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT t.id
          FROM (
            SELECT rowid, bm25(tracks_fts) AS rank
            FROM tracks_fts
            WHERE tracks_fts MATCH '"dawn"*'
            ORDER BY rank ASC
            LIMIT 50
          ) m
          JOIN tracks t ON t.rowid = m.rowid
          ORDER BY m.rank ASC, t.title ASC
        `;
        const searchPlanText = searchPlan.map((r) => r.detail).join(" | ");
        expect(searchPlanText).toContain("tracks_fts");
        expect(searchPlanText).toContain("INTEGER PRIMARY KEY (rowid=?)");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("runs ffprobe permit pool independently at higher concurrency than ffmpeg", () =>
    Effect.promise(async () => {
      let activeFfprobe = 0;
      let maxFfprobe = 0;
      const gates: Array<() => void> = [];
      let allSixStartedResolve!: () => void;
      const allSixStarted = new Promise<void>((resolve) => {
        allSixStartedResolve = resolve;
      });

      // Hold both ffmpeg permits to verify ffprobe does not share ffmpeg's cap.
      let releaseFfmpeg1!: () => void;
      let releaseFfmpeg2!: () => void;
      let ffmpegHeldCount = 0;
      let bothFfmpegHeldResolve!: () => void;
      const bothFfmpegHeld = new Promise<void>((resolve) => {
        bothFfmpegHeldResolve = resolve;
      });

      const ffmpegJobs = [
        CoverVariants.withFfmpegPermit(async () => {
          ffmpegHeldCount += 1;
          if (ffmpegHeldCount === 2) bothFfmpegHeldResolve();
          await new Promise<void>((resolve) => {
            releaseFfmpeg1 = resolve;
          });
        }),
        CoverVariants.withFfmpegPermit(async () => {
          ffmpegHeldCount += 1;
          if (ffmpegHeldCount === 2) bothFfmpegHeldResolve();
          await new Promise<void>((resolve) => {
            releaseFfmpeg2 = resolve;
          });
        }),
      ];
      await bothFfmpegHeld;

      const ffprobeJobs = Array.from({ length: 6 }, () =>
        CoverVariants.withFfprobePermit(async () => {
          activeFfprobe += 1;
          maxFfprobe = Math.max(maxFfprobe, activeFfprobe);
          if (activeFfprobe === 6) allSixStartedResolve();
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
          activeFfprobe -= 1;
        }),
      );

      await allSixStarted;
      expect(maxFfprobe).toBe(6);

      for (const release of gates) release();
      releaseFfmpeg1();
      releaseFfmpeg2();
      await Promise.all([...ffprobeJobs, ...ffmpegJobs]);
    }),
  );

  it.effect(
    "authenticates Subsonic service credentials, serves getAlbum + paginated getAlbumList2, and proxies AudioMuse similar tracks with legacy title/artist fallback",
    () =>
      Effect.gen(function* () {
        const receivedAuth: Array<string | undefined> = [];
        const receivedQueries: Array<string> = [];
        let analysisTriggered = 0;

        const mockAudioMuse = NodeHttp.createServer((req, res) => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          receivedAuth.push(req.headers.authorization);
          if (req.method === "POST" && url.pathname === "/api/analysis/start") {
            analysisTriggered += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "started" }));
            return;
          }
          if (req.method === "GET" && url.pathname === "/api/similar_tracks") {
            receivedQueries.push(url.searchParams.toString());
            if (url.searchParams.has("item_id")) {
              // Simulate legacy embeddings that do not know Grace's trk_* ID yet.
              res.writeHead(404, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "not found" }));
              return;
            }
            if (
              url.searchParams.get("title") === "Grace Note" &&
              url.searchParams.get("artist") === "Erid Ensemble"
            ) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify([
                  {
                    item_id: "legacy-aurral-id-2",
                    title: "Tau Ceti Dawn",
                    author: "Erid Ensemble",
                    album: "Tau Ceti Sessions",
                    distance: 0.14,
                  },
                ]),
              );
              return;
            }
          }
          res.writeHead(404);
          res.end();
        });

        const baseUrl = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              mockAudioMuse.once("error", reject);
              mockAudioMuse.listen(0, "127.0.0.1", () => {
                const addr = mockAudioMuse.address();
                if (addr === null || typeof addr === "string") {
                  reject(new Error("failed to bind mock AudioMuse server"));
                  return;
                }
                resolve(`http://127.0.0.1:${addr.port}`);
              });
            }),
        );

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              makeTestHttpLayer({
                audioMuseUrl: Option.some(baseUrl),
                audioMuseApiToken: Option.some("am-secret-token"),
                subsonicServiceUser: Option.some("audiomuse-svc"),
                subsonicServicePassword: Option.some("svc-pass-123"),
              }),
            ),
          ),
          (webHandler) =>
            Effect.promise(async () => {
              await webHandler.dispose();
              await new Promise<void>((resolve) => mockAudioMuse.close(() => resolve()));
            }),
        ).pipe(
          Effect.flatMap((webHandler) =>
            Effect.gen(function* () {
              // Trigger a scan so tracks are indexed and AudioMuse analysis is nudged.
              const scanRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
              );
              expect(scanRes.status).toBe(200);
              expect(analysisTriggered).toBe(1);

              // Subsonic service credentials work via MD5 token + salt.
              const salt = "am1234";
              const token = NodeCrypto.createHash("md5")
                .update(`svc-pass-123${salt}`)
                .digest("hex");
              const qs = `f=json&u=audiomuse-svc&t=${token}&s=${salt}`;

              const albumsPage1Res = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/rest/getAlbumList2.view?${qs}&size=1&offset=0`),
                ),
              );
              const albumsPage1 = (yield* Effect.promise(() => albumsPage1Res.json())) as {
                readonly "subsonic-response": {
                  readonly status: string;
                  readonly albumList2: {
                    readonly album: ReadonlyArray<{ readonly id: string; readonly name: string }>;
                  };
                };
              };
              expect(albumsPage1["subsonic-response"].status).toBe("ok");
              expect(albumsPage1["subsonic-response"].albumList2.album.length).toBeGreaterThan(0);

              const firstAlbum = albumsPage1["subsonic-response"].albumList2.album[0]!;
              const getAlbumRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://grace.local/rest/getAlbum.view?${qs}&id=${encodeURIComponent(firstAlbum.id)}`,
                  ),
                ),
              );
              const albumJson = (yield* Effect.promise(() => getAlbumRes.json())) as {
                readonly "subsonic-response": {
                  readonly status: string;
                  readonly album: {
                    readonly id: string;
                    readonly songCount: number;
                    readonly song: ReadonlyArray<{ readonly id: string; readonly title: string }>;
                  };
                };
              };
              expect(albumJson["subsonic-response"].status).toBe("ok");
              expect(albumJson["subsonic-response"].album.songCount).toBeGreaterThan(0);
              expect(albumJson["subsonic-response"].album.song.length).toBe(
                albumJson["subsonic-response"].album.songCount,
              );

              const graceNote = albumJson["subsonic-response"].album.song.find(
                (song) => song.title === "Grace Note",
              )!;
              expect(graceNote).toBeDefined();

              // Native /api/tracks/:id/similar should query AudioMuse with Bearer auth,
              // fall back on 404 from item_id to title+artist, and resolve the matching Grace track.
              const similarRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/tracks/${graceNote.id}/similar?limit=5`),
                ),
              );
              expect(similarRes.status).toBe(200);
              const similar = yield* decodeSimilarTracksResponse(
                yield* Effect.promise(() => similarRes.json()),
              );
              expect(similar.source).toBe("audiomuse");
              expect(String(similar.seedTrackId)).toBe(graceNote.id);
              expect(similar.tracks.map((track) => track.title)).toEqual(["Tau Ceti Dawn"]);
              expect(receivedAuth.every((header) => header === "Bearer am-secret-token")).toBe(
                true,
              );
              expect(receivedQueries.some((q) => q.includes("item_id="))).toBe(true);
              expect(receivedQueries.some((q) => q.includes("title=Grace+Note"))).toBe(true);

              // Subsonic getSimilarSongs2 returns the same sonic radio tracks.
              const subSimilarRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://grace.local/rest/getSimilarSongs2.view?${qs}&id=${encodeURIComponent(graceNote.id)}&count=5`,
                  ),
                ),
              );
              const subSimilarJson = (yield* Effect.promise(() => subSimilarRes.json())) as {
                readonly "subsonic-response": {
                  readonly status: string;
                  readonly similarSongs2: {
                    readonly song: ReadonlyArray<{ readonly title: string }>;
                  };
                };
              };
              expect(subSimilarJson["subsonic-response"].status).toBe("ok");
              expect(
                subSimilarJson["subsonic-response"].similarSongs2.song.map((s) => s.title),
              ).toEqual(["Tau Ceti Dawn"]);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "creates, lists, and deletes user-scoped music memories and falls back when AudioMuse is unconfigured",
    () =>
      Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            makeTestHttpLayer({
              trustProxyAuth: true,
              devUser: Option.none(),
            }),
          ),
        ),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ).pipe(
        Effect.flatMap((webHandler) =>
          Effect.gen(function* () {
            const danieHeaders = {
              "remote-user": "danie",
              "remote-name": "Daniel",
              "remote-groups": "admins",
            };
            const guestHeaders = {
              "remote-user": "katt",
              "remote-name": "Katt",
              "remote-groups": "music",
            };

            yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/scan", {
                  method: "POST",
                  headers: danieHeaders,
                }),
              ),
            );
            const tracksRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/tracks", { headers: danieHeaders }),
              ),
            );
            const tracks = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => tracksRes.json()),
            );
            const seed = tracks.tracks[0]!;

            // Fallback similar tracks when AudioMuse URL is unset.
            const similarRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/tracks/${seed.id}/similar`, {
                  headers: danieHeaders,
                }),
              ),
            );
            expect(similarRes.status).toBe(200);
            const similar = yield* decodeSimilarTracksResponse(
              yield* Effect.promise(() => similarRes.json()),
            );
            expect(similar.source).toBe("fallback");
            expect(similar.tracks.every((t) => t.id !== seed.id)).toBe(true);

            // Create a memory for danie.
            const createRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/memories", {
                  method: "POST",
                  headers: { ...danieHeaders, "content-type": "application/json" },
                  body: JSON.stringify({
                    trackId: seed.id,
                    recognizedTitle: seed.title,
                    recognizedArtist: seed.artist,
                    placeLabel: "Night train to Da Nang",
                    note: "Rain on the window",
                    source: "playback",
                  }),
                }),
              ),
            );
            expect(createRes.status).toBe(201);
            const created = yield* decodeMusicMemory(yield* Effect.promise(() => createRes.json()));
            expect(created.placeLabel).toBe("Night train to Da Nang");
            expect(created.note).toBe("Rain on the window");

            // Danie sees it; katt does not and cannot delete it.
            const listDanie = yield* decodeMusicMemoriesResponse(
              yield* Effect.promise(async () =>
                (
                  await webHandler.handler(
                    new Request("http://grace.local/api/memories", { headers: danieHeaders }),
                  )
                ).json(),
              ),
            );
            expect(listDanie.memories.map((m) => m.id)).toEqual([created.id]);

            // The recorded memory reaches danie's other devices through the event feed, never katt's.
            const danieFeed = yield* decodeSyncEventsResponse(
              yield* Effect.promise(async () =>
                (
                  await webHandler.handler(
                    new Request("http://grace.local/api/sync/events?cursor=0", {
                      headers: danieHeaders,
                    }),
                  )
                ).json(),
              ),
            );
            const danieMemoryEvents = danieFeed.events.filter(
              (event) => event._tag === "MemoryRecorded" || event._tag === "MemoryDeleted",
            );
            expect(danieMemoryEvents).toHaveLength(1);
            expect(danieMemoryEvents[0]?._tag).toBe("MemoryRecorded");
            if (danieMemoryEvents[0]?._tag === "MemoryRecorded") {
              expect(danieMemoryEvents[0].memory).toEqual(created);
            }

            const guestFeed = yield* decodeSyncEventsResponse(
              yield* Effect.promise(async () =>
                (
                  await webHandler.handler(
                    new Request("http://grace.local/api/sync/events?cursor=0", {
                      headers: guestHeaders,
                    }),
                  )
                ).json(),
              ),
            );
            expect(
              guestFeed.events.filter(
                (event) => event._tag === "MemoryRecorded" || event._tag === "MemoryDeleted",
              ),
            ).toEqual([]);

            const listGuest = yield* decodeMusicMemoriesResponse(
              yield* Effect.promise(async () =>
                (
                  await webHandler.handler(
                    new Request("http://grace.local/api/memories", { headers: guestHeaders }),
                  )
                ).json(),
              ),
            );
            expect(listGuest.memories).toEqual([]);

            const guestDeleteRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/memories/${created.id}`, {
                  method: "DELETE",
                  headers: guestHeaders,
                }),
              ),
            );
            expect(guestDeleteRes.status).toBe(404);

            const danieDeleteRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/memories/${created.id}`, {
                  method: "DELETE",
                  headers: danieHeaders,
                }),
              ),
            );
            expect(danieDeleteRes.status).toBe(204);

            // Deleting replaces the recorded event so a full replay from cursor 0 only reports the deletion.
            const deletedFeed = yield* decodeSyncEventsResponse(
              yield* Effect.promise(async () =>
                (
                  await webHandler.handler(
                    new Request("http://grace.local/api/sync/events?cursor=0", {
                      headers: danieHeaders,
                    }),
                  )
                ).json(),
              ),
            );
            const deletedMemoryEvents = deletedFeed.events.filter(
              (event) => event._tag === "MemoryRecorded" || event._tag === "MemoryDeleted",
            );
            expect(deletedMemoryEvents).toHaveLength(1);
            expect(deletedMemoryEvents[0]?._tag).toBe("MemoryDeleted");
            if (deletedMemoryEvents[0]?._tag === "MemoryDeleted") {
              expect(deletedMemoryEvents[0].memoryId).toBe(created.id);
            }

            const afterDelete = yield* decodeMusicMemoriesResponse(
              yield* Effect.promise(async () =>
                (
                  await webHandler.handler(
                    new Request("http://grace.local/api/memories", { headers: danieHeaders }),
                  )
                ).json(),
              ),
            );
            expect(afterDelete.memories).toEqual([]);
          }),
        ),
        Effect.provide(BunServices.layer),
      ),
  );

  it.effect(
    "transcodes FLAC tracks to faststart AAC-LC M4A when requested via ?format=aac&bitrate=128",
    () =>
      Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(testHttpLayer)),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ).pipe(
        Effect.flatMap((webHandler) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
            );
            const listRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/tracks")),
            );
            const list = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => listRes.json()),
            );
            const track = list.tracks[0]!;

            const aacRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://grace.local/api/tracks/${track.id}/stream?format=aac&bitrate=128`,
                ),
              ),
            );
            expect(aacRes.status).toBe(200);
            expect(aacRes.headers.get("content-type")).toBe("audio/mp4");
            const bytes = new Uint8Array(yield* Effect.promise(() => aacRes.arrayBuffer()));
            expect(bytes.byteLength).toBeGreaterThan(64);
            // Verify ISO BMFF 'ftyp' box header for live-streamed fragmented M4A.
            expect(String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!)).toBe("ftyp");

            // Follow-up range request should hit the populated transcode cache with 206.
            const rangeRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://grace.local/api/tracks/${track.id}/stream?format=aac&bitrate=128`,
                  { headers: { range: "bytes=0-63" } },
                ),
              ),
            );
            expect(rangeRes.status).toBe(206);
            expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-63/${bytes.byteLength}`);
            expect((yield* Effect.promise(() => rangeRes.arrayBuffer())).byteLength).toBe(64);

            // Prewarm endpoint accepts immediately without blocking.
            const prewarmRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  `http://grace.local/api/tracks/${track.id}/prewarm?format=opus&bitrate=128`,
                  { method: "POST" },
                ),
              ),
            );
            expect(prewarmRes.status).toBe(202);
          }),
        ),
        Effect.provide(BunServices.layer),
      ),
  );

  it.effect("keeps cover permits isolated from audio transcode permits", () =>
    Effect.promise(async () => {
      const releases: Array<() => void> = [];
      const held: Array<Promise<void>> = [];
      // Saturate all audio transcode permits (3).
      for (let i = 0; i < 3; i += 1) {
        held.push(
          CoverVariants.withFfmpegPermit(
            () =>
              new Promise<void>((resolve) => {
                releases.push(resolve);
              }),
          ),
        );
      }
      // Cover permit must still run immediately without waiting for audio permits.
      let coverRan = false;
      await CoverVariants.withCoverPermit(async () => {
        coverRan = true;
      });
      expect(coverRan).toBe(true);
      for (const release of releases) release();
      await Promise.all(held);
    }),
  );

  it.effect(
    "negotiates AVIF cover variants and falls back cleanly for non-AVIF clients on canonical AVIF covers",
    () =>
      Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(testHttpLayer)),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ).pipe(
        Effect.flatMap((webHandler) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
            );
            const listRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/tracks")),
            );
            const list = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => listRes.json()),
            );
            const coverHash = list.tracks.find((t) => t.coverHash !== undefined)?.coverHash;
            expect(coverHash).toBeDefined();
            if (coverHash === undefined) return;

            // WebP is preferred over AVIF when Accept includes image/webp so Bun.Image runs in-process.
            const webpRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/covers/${coverHash}?w=128`, {
                  headers: { accept: "image/avif, image/webp;q=0.9, image/jpeg;q=0.8" },
                }),
              ),
            );
            expect(webpRes.status).toBe(200);
            expect(webpRes.headers.get("content-type")).toBe("image/webp");
            expect(webpRes.headers.get("vary")).toBe("Accept");
            expect(webpRes.headers.get("etag")).toBe(`"${coverHash}-w128-webp"`);
            const webpBytes = new Uint8Array(yield* Effect.promise(() => webpRes.arrayBuffer()));
            expect(CoverVariants.isValidWebpPayload(webpBytes)).toBe(true);

            // Explicit AVIF-only Accept still negotiates AVIF via ffmpeg fallback.
            const avifRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(`http://grace.local/api/covers/${coverHash}?w=128`, {
                  headers: { accept: "image/avif" },
                }),
              ),
            );
            expect(avifRes.status).toBe(200);
            expect(avifRes.headers.get("content-type")).toBe("image/avif");
            expect(avifRes.headers.get("vary")).toBe("Accept");
            expect(avifRes.headers.get("etag")).toBe(`"${coverHash}-w128-avif"`);
            const avifBytes = new Uint8Array(yield* Effect.promise(() => avifRes.arrayBuffer()));
            expect(avifBytes.byteLength).toBeGreaterThan(32);
            expect(
              String.fromCharCode(avifBytes[4]!, avifBytes[5]!, avifBytes[6]!, avifBytes[7]!),
            ).toBe("ftyp");

            // Verify decoding a canonical AVIF source into both AVIF and WebP variants works (seekable input).
            const avifToWebp = yield* CoverVariants.getOrCreateVariant({
              dbPath: ":memory:",
              hash: `${coverHash}_avif_src`,
              width: 128,
              format: "webp",
              loadOriginal: Effect.succeedSome({ data: avifBytes, mimeType: "image/avif" }),
            });
            expect(Option.isSome(avifToWebp)).toBe(true);
            if (Option.isSome(avifToWebp)) {
              expect(avifToWebp.value.isFallback).toBe(false);
              expect(avifToWebp.value.contentType).toBe("image/webp");
            }

            // 1024 width tier parses cleanly and passes through canonical AVIF without double-encoding.
            expect(CoverVariants.parseCoverWidth("512")).toBe(512);
            expect(CoverVariants.parseCoverWidth("768")).toBe(1024);
            expect(CoverVariants.parseCoverWidth("1024")).toBe(1024);
            expect(CoverVariants.parseCoverWidth("2048")).toBe(1024);
            expect(CoverVariants.isValidAvifPayload(avifBytes)).toBe(true);
            const emptyMdatAvif = new Uint8Array([
              0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0, 0x61, 0x76,
              0x69, 0x66, 0x6d, 0x69, 0x66, 0x31, 0, 0, 0, 8, 0x6d, 0x64, 0x61, 0x74,
            ]);
            expect(CoverVariants.isValidAvifPayload(emptyMdatAvif)).toBe(false);

            const passThrough1024 = yield* CoverVariants.getOrCreateVariant({
              dbPath: ":memory:",
              hash: `${coverHash}_avif_1024_direct`,
              width: 1024,
              format: "avif",
              loadOriginal: Effect.succeedSome({ data: avifBytes, mimeType: "image/avif" }),
            });
            expect(Option.isSome(passThrough1024)).toBe(true);
            if (Option.isSome(passThrough1024)) {
              expect(passThrough1024.value.isFallback).toBe(false);
              expect(passThrough1024.value.contentType).toBe("image/avif");
              expect(passThrough1024.value.bytes).toBe(avifBytes);
            }

            // Canonical AVIF compression rejects tiny inputs (< 16 KiB) and compacts large inputs.
            const tiny = new Uint8Array([1, 2, 3, 4]);
            const tinyResult = yield* Effect.promise(() =>
              CoverVariants.optimizeCanonicalCover(tiny, "image/png"),
            );
            expect(tinyResult.optimized).toBe(false);
            expect(tinyResult.mimeType).toBe("image/png");
          }),
        ),
        Effect.provide(BunServices.layer),
      ),
  );

  it.effect(
    "records per-user play_events, serves range-filtered listening stats and ListenBrainz export, and supports AudioMuse search3/folders/playlists",
    () =>
      Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(testHttpLayer)),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ).pipe(
        Effect.flatMap((webHandler) =>
          Effect.gen(function* () {
            const scanRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
            );
            expect(scanRes.status).toBe(200);

            const listRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/tracks")),
            );
            const list = yield* decodeTrackSearchResponse(
              yield* Effect.promise(() => listRes.json()),
            );
            expect(list.tracks.length).toBeGreaterThanOrEqual(2);
            const trackA = list.tracks[0]!;
            const trackB = list.tracks[1]!;

            // OpenSubsonic endpoints required by AudioMuse-AI: getMusicFolders, getPlaylists, search3 songOffset.
            const foldersRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/rest/getMusicFolders.view?f=json"),
              ),
            );
            expect(foldersRes.status).toBe(200);
            const foldersJson = (yield* Effect.promise(() => foldersRes.json())) as {
              "subsonic-response": {
                musicFolders: { musicFolder: Array<{ id: number; name: string }> };
              };
            };
            expect(foldersJson["subsonic-response"].musicFolders.musicFolder).toEqual([
              { id: 1, name: "Music" },
            ]);

            const playlistsRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/rest/getPlaylists.view?f=json")),
            );
            expect(playlistsRes.status).toBe(200);
            const playlistsJson = (yield* Effect.promise(() => playlistsRes.json())) as {
              "subsonic-response": { playlists: { playlist: Array<unknown> } };
            };
            expect(playlistsJson["subsonic-response"].playlists.playlist).toEqual([]);

            const page0Res = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  "http://grace.local/rest/search3.view?f=json&query=&songCount=1&songOffset=0",
                ),
              ),
            );
            const page1Res = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  "http://grace.local/rest/search3.view?f=json&query=&songCount=1&songOffset=1",
                ),
              ),
            );
            const emptyCountRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request(
                  "http://grace.local/rest/search3.view?f=json&query=&songCount=0&songOffset=0",
                ),
              ),
            );
            const page0 = (yield* Effect.promise(() => page0Res.json())) as {
              "subsonic-response": { searchResult3: { song: Array<{ id: string }> } };
            };
            const page1 = (yield* Effect.promise(() => page1Res.json())) as {
              "subsonic-response": { searchResult3: { song: Array<{ id: string }> } };
            };
            const emptyCount = (yield* Effect.promise(() => emptyCountRes.json())) as {
              "subsonic-response": { searchResult3: { song: Array<{ id: string }> } };
            };
            expect(page0["subsonic-response"].searchResult3.song).toHaveLength(1);
            expect(page1["subsonic-response"].searchResult3.song).toHaveLength(1);
            expect(page0["subsonic-response"].searchResult3.song[0]?.id).not.toBe(
              page1["subsonic-response"].searchResult3.song[0]?.id,
            );
            expect(emptyCount["subsonic-response"].searchResult3.song).toEqual([]);

            // Multi-user play_events: danie plays trackA today + yesterday and trackB 40 days ago;
            // another user (tuyet) plays trackB today and must stay strictly isolated.
            const dayMs = 86_400_000;
            const postPlay = (user: string, trackId: string, playedAtMs?: number) =>
              Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/history/play", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "remote-user": user,
                      "remote-name": user,
                      "remote-groups": user === "danie" ? "admins" : "music",
                    },
                    body: JSON.stringify({
                      trackId,
                      positionMs: 0,
                      ...(playedAtMs !== undefined ? { playedAtMs } : {}),
                    }),
                  }),
                ),
              );

            const firstPlayRes = yield* postPlay("danie", trackA.id);
            expect(firstPlayRes.status).toBe(200);
            const firstEntry = (yield* Effect.promise(() => firstPlayRes.json())) as {
              lastPlayedAtMs: number;
            };
            const baseNow = firstEntry.lastPlayedAtMs;
            expect((yield* postPlay("danie", trackA.id, baseNow - dayMs)).status).toBe(200);
            expect((yield* postPlay("danie", trackB.id, baseNow - 40 * dayMs)).status).toBe(200);
            expect((yield* postPlay("tuyet", trackB.id, baseNow)).status).toBe(200);

            const stats7dRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/history/stats?range=7d&tzOffsetMin=0", {
                  headers: { "remote-user": "danie", "remote-groups": "admins" },
                }),
              ),
            );
            expect(stats7dRes.status).toBe(200);
            const stats7d = yield* decodeListeningStatsResponse(
              yield* Effect.promise(() => stats7dRes.json()),
            );
            expect(stats7d.range).toBe("7d");
            expect(stats7d.totalPlays).toBe(2);
            expect(stats7d.uniqueTracks).toBe(1);
            expect(stats7d.streakDays).toBe(2);
            expect(stats7d.topTracks[0]?.trackId).toBe(trackA.id);
            expect(stats7d.topTracks[0]?.playCount).toBe(2);

            const statsAllRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/history/stats?range=all&tzOffsetMin=0", {
                  headers: { "remote-user": "danie", "remote-groups": "admins" },
                }),
              ),
            );
            const statsAll = yield* decodeListeningStatsResponse(
              yield* Effect.promise(() => statsAllRes.json()),
            );
            expect(statsAll.totalPlays).toBe(3);
            expect(statsAll.uniqueTracks).toBe(2);

            // Member user sees strictly their own plays.
            const tuyetStatsRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/history/stats?range=all&tzOffsetMin=0", {
                  headers: { "remote-user": "tuyet", "remote-groups": "music" },
                }),
              ),
            );
            const tuyetStats = yield* decodeListeningStatsResponse(
              yield* Effect.promise(() => tuyetStatsRes.json()),
            );
            expect(tuyetStats.totalPlays).toBe(1);
            expect(tuyetStats.topTracks[0]?.trackId).toBe(trackB.id);

            // ListenBrainz JSON export is scoped to the authenticated user.
            const exportRes = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/history/export", {
                  headers: { "remote-user": "danie", "remote-groups": "admins" },
                }),
              ),
            );
            expect(exportRes.status).toBe(200);
            const exported = (yield* Effect.promise(() => exportRes.json())) as {
              format: string;
              username: string;
              count: number;
              listens: Array<{ listened_at: number; track_metadata: { track_name: string } }>;
            };
            expect(exported.format).toBe("listenbrainz");
            expect(exported.username).toBe("danie");
            expect(exported.count).toBe(3);
            expect(exported.listens[0]?.listened_at).toBe(Math.floor(baseNow / 1000));
            expect(exported.listens[0]?.track_metadata.track_name).toBe(trackA.title);

            // Per-user taste re-ranking on /api/tracks/:id/similar:
            // When danie favorites trackB and just played trackA, trackB ranks ahead of trackA;
            // another user (tuyet) who just played trackB sees trackA ranked ahead of trackB.
            if (list.tracks.length >= 3) {
              const seed = list.tracks[2]!;
              const favRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/tracks/${trackB.id}/favorite`, {
                    method: "PUT",
                    headers: { "remote-user": "danie", "remote-groups": "admins" },
                  }),
                ),
              );
              expect(favRes.status).toBe(200);

              const danieSimRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/tracks/${seed.id}/similar?limit=5`, {
                    headers: { "remote-user": "danie", "remote-groups": "admins" },
                  }),
                ),
              );
              const tuyetSimRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/tracks/${seed.id}/similar?limit=5`, {
                    headers: { "remote-user": "tuyet", "remote-groups": "music" },
                  }),
                ),
              );
              const danieSim = (yield* Effect.promise(() => danieSimRes.json())) as {
                tracks: Array<{ id: string }>;
              };
              const tuyetSim = (yield* Effect.promise(() => tuyetSimRes.json())) as {
                tracks: Array<{ id: string }>;
              };
              const danieIds = danieSim.tracks.map((t) => t.id);
              const tuyetIds = tuyetSim.tracks.map((t) => t.id);
              expect(danieIds.indexOf(trackB.id)).toBeLessThan(danieIds.indexOf(trackA.id));
              expect(tuyetIds.indexOf(trackA.id)).toBeLessThan(tuyetIds.indexOf(trackB.id));
            }
          }),
        ),
        Effect.provide(BunServices.layer),
      ),
  );

  it.live(
    "serves public /api/capabilities, /api/* CORS headers, and CLI pairing bootstrap while persisting environment_id across restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-env-caps-" });
        const dbPath = path.join(dir, "grace.sqlite");

        const buildFileServerLayer = (overrides?: {
          readonly environmentName?: string;
          readonly acquisitionUrl?: Option.Option<string>;
          readonly audioMuseUrl?: Option.Option<string>;
          readonly publicOrigin?: Option.Option<string>;
        }) =>
          Main.router.pipe(
            Layer.provideMerge(
              Sqlite.makeLayer(
                { open: (options) => SqliteClient.make(options) },
                { filename: dbPath, backgroundMaintenance: false },
              ),
            ),
            Layer.provideMerge(Reactivity.layer),
            Layer.provideMerge(
              Layer.succeed(ServerConfig.ServerConfig, {
                host: "127.0.0.1",
                port: 0,
                unixSocket: Option.none(),
                dbPath,
                musicDir: FIXTURES_TRACKS_DIR,
                webDistDir: Option.none(),
                version: "0.1.0",
                trustProxyAuth: false,
                adminGroups: ["admins"],
                devUser: Option.none(),
                scanOnStart: false,
                scanIntervalSec: 0,
                audioMuseUrl: overrides?.audioMuseUrl ?? Option.none(),
                audioMuseApiToken: Option.none(),
                subsonicServiceUser: Option.none(),
                subsonicServicePassword: Option.none(),
                acquisitionUrl: overrides?.acquisitionUrl ?? Option.none(),
                importUrl: Option.none(),
                environmentName: overrides?.environmentName ?? "Grace",
                publicOrigin: overrides?.publicOrigin ?? Option.none(),
              }),
            ),
            Layer.provideMerge(Layer.merge(HttpServer.layerServices, BunServices.layer)),
          );

        // First boot: verify unauthenticated /api/capabilities, CORS preflight/response headers, and CLI bootstrap pairing.
        let firstEnvironmentId = "";
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              buildFileServerLayer({
                environmentName: "supercomputer",
                acquisitionUrl: Option.some("http://acquisition:5031"),
                audioMuseUrl: Option.none(),
                publicOrigin: Option.some("https://grace.c-137.me"),
              }),
            ),
          ),
          (webHandler) =>
            Effect.gen(function* () {
              // Unauthenticated /api/capabilities works and has CORS headers.
              const capsRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/capabilities")),
              );
              expect(capsRes.status).toBe(200);
              expect(capsRes.headers.get("access-control-allow-origin")).toBe("*");
              expect(capsRes.headers.get("access-control-allow-methods")).toBe(
                "GET, POST, PUT, PATCH, DELETE, OPTIONS",
              );
              expect(capsRes.headers.get("access-control-allow-headers")).toBe(
                "Authorization, Content-Type, Accept, Range, X-Grace-Relay-Client-Auth",
              );
              expect(capsRes.headers.get("access-control-expose-headers")).toBe(
                "Content-Range, Content-Length, Accept-Ranges, ETag",
              );
              expect(capsRes.headers.get("access-control-max-age")).toBe("86400");
              expect(capsRes.headers.get("access-control-allow-credentials")).toBeNull();

              const caps = yield* decodeEnvironmentCapabilities(
                yield* Effect.promise(() => capsRes.json()),
              );
              expect(caps.environmentId).toMatch(/^env_[0-9a-f-]+$/u);
              firstEnvironmentId = caps.environmentId;
              expect(caps.name).toBe("supercomputer");
              expect(caps.kind).toBe("remote");
              expect(caps.version).toBe("0.1.0");
              expect(caps.features).toEqual({
                streaming: true,
                transcode: true,
                liveSync: true,
                acquisition: true,
                recognition: false,
                sonicRadio: false,
                scan: true,
                openSubsonic: true,
              });

              // OPTIONS /api/* preflight returns 204 with exact CORS headers and no credentials.
              const preflightRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/tracks", {
                    method: "OPTIONS",
                    headers: {
                      origin: "https://other.example",
                      "access-control-request-method": "GET",
                      "access-control-request-headers": "Authorization, Range",
                    },
                  }),
                ),
              );
              expect(preflightRes.status).toBe(204);
              expect(preflightRes.headers.get("access-control-allow-origin")).toBe("*");
              expect(preflightRes.headers.get("access-control-allow-methods")).toBe(
                "GET, POST, PUT, PATCH, DELETE, OPTIONS",
              );
              expect(preflightRes.headers.get("access-control-allow-headers")).toBe(
                "Authorization, Content-Type, Accept, Range, X-Grace-Relay-Client-Auth",
              );
              expect(preflightRes.headers.get("access-control-expose-headers")).toBe(
                "Content-Range, Content-Length, Accept-Ranges, ETag",
              );
              expect(preflightRes.headers.get("access-control-max-age")).toBe("86400");
              expect(preflightRes.headers.get("access-control-allow-credentials")).toBeNull();

              // Unauthenticated /api/me returns 401 JSON with CORS headers.
              const unauthRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/me")),
              );
              expect(unauthRes.status).toBe(401);
              expect(unauthRes.headers.get("access-control-allow-origin")).toBe("*");
              expect(unauthRes.headers.get("access-control-allow-credentials")).toBeNull();

              // Non-/api/* routes (e.g. /rest/ping.view) do not receive /api/* CORS headers.
              const restRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/rest/ping.view?f=json")),
              );
              expect(restRes.headers.get("access-control-allow-origin")).toBeNull();

              // CLI bootstrap against the same SQLite DB: pair, approve, and token create.
              const cliLayer = AuthService.layer.pipe(
                Layer.provideMerge(LibraryStore.layer),
                Layer.provideMerge(
                  Sqlite.makeLayer(
                    { open: (options) => SqliteClient.make(options) },
                    { filename: dbPath, backgroundMaintenance: false },
                  ),
                ),
                Layer.provideMerge(Reactivity.layer),
                Layer.provideMerge(
                  Layer.succeed(ServerConfig.ServerConfig, {
                    host: "127.0.0.1",
                    port: 0,
                    unixSocket: Option.none(),
                    dbPath,
                    musicDir: FIXTURES_TRACKS_DIR,
                    webDistDir: Option.none(),
                    version: "0.1.0",
                    trustProxyAuth: false,
                    adminGroups: ["admins"],
                    devUser: Option.none(),
                    scanOnStart: false,
                    scanIntervalSec: 0,
                    audioMuseUrl: Option.none(),
                    audioMuseApiToken: Option.none(),
                    subsonicServiceUser: Option.none(),
                    subsonicServicePassword: Option.none(),
                    environmentName: "supercomputer",
                    publicOrigin: Option.some("https://grace.c-137.me"),
                  }),
                ),
                Layer.provideMerge(BunServices.layer),
              );

              // 1) `grace pair` issues a 6-char code redeemable via /api/auth/mobile-exchange.
              const pairCmd = Cli.parseCliArgs(["pair", "--user", "danie", "--role", "admin"]);
              expect(pairCmd._tag).toBe("Pair");
              if (pairCmd._tag !== "Pair") throw new Error("Expected Pair command");
              const pairRes = yield* Cli.runCliCommand(pairCmd).pipe(Effect.provide(cliLayer));
              expect(pairRes.output).toContain(`https://grace.c-137.me/#pair=${pairRes.code}`);
              const exchangedRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/auth/mobile-exchange", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ code: pairRes.code, label: "CLI Web" }),
                  }),
                ),
              );
              expect(exchangedRes.status).toBe(200);
              const exchangedBody = (yield* Effect.promise(() => exchangedRes.json())) as {
                readonly token: string;
              };
              expect(exchangedBody.token.startsWith("grc_")).toBe(true);

              // 2) `grace approve <CODE>` approves a pending device-code challenge.
              const challengeRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/auth/device-code", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ label: "New Browser" }),
                  }),
                ),
              );
              const challenge = yield* decodeDeviceCodeResponse(
                yield* Effect.promise(() => challengeRes.json()),
              );
              const approveCmd = Cli.parseCliArgs(["approve", challenge.code, "--user", "danie"]);
              if (approveCmd._tag !== "Approve") throw new Error("Expected Approve command");
              yield* Cli.runCliCommand(approveCmd).pipe(Effect.provide(cliLayer));
              const pollRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/auth/device-code/poll", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ secret: challenge.secret }),
                  }),
                ),
              );
              expect(pollRes.status).toBe(200);
              const pollBody = yield* decodeDeviceCodePollResponse(
                yield* Effect.promise(() => pollRes.json()),
              );
              expect(pollBody.status).toBe("approved");

              // 3) `grace token create` mints a working grc_* Bearer token.
              const tokenCmd = Cli.parseCliArgs([
                "token",
                "create",
                "--user",
                "danie",
                "--label",
                "Direct CLI",
              ]);
              if (tokenCmd._tag !== "TokenCreate") throw new Error("Expected TokenCreate command");
              const tokenRes = yield* Cli.runCliCommand(tokenCmd).pipe(Effect.provide(cliLayer));
              const meRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/me", {
                    headers: { Authorization: `Bearer ${tokenRes.token}` },
                  }),
                ),
              );
              expect(meRes.status).toBe(200);
            }),
          (webHandler) => Effect.promise(() => webHandler.dispose()),
        );

        // Second boot against the same SQLite file: environmentId must persist across restarts.
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              buildFileServerLayer({
                environmentName: "Grace",
                acquisitionUrl: Option.none(),
                audioMuseUrl: Option.some("http://audiomuse:8000"),
              }),
            ),
          ),
          (webHandler) =>
            Effect.gen(function* () {
              const capsRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/capabilities")),
              );
              expect(capsRes.status).toBe(200);
              const caps = yield* decodeEnvironmentCapabilities(
                yield* Effect.promise(() => capsRes.json()),
              );
              expect(caps.environmentId).toBe(firstEnvironmentId);
              expect(caps.features.acquisition).toBe(false);
              expect(caps.features.sonicRadio).toBe(false);
            }),
          (webHandler) => Effect.promise(() => webHandler.dispose()),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "aggregates privacy-preserving federated ML weight deltas idempotently via FedAvg without storing raw telemetry",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(testHttpLayer)),
        (webHandler) =>
          Effect.gen(function* () {
            // Raw telemetry endpoints must not exist.
            const rawRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/telemetry/events")),
            );
            expect(rawRes.status).toBe(404);

            // Round 0 returns default initial weights.
            const initRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/ml/federated/model")),
            );
            expect(initRes.status).toBe(200);
            const initModel = yield* decodeFederatedGlobalModelResponse(
              yield* Effect.promise(() => initRes.json()),
            );
            expect(initModel.round).toBe(0);
            expect(initModel.contributorUpdates).toBe(0);

            const makeDelta = (biasDelta: number) => ({
              modelVersion: initModel.modelVersion,
              skipWeights: initModel.weights.skipWeights.map((_, idx) => (idx === 1 ? 0.15 : 0)),
              skipBias: biasDelta,
              shuffleWeights: initModel.weights.shuffleWeights.map(() => 0.02),
              shuffleBias: 0.08,
              suggestionWeights: initModel.weights.suggestionWeights.map(() => 0.03),
              suggestionBias: 0.05,
              zoneSkipLogits: [0.1, 0, 0, 0, -0.05],
              flowSkipLogits: [0, 0.08, 0, 0, 0, 0, 0, 0],
            });

            const update1 = {
              updateId: "fed_upd_1",
              modelVersion: initModel.modelVersion,
              baseRound: 0,
              sampleCount: 12,
              clipNorm: 1.0,
              dpEpsilon: 4.0,
              delta: makeDelta(0.25),
            };

            const post1 = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/ml/federated/update", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(update1),
                }),
              ),
            );
            expect(post1.status).toBe(200);
            const round1 = yield* decodeFederatedGlobalModelResponse(
              yield* Effect.promise(() => post1.json()),
            );
            expect(round1.accepted).toBe(true);
            expect(round1.round).toBe(1);
            expect(round1.contributorUpdates).toBe(1);
            expect(round1.totalSamples).toBe(12);
            expect(round1.weights.skipBias).toBeGreaterThan(initModel.weights.skipBias);

            // Replaying the same updateId is idempotent and does not double-count.
            const replay = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/ml/federated/update", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(update1),
                }),
              ),
            );
            expect(replay.status).toBe(200);
            const replayModel = yield* decodeFederatedGlobalModelResponse(
              yield* Effect.promise(() => replay.json()),
            );
            expect(replayModel.accepted).toBe(false);
            expect(replayModel.round).toBe(1);

            // Second device update advances to round 2.
            const post2 = yield* Effect.promise(() =>
              webHandler.handler(
                new Request("http://grace.local/api/ml/federated/update", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    ...update1,
                    updateId: "fed_upd_2",
                    baseRound: 1,
                    sampleCount: 18,
                    delta: makeDelta(0.15),
                  }),
                }),
              ),
            );
            expect(post2.status).toBe(200);
            const round2 = yield* decodeFederatedGlobalModelResponse(
              yield* Effect.promise(() => post2.json()),
            );
            expect(round2.accepted).toBe(true);
            expect(round2.round).toBe(2);
            expect(round2.contributorUpdates).toBe(2);
            expect(round2.totalSamples).toBe(30);
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );
});
