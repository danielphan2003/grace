import { expect, test } from "bun:test";
import { u8ToBase64 } from "bgutils-js/utils";
import { decodeColdStartToken } from "bgutils-js/webpo";
import {
  FormatInitializationMetadata,
  MediaHeader,
  UMPPartId,
  VideoPlaybackAbrRequest,
} from "googlevideo/protos";

import { evaluatePlayer, initializeBotGuard } from "./BotGuard.ts";
import { PoTokenMinter, type TokenSession } from "./PoTokenMinter.ts";
import { YoutubeProvider, YoutubeVideoUnavailableError } from "./YoutubeProvider.ts";

const videoId = "testVideo01";
const format = {
  itag: 251,
  mimeType: 'audio/webm; codecs="opus"',
  bitrate: 128000,
  audioQuality: "AUDIO_QUALITY_MEDIUM",
  lastModified: "1",
  contentLength: "4",
  approxDurationMs: "1000",
};
const fakeFetch = (handler: (req: Request) => Response) =>
  (async (input, init) =>
    handler(
      new Request(input instanceof Request ? input.url : String(input), init),
    )) as typeof fetch;

test("cold start never waits for the pending singleton and an expired session is discarded", async () => {
  const ready = Promise.withResolvers<TokenSession>();
  let calls = 0;
  let now = 0;
  const tokens = new PoTokenMinter(
    () => {
      calls++;
      return ready.promise;
    },
    () => now,
  );
  const first = tokens.start();
  const second = tokens.start();
  expect(decodeColdStartToken(await tokens.mint(videoId)).contentBinding).toBe(videoId);
  ready.resolve({ ttlSeconds: 10, mintCallback: async (id) => "proof:" + id, dispose: () => {} });
  await Promise.all([first, second]);
  expect(calls).toBe(1);
  expect(await tokens.mint(videoId)).toBe("proof:" + videoId);
  now = 10001;
  expect(tokens.warm).toBe(false);
  expect(tokens.state).toBe("degraded");
  expect(decodeColdStartToken(await tokens.mint(videoId)).contentBinding).toBe(videoId);
  tokens.dispose();
});

test("warm minter prefetches, shares in-flight mints, evicts LRU and refreshes", async () => {
  const calls: string[] = [];
  let disposed = 0;
  const tokens = new PoTokenMinter(async () => ({
    ttlSeconds: 3600,
    mintCallback: async (id) => {
      calls.push(id);
      if (id === "failed") throw new Error("unavailable");
      return "proof:" + id;
    },
    dispose: () => {
      disposed++;
    },
  }));
  await tokens.start();
  tokens.prefetch(Array.from({ length: 32 }, (_, i) => String(i)));
  await Promise.all([tokens.mint("0"), tokens.mint("0"), tokens.mint("32"), tokens.mint("1")]);
  expect(calls.slice(32)).toEqual(["32", "1"]);
  await tokens.start();
  expect(disposed).toBe(1);
  await tokens.mint("0");
  expect(calls.at(-1)).toBe("0");
  expect(decodeColdStartToken(await tokens.mint("failed")).contentBinding).toBe("failed");
  tokens.dispose();
});

test("BgUtils and the isolated DOM shim exchange a synthetic challenge and mint a bound token", async () => {
  const script = `globalThis.fixture = { a(program, ready) {
    if (atob(btoa("test")) !== "test" || document.location !== window.location || typeof Bun !== "undefined" || typeof process !== "undefined") throw Error();
    ready((respond, args) => {
      args[2][0] = async key => async binding => new Uint8Array([key[0],...binding]);
      respond(program);
    });
  }}`;
  const session = await initializeBotGuard(
    fakeFetch((req) =>
      req.url.endsWith("/Create")
        ? Response.json([["msg", [script], null, "hash", "challenge", "fixture"]])
        : Response.json(["AQ==", 600]),
    ),
  );
  try {
    expect(session.ttlSeconds).toBe(600);
    expect(await session.mintCallback("AB")).toBe("AUFC");
    expect(await evaluatePlayer("return {n: 'example'}")).toEqual({ n: "example" });
  } finally {
    session.dispose();
  }
});

