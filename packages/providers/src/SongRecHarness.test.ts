// @effect-diagnostics nodeBuiltinImport:off -- bun test invokes ffmpeg and manages a temporary fixture directory.
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { RecognizedSong } from "./index.ts";
import {
  ACOUSTIC_PROFILES,
  ACOUSTIC_SAMPLE_RATE,
  MAX_CLIP_BYTES,
  aggregateScorecard,
  decodeAudioToWav,
  formatScorecardTable,
  matchRecognizedSong,
  measurePcmMetrics,
  measureSnrDb,
  parsePcmWav,
  resolveFfmpegBinary,
  resolveSongRecBinary,
  simulateClip,
  type BenchmarkRunResult,
} from "./SongRecHarness.ts";

let tempDir = "";
let sourceWavPath = "";
let ffmpegPath = "";

const song = (title: string, artist: string): RecognizedSong => ({
  title,
  artist,
  providerId: "shazam",
});

function buildPcmWav(samples: readonly number[], sampleRate = 44100, channels = 1): Uint8Array {
  const dataBytes = samples.length * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const writeAscii = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i++) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(44 + i * 2, samples[i]!, true);
  }
  return bytes;
}

function decodePcmSamplesViaDataView(bytes: Uint8Array): Int16Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dataBytes = view.getUint32(40, true);
  const sampleCount = Math.floor(dataBytes / 2);
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = view.getInt16(44 + i * 2, true);
  }
  return samples;
}

function hasMp4Ftyp(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  return (
    bytes[4] === 0x66 && // f
    bytes[5] === 0x74 && // t
    bytes[6] === 0x79 && // y
    bytes[7] === 0x70 // p
  );
}

beforeAll(async () => {
  const resolved = resolveFfmpegBinary();
  if (!resolved) throw new Error("ffmpeg is required for SongRecHarness tests");
  ffmpegPath = resolved;
  tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-harness-test-"));
  sourceWavPath = NodePath.join(tempDir, "synthetic-source.wav");

  // Generate a deterministic 12s multi-harmonic synthetic chord/melody source with no copyrighted audio.
  await new Promise<void>((resolve, reject) => {
    NodeChildProcess.execFile(
      ffmpegPath,
      [
        "-v",
        "error",
        "-y",
        "-filter_complex",
        [
          "sine=f=220:r=44100:d=12,volume=0.22[a]",
          "sine=f=277.18:r=44100:d=12,volume=0.18[b]",
          "sine=f=329.63:r=44100:d=12,volume=0.16[c]",
          "sine=f=440:r=44100:d=12,tremolo=f=1.5:d=0.45,volume=0.14[d]",
          "sine=f=659.25:r=44100:d=12,tremolo=f=3.0:d=0.65,volume=0.08[e]",
          "[a][b][c][d][e]amix=inputs=5:duration=first:normalize=0,volume=18dB[out]",
        ].join(";"),
        "-map",
        "[out]",
        "-ac",
        "1",
        "-ar",
        String(ACOUSTIC_SAMPLE_RATE),
        "-c:a",
        "pcm_s16le",
        sourceWavPath,
      ],
      { timeout: 15_000 },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
          return;
        }
        resolve();
      },
    );
  });
});

afterAll(async () => {
  if (tempDir) {
    await NodeFSP.rm(tempDir, { recursive: true, force: true });
  }
});

test("parsePcmWav bulk-copies exact little-endian samples from Uint8Array, Buffer, and odd-offset subarray", () => {
  const samples: number[] = [-32768, 32767, 0, -1, 1, 12345, -23456, 30000, -30000];
  for (let i = 0; i < 2048; i++) {
    samples.push(((i * 7919) % 65536) - 32768);
  }
  const wav = buildPcmWav(samples, 44100, 2);
  const expected = decodePcmSamplesViaDataView(wav);
  expect(Array.from(expected)).toEqual(samples);

  const parsedUint8 = parsePcmWav(wav);
  expect(Array.from(parsedUint8.samples)).toEqual(Array.from(expected));
  expect(parsedUint8.sampleRate).toBe(44100);
  expect(parsedUint8.channels).toBe(2);

  const nodeBuffer = Buffer.from(wav);
  const parsedBuffer = parsePcmWav(nodeBuffer);
  expect(Array.from(parsedBuffer.samples)).toEqual(Array.from(expected));

  const padded = new Uint8Array(wav.byteLength + 5);
  padded.set(wav, 5);
  const oddSubarray = padded.subarray(5);
  expect(oddSubarray.byteOffset % 2).toBe(1);
  const parsedSubarray = parsePcmWav(oddSubarray);
  expect(Array.from(parsedSubarray.samples)).toEqual(Array.from(expected));

  const originalFirstSample = parsedUint8.samples[0];
  expect(parsedUint8.samples.buffer).not.toBe(wav.buffer);
  wav.fill(0);
  expect(parsedUint8.samples[0]).toBe(originalFirstSample);
  expect(Array.from(parsedUint8.samples)).toEqual(Array.from(expected));

  const inputBeforeMutation = Uint8Array.from(padded);
  parsedUint8.samples[0] = 22222;
  expect(Uint8Array.from(padded)).toEqual(inputBeforeMutation);
});

