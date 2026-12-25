import { expect, test } from "bun:test";
import * as NodeCrypto from "node:crypto";
import {
  AcoustIdProvider,
  AcrCloudProvider,
  AuddProvider,
  ProviderRegistry,
  RecognitionService,
  RemoteRecognitionProvider,
  ShazamProvider,
  type MusicProvider,
} from "./index.ts";

const clip = new Uint8Array([2, 3, 5]);
const mime = "audio/webm";
const chain = (...providers: MusicProvider[]) =>
  new RecognitionService(new ProviderRegistry("server", providers));

test("optional providers are disabled without credentials and filtered by environment", async () => {
  const providers = [
    new AcrCloudProvider(),
    new AuddProvider("  "),
    new AcoustIdProvider("", async () => {
      throw new Error("unexpected tool");
    }),
  ];
  const service = chain(...providers);
  expect(service.status().map((p) => p.state)).toEqual(["disabled", "disabled", "disabled"]);
  expect(service.available).toBe(false);
  expect(new ProviderRegistry("web", providers).active).toHaveLength(0);
  await expect(service.identify(clip, mime)).rejects.toThrow("unavailable");
});

test("SongRec metadata wins without uploading a clip to other providers", async () => {
  let uploads = 0;
  const service = chain(
    new ShazamProvider(async (bytes, format) => {
      expect(bytes).toEqual(clip);
      expect(format).toBe(mime);
      return {
        track: {
          key: "42",
          title: "Song",
          subtitle: "Artist",
          images: { coverart: "https://example.org/art" },
          isrc: "example",
          sections: [{ metadata: [{ title: "Album", text: "Studio" }] }],
        },
      };
    }),
    new AuddProvider("example", async () => {
      uploads++;
      return Response.json({});
    }),
  );
  expect(service.available).toBe(true);
  expect(await service.identify(clip, mime)).toEqual({
    title: "Song",
    artist: "Artist",
    album: "Studio",
    externalId: "42",
    artworkUrl: "https://example.org/art",
    isrc: "example",
    providerId: "shazam",
  });
  expect(uploads).toBe(0);
});

test("a Shazam miss falls through to AudD multipart upload", async () => {
  const service = chain(
    new ShazamProvider(async () => ({ matches: [] })),
    new AuddProvider("example", (url, init) => {
      expect(url).toBe("https://api.audd.io/");
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("error");
      const form = init.body as FormData;
      expect(form.get("api_token")).toBe("example");
      const file = form.get("file") as File;
      expect(file.type).toBe(mime);
      expect(file.size).toBe(clip.length);
      return Promise.resolve(
        Response.json({
          status: "success",
          result: { artist: "Band", title: "Song", album: "Live" },
        }),
      );
    }),
  );
  expect(await service.identify(clip, mime)).toEqual({
    artist: "Band",
    title: "Song",
    album: "Live",
    providerId: "audd",
  });
});

test("a Shazam miss falls through to ACRCloud humming with a signed upload", async () => {
  const timestamp = 1_700_000_000;
  const service = chain(
    new ShazamProvider(async () => ({ matches: [] })),
    new AcrCloudProvider(
      "identify.example.com",
      "access-key",
      "access-secret",
      (url, init) => {
        expect(url).toBe("https://identify.example.com/v1/identify");
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("error");
        const form = init.body as FormData;
        expect(form.get("access_key")).toBe("access-key");
        expect(form.get("data_type")).toBe("audio");
        expect(form.get("signature_version")).toBe("1");
        expect(form.get("timestamp")).toBe(String(timestamp));
        expect(form.get("sample_bytes")).toBe(String(clip.length));
        const expectedSignature = NodeCrypto.createHmac("sha1", "access-secret")
          .update(
            ["POST", "/v1/identify", "access-key", "audio", "1", String(timestamp)].join("\n"),
          )
          .digest("base64");
        expect(form.get("signature")).toBe(expectedSignature);
        const sample = form.get("sample") as File;
        expect(sample.type).toBe(mime);
        expect(sample.size).toBe(clip.length);
        return Promise.resolve(
          Response.json({
            status: { code: 0, msg: "Success", version: "1.0" },
            metadata: {
              humming: [
                {
                  title: "As Long As You Love Me",
                  artists: [{ name: "Backstreet Boys" }],
                  album: { name: "Beautiful" },
                  external_ids: { isrc: "USJAY9700001" },
                  acrid: "2167d4c8d51d2944881be2fc128372f6",
                  score: "0.88",
                },
              ],
            },
          }),
        );
      },
      () => timestamp * 1000,
    ),
  );
  expect(await service.identify(clip, mime)).toEqual({
    title: "As Long As You Love Me",
    artist: "Backstreet Boys",
    album: "Beautiful",
    isrc: "USJAY9700001",
    confidence: 0.88,
    externalId: "2167d4c8d51d2944881be2fc128372f6",
    providerId: "acrcloud",
  });
});

