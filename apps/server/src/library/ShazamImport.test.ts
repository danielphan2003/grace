import { decodeMusicMemoriesResponse } from "@grace/contracts";
import { ProviderRegistry, RecognitionService, ShazamProvider } from "@grace/providers";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect, it } from "../testing/effectTest.ts";
import { makeTestHttpLayer } from "../testing/app.testkit.ts";
import { parseShazam } from "./ShazamImport.ts";

const csv = [
  '\uFEFF"artist","title","status","date","longitude","latitude"',
  '"Erid Ensemble","Grace Note","MATCH","2025-01-02T00:15:00Z","10.123456","0"',
  '"ÉRID ENSEMBLE","Grace -  Note","MATCH","2025-01-02T00:00:00Z",,',
  '"Erid Ensemble","Grace Note","MATCH","2025-01-02T00:15:01Z",,',
  '"A, B","Say ""hi""\nagain","MATCH","2025-01-02T00:00:00Z","-200","30"',
  '"A","Invalid","MATCH","bad date",,',
].join("\r\n");

describe("Shazam memories", () => {
  it("groups by normalized song and earliest time, including coordinates from a later repeat", () => {
    const result = parseShazam(csv);
    expect(result.listens).toHaveLength(3);
    expect(result.invalid).toBe(1);
    expect(result.duplicates).toBe(1);
    expect(result.listens[0]?.heardAtMs).toBe(Date.parse("2025-01-02T00:00:00Z"));
    expect(result.listens[0]?.placeLabel).toBe("0.0000, 10.1235");
    expect(result.listens[1]?.title).toBe('Say "hi"\nagain');
    expect(result.listens[1]?.placeLabel).toBeUndefined();
    expect(() => parseShazam("wrong,columns\na,b")).toThrow("Invalid SyncedSongs.csv");
    expect(() => parseShazam(csv + '\n"broken')).toThrow("Invalid SyncedSongs.csv");
  });

  it.effect(
    "authenticates, previews without writing, retries per user, and links live and imported tracks",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const recognition = new RecognitionService(
          new ProviderRegistry("server", [
            new ShazamProvider(async () => {
              calls++;
              return calls === 3
                ? { matches: [] }
                : { track: { title: "GRACE note", subtitle: "Erid Ensemble" } };
            }),
          ]),
        );
        const app = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(makeTestHttpLayer({ devUser: Option.none(), recognition })),
          ),
          (web) => Effect.promise(() => web.dispose()),
        );
        const request = (path: string, body?: unknown, user = "listener") =>
          Effect.promise(() =>
            app.handler(
              new Request("http://grace.local/api/" + path, {
                headers: {
                  "content-type": "application/json",
                  ...(user && { "remote-user": user, "remote-groups": "admins" }),
                },
                ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
              }),
            ),
          );
        const read = (res: Response) => Effect.promise(() => res.json());
        const preview = "memories/import/shazam/preview";
        const commit = "memories/import/shazam/commit";
        const identify = "recognition/identify";
        const clip = { audioBase64: "AwQ=", mimeType: "audio/webm;codecs=opus" };
        for (const path of [preview, commit, identify])
          expect((yield* request(path, {}, "")).status).toBe(401);
        expect((yield* request("scan", {})).status).toBe(200);
        expect(yield* read(yield* request("capabilities"))).toMatchObject({
          features: { recognition: true },
        });
        expect((yield* request(preview, { csv: "wrong" })).status).toBe(400);
        expect(yield* read(yield* request(preview, { csv }))).toEqual({
          rows: 5,
          duplicates: 1,
          invalid: 1,
          matched: 2,
          withLocation: 1,
          pending: 3,
          existing: 0,
          imported: 0,
        });
        expect(yield* read(yield* request("memories"))).toEqual({ memories: [] });
        expect(yield* read(yield* request(commit, { csv }))).toMatchObject({
          imported: 3,
          pending: 0,
        });
        expect(yield* read(yield* request(commit, { csv }))).toMatchObject({
          existing: 3,
          imported: 0,
        });
        expect(yield* read(yield* request("memories", undefined, "other"))).toEqual({
          memories: [],
        });
        expect(yield* read(yield* request(commit, { csv }, "other"))).toMatchObject({
          imported: 3,
        });
        expect((yield* request(identify, { ...clip, audioBase64: "??" })).status).toBe(400);
        expect((yield* request(identify, { ...clip, mimeType: "text/html" })).status).toBe(415);
        expect(
          (yield* request(identify, {
            ...clip,
            audioBase64: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"),
          })).status,
        ).toBe(413);
        expect(calls).toBe(0);
        expect(yield* read(yield* request(identify, clip))).toMatchObject({
          song: { providerId: "shazam" },
          track: { title: "Grace Note" },
        });
        const { memories } = yield* decodeMusicMemoriesResponse(
          yield* read(yield* request("memories")),
        );
        expect(memories).toHaveLength(3);
        expect(memories.filter((item) => item.trackId)).toHaveLength(2);
        expect(yield* read(yield* request(identify, { ...clip, saveMemory: true }))).toMatchObject({
          memory: { source: "listen", trackId: memories[0]?.trackId },
        });
        expect(yield* read(yield* request(identify, { ...clip, saveMemory: true }))).toEqual({
          song: null,
        });
        expect(
          (yield* decodeMusicMemoriesResponse(yield* read(yield* request("memories")))).memories,
        ).toHaveLength(4);
      }),
  );
});