test("internal audio profiles match WAV format, duration, attenuation, fade-in, clipping, and silence", async () => {
  const clean = await simulateClip({
    sourcePath: sourceWavPath,
    profileId: "internal_clean",
    ffmpegPath,
  });
  const short5s = await simulateClip({
    sourcePath: sourceWavPath,
    profileId: "internal_short_5s",
    ffmpegPath,
  });
  const quiet24 = await simulateClip({
    sourcePath: sourceWavPath,
    profileId: "internal_quiet_24db",
    ffmpegPath,
  });
  const quiet36 = await simulateClip({
    sourcePath: sourceWavPath,
    profileId: "internal_quiet_36db",
    ffmpegPath,
  });
  const fadeIn = await simulateClip({
    sourcePath: sourceWavPath,
    profileId: "internal_fade_in",
    ffmpegPath,
  });
  const clipped = await simulateClip({
    sourcePath: sourceWavPath,
    profileId: "internal_clipped",
    ffmpegPath,
  });
  const silence = await simulateClip({
    sourcePath: sourceWavPath,
    profileId: "internal_silence_negative",
    ffmpegPath,
  });

  for (const clip of [clean, short5s, quiet24, quiet36, fadeIn, clipped, silence]) {
    expect(clip.mimeType).toBe("audio/wav");
    expect(clip.withinSizeLimit).toBe(true);
    expect(clip.byteLength).toBeGreaterThan(44);
    expect(clip.byteLength).toBeLessThanOrEqual(MAX_CLIP_BYTES);
    const wav = parsePcmWav(clip.bytes);
    expect(wav.sampleRate).toBe(44100);
    expect(wav.channels).toBe(1);
    expect(wav.bitsPerSample).toBe(16);
  }

  expect(clean.durationSec).toBeCloseTo(10, 1);
  expect(short5s.durationSec).toBeCloseTo(5, 1);

  expect(clean.metrics.rmsDbfs - quiet24.metrics.rmsDbfs).toBeGreaterThan(22);
  expect(clean.metrics.rmsDbfs - quiet24.metrics.rmsDbfs).toBeLessThan(26);
  expect(clean.metrics.rmsDbfs - quiet36.metrics.rmsDbfs).toBeGreaterThan(34);
  expect(clean.metrics.rmsDbfs - quiet36.metrics.rmsDbfs).toBeLessThan(38);

  const fadeEarly = measurePcmMetrics(fadeIn.bytes, { startSec: 0, endSec: 1.9 });
  const fadeLate = measurePcmMetrics(fadeIn.bytes, { startSec: 5.5, endSec: 9.5 });
  expect(fadeEarly.rms).toBeLessThan(20);
  expect(fadeLate.rmsDbfs).toBeCloseTo(clean.metrics.rmsDbfs, 0);

  expect(clipped.metrics.rmsDbfs).toBeGreaterThan(clean.metrics.rmsDbfs + 5);
  expect(clipped.metrics.clippedSamples).toBeGreaterThan(0);

  expect(silence.metrics.rms).toBe(0);
  expect(silence.metrics.peak).toBe(0);
  expect(measureSnrDb(1000, 100)).toBeCloseTo(20, 4);
  expect(measureSnrDb(1000, 1000)).toBeCloseTo(0, 4);
  expect(measureSnrDb(0, 100)).toBe(-120);
});

