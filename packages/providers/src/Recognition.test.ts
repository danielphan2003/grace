// @effect-diagnostics nodeBuiltinImport:off -- bun test creates a temporary directory for fake recognition tool scripts.
import { expect, test } from "bun:test";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  AcoustIdProvider,
  AcrCloudProvider,
  AuddProvider,
  ProviderRegistry,
  RecognitionRateLimitedError,
  RecognitionService,
  RemoteRecognitionProvider,
  ShazamProvider,
  type MusicProvider,
} from "./index.ts";
import { createSongRecTool, resetShazamCooldown } from "./Recognition.ts";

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

test("ShazamProvider enforces 429 cooldown fail-fast and falls through to next provider", async () => {
  let nowMs = 1_000_000;
  let shazamCalls = 0;
  const shazam = new ShazamProvider(
    async () => {
      shazamCalls++;
      throw new RecognitionRateLimitedError(60);
    },
    () => nowMs,
  );

  await expect(shazam.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 60,
  });
  expect(shazamCalls).toBe(1);

  nowMs += 15_000;
  await expect(shazam.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 45,
  });
  expect(shazamCalls).toBe(1);

  // Near expiry, retryAfterSec clamps to >= 5.
  nowMs += 43_000;
  await expect(shazam.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 5,
  });
  expect(shazamCalls).toBe(1);

  // RecognitionService still tries subsequent providers; if they match, the match wins.
  const serviceWithFallback = chain(
    shazam,
    new AuddProvider("example", async () =>
      Response.json({
        status: "success",
        result: { artist: "Fallback Artist", title: "Fallback Song" },
      }),
    ),
  );
  expect(await serviceWithFallback.identify(clip, mime)).toEqual({
    artist: "Fallback Artist",
    title: "Fallback Song",
    providerId: "audd",
  });
  expect(shazamCalls).toBe(1);

  // If no provider matches and none answered cleanly, RecognitionRateLimitedError is rethrown.
  const serviceOnlyRateLimited = chain(
    shazam,
    new AuddProvider("example", async () => new Response("", { status: 500 })),
  );
  await expect(serviceOnlyRateLimited.identify(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 5,
  });
  expect(shazamCalls).toBe(1);
});

test("distinct ShazamProvider instances share the default 429 cooldown", async () => {
  resetShazamCooldown();
  try {
    let firstCalls = 0;
    let secondCalls = 0;
    const first = new ShazamProvider(async () => {
      firstCalls++;
      throw new RecognitionRateLimitedError(60);
    });
    const second = new ShazamProvider(async () => {
      secondCalls++;
      return { track: { title: "Song", subtitle: "Artist" } };
    });

    await expect(first.recognize(clip, mime)).rejects.toMatchObject({
      name: "RecognitionRateLimitedError",
      retryAfterSec: 60,
    });
    expect(firstCalls).toBe(1);

    let caught: unknown;
    try {
      await second.recognize(clip, mime);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RecognitionRateLimitedError);
    expect((caught as RecognitionRateLimitedError).retryAfterSec).toBeGreaterThanOrEqual(5);
    expect((caught as RecognitionRateLimitedError).retryAfterSec).toBeLessThanOrEqual(60);
    expect(secondCalls).toBe(0);
  } finally {
    resetShazamCooldown();
  }
});

test("AudD, AcoustID, and ACRCloud convert HTTP 429 to RecognitionRateLimitedError", async () => {
  const audd = new AuddProvider(
    "token",
    async () => new Response("", { status: 429, headers: { "retry-after": "33" } }),
  );
  await expect(audd.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 33,
  });

  const acoustid = new AcoustIdProvider(
    "client",
    async () => ({ duration: 10, fingerprint: "fp" }),
    async () => new Response("", { status: 429, headers: { "retry-after": "18" } }),
  );
  await expect(acoustid.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 18,
  });

  const acrcloud = new AcrCloudProvider(
    "identify.example.com",
    "ak",
    "as",
    async () => new Response("", { status: 429, headers: { "retry-after": "27" } }),
  );
  await expect(acrcloud.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 27,
  });
});

test("ShazamProvider treats missing matches without track as null miss", async () => {
  const shazam = new ShazamProvider(async () => ({}));
  expect(await shazam.recognize(clip, mime)).toBeNull();
});

test("RemoteRecognitionProvider converts HTTP 429 with Retry-After header or JSON to RecognitionRateLimitedError", async () => {
  const withHeader = new RemoteRecognitionProvider(
    "http://acquisition:5031",
    async () =>
      new Response(JSON.stringify({ error: "rate limited" }), {
        status: 429,
        headers: { "retry-after": "42", "content-type": "application/json" },
      }),
  );
  await expect(withHeader.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 42,
  });

  const withJson = new RemoteRecognitionProvider("http://acquisition:5031", async () =>
    Response.json({ error: "rate limited", retryAfterSec: 17 }, { status: 429 }),
  );
  await expect(withJson.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 17,
  });

  const withClampedDefault = new RemoteRecognitionProvider(
    "http://acquisition:5031",
    async () => new Response("", { status: 429, headers: { "retry-after": "2" } }),
  );
  await expect(withClampedDefault.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 5,
  });

  const withMissingHint = new RemoteRecognitionProvider(
    "http://acquisition:5031",
    async () => new Response("", { status: 429 }),
  );
  await expect(withMissingHint.recognize(clip, mime)).rejects.toMatchObject({
    name: "RecognitionRateLimitedError",
    retryAfterSec: 60,
  });
});

test("createSongRecTool immediately kills hanging subprocess on stderr 429 without leaking stderr", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-429-test-"));
  try {
    const fakeFfmpeg = NodePath.join(dir, "ffmpeg");
    const fakeSongRec = NodePath.join(dir, "songrec");
    const sentinel = NodePath.join(dir, "survived");
    await NodeFSP.writeFile(fakeFfmpeg, "#!/bin/sh\nexit 0\n", "utf8");
    await NodeFSP.writeFile(
      fakeSongRec,
      `#!/bin/sh\necho 'Error: 429 Too Many Requests secret-stderr-token' >&2\nsleep 5\ntouch '${sentinel}'\n`,
      "utf8",
    );
    await NodeFSP.chmod(fakeFfmpeg, 0o755);
    await NodeFSP.chmod(fakeSongRec, 0o755);

    const tool = createSongRecTool(fakeSongRec, fakeFfmpeg);
    expect(tool).toBeDefined();

    let caught: unknown;
    try {
      await tool!(clip, mime);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RecognitionRateLimitedError);
    expect((caught as RecognitionRateLimitedError).retryAfterSec).toBe(60);
    expect((caught as Error).message).not.toContain("secret-stderr-token");
    expect((caught as Error).message).not.toContain("429 Too Many Requests");
    await expect(NodeFSP.access(sentinel)).rejects.toThrow();
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});