const statefulPlayerBase = (tag: string) => `
const __tag = ${JSON.stringify(tag)};
const exportedVars = (() => {
  let calls = 0;
  return {
    nsigFunction: (n, sp, s) => {
      calls += 1;
      return {
        get: key => key === "n" ? calls + ":" + n + ":" + sp + ":" + s : key === sp ? s + ":" + calls : undefined
      };
    }
  };
})();`;

const playerCall = (
  n: string,
  sp: string,
  s: string,
) => `function process(n = "", sp = "", s = "") {
  const ctor = exportedVars.nsigFunction(n, sp, s);
  return { n: ctor.get("n"), sig: ctor.get(sp) };
}
return process(${JSON.stringify(n)}, ${JSON.stringify(sp)}, ${JSON.stringify(s)});`;

test("reuses a persistent BotGuard player VM while isolating per-call arguments", async () => {
  const base = statefulPlayerBase("reuse");
  const first = await evaluatePlayer(`${base}\n${playerCall("first", "sig", "s1")}`);
  const second = await evaluatePlayer(`${base}\n${playerCall("second", "sig", "s2")}`);
  expect(first).toEqual({ n: "1:first:sig:s1", sig: "s1:1" });
  expect(second).toEqual({ n: "2:second:sig:s2", sig: "s2:2" });
});

test("disposes a failed BotGuard player VM and recovers on the next call", async () => {
  const base = statefulPlayerBase("recovery");
  const before = await evaluatePlayer(`${base}\n${playerCall("before", "sig", "s1")}`);
  expect(before).toEqual({ n: "1:before:sig:s1", sig: "s1:1" });
  const failing = `${base}\nfunction process(n = "", sp = "", s = "") {
  throw new Error("player failure");
}
return process("bad", "", "");`;
  await expect(evaluatePlayer(failing)).rejects.toThrow("player failure");
  const after = await evaluatePlayer(`${base}\n${playerCall("after", "sig", "s3")}`);
  expect(after).toEqual({ n: "1:after:sig:s3", sig: "s3:1" });
});

test("airgapped initialization degrades to cold tokens", async () => {
  const tokens = new PoTokenMinter(() =>
    initializeBotGuard(fakeFetch(() => new Response(null, { status: 503 }))),
  );
  await tokens.start();
  expect(tokens.state).toBe("degraded");
  expect(decodeColdStartToken(await tokens.mint(videoId)).contentBinding).toBe(videoId);
  tokens.dispose();
});

test("a successful challenge without an integrity grant leaves provider status degraded", async () => {
  const script = "globalThis.fixture={a(program, ready){ready(reply => reply(program))}}";
  const tokens = new PoTokenMinter(() =>
    initializeBotGuard(
      fakeFetch((req) =>
        req.url.endsWith("/Create")
          ? Response.json([["msg", [script], null, "hash", "sample", "fixture"]])
          : Response.json([null, 600]),
      ),
    ),
  );
  await tokens.start();
  expect(new YoutubeProvider(fetch, tokens).health()).toEqual({
    state: "degraded",
    poTokenWarm: false,
  });
  tokens.dispose();
});

test("YouTube.js parses video search results through the fetch adapter", async () => {
  const videoRenderer = {
    videoId,
    title: { simpleText: "Example" },
    ownerText: { simpleText: "Channel" },
    lengthText: { simpleText: "2:10" },
    thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/example.jpg" }] },
  };
  const youtube = new YoutubeProvider(
    fakeFetch(() =>
      Response.json({
        contents: {
          sectionListRenderer: {
            contents: [{ itemSectionRenderer: { contents: [{ videoRenderer }] } }],
          },
        },
      }),
    ),
  );
  expect(await youtube.search("example")).toEqual([
    {
      id: videoId,
      title: "Example",
      channel: "Channel",
      durationMs: 130000,
      thumbnailUrl: "https://i.ytimg.com/example.jpg",
      webpageUrl: "https://www.youtube.com/watch?v=" + videoId,
    },
  ]);
});

