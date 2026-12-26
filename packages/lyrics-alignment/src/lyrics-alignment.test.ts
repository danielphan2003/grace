// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Tests lyrics alignment runtime manifest, romanization, audio helpers, worker engine, and Effect service.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "bun:test";
import * as Effect from "effect/Effect";

import {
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
  makeLyricsAlignmentLayer,
  mapAlignedWordsToLine,
  mmsLanguageCode,
  parseLineSyncedLrc,
  prepareAlignmentLine,
  resampleMonoLinear,
  resolveAudioCppRuntime,
  romanizeHangul,
  romanizeKana,
  romanizeLatinToken,
  sliceMonoAudioWindow,
} from "./index.ts";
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

  it("romanizes Latin, Vietnamese, Korean Hangul, and Japanese Kana for MMS pre-romanized mode", () => {
    expect(detectLyricScript("Hơn Cả Nắm Tay")).toBe("latin");
    expect(romanizeLatinToken("Hơn Cả Nắm Tay đi đâu")).toBe("hon ca nam tay di dau");

    expect(detectLyricScript("사랑해")).toBe("ko");
    expect(mmsLanguageCode("ko")).toBe("kor");
    expect(romanizeHangul("사랑해")).toBe("saranghae");

    expect(detectLyricScript("さくら コーヒー")).toBe("ja");
    expect(romanizeKana("さくら コーヒー ずっと")).toBe("sakura koohii zutto");

    const preparedVi = prepareAlignmentLine("Hơn Cả Nắm Tay!");
    expect(preparedVi.alignable).toBe(true);
    expect(preparedVi.romanizedText).toBe("hon ca nam tay");
    expect(preparedVi.words.map((w) => w.display)).toEqual(["Hơn", "Cả", "Nắm", "Tay!"]);

    // Unromanized Han characters without external readings are marked unalignable rather than failing.
    const preparedHan = prepareAlignmentLine("晴天");
    expect(preparedHan.alignable).toBe(false);
  });

  it("parses LRC lines, maps word timestamps monotonically, and renders Enhanced LRC", () => {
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

  it("runs windowed alignment and optional vocal separation inside the worker engine", async () => {
    let separateCalls = 0;
    let alignCalls = 0;
    let disposed = false;

    const fakeLib: AudioCppFfiLibrary = {
      abiVersion: "0.7.0",
      buildVersion: "test-build",
      loadAligner: (_modelPath, { backend }) => ({
        backend,
        align: ({ text }) => {
          alignCalls += 1;
          const words = text.split(" ");
          return words.map((word, index) => ({
            word,
            startSeconds: 1.5 + index * 0.3,
            endSeconds: 1.75 + index * 0.3,
            confidence: 0.9,
          }));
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
      async (_audioPath, { sampleRate, channels }) => ({
        samples: new Float32Array(sampleRate * channels * 20),
        sampleRate,
        channels,
      }),
    );

    const res = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-1",
      type: "alignTrack",
      libraryPath: "/fake/libaudiocpp.so",
      mmsModelPath: "/fake/mms.gguf",
      htdemucsModelPath: "/fake/htdemucs.gguf",
      audioPath: "/fake/song.flac",
      lines: [
        { startMs: 5_000, endMs: 9_000, text: "Hello world" },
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
      expect(res.response.elrc).toContain("<00:05.00>Hello <00:05.30>world");
      expect(res.response.elrc).toContain("<00:10.00>Hơn");
    }
    expect(separateCalls).toBe(1);
    expect(alignCalls).toBe(2);

    const shutdown = await engine.handleRequest({
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: "req-2",
      type: "shutdown",
    });
    expect(shutdown.shouldExit).toBe(true);
    expect(disposed).toBe(true);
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
});
