// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Tests lyrics alignment runtime manifest, multilingual romanization, syllabification, TTML/LRC/ELRC parsing, worker engine, and Effect service.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "bun:test";
import * as Effect from "effect/Effect";

import {
  ALIGNMENT_ENGINE_VERSION,
  ALIGNMENT_WORKER_PROTOCOL_VERSION,
  HTDEMUCS_MODEL,
  LyricsAlignment,
  MMS_FORCED_ALIGNER_MODEL,
  type AudioCppFfiLibrary,
  detectLyricScript,
  downmixToMono,
  ensureLyricsAlignmentAssets,
  formatEnhancedLrc,
  formatLrcTimestamp,
  isLyricsAlignmentSupportedPlatform,
  lyricsKey,
  makeLyricsAlignmentLayer,
  mapAlignedWordsToLine,
  mmsLanguageCode,
  onsetSplits,
  parseLineSyncedLrc,
  parseLyrics,
  prepareAlignmentDocument,
  prepareAlignmentLine,
  renderMusicAlignElrc,
  resampleMonoLinear,
  resolveAudioCppRuntime,
  romanizeHangul,
  romanizeHanziChar,
  romanizeKana,
  romanizeLatinToken,
  sliceMonoAudioWindow,
  splitUnitIntoSyllables,
  summarizeOffset,
  timingKey,
} from "./index.ts";
import { assembleAlignedPcmSamples } from "./audioDecode.ts";
import { createAlignmentWorkerEngine } from "./worker.ts";