test("rotates profiles, coalesces resolutions, skips failed hosts and binds web tokens", async () => {
  const profiles: string[] = [];
  let binding: string = "";
  const youtube = new YoutubeProvider((async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const client = body.context.client.clientName;
    profiles.push(client);
    if (client === "ANDROID_VR") return new Response(null, { status: 403 });
    if (client === "WEB")
      binding = decodeColdStartToken(body.serviceIntegrityDimensions.poToken).contentBinding;
    const url = ["iOS", "WEB"].includes(client)
      ? "https://test.googlevideo.com/play"
      : "https://example.org/reject";
    return Response.json({
      streamingData: { expiresInSeconds: "3600", adaptiveFormats: [{ ...format, url }] },
    });
  }) as typeof fetch);
  const [first, second] = await Promise.all([youtube.stream(videoId), youtube.stream(videoId)]);
  expect(first?.clientName).toBe("IOS");
  expect(second).toEqual(first);
  expect(profiles).toEqual(["ANDROID_VR", "iOS"]);
  const last = await youtube.stream(videoId, new Set(["IOS", "ANDROID_VR"]));
  expect(profiles.slice(2)).toEqual(["TVHTML5_SIMPLY_EMBEDDED_PLAYER", "WEB_REMIX", "WEB"]);
  expect(last?.clientName).toBe("WEB");
  expect(binding).toBe(videoId);
});

test("retries ANDROID_VR on a fresh session before falling back to the 1 MiB-limited iOS profile", async () => {
  let androidAttempts = 0;
  let iosCalls = 0;
  const youtube = new YoutubeProvider((async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    const client = body.context.client.clientName;
    if (client === "ANDROID_VR") {
      androidAttempts += 1;
      if (androidAttempts === 1) {
        return Response.json({ playabilityStatus: { status: "LOGIN_REQUIRED" } });
      }
      return Response.json({
        streamingData: {
          expiresInSeconds: "3600",
          adaptiveFormats: [{ ...format, url: "https://test.googlevideo.com/play" }],
        },
      });
    }
    if (client === "iOS") {
      iosCalls += 1;
      return Response.json({
        streamingData: {
          expiresInSeconds: "3600",
          adaptiveFormats: [
            {
              ...format,
              mimeType: 'audio/mp4; codecs="mp4a.40.2"',
              url: "https://test.googlevideo.com/ios",
            },
          ],
        },
      });
    }
    return new Response(null, { status: 403 });
  }) as typeof fetch);
  const stream = await youtube.stream(videoId);
  expect(stream?.clientName).toBe("ANDROID_VR");
  expect(androidAttempts).toBe(2);
  expect(iosCalls).toBe(0);
});

test("googlevideo consumes a synthetic audio-only UMP segment with a content-bound token", async () => {
  const formatId = { itag: 251 };
  const part = (type: number, bytes: Uint8Array) => [type, bytes.length, ...bytes];
  const packet = new Uint8Array([
    ...part(
      UMPPartId.FORMAT_INITIALIZATION_METADATA,
      FormatInitializationMetadata.encode({
        videoId,
        formatId,
        mimeType: format.mimeType,
        endSegmentNum: "1",
      }).finish(),
    ),
    ...part(
      UMPPartId.MEDIA_HEADER,
      MediaHeader.encode({
        videoId,
        formatId,
        headerId: 1,
        itag: 251,
        segmentNum: 1,
        startMs: "0",
        durationMs: "1000",
        segmentLengthBytes: "4",
      }).finish(),
    ),
    ...part(UMPPartId.MEDIA, new Uint8Array([1, 2, 3, 4, 5])),
    ...part(UMPPartId.MEDIA_END, new Uint8Array([1])),
  ]);
  const requests: VideoPlaybackAbrRequest[] = [];
  const tokens = new PoTokenMinter(async () => {
    throw new Error("unexpected warm token session");
  });
  const youtube = new YoutubeProvider(
    (async (input, init) => {
      if (String(input).includes("googlevideo.com")) {
        if (requests.length) throw new Error("unexpected extra segment");
        requests.push(VideoPlaybackAbrRequest.decode(init?.body as Uint8Array));
        return new Response(packet, { headers: { "content-type": "application/vnd.yt-ump" } });
      }
      return Response.json({
        streamingData: {
          expiresInSeconds: "3600",
          serverAbrStreamingUrl: "https://example.googlevideo.com/play?sabr=1",
          adaptiveFormats: [format],
        },
        playerConfig: {
          mediaCommonConfig: {
            mediaUstreamerRequestConfig: { videoPlaybackUstreamerConfig: "AQ==" },
          },
        },
      });
    }) as typeof fetch,
    tokens,
  );
  expect(await youtube.download(videoId, 4)).toEqual(new Uint8Array([2, 3, 4, 5]));
  expect(requests[0]?.clientAbrState?.enabledTrackTypesBitfield).toBe(1);
  const poToken = requests[0]?.streamerContext?.poToken;
  expect(poToken).toBeInstanceOf(Uint8Array);
  if (!(poToken instanceof Uint8Array)) throw new Error("Missing poToken");
  expect(decodeColdStartToken(u8ToBase64(poToken, true)).contentBinding).toBe(videoId);
});