test("emulated microphone profiles emit decodable MP4/AAC clips with calibrated SNR", async () => {
  expect(ACOUSTIC_PROFILES.length).toBe(23);
  const micProfiles = ACOUSTIC_PROFILES.filter((profile) => profile.capture === "mic");
  expect(micProfiles.length).toBe(16);

  const clips = await Promise.all(
    micProfiles.map((profile) =>
      simulateClip({
        sourcePath: sourceWavPath,
        profileId: profile.id,
        ffmpegPath,
      }),
    ),
  );

  for (const clip of clips) {
    expect(clip.mimeType).toBe("audio/mp4");
    expect(hasMp4Ftyp(clip.bytes)).toBe(true);
    expect(clip.withinSizeLimit).toBe(true);
    expect(clip.byteLength).toBeGreaterThan(1024);
    expect(clip.byteLength).toBeLessThanOrEqual(MAX_CLIP_BYTES);
    expect(clip.durationSec).toBeGreaterThan(9.5);
    expect(clip.durationSec).toBeLessThan(10.5);
    expect(clip.metrics.rms).toBeGreaterThan(50);

    if (clip.profile.targetSnrDb !== undefined) {
      expect(clip.actualSnrDb).toBeDefined();
      expect(Math.abs((clip.actualSnrDb ?? 0) - clip.profile.targetSnrDb)).toBeLessThan(0.5);
      // Uniform mix headroom scaling should keep negative-SNR mixes from clipping.
      expect(clip.metrics.clippedFraction).toBeLessThan(0.01);
    } else {
      expect(clip.actualSnrDb).toBeUndefined();
      expect(clip.noiseRmsDbfs).toBeDefined();
    }
  }

  // Verify harsh negative-SNR ordering on mall and busy-street profiles.
  const byId = new Map(clips.map((clip) => [clip.profile.id, clip]));
  const mall5 = byId.get("mic_mall_pa_5db");
  const mall0 = byId.get("mic_mall_pa_0db");
  const mallNeg3 = byId.get("mic_mall_pa_neg3db");
  const street0 = byId.get("mic_busy_street_0db");
  const streetNeg3 = byId.get("mic_busy_street_neg3db");
  const streetNeg6 = byId.get("mic_busy_street_neg6db");
  const pocket0 = byId.get("mic_pocket_muffled_0db");

  expect(mall5?.actualSnrDb).toBeCloseTo(5, 1);
  expect(mall0?.actualSnrDb).toBeCloseTo(0, 1);
  expect(mallNeg3?.actualSnrDb).toBeCloseTo(-3, 1);
  expect(street0?.actualSnrDb).toBeCloseTo(0, 1);
  expect(streetNeg3?.actualSnrDb).toBeCloseTo(-3, 1);
  expect(streetNeg6?.actualSnrDb).toBeCloseTo(-6, 1);
  expect(pocket0?.actualSnrDb).toBeCloseTo(0, 1);

  const firstMic = clips[0]!;
  const redecoded = await decodeAudioToWav(firstMic.bytes, "audio/mp4", ffmpegPath);
  const redecodedMetrics = measurePcmMetrics(redecoded);
  expect(redecodedMetrics.sampleRate).toBe(44100);
  expect(redecodedMetrics.channels).toBe(1);
  expect(redecodedMetrics.bitsPerSample).toBe(16);
  expect(redecodedMetrics.rms).toBeGreaterThan(0);
});

test("matchRecognizedSong handles remasters, feat variants, punctuation, and rejects wrong matches", () => {
  expect(
    matchRecognizedSong(
      { title: "Blinding Lights", artist: "The Weeknd" },
      song("Blinding Lights", "The Weeknd"),
    ).matched,
  ).toBe(true);

  expect(
    matchRecognizedSong(
      { title: "Bohemian Rhapsody", artist: "Queen" },
      song("Bohemian Rhapsody - 2011 Remaster", "Queen"),
    ).matched,
  ).toBe(true);

  expect(
    matchRecognizedSong(
      { title: "Get Lucky", artist: "Daft Punk" },
      song("Get Lucky (feat. Pharrell Williams & Nile Rodgers) [Radio Edit]", "Daft Punk"),
    ).matched,
  ).toBe(true);

  expect(
    matchRecognizedSong(
      { title: "Don't Stop Believin'", artist: "Journey" },
      song("Dont Stop Believin", "Journey"),
    ).matched,
  ).toBe(true);

  expect(
    matchRecognizedSong(
      { title: "Save Your Tears", artist: "The Weeknd" },
      song("Save Your Tears (Remix)", "The Weeknd & Ariana Grande"),
    ).matched,
  ).toBe(true);

  expect(
    matchRecognizedSong(
      { title: "On & On", artist: "Cartoon" },
      song("On & On (feat. Daniel Levi)", "Cartoon, Jéja & Daniel Levi"),
    ).matched,
  ).toBe(true);

  expect(
    matchRecognizedSong(
      { title: "Get Lucky", artist: "Daft Punk" },
      song("Instant Crush", "Daft Punk"),
    ).matched,
  ).toBe(false);

  expect(
    matchRecognizedSong({ title: "Halo", artist: "Beyoncé" }, song("Halo", "Depeche Mode")).matched,
  ).toBe(false);

  expect(
    matchRecognizedSong(
      { title: "Bohemian Rhapsody", artist: "Queen" },
      song(
        "Bohemian Rhapsody (Originally Performed By Queen)",
        "Backing Tracks Power & Power Karaoke",
      ),
    ).matched,
  ).toBe(false);

  expect(
    matchRecognizedSong({ title: "Blinding Lights", artist: "The Weeknd" }, null),
  ).toMatchObject({
    matched: false,
    reason: "no match returned",
  });
});