describe("@grace/lyrics-alignment", () => {
  it("resolves desktop and server audio.cpp runtimes and rejects mobile/unsupported targets", () => {
    expect(resolveAudioCppRuntime("linux", "x64")?.backend).toBe("vulkan");
    expect(resolveAudioCppRuntime("darwin", "arm64")?.backend).toBe("metal");
    expect(resolveAudioCppRuntime("darwin", "x64")?.backend).toBe("cpu");
    expect(resolveAudioCppRuntime("win32", "x64")?.backend).toBe("vulkan");
    expect(isLyricsAlignmentSupportedPlatform("android", "arm64")).toBe(false);
    expect(isLyricsAlignmentSupportedPlatform("ios", "arm64")).toBe(false);
    expect(MMS_FORCED_ALIGNER_MODEL.sha256).toHaveLength(64);
    expect(HTDEMUCS_MODEL.sha256).toHaveLength(64);
  });

  it("romanizes Latin, Vietnamese, Korean Hangul with liaison, Japanese Kana, and Chinese Hanzi", () => {
    expect(detectLyricScript("Hơn Cả Nắm Tay")).toBe("latin");
    expect(romanizeLatinToken("Hơn Cả Nắm Tay đi đâu")).toBe("hon ca nam tay di dau");

    expect(detectLyricScript("같이 좋아")).toBe("ko");
    expect(mmsLanguageCode("ko")).toBe("kor");
    expect(romanizeHangul("사랑해")).toBe("saranghae");
    expect(romanizeHangul("같이 좋아")).toBe("gachi joa");

    expect(detectLyricScript("さくら コーヒー")).toBe("ja");
    expect(romanizeKana("さくら コーヒー ずっと")).toBe("sakura koohii zutto");

    expect(detectLyricScript("晴天")).toBe("zh");
    expect(romanizeHanziChar("晴")).toBe("qing");
    expect(romanizeHanziChar("天")).toBe("tian");
    const preparedZh = prepareAlignmentLine("晴天");
    expect(preparedZh.alignable).toBe(true);
    expect(preparedZh.romanizedText).toBe("qing tian");
    expect(preparedZh.words.map((w) => w.display)).toEqual(["晴", "天"]);

    const preparedKo = prepareAlignmentLine("같이");
    expect(preparedKo.alignable).toBe(true);
    expect(preparedKo.romanizedText).toBe("ga chi");
    expect(preparedKo.words.map((w) => w.display)).toEqual(["같", "이"]);

    const preparedVi = prepareAlignmentLine("Hơn Cả Nắm Tay!");
    expect(preparedVi.alignable).toBe(true);
    expect(preparedVi.romanizedText).toBe("hon ca nam tay");
    expect(preparedVi.words.map((w) => w.display)).toEqual(["Hơn", "Cả", "Nắm", "Tay!"]);
  });

  it("splits English words into sung syllables matching music-align onsets-said rules", () => {
    const split = (word: string) => splitUnitIntoSyllables(word, 0, word.length).map((s) => s.text);

    expect(split("better")).toEqual(["bet", "ter"]);
    expect(split("little")).toEqual(["lit", "tle"]);
    expect(split("laughing")).toEqual(["laugh", "ing"]);
    expect(split("something")).toEqual(["some", "thing"]);
    expect(split("lovely")).toEqual(["love", "ly"]);
    expect(split("walked")).toEqual(["walked"]);
    expect(split("wanted")).toEqual(["wan", "ted"]);
    expect(split("emotion")).toEqual(["e", "mo", "tion"]);
    expect(onsetSplits("rain")).toEqual([]);
  });

  it("parses TTML, ELRC, and LRC while excluding background and translation roles", () => {
    const ttml = `<?xml version="1.0" encoding="utf-8"?>
      <tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">
        <body><div>
          <p begin="00:10.000" end="00:13.000">
            <span begin="00:10.100">Hello </span>
            <span begin="00:10.600">world</span>
            <span ttm:role="x-bg"><span begin="00:11.000">(yeah)</span></span>
            <span ttm:role="x-translation">ignored</span>
          </p>
        </div></body>
      </tt>`;
    const parsedTtml = parseLyrics(ttml, "ttml");
    expect(parsedTtml).toHaveLength(1);
    expect(parsedTtml[0]!.text).toBe("Hello world");
    expect(parsedTtml[0]!.cues.map((c) => [c.text, c.startMs, c.offset])).toEqual([
      ["Hello", 10_100, 0],
      ["world", 10_600, 6],
    ]);

    const elrc = "[00:10.00]<00:10.00>Hơn <00:10.30>Cả\n[00:14.50]Đừng đi nhé\n";
    const parsedElrc = parseLyrics(elrc, "elrc", 20_000);
    expect(parsedElrc).toHaveLength(2);
    expect(parsedElrc[0]!.cues.map((c) => [c.text, c.startMs])).toEqual([
      ["Hơn", 10_000],
      ["Cả", 10_300],
    ]);

    const lines = parseLineSyncedLrc("[00:10.00]Hơn Cả Nắm Tay\n[00:14.50]Đừng đi nhé\n", 20_000);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ startMs: 10_000, endMs: 14_500, text: "Hơn Cả Nắm Tay" });

    const prepared = prepareAlignmentLine(lines[0]!.text);
    const mapped = mapAlignedWordsToLine(
      lines[0]!,
      prepared,
      [
        { word: "hon", startSeconds: 1.5, endSeconds: 1.8, confidence: 0.9 },
        { word: "ca", startSeconds: 1.8, endSeconds: 2.0, confidence: 0.85 },
        { word: "nam", startSeconds: 2.1, endSeconds: 2.4, confidence: 0.92 },
        { word: "tay", startSeconds: 2.4, endSeconds: 2.9, confidence: 0.95 },
      ],
      8_500,
    );

    expect(mapped.words.map((w) => [w.text, w.startMs])).toEqual([
      ["Hơn", 10_000],
      ["Cả", 10_300],
      ["Nắm", 10_600],
      ["Tay", 10_900],
    ]);
    expect(formatLrcTimestamp(10_300, "<>")).toBe("<00:10.30>");
    expect(formatEnhancedLrc([mapped])).toBe(
      "[00:10.00]<00:10.00>Hơn <00:10.30>Cả <00:10.60>Nắm <00:10.90>Tay",
    );

    const rendered = renderMusicAlignElrc(
      [
        {
          startMs: 10_000,
          endMs: 12_000,
          text: "better",
          units: [
            { offset: 0, end: 3, startMs: 10_000 },
            { offset: 3, end: 6, startMs: 10_200 },
          ],
          cueEndMs: 10_600,
        },
        {
          startMs: 13_000,
          endMs: 15_000,
          text: "fallback line",
          units: [],
          fallback: true,
        },
      ],
      {
        version: ALIGNMENT_ENGINE_VERSION,
        key: lyricsKey([{ text: "better" }, { text: "fallback line" }]),
        audioClock: { source: timingKey([{ startMs: 10_000 }, { startMs: 13_000 }]), shiftMs: -60 },
      },
    );
    expect(rendered).toContain(`[re:music-align ${ALIGNMENT_ENGINE_VERSION} `);
    expect(rendered).toContain("[music-align:audio ");
    expect(rendered).toContain("[00:10.00]<00:10.00>bet<00:10.20>ter<00:10.60>");
    expect(rendered).toContain("[00:13.00]fallback line");
    expect(summarizeOffset([-100, 0, 50, 100, 200])).toEqual({
      offsetMs: 50,
      p10Ms: -100,
      p90Ms: 100,
      words: 5,
    });
  });

  it("downmixes, resamples, and slices PCM audio in memory", () => {
    const stereo = {
      samples: new Float32Array([0.5, -0.5, 1.0, 0.0, 0.25, 0.75, 0.0, 0.0]),
      sampleRate: 32_000,
      channels: 2,
    };
    const mono = downmixToMono(stereo);
    expect(mono.channels).toBe(1);
    expect(Array.from(mono.samples)).toEqual([0, 0.5, 0.5, 0]);

    const resampled = resampleMonoLinear(mono, 16_000);
    expect(resampled.sampleRate).toBe(16_000);
    expect(resampled.samples.length).toBe(2);

    const longAudio = {
      samples: new Float32Array(16_000 * 10),
      sampleRate: 16_000,
      channels: 1,
    };
    const slice = sliceMonoAudioWindow(longAudio, 2_000, 5_000);
    expect(slice.actualStartMs).toBe(2_000);
    expect(slice.audio.samples.length).toBe(16_000 * 3);
  });

  it("runs single-pass whole-song alignment with audio clock, syllables, and offset measurement", async () => {
    let separateCalls = 0;
    let alignCalls = 0;
    let disposed = false;

    const fakeLib: AudioCppFfiLibrary = {
      abiVersion: "0.7.0",
      buildVersion: "test-build",
      loadAligner: (_modelPath, { backend }) => ({
        backend,
        align: ({ audio, text }) => {
          alignCalls += 1;
          const baseSeconds = audio.samples[0] ?? 0;
          const words = text.split(" ");
          const absStarts: Readonly<Record<string, number>> = {
            better: 5.06,
            world: 5.46,
            hon: 10.06,
            ca: 10.36,
            nam: 10.66,
            tay: 10.96,
          };
          return words.map((word, index) => {
            const absStart = absStarts[word] ?? 5.06 + index * 0.3;
            const relStart = Math.max(0, absStart - baseSeconds);
            return {
              word,
              startSeconds: relStart,
              endSeconds: relStart + 0.35,
              confidence: 0.9,
            };
          });
        },
        dispose: () => {},
      }),
      loadSeparator: (_modelPath, { backend }) => ({
        backend,
        separateVocals: (audio) => {
          separateCalls += 1;
          return audio;
        },
        dispose: () => {},
      }),
      dispose: () => {
        disposed = true;
      },
    };

    const engine = createAlignmentWorkerEngine(
      () => fakeLib,
      async (_audioPath, { sampleRate, channels }) => {
        const frames = sampleRate * 20;
        const samples = new Float32Array(frames * channels);
        for (let i = 0; i < frames; i += 1) {
          for (let ch = 0; ch < channels; ch += 1) {
            samples[i * channels + ch] = i / sampleRate;
          }
        }
        return { samples, sampleRate, channels };
      },
    );

    const doc = prepareAlignmentDocument([{ text: "better world" }, { text: "Hơn Cả Nắm Tay" }]);
    expect(doc.script).toBe("latin");

    const res = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-1",
      type: "alignTrack",
      libraryPath: "/fake/libaudiocpp.so",
      mmsModelPath: "/fake/mms.gguf",
      htdemucsModelPath: "/fake/htdemucs.gguf",
      audioPath: "/fake/song.flac",
      lines: [
        { startMs: 5_000, endMs: 9_000, text: "better world" },
        { startMs: 10_000, endMs: 14_000, text: "Hơn Cả Nắm Tay" },
      ],
      backend: "vulkan",
      threads: 2,
      separateVocals: true,
    });

    expect(res.shouldExit).toBe(false);
    expect(res.response.type).toBe("aligned");
    if (res.response.type === "aligned") {
      expect(res.response.timingSource).toBe("aligned");
      expect(res.response.usedVocals).toBe(true);
      expect(res.response.alignedLineCount).toBe(2);
      expect(res.response.elrc).toContain(`[re:music-align ${ALIGNMENT_ENGINE_VERSION} `);
      expect(res.response.elrc).toContain("[music-align:audio ");
      // "better" is split into "bet" + "ter" syllables without inserting a space.
      expect(res.response.elrc).toContain("<00:05.00>bet<00:05.");
      expect(res.response.elrc).toContain("ter <00:05.43>world<");
      expect(res.response.elrc).toContain("<00:10.00>Hơn");
    }
    // Per-line LRC-windowed alignment (2 lines, no extra whole-song pass needed when within offset).
    expect(separateCalls).toBe(1);
    expect(alignCalls).toBe(2);

    const wholeRes = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-1-whole",
      type: "alignTrack",
      libraryPath: "/fake/libaudiocpp.so",
      mmsModelPath: "/fake/mms.gguf",
      audioPath: "/fake/song.flac",
      lines: [
        { startMs: 5_000, endMs: 9_000, text: "better world" },
        { startMs: 10_000, endMs: 14_000, text: "Hơn Cả Nắm Tay" },
      ],
      backend: "vulkan",
      threads: 2,
      separateVocals: false,
      alignmentMode: "whole",
    });
    expect(wholeRes.response.type).toBe("aligned");
    expect(alignCalls).toBe(3);

    const offsetRes = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-offset",
      type: "measureOffset",
      libraryPath: "/fake/libaudiocpp.so",
      mmsModelPath: "/fake/mms.gguf",
      audioPath: "/fake/song.flac",
      lines: [
        {
          startMs: 5_000,
          endMs: 9_000,
          text: "better world",
          cues: [
            { startMs: 5_000, offset: 0, text: "better" },
            { startMs: 5_400, offset: 7, text: "world" },
          ],
        },
        {
          startMs: 10_000,
          endMs: 14_000,
          text: "Hơn Cả Nắm Tay",
          cues: [],
        },
      ],
      backend: "vulkan",
      threads: 2,
      separateVocals: false,
    });
    expect(offsetRes.response.type).toBe("offset");
    if (offsetRes.response.type === "offset") {
      expect(offsetRes.response.offset?.offsetMs).toBe(0);
      expect(offsetRes.response.offset?.words).toBe(3);
    }

    const shutdown = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-2",
      type: "shutdown",
    });
    expect(shutdown.shouldExit).toBe(true);
    expect(disposed).toBe(true);
  });

  it("escalates to whole-song offset discovery and recovers +3500ms shifted lyrics in windowed mode", async () => {
    const seenStarFrequencies: Array<string | undefined> = [];
    const fakeLib: AudioCppFfiLibrary = {
      abiVersion: "0.7.0",
      buildVersion: "test-build",
      loadAligner: (_modelPath, { backend }) => ({
        backend,
        align: ({ audio, text, starFrequency }) => {
          seenStarFrequencies.push(starFrequency);
          const baseSeconds = audio.samples[0] ?? 0;
          const endSeconds = baseSeconds + audio.samples.length / audio.sampleRate;
          const words = text.split(" ");
          // True singing happens at 8.56s / 8.96s and 13.56s / 13.96s (+3500ms from 5s/10s stamps).
          const absStarts: Readonly<Record<string, number>> = {
            better: 8.56,
            world: 8.96,
            again: 13.56,
            tonight: 13.96,
          };
          return words.map((word, index) => {
            const trueAbs = absStarts[word] ?? 8.56 + index * 0.3;
            const insideWindow = trueAbs >= baseSeconds && trueAbs <= endSeconds;
            const relStart = insideWindow
              ? Math.max(0, trueAbs - baseSeconds)
              : Math.min(Math.max(0, endSeconds - baseSeconds - 0.1), 0.05 + index * 0.1);
            return {
              word,
              startSeconds: relStart,
              endSeconds: relStart + 0.25,
              confidence: insideWindow ? -0.85 : -1.85,
            };
          });
        },
        dispose: () => {},
      }),
      loadSeparator: (_modelPath, { backend }) => ({
        backend,
        separateVocals: (audio) => audio,
        dispose: () => {},
      }),
      dispose: () => {},
    };

    const engine = createAlignmentWorkerEngine(
      () => fakeLib,
      async (_audioPath, { sampleRate, channels }) => {
        const frames = sampleRate * 20;
        const samples = new Float32Array(frames * channels);
        for (let i = 0; i < frames; i += 1) {
          samples[i] = i / sampleRate;
        }
        return { samples, sampleRate, channels };
      },
    );

    const res = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-shifted",
      type: "alignTrack",
      libraryPath: "/fake/libaudiocpp.so",
      mmsModelPath: "/fake/mms-forced-aligner-f16.gguf",
      audioPath: "/fake/song.flac",
      lines: [
        { startMs: 5_000, endMs: 7_500, text: "better world" },
        { startMs: 10_000, endMs: 12_500, text: "again tonight" },
      ],
      backend: "vulkan",
      threads: 2,
      separateVocals: false,
    });

    expect(res.response.type).toBe("aligned");
    if (res.response.type === "aligned") {
      expect(res.response.songOffset?.offsetMs).toBe(3_560);
      expect(res.response.audioClock?.shiftMs).toBe(3_500);
      expect(res.response.lines[0]?.words[0]?.startMs).toBe(8_500);
      expect(res.response.lines[1]?.words[0]?.startMs).toBe(13_500);
    }
    // Windowed passes for Latin use "edges"; escalated whole-song pass uses "segment".
    expect(seenStarFrequencies).toContain("edges");
    expect(seenStarFrequencies).toContain("segment");

    // Japanese/Chinese windowed passes default to "segment".
    seenStarFrequencies.length = 0;
    const jaRes = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-ja-segment",
      type: "alignTrack",
      libraryPath: "/fake/libaudiocpp.so",
      mmsModelPath: "/fake/mms-forced-aligner-f16.gguf",
      audioPath: "/fake/song.flac",
      lines: [{ startMs: 8_500, endMs: 10_500, text: "ありがとう" }],
      backend: "vulkan",
      threads: 2,
      separateVocals: false,
    });
    expect(jaRes.response.type).toBe("aligned");
    expect(seenStarFrequencies.length).toBeGreaterThan(0);
    expect(seenStarFrequencies.every((sf) => sf === "segment")).toBe(true);
  });

  it("verifies SHA-256 and host allowlist when downloading assets", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-align-assets-"));
    try {
      const mmsBytes = new Uint8Array([1, 2, 3, 4]);
      const badShaFetch = (async () =>
        new Response(mmsBytes, { status: 200 })) as unknown as typeof fetch;

      await expect(
        ensureLyricsAlignmentAssets({
          dataDir: tmpDir,
          runtimeOverride: {
            platformKey: "linux-x64",
            filename: "fake.tar.gz",
            archiveFormat: "tar.gz",
            url: "https://github.com/pingdotgg/audio.cpp/releases/download/test/fake.tar.gz",
            size: 16,
            sha256: NodeCrypto.createHash("sha256").update("expected").digest("hex"),
            library: "libs/libaudiocpp.so.0.1.0",
            backend: "cpu",
          },
          fetchFn: badShaFetch,
        }),
      ).rejects.toThrow("SHA-256 mismatch");
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes LyricsAlignment Effect service status cleanly", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-align-svc-"));
    try {
      // oxlint-disable-next-line grace/no-manual-effect-runtime-in-tests -- bun:test package runs Effect layers without @effect/vitest.
      const status = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* LyricsAlignment;
            return yield* service.status;
          }).pipe(
            Effect.provide(
              makeLyricsAlignmentLayer({
                dataDir: tmpDir,
                platform: "linux",
                architecture: "x64",
              }),
            ),
          ),
        ),
      );
      expect(status.supported).toBe(true);
      expect(status.runtime?.backend).toBe("vulkan");
      expect(status.workerRunning).toBe(false);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("matches exact Unicode whitespace collapsing for TTML cue offsets", () => {
    const ttml = `<?xml version="1.0" encoding="utf-8"?>
      <tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">
        <body><div>
          <p begin="00:01.000" end="00:10.000">  \t\u00A0\u3000<span begin="00:01.100">One\t\n\r  </span><span begin="00:01.500">\u00A0\u3000Two\u2003\u202F</span><span begin="00:02.000">Three\uFEFFFour</span><span begin="00:02.500">  </span><span begin="00:03.000">\u000B\u000CFive</span></p>
        </div></body>
      </tt>`;
    const parsed = parseLyrics(ttml, "ttml");
    expect(parsed).toHaveLength(1);
    const expectedText = "One Two Three Four Five";
    expect(parsed[0]!.text).toBe(expectedText);
    expect(parsed[0]!.cues.map((c) => [c.text, c.offset, c.startMs])).toEqual([
      ["One", 0, 1_100],
      ["Two", 4, 1_500],
      ["Three Four", 8, 2_000],
      ["Five", 19, 3_000],
    ]);
    for (const cue of parsed[0]!.cues) {
      expect(parsed[0]!.text.slice(cue.offset).startsWith(cue.text.split(" ")[0]!)).toBe(true);
    }
  });

  it("matches exact Unicode reference behavior for romanizeLatinToken across ASCII and non-ASCII", () => {
    const refRomanizeLatinToken = (token: string): string => {
      const map: Record<string, string> = {
        đ: "d",
        Đ: "d",
        ð: "d",
        Ð: "d",
        þ: "th",
        Þ: "th",
        ß: "ss",
        ø: "o",
        Ø: "o",
        ł: "l",
        Ł: "l",
        æ: "ae",
        Æ: "ae",
        œ: "oe",
        Œ: "oe",
      };
      let replaced = "";
      for (const ch of token) {
        replaced += map[ch] ?? ch;
      }
      return replaced
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/['’`]/gu, "'")
        .replace(/[^a-z0-9'\s]+/gu, " ")
        .replace(/\s+/gu, " ")
        .trim();
    };

    // Every single ASCII code point 0..127 standalone and embedded in context.
    for (let code = 0; code < 128; code += 1) {
      const ch = String.fromCharCode(code);
      expect(romanizeLatinToken(ch)).toBe(refRomanizeLatinToken(ch));
      expect(romanizeLatinToken(`A${ch}z`)).toBe(refRomanizeLatinToken(`A${ch}z`));
      expect(romanizeLatinToken(`${ch}foo${ch}bar${ch}`)).toBe(
        refRomanizeLatinToken(`${ch}foo${ch}bar${ch}`),
      );
    }

    const samples = [
      "",
      "   ",
      "hello",
      "don't",
      "we`ll",
      "we’ll",
      "Hello, World! (123)",
      "  --`foo``bar`--  ",
      "đĐðÐþÞßøØłŁæÆœŒ",
      "Cafe\u0301 na\u00EFve Hơn Cả Nắm Tay",
      "A\u00A0B\u3000C\t\n\rD",
      "rock’n`roll'n'soul",
      "🔥hello🔥",
      "e\u0301clair",
    ];
    for (const s of samples) {
      expect(romanizeLatinToken(s)).toBe(refRomanizeLatinToken(s));
    }
  });

  it("matches onsetSplits across ASCII uppercase, punctuation, combining marks, and surrogate pairs", () => {
    // Original asciiWordLetters processes per code point via for..of:
    // "café" (precomposed) folds é -> e ("cafe"), while "e\u0301motion" (decomposed) maps \u0301 -> " ".
    expect(onsetSplits("SOMETHING")).toEqual(onsetSplits("something"));
    expect(onsetSplits("Lovely")).toEqual(onsetSplits("lovely"));
    expect(onsetSplits("BETTER")).toEqual(onsetSplits("better"));
    expect(onsetSplits("lit-tle")).toEqual(onsetSplits("lit tle"));
    expect(onsetSplits("WANTED")).toEqual(onsetSplits("wanted"));
    expect(onsetSplits("café")).toEqual(onsetSplits("cafe"));
    expect(onsetSplits("e\u0301motion")).toEqual(onsetSplits("e motion"));
    expect(onsetSplits("naïve")).toEqual(onsetSplits("naive"));
    expect(onsetSplits("walked")).toEqual([]);
    expect(onsetSplits("🎤singer")).toEqual(onsetSplits(" singer"));
    expect(onsetSplits("")).toEqual([]);
    expect(onsetSplits("a")).toEqual([]);
  });

  it("assembles aligned Float32 PCM samples in one allocation across chunk boundaries", () => {
    const floats = new Float32Array([0.25, -0.5, 0.75, -1.0, 0.125]);
    const fullBytes = new Uint8Array(floats.buffer.slice(0));
    const trailing = new Uint8Array([0xde, 0xad, 0xbe]);
    const combined = new Uint8Array(fullBytes.byteLength + trailing.byteLength);
    combined.set(fullBytes, 0);
    combined.set(trailing, fullBytes.byteLength);

    // Split into awkward unaligned slices (including non-zero byteOffset subarrays).
    const chunks = [
      combined.subarray(0, 3),
      combined.subarray(3, 10),
      combined.subarray(10, 17),
      combined.subarray(17, combined.byteLength),
    ];
    const assembled = assembleAlignedPcmSamples(chunks);
    expect(assembled.byteOffset).toBe(0);
    expect(assembled.byteLength).toBe(floats.byteLength);
    expect(Array.from(assembled)).toEqual(Array.from(floats));

    expect(assembleAlignedPcmSamples([]).length).toBe(0);
    expect(assembleAlignedPcmSamples([new Uint8Array([1, 2, 3])]).length).toBe(0);
    expect(assembleAlignedPcmSamples([new Uint8Array([1, 2]), new Uint8Array([3])]).length).toBe(0);
  });

  it("matches downmixToMono + resampleMonoLinear bit-for-bit across rates, channels, and edge cases", () => {
    const refResample = (
      audio: { samples: Float32Array; sampleRate: number; channels: number },
      targetSampleRate: number,
    ) => {
      const mono = audio.channels === 1 ? audio : downmixToMono(audio);
      if (mono.sampleRate === targetSampleRate || mono.samples.length === 0) {
        return mono;
      }
      const ratio = mono.sampleRate / targetSampleRate;
      const targetLength = Math.max(1, Math.round(mono.samples.length / ratio));
      const out = new Float32Array(targetLength);
      const lastIdx = mono.samples.length - 1;
      for (let i = 0; i < targetLength; i += 1) {
        const srcPos = i * ratio;
        const idx = Math.floor(srcPos);
        const frac = srcPos - idx;
        const a = mono.samples[Math.min(idx, lastIdx)] ?? 0;
        const b = mono.samples[Math.min(idx + 1, lastIdx)] ?? a;
        out[i] = a + (b - a) * frac;
      }
      return { samples: out, sampleRate: targetSampleRate, channels: 1 };
    };

    const asBits = (arr: Float32Array) =>
      Array.from(new Uint32Array(arr.buffer, arr.byteOffset, arr.length));

    const specialValues = [
      -0,
      -0,
      0,
      0,
      0.33333334,
      0.6666667,
      1e-40,
      -1e-40,
      0.99999994,
      -0.99999994,
      0.12345679,
      -0.7654321,
      1e-7,
      1 - 1e-7,
    ];
    const pseudoSamples = (len: number) => {
      const out = new Float32Array(len);
      for (let i = 0; i < len; i += 1) {
        if (i < specialValues.length) {
          out[i] = specialValues[i]!;
        } else {
          out[i] = Math.sin(i * 0.37) * 0.9 + Math.cos(i * 1.13) * 0.1;
        }
      }
      return out;
    };

    const cases = [
      { channels: 1, sampleRate: 44_100, target: 16_000, len: 257 },
      { channels: 1, sampleRate: 16_000, target: 16_000, len: 32 },
      { channels: 1, sampleRate: 44_100, target: 16_000, len: 0 },
      { channels: 2, sampleRate: 44_100, target: 16_000, len: 0 },
      { channels: 2, sampleRate: 44_100, target: 16_000, len: 1 }, // odd length (0 frames)
      { channels: 2, sampleRate: 44_100, target: 16_000, len: 2 }, // 1 frame
      { channels: 2, sampleRate: 44_100, target: 16_000, len: 3 }, // odd length (1 frame)
      { channels: 2, sampleRate: 44_100, target: 16_000, len: 4 }, // 2 frames
      { channels: 2, sampleRate: 44_100, target: 16_000, len: 441 * 2 },
      { channels: 2, sampleRate: 48_000, target: 16_000, len: 480 * 2 },
      { channels: 2, sampleRate: 16_000, target: 16_000, len: 100 * 2 },
      { channels: 2, sampleRate: 16_000, target: 44_100, len: 80 * 2 }, // upsample
      { channels: 3, sampleRate: 44_100, target: 16_000, len: 5 }, // odd length (1 frame)
      { channels: 3, sampleRate: 44_100, target: 16_000, len: 300 * 3 },
      { channels: 4, sampleRate: 48_000, target: 16_000, len: 200 * 4 },
    ];

    for (const c of cases) {
      const audio = {
        samples: pseudoSamples(c.len),
        sampleRate: c.sampleRate,
        channels: c.channels,
      };
      const expected = refResample(audio, c.target);
      const actual = resampleMonoLinear(audio, c.target);
      expect(actual.channels).toBe(expected.channels);
      expect(actual.sampleRate).toBe(expected.sampleRate);
      expect(actual.samples.length).toBe(expected.samples.length);
      expect(asBits(actual.samples)).toEqual(asBits(expected.samples));
    }
  });

  it("uses separator.separateVocalsMono directly when provided by the FFI session", async () => {
    let separateCalls = 0;
    let separateMonoCalls = 0;
    let observedTargetRate = 0;

    const fakeLib: AudioCppFfiLibrary = {
      abiVersion: "0.7.0",
      buildVersion: "test-build",
      loadAligner: (_modelPath, { backend }) => ({
        backend,
        align: ({ text }) =>
          text.split(" ").map((word, idx) => ({
            word,
            startSeconds: 1 + idx * 0.3,
            endSeconds: 1.25 + idx * 0.3,
            confidence: 0.9,
          })),
        dispose: () => {},
      }),
      loadSeparator: (_modelPath, { backend }) => ({
        backend,
        separateVocals: (audio) => {
          separateCalls += 1;
          return audio;
        },
        separateVocalsMono: (audio, targetSampleRate) => {
          separateMonoCalls += 1;
          observedTargetRate = targetSampleRate;
          return resampleMonoLinear(audio, targetSampleRate);
        },
        dispose: () => {},
      }),
      dispose: () => {},
    };

    const engine = createAlignmentWorkerEngine(
      () => fakeLib,
      async (_audioPath, { sampleRate, channels }) => ({
        samples: new Float32Array(sampleRate * 5 * channels),
        sampleRate,
        channels,
      }),
    );

    const res = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-fused-vocals",
      type: "alignTrack",
      libraryPath: "/fake/libaudiocpp.so",
      mmsModelPath: "/fake/mms.gguf",
      htdemucsModelPath: "/fake/htdemucs.gguf",
      audioPath: "/fake/song.flac",
      lines: [{ startMs: 1_000, endMs: 3_000, text: "hello world" }],
      backend: "cpu",
      threads: 1,
      separateVocals: true,
    });

    expect(res.response.type).toBe("aligned");
    expect(separateCalls).toBe(0);
    expect(separateMonoCalls).toBe(1);
    expect(observedTargetRate).toBe(16_000);
  });
});
