// @effect-diagnostics nodeBuiltinImport:off -- Audio quality tests synthesize real codec fixtures with ffmpeg in temporary directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Mediabunny from "mediabunny";

import { describe, expect, it } from "../testing/effectTest.ts";
import { improvesQuality, inspectAudio } from "./AudioQuality.ts";

const runFfmpeg = (args: ReadonlyArray<string>): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Uint8Array) => {
      stderr += Buffer.from(chunk).toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr}`));
    });
  });

const exactPacketStats = async (
  path: string,
): Promise<{ readonly durationMs: number; readonly bitrateKbps: number } | null> => {
  const input = new Mediabunny.Input({
    source: new Mediabunny.FilePathSource(path),
    formats: [
      Mediabunny.FLAC,
      Mediabunny.MP3,
      Mediabunny.MP4,
      Mediabunny.OGG,
      Mediabunny.WAVE,
      Mediabunny.ADTS,
      Mediabunny.WEBM,
      Mediabunny.MATROSKA,
    ],
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (track === null) return null;
    const stats = await track.computePacketStats();
    const durationMs = Math.round((1_000 * stats.packetCount) / stats.averagePacketRate);
    const bitrateKbps = Math.round(stats.averageBitrate / 1_000);
    if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
    if (!Number.isFinite(bitrateKbps) || bitrateKbps <= 0) return null;
    return { durationMs, bitrateKbps };
  } catch {
    return null;
  } finally {
    input.dispose();
  }
};

const withTempDir = async <A>(run: (dir: string) => Promise<A>): Promise<A> => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-audio-quality-"));
  try {
    return await run(dir);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
};

describe("@grace/server/scanner/AudioQuality", () => {
  it("fast-paths lossy metadata headers without letting embedded cover art inflate bitrate", async () => {
    await withTempDir(async (dir) => {
      const coverPath = NodePath.join(dir, "cover.png");
      const baseMp3 = NodePath.join(dir, "base.mp3");
      const coverMp3 = NodePath.join(dir, "cover.mp3");
      const coverM4a = NodePath.join(dir, "cover.m4a");
      const baseOpus = NodePath.join(dir, "base.opus");
      const coverOpus = NodePath.join(dir, "cover.opus");
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "nullsrc=s=800x800,geq=random(1)*255:128:128",
        "-frames:v",
        "1",
        coverPath,
      ]);
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=20",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        baseMp3,
      ]);
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-i",
        baseMp3,
        "-i",
        coverPath,
        "-map",
        "0:a",
        "-map",
        "1:v",
        "-c:a",
        "copy",
        "-c:v",
        "mjpeg",
        "-id3v2_version",
        "3",
        "-disposition:v:0",
        "attached_pic",
        coverMp3,
      ]);
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=20",
        "-i",
        coverPath,
        "-map",
        "0:a",
        "-map",
        "1:v",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-c:v",
        "mjpeg",
        "-disposition:v:0",
        "attached_pic",
        coverM4a,
      ]);
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=20",
        "-c:a",
        "libopus",
        "-b:a",
        "96k",
        baseOpus,
      ]);
      const picturePayload = NodeCrypto.randomBytes(80_000).toString("base64");
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-i",
        baseOpus,
        "-c:a",
        "copy",
        "-metadata",
        `METADATA_BLOCK_PICTURE=${picturePayload}`,
        coverOpus,
      ]);

      for (const [path, codec] of [
        [coverMp3, "mp3"],
        [coverM4a, "aac"],
        [coverOpus, "opus"],
      ] as const) {
        const quality = await inspectAudio(path);
        const exact = await exactPacketStats(path);
        expect(exact).not.toBeNull();
        expect(quality).toMatchObject({ codec, lossless: false });
        if (quality === null || exact === null) throw new Error("missing audio quality");
        expect(quality.bitrateKbps).toBe(exact.bitrateKbps);
        expect(Math.abs(quality.durationMs - exact.durationMs)).toBeLessThanOrEqual(100);
        const fileSize = (await NodeFSP.stat(path)).size;
        const naiveBitrate = Math.round((fileSize * 8) / quality.durationMs);
        expect(naiveBitrate).toBeGreaterThan(exact.bitrateKbps + 2);
      }
    });
  });

  it("preserves near-equal lossy upgrade thresholds", async () => {
    await withTempDir(async (dir) => {
      const lowerPath = NodePath.join(dir, "lower.m4a");
      const higherPath = NodePath.join(dir, "higher.m4a");
      const encode = (bitrate: string, output: string) =>
        runFfmpeg([
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=20",
          "-c:a",
          "aac",
          "-b:a",
          bitrate,
          output,
        ]);
      await encode("127k", lowerPath);
      await encode("128k", higherPath);
      const lower = await inspectAudio(lowerPath);
      const higher = await inspectAudio(higherPath);
      if (lower === null || higher === null) throw new Error("missing audio quality");
      expect(lower.bitrateKbps).toBe(127);
      expect(higher.bitrateKbps).toBe(128);
      expect(improvesQuality(lower, higher)).toBe(true);
      expect(improvesQuality(higher, lower)).toBe(false);
      expect(improvesQuality(lower, { ...lower })).toBe(false);
      expect(improvesQuality(lower, { ...lower, bitrateKbps: 127 })).toBe(false);
      expect(improvesQuality(lower, { ...lower, bitrateKbps: 128 })).toBe(true);
    });
  });

  it("falls back to exact packet stats for metadata-less, truncated, and corrupt files", async () => {
    await withTempDir(async (dir) => {
      const noXing = NodePath.join(dir, "noxing.mp3");
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=20",
        "-c:a",
        "libmp3lame",
        "-q:a",
        "2",
        "-write_xing",
        "0",
        noXing,
      ]);
      const noXingQuality = await inspectAudio(noXing);
      const noXingExact = await exactPacketStats(noXing);
      expect(noXingExact).not.toBeNull();
      if (noXingQuality === null || noXingExact === null) throw new Error("missing quality");
      expect(noXingQuality).toMatchObject({
        codec: "mp3",
        durationMs: noXingExact.durationMs,
        bitrateKbps: noXingExact.bitrateKbps,
      });

      const fullMp3 = NodePath.join(dir, "full.mp3");
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=20",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        fullMp3,
      ]);
      const truncatedMp3 = NodePath.join(dir, "truncated.mp3");
      await NodeFSP.writeFile(truncatedMp3, (await NodeFSP.readFile(fullMp3)).subarray(0, 90_000));
      const truncatedMp3Quality = await inspectAudio(truncatedMp3);
      const truncatedMp3Exact = await exactPacketStats(truncatedMp3);
      expect(truncatedMp3Exact).not.toBeNull();
      if (truncatedMp3Quality === null || truncatedMp3Exact === null) {
        throw new Error("missing truncated mp3 quality");
      }
      expect(truncatedMp3Quality.durationMs).toBe(truncatedMp3Exact.durationMs);
      expect(truncatedMp3Quality.bitrateKbps).toBe(truncatedMp3Exact.bitrateKbps);

      const fullM4a = NodePath.join(dir, "full.m4a");
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=20",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        fullM4a,
      ]);
      const truncatedM4a = NodePath.join(dir, "truncated.m4a");
      await NodeFSP.writeFile(truncatedM4a, (await NodeFSP.readFile(fullM4a)).subarray(0, 100_000));
      expect(await inspectAudio(truncatedM4a)).toBeNull();
      expect(await exactPacketStats(truncatedM4a)).toBeNull();

      const fullOpus = NodePath.join(dir, "full.opus");
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=20",
        "-c:a",
        "libopus",
        "-b:a",
        "96k",
        fullOpus,
      ]);
      const truncatedOpus = NodePath.join(dir, "truncated.opus");
      await NodeFSP.writeFile(
        truncatedOpus,
        (await NodeFSP.readFile(fullOpus)).subarray(0, 80_000),
      );
      const truncatedOpusQuality = await inspectAudio(truncatedOpus);
      const truncatedOpusExact = await exactPacketStats(truncatedOpus);
      if (truncatedOpusExact === null) {
        expect(truncatedOpusQuality).toBeNull();
      } else {
        if (truncatedOpusQuality === null) throw new Error("missing truncated opus quality");
        expect(truncatedOpusQuality.durationMs).toBe(truncatedOpusExact.durationMs);
        expect(truncatedOpusQuality.bitrateKbps).toBe(truncatedOpusExact.bitrateKbps);
      }

      for (const [name, bytes] of [
        ["garbage.mp3", Buffer.from("not an mp3 file")],
        ["garbage.m4a", Buffer.from("not an m4a file")],
        ["garbage.opus", Buffer.from("not an opus file")],
      ] as const) {
        const corruptPath = NodePath.join(dir, name);
        await NodeFSP.writeFile(corruptPath, bytes);
        expect(await inspectAudio(corruptPath)).toBeNull();
        expect(await exactPacketStats(corruptPath)).toBeNull();
      }
    });
  });

  it("supports disabling the fast path with the kill switch", async () => {
    await withTempDir(async (dir) => {
      const path = NodePath.join(dir, "plain.mp3");
      await runFfmpeg([
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=10",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        path,
      ]);
      const previous = process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH;
      process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH = "0";
      try {
        const quality = await inspectAudio(path);
        const exact = await exactPacketStats(path);
        if (quality === null || exact === null) throw new Error("missing quality");
        expect(quality.durationMs).toBe(exact.durationMs);
        expect(quality.bitrateKbps).toBe(exact.bitrateKbps);
      } finally {
        if (previous === undefined) delete process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH;
        else process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH = previous;
      }
    });
  });
});