test("aggregateScorecard computes hit rates, p95 latency, false positives, and renders ASCII table", () => {
  const results: readonly BenchmarkRunResult[] = [
    {
      trackId: "Artist A - Song A",
      expectedTitle: "Song A",
      expectedArtist: "Artist A",
      profileId: "internal_clean",
      group: "internal",
      capture: "internal",
      expectMatch: true,
      durationSec: 10,
      byteLength: 882044,
      withinSizeLimit: true,
      rmsDbfs: -12,
      latencyMs: 1000,
      recognized: song("Song A", "Artist A"),
      passed: true,
      missed: false,
      wrongMatch: false,
      falsePositive: false,
    },
    {
      trackId: "Artist B - Song B",
      expectedTitle: "Song B",
      expectedArtist: "Artist B",
      profileId: "internal_clean",
      group: "internal",
      capture: "internal",
      expectMatch: true,
      durationSec: 10,
      byteLength: 882044,
      withinSizeLimit: true,
      rmsDbfs: -14,
      latencyMs: 2000,
      recognized: null,
      passed: false,
      missed: true,
      wrongMatch: false,
      falsePositive: false,
    },
    {
      trackId: "Artist A - Song A",
      expectedTitle: "Song A",
      expectedArtist: "Artist A",
      profileId: "mic_cafe_5db",
      group: "mic",
      capture: "mic",
      expectMatch: true,
      durationSec: 10,
      byteLength: 162000,
      withinSizeLimit: true,
      targetSnrDb: 5,
      actualSnrDb: 5,
      rmsDbfs: -18,
      latencyMs: 1500,
      recognized: song("Wrong Song", "Other Artist"),
      passed: false,
      missed: false,
      wrongMatch: true,
      falsePositive: false,
    },
    {
      trackId: "<negative-control>",
      expectedTitle: "",
      expectedArtist: "",
      profileId: "internal_silence_negative",
      group: "negative",
      capture: "internal",
      expectMatch: false,
      durationSec: 10,
      byteLength: 882044,
      withinSizeLimit: true,
      rmsDbfs: -120,
      latencyMs: 600,
      recognized: null,
      passed: true,
      missed: false,
      wrongMatch: false,
      falsePositive: false,
    },
    {
      trackId: "<negative-control>",
      expectedTitle: "",
      expectedArtist: "",
      profileId: "mic_noise_only_negative",
      group: "negative",
      capture: "mic",
      expectMatch: false,
      durationSec: 10,
      byteLength: 162000,
      withinSizeLimit: true,
      rmsDbfs: -25,
      latencyMs: 900,
      recognized: song("Hallucinated", "Phantom"),
      passed: false,
      missed: false,
      wrongMatch: false,
      falsePositive: true,
    },
  ];

  const scorecard = aggregateScorecard(results);
  expect(scorecard.internal.total).toBe(2);
  expect(scorecard.internal.passed).toBe(1);
  expect(scorecard.internal.missed).toBe(1);
  expect(scorecard.internal.hitRate).toBe(0.5);
  expect(scorecard.internal.avgLatencyMs).toBe(1500);
  expect(scorecard.internal.p95LatencyMs).toBe(2000);

  expect(scorecard.mic.total).toBe(1);
  expect(scorecard.mic.wrongMatch).toBe(1);
  expect(scorecard.mic.hitRate).toBe(0);

  expect(scorecard.negative.total).toBe(2);
  expect(scorecard.negative.falsePositives).toBe(1);
  expect(scorecard.negative.falsePositiveRate).toBe(0.5);

  const table = formatScorecardTable(scorecard, results);
  expect(table).toContain("Internal Audio");
  expect(table).toContain("Emulated Microphone");
  expect(table).toContain("Negative Controls");
  expect(table).toContain("internal_clean");
  expect(table).toContain("mic_cafe_5db");
  expect(table).toContain("FP=1");
  expect(table).toContain("Max ms");
});