test("download reports the byte limit when every profile exceeds it", async () => {
  const youtube = new YoutubeProvider(
    fakeFetch(() =>
      Response.json({
        streamingData: {
          expiresInSeconds: "3600",
          serverAbrStreamingUrl: "https://example.googlevideo.com/play?sabr=1",
          adaptiveFormats: [format],
        },
        playerConfig: {
          mediaCommonConfig: {
            mediaUstreamerRequestConfig: { videoPlaybackUstreamerConfig: "AQ==" },
          },
        },
      }),
    ),
  );
  await expect(youtube.download(videoId, 3)).rejects.toThrow("Audio exceeds limit");
});

test("stream rejects instead of returning null when every profile errors", async () => {
  const youtube = new YoutubeProvider(fakeFetch(() => new Response(null, { status: 403 })));
  await expect(youtube.stream(videoId)).rejects.toBeInstanceOf(Error);
});

test("stream throws YoutubeVideoUnavailableError when profiles report UNPLAYABLE", async () => {
  const youtube = new YoutubeProvider(
    fakeFetch(() =>
      Response.json({
        playabilityStatus: {
          status: "UNPLAYABLE",
          reason: "Video unavailable",
        },
      }),
    ),
  );
  await expect(youtube.stream(videoId)).rejects.toBeInstanceOf(YoutubeVideoUnavailableError);
});

test("stream and download do not treat transient reload prompts as permanently unavailable", async () => {
  const youtubeUnplayableReload = new YoutubeProvider(
    fakeFetch(() =>
      Response.json({
        playabilityStatus: {
          status: "UNPLAYABLE",
          reason: "The page needs to be reloaded.",
        },
      }),
    ),
  );
  expect(await youtubeUnplayableReload.stream(videoId)).toBeNull();
  await expect(youtubeUnplayableReload.download(videoId, 1024)).rejects.not.toBeInstanceOf(
    YoutubeVideoUnavailableError,
  );

  const youtubeErrorReload = new YoutubeProvider(
    fakeFetch(() =>
      Response.json({
        playabilityStatus: {
          status: "ERROR",
          reason: "The page needs to be reloaded.",
        },
      }),
    ),
  );
  await expect(youtubeErrorReload.stream(videoId)).rejects.not.toBeInstanceOf(
    YoutubeVideoUnavailableError,
  );
  await expect(youtubeErrorReload.download(videoId, 1024)).rejects.not.toBeInstanceOf(
    YoutubeVideoUnavailableError,
  );
});

test("stream does not classify video as permanently unavailable when earlier profiles were skipped", async () => {
  const youtube = new YoutubeProvider(
    fakeFetch(() =>
      Response.json({
        playabilityStatus: {
          status: "UNPLAYABLE",
          reason: "Video unavailable",
        },
      }),
    ),
  );
  expect(await youtube.stream(videoId, new Set(["ANDROID_VR", "IOS"]))).toBeNull();
});