test("provider errors fall through to AcoustID and only a fingerprint is sent", async () => {
  const service = chain(
    new ShazamProvider(async () => {
      throw new Error("tool failed");
    }),
    new AuddProvider("example", async () => new Response("", { status: 429 })),
    new AcoustIdProvider(
      "client",
      async () => ({ duration: 9.3, fingerprint: "fingerprint" }),
      async (url, init) => {
        expect(url).toBe("https://api.acoustid.org/v2/lookup");
        expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
          client: "client",
          duration: "9",
          fingerprint: "fingerprint",
          meta: "recordings",
        });
        return Response.json({
          status: "ok",
          results: [
            { score: 0.1, recordings: [{ title: "Wrong", artists: [{ name: "Other" }] }] },
            {
              score: 0.9,
              recordings: [
                {},
                {
                  id: "mbid",
                  title: "Right",
                  duration: 120,
                  artists: [{ name: "A" }, { name: "B" }],
                },
              ],
            },
          ],
        });
      },
    ),
  );
  expect(await service.identify(clip, mime)).toEqual({
    providerId: "acoustid",
    title: "Right",
    artist: "A, B",
    durationMs: 120000,
    externalId: "mbid",
    confidence: 0.9,
  });
  expect(JSON.stringify(service.status())).not.toContain("client");
});

test("valid negative results are distinct from malformed responses or failed requests", async () => {
  const miss = chain(
    new ShazamProvider(async () => ({ matches: [] })),
    new AuddProvider("example", async () => Response.json({ status: "success", result: null })),
  );
  expect(await miss.identify(clip, mime)).toBeNull();
  const failed = chain(
    new ShazamProvider(async () => ({ track: { title: "Incomplete" } })),
    new AuddProvider("example", async () => Response.json({ status: "error" })),
    new AcoustIdProvider(
      "example",
      async () => ({}),
      async () => {
        throw new Error("unexpected request");
      },
    ),
  );
  await expect(failed.identify(clip, mime)).rejects.toThrow("Recognition unavailable");
});

test("RemoteRecognitionProvider delegates to the acquisition bridge and preserves provider metadata", async () => {
  const remote = new RemoteRecognitionProvider("http://acquisition:5031/", async (url, init) => {
    expect(url).toBe("http://acquisition:5031/recognition/identify");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    const parsed = JSON.parse(String(init.body)) as {
      audioBase64: string;
      mimeType: string;
      providers?: unknown;
    };
    expect(parsed.audioBase64).toBe(Buffer.from(clip).toString("base64"));
    expect(parsed.mimeType).toBe(mime);
    expect(parsed.providers).toBeUndefined();
    return Response.json({
      song: {
        title: "Grace Note",
        artist: "Erid Ensemble",
        album: "Echoes",
        providerId: "shazam",
        externalId: "99",
      },
    });
  });
  const service = chain(remote);
  expect(service.available).toBe(true);
  expect(await service.identify(clip, mime)).toEqual({
    title: "Grace Note",
    artist: "Erid Ensemble",
    album: "Echoes",
    providerId: "shazam",
    externalId: "99",
  });
});

test("RemoteRecognitionProvider forwards configured provider credentials to acquisition bridge", async () => {
  const remote = new RemoteRecognitionProvider(
    "http://acquisition:5031/",
    async (_url, init) => {
      const parsed = JSON.parse(String(init.body)) as {
        providers?: {
          acrcloud?: { host: string; accessKey: string; accessSecret: string };
          audd?: { token: string };
          acoustid?: { token: string };
        };
      };
      expect(parsed.providers).toEqual({
        acrcloud: { host: "identify.example", accessKey: "ak", accessSecret: "as" },
        audd: { token: "audd-tok" },
        acoustid: { token: "acoust-tok" },
      });
      return Response.json({ song: null });
    },
    {
      acrcloud: { host: "identify.example", accessKey: "ak", accessSecret: "as" },
      audd: { token: "audd-tok" },
      acoustid: { token: "acoust-tok" },
    },
  );
  expect(await chain(remote).identify(clip, mime)).toBeNull();
});
