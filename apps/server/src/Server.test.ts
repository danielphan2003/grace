// @effect-diagnostics nodeBuiltinImport:off -- computes PKCE S256 code_challenge in test.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import {
  decodeHealthResponse,
  decodeLibraryStats,
  decodeListeningHistoryResponse,
  decodeLyricsDocument,
  decodeMobilePairResponse,
  decodeMutationReceipt,
  decodePlaybackQueueState,
  decodeScanSummary,
  decodeSyncDeltaResponse,
  decodeSyncEventsResponse,
  decodeTrackSearchResponse,
  decodeUserIdentity,
  decodeWsTicketResponse,
  MemoryId,
  MusicMemory,
  Track,
  TrackId,
  UserId,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";

import * as AuthService from "./auth/AuthService.ts";
import * as LibraryStore from "./library/LibraryStore.ts";
import * as SyncHub from "./sync/SyncHub.ts";
import { makeTestHttpLayer, testHttpLayer, testServicesLayer } from "./testing/app.testkit.ts";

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

            // Favorites PUT + GET + DELETE persistence.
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
            };
            expect(addFavJson.trackIds).toEqual([graceTrack.id]);

            const listFavRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/favorites")),
            );
            expect(listFavRes.status).toBe(200);
            const listFavJson = (yield* Effect.promise(() => listFavRes.json())) as {
              readonly trackIds: ReadonlyArray<string>;
            };
            expect(listFavJson.trackIds).toEqual([graceTrack.id]);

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
            };
            expect(delFavJson.trackIds).toEqual([]);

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

          // POST /api/auth/pair issues a single-use pairing code and pairUri.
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
          expect(pair.pairUri).toContain("grace://pair?server=");
          expect(pair.pairUri).toContain(`code=${encodeURIComponent(pair.code)}`);

          const pairExchangeRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/auth/mobile-exchange", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ code: pair.code, label: "Paired Device" }),
              }),
            ),
          );
          expect(pairExchangeRes.status).toBe(200);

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
});