test("aggregateScorecard separates throttled and errors from acoustic misses and formats negative notes", () => {
  const results: readonly BenchmarkRunResult[] = [
    {
      trackId: "Artist A - Song A",
      expectedTitle: "Song A",
      expectedArtist: "Artist A",
      profileId: "internal_clean",
      group: "internal",
      capture: "internal",
      expectMatch: true,
      durationSec: 10,
      byteLength: 882044,
      withinSizeLimit: true,
      rmsDbfs: -12,
      latencyMs: 800,
      recognized: song("Song A", "Artist A"),
      passed: true,
      missed: false,
      noMatch: false,
      wrongMatch: false,
      falsePositive: false,
      throttled: false,
    },
    {
      trackId: "Artist B - Song B",
      expectedTitle: "Song B",
      expectedArtist: "Artist B",
      profileId: "internal_clean",
      group: "internal",
      capture: "internal",
      expectMatch: true,
      durationSec: 10,
      byteLength: 882044,
      withinSizeLimit: true,
      rmsDbfs: -13,
      latencyMs: 12000,
      recognized: null,
      passed: false,
      missed: true,
      noMatch: false,
      wrongMatch: false,
      falsePositive: false,
      throttled: true,
    },
    {
      trackId: "Artist C - Song C",
      expectedTitle: "Song C",
      expectedArtist: "Artist C",
      profileId: "internal_clean",
      group: "internal",
      capture: "internal",
      expectMatch: true,
      durationSec: 10,
      byteLength: 882044,
      withinSizeLimit: true,
      rmsDbfs: -14,
      latencyMs: 5000,
      recognized: null,
      passed: false,
      missed: true,
      noMatch: false,
      wrongMatch: false,
      falsePositive: false,
      throttled: false,
      error: "Recognition tool failed",
    },
    {
      trackId: "<negative-control>",
      expectedTitle: "",
      expectedArtist: "",
      profileId: "internal_silence_negative",
      group: "negative",
      capture: "internal",
      expectMatch: false,
      durationSec: 10,
      byteLength: 882044,
      withinSizeLimit: true,
      rmsDbfs: -120,
      latencyMs: 12000,
      recognized: null,
      passed: false,
      missed: false,
      wrongMatch: false,
      falsePositive: false,
      throttled: true,
    },
    {
      trackId: "<negative-control>",
      expectedTitle: "",
      expectedArtist: "",
      profileId: "mic_noise_only_negative",
      group: "negative",
      capture: "mic",
      expectMatch: false,
      durationSec: 10,
      byteLength: 162000,
      withinSizeLimit: true,
      rmsDbfs: -25,
      latencyMs: 12000,
      recognized: null,
      passed: false,
      missed: false,
      wrongMatch: false,
      falsePositive: false,
      error: "Recognition tool failed",
    },
  ];

  const scorecard = aggregateScorecard(results);
  expect(scorecard.internal.total).toBe(3);
  expect(scorecard.internal.acousticTotal).toBe(1);
  expect(scorecard.internal.passed).toBe(1);
  expect(scorecard.internal.missed).toBe(0);
  expect(scorecard.internal.throttled).toBe(1);
  expect(scorecard.internal.errors).toBe(1);
  expect(scorecard.internal.rawHitRate).toBeCloseTo(1 / 3, 5);
  expect(scorecard.internal.acousticHitRate).toBe(1);
  expect(scorecard.internal.maxLatencyMs).toBe(12000);
  expect(scorecard.internal.falseIds).toBe(0);

  const table = formatScorecardTable(scorecard, results);
  const silenceRow = table.split("\n").find((line) => line.startsWith("internal_silence_negative"));
  const noiseRow = table.split("\n").find((line) => line.startsWith("mic_noise_only_negative"));
  expect(silenceRow).toBeDefined();
  expect(silenceRow).toContain("throttled=1");
  expect(silenceRow).not.toContain("clean negative");
  expect(noiseRow).toBeDefined();
  expect(noiseRow).toContain("timeout/error=1");
  expect(noiseRow).not.toContain("clean negative");
});

test("resolveSongRecBinary honors executable SONGREC_PATH and falls back when missing", async () => {
  const fakeBin = NodePath.join(tempDir, "fake-songrec");
  await NodeFSP.writeFile(fakeBin, "#!/bin/sh\necho '{}'\n", "utf8");
  await NodeFSP.chmod(fakeBin, 0o755);

  expect(resolveSongRecBinary({ SONGREC_PATH: fakeBin })).toBe(fakeBin);

  const fallback = resolveSongRecBinary({
    SONGREC_PATH: NodePath.join(tempDir, "does-not-exist"),
  });
  if (NodeFS.existsSync("/nix/store")) {
    expect(fallback).toBeDefined();
  }
});
