// @effect-diagnostics nodeBuiltinImport:off -- Audio quality tests synthesize real codec fixtures with ffmpeg in temporary directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Mediabunny from "mediabunny";

import { describe, expect, it } from "../testing/effectTest.ts";
import {
  findMp4EsdsBitrate,
  improvesQuality,
  inspectAudio,
  inspectMp3FastPath,
  inspectOggOpusFastPath,
} from "./AudioQuality.ts";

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

const seededRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
};

const syncsafeBytes = (value: number): Buffer =>
  Buffer.from([(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f]);

const MP3_FRAME_SIZE = Math.floor((144 * 128_000) / 44_100);

interface SyntheticMp3Options {
  readonly frameCount?: number;
  readonly xingBytes?: number;
  readonly xingFlags?: number;
  readonly xingTag?: string;
  readonly id3Tags?: ReadonlyArray<{
    readonly version: number;
    readonly size: number;
    readonly footer?: boolean;
  }>;
  readonly trailing?: Buffer;
  readonly headerBytes?: Buffer;
}

const makeSyntheticMp3 = (options: SyntheticMp3Options = {}): Buffer => {
  const frameCount = options.frameCount ?? 100;
  const xingBytes = options.xingBytes ?? MP3_FRAME_SIZE * 101;
  const headerBytes = options.headerBytes ?? Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const frame = Buffer.alloc(Math.max(MP3_FRAME_SIZE, 64));
  headerBytes.copy(frame, 0);
  Buffer.from(options.xingTag ?? "Xing", "ascii").copy(frame, 36);
  frame.writeUInt32BE(options.xingFlags ?? 0x03, 40);
  frame.writeUInt32BE(frameCount, 44);
  frame.writeUInt32BE(xingBytes, 48);
  const chunks: Array<Buffer> = [];
  for (const tag of options.id3Tags ?? []) {
    const header = Buffer.alloc(10);
    header.write("ID3", 0, "ascii");
    header[3] = tag.version;
    header[5] = tag.footer === true ? 0x10 : 0;
    syncsafeBytes(tag.size).copy(header, 6);
    chunks.push(header);
    chunks.push(Buffer.alloc(tag.size + (tag.footer === true ? 10 : 0)));
  }
  const audio = Buffer.alloc(Math.max(0, xingBytes));
  frame.copy(audio, 0);
  chunks.push(audio);
  if (options.trailing !== undefined) chunks.push(options.trailing);
  return Buffer.concat(chunks);
};

const mp4Box = (
  type: string,
  payload: Buffer,
  sizeMode: "normal" | "large" | "zero" = "normal",
): Buffer => {
  const headerSize = sizeMode === "large" ? 16 : 8;
  const header = Buffer.alloc(headerSize);
  if (sizeMode === "normal") {
    header.writeUInt32BE(headerSize + payload.length, 0);
  } else if (sizeMode === "large") {
    header.writeUInt32BE(1, 0);
    header.writeBigUInt64BE(BigInt(headerSize + payload.length), 8);
  } else {
    header.writeUInt32BE(0, 0);
  }
  Buffer.from(type, "ascii").copy(header, 4);
  return Buffer.concat([header, payload]);
};

const mp4DescriptorLength = (length: number): Buffer => {
  const bytes: Array<number> = [];
  let value = length;
  do {
    bytes.unshift(value & 0x7f);
    value >>= 7;
  } while (value > 0);
  for (let i = 0; i < bytes.length - 1; i += 1) {
    bytes[i] = bytes[i]! | 0x80;
  }
  return Buffer.from(bytes);
};

interface EsdsOptions {
  readonly averageBitrate?: number;
  readonly maximumBitrate?: number;
  readonly objectTypeIndication?: number;
  readonly esFlags?: number;
  readonly esFlagsExtra?: Buffer;
  readonly esLength?: number;
  readonly configLength?: number;
}

const makeEsdsPayload = (options: EsdsOptions = {}): Buffer => {
  const averageBitrate = options.averageBitrate ?? 128_000;
  const maximumBitrate = options.maximumBitrate ?? 192_000;
  const decoderConfig = Buffer.alloc(13);
  decoderConfig[0] = options.objectTypeIndication ?? 0x40;
  decoderConfig[1] = 0x15;
  decoderConfig.writeUInt32BE(maximumBitrate, 5);
  decoderConfig.writeUInt32BE(averageBitrate, 9);
  const esFlags = options.esFlags ?? 0;
  const flagsExtra = options.esFlagsExtra ?? Buffer.alloc(0);
  const configLength = options.configLength ?? decoderConfig.length;
  const esBody = Buffer.concat([
    Buffer.from([0x00, 0x00, esFlags]),
    flagsExtra,
    Buffer.from([0x04]),
    mp4DescriptorLength(configLength),
    decoderConfig,
  ]);
  const esLength = options.esLength ?? esBody.length;
  return Buffer.concat([
    Buffer.alloc(4),
    Buffer.from([0x03]),
    mp4DescriptorLength(esLength),
    esBody,
  ]);
};

const makeSyntheticMp4 = (
  options: {
    readonly esds?: Buffer;
    readonly entryType?: string;
    readonly moovFirst?: boolean;
    readonly duplicateMoov?: boolean;
    readonly largeMoov?: boolean;
    readonly zeroMdat?: boolean;
    readonly withMdat?: boolean;
    readonly extraTopLevel?: ReadonlyArray<Buffer>;
    readonly omitEsds?: boolean;
    readonly stsdEntryCount?: number;
  } = {},
): Buffer => {
  const esds = mp4Box("esds", options.esds ?? makeEsdsPayload());
  const sampleEntry = mp4Box(
    options.entryType ?? "mp4a",
    options.omitEsds === true ? Buffer.alloc(28) : Buffer.concat([Buffer.alloc(28), esds]),
  );
  const stsdPayload = Buffer.alloc(8);
  stsdPayload.writeUInt32BE(options.stsdEntryCount ?? 1, 4);
  const stsd = mp4Box("stsd", Buffer.concat([stsdPayload, sampleEntry]));
  const trak = mp4Box("trak", mp4Box("mdia", mp4Box("minf", mp4Box("stbl", stsd))));
  const moov = mp4Box("moov", trak, options.largeMoov === true ? "large" : "normal");
  const mdat = mp4Box("mdat", Buffer.alloc(1024), options.zeroMdat === true ? "zero" : "normal");
  const chunks: Array<Buffer> = [];
  if (options.moovFirst === true) chunks.push(moov);
  if (options.withMdat !== false) chunks.push(mdat);
  if (options.moovFirst !== true) chunks.push(moov);
  if (options.duplicateMoov === true) chunks.push(moov);
  for (const extra of options.extraTopLevel ?? []) chunks.push(extra);
  return Buffer.concat(chunks);
};

const oggPage = (options: {
  readonly headerType?: number;
  readonly granule: number;
  readonly serial?: number;
  readonly sequence: number;
  readonly segments: ReadonlyArray<number>;
  readonly payload: Buffer;
}): Buffer => {
  const header = Buffer.alloc(27);
  header.write("OggS", 0, "ascii");
  header[4] = 0;
  header[5] = options.headerType ?? 0;
  if (options.granule < 0) {
    header.writeUInt32LE(0xffff_ffff, 6);
    header.writeUInt32LE(0xffff_ffff, 10);
  } else {
    header.writeUInt32LE(options.granule % 0x1_0000_0000, 6);
    header.writeUInt32LE(Math.floor(options.granule / 0x1_0000_0000), 10);
  }
  header.writeUInt32LE((options.serial ?? 0x1234_5678) >>> 0, 14);
  header.writeUInt32LE(options.sequence >>> 0, 18);
  header[26] = options.segments.length;
  const segmentTable = Buffer.from(options.segments);
  return Buffer.concat([header, segmentTable, options.payload]);
};

const makeOpusHead = (preSkip: number, channels = 2, version = 1): Buffer => {
  const payload = Buffer.alloc(19);
  payload.write("OpusHead", 0, "ascii");
  payload[8] = version;
  payload[9] = channels;
  payload.writeUInt16LE(preSkip, 10);
  payload.writeUInt32LE(48_000, 12);
  payload.writeInt16LE(0, 16);
  payload[18] = 0;
  return payload;
};

const makeOpusTags = (payloadLength = 16): Buffer => {
  const payload = Buffer.alloc(payloadLength);
  payload.write("OpusTags", 0, "ascii");
  return payload;
};

const makeSyntheticOpus = (
  options: {
    readonly preSkip?: number;
    readonly tagsLength?: number;
    readonly audioBytes?: number;
    readonly durationSamples?: number;
  } = {},
): Buffer => {
  const preSkip = options.preSkip ?? 312;
  const tags = makeOpusTags(options.tagsLength ?? 16);
  const audioBytes = options.audioBytes ?? 1000;
  const durationSamples = options.durationSamples ?? 48_000 * 5;
  const finalGranule = preSkip + durationSamples;
  const firstAudioHalf = Math.floor(audioBytes / 2);
  const secondAudioHalf = audioBytes - firstAudioHalf;
  const toSegments = (length: number): Array<number> => {
    const segments: Array<number> = [];
    let remaining = length;
    while (remaining >= 255) {
      segments.push(255);
      remaining -= 255;
    }
    segments.push(remaining);
    return segments;
  };
  return Buffer.concat([
    oggPage({
      headerType: 0x02,
      granule: 0,
      sequence: 0,
      segments: [19],
      payload: makeOpusHead(preSkip),
    }),
    oggPage({
      granule: 0,
      sequence: 1,
      segments: [tags.length],
      payload: tags,
    }),
    oggPage({
      granule: preSkip + Math.floor(durationSamples / 2),
      sequence: 2,
      segments: toSegments(firstAudioHalf),
      payload: Buffer.alloc(firstAudioHalf),
    }),
    oggPage({
      headerType: 0x04,
      granule: finalGranule,
      sequence: 3,
      segments: toSegments(secondAudioHalf),
      payload: Buffer.alloc(secondAudioHalf),
    }),
  ]);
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

  it("parses synthetic MP3 headers and rejects hostile ID3 and Xing fields", async () => {
    await withTempDir(async (dir) => {
      const path = NodePath.join(dir, "synthetic.mp3");
      const writeAndInspect = async (bytes: Buffer) => {
        await NodeFSP.writeFile(path, bytes);
        return await inspectMp3FastPath(path);
      };
      const expected = { durationMs: 2612, bitrateKbps: 128 };
      expect(await writeAndInspect(makeSyntheticMp3())).toEqual(expected);
      expect(
        await writeAndInspect(
          makeSyntheticMp3({
            id3Tags: [
              { version: 2, size: 64 },
              { version: 3, size: 0 },
              { version: 4, size: 128 * 1024, footer: true },
            ],
            trailing: Buffer.concat([
              Buffer.from("TAG", "ascii"),
              Buffer.alloc(125),
              Buffer.alloc(4096),
            ]),
          }),
        ),
      ).toEqual(expected);
      expect(await writeAndInspect(makeSyntheticMp3({ xingTag: "Info", xingFlags: 0x0b }))).toEqual(
        expected,
      );

      expect(
        await writeAndInspect(makeSyntheticMp3({ id3Tags: [{ version: 1, size: 0 }] })),
      ).toBeUndefined();
      expect(
        await writeAndInspect(
          makeSyntheticMp3({ id3Tags: [{ version: 3, size: 4096 }] }).subarray(0, 40),
        ),
      ).toBeUndefined();
      expect(
        await writeAndInspect(
          makeSyntheticMp3({
            id3Tags: Array.from({ length: 16 }, () => ({ version: 3, size: 0 })),
          }),
        ),
      ).toBeUndefined();
      const nonSyncsafeHeader = Buffer.alloc(10);
      nonSyncsafeHeader.write("ID3", 0, "ascii");
      nonSyncsafeHeader[3] = 3;
      syncsafeBytes(16).copy(nonSyncsafeHeader, 6);
      nonSyncsafeHeader[6] = nonSyncsafeHeader[6]! | 0x80;
      expect(
        await writeAndInspect(Buffer.concat([nonSyncsafeHeader, Buffer.alloc(64)])),
      ).toBeUndefined();

      expect(await writeAndInspect(makeSyntheticMp3({ xingFlags: 0x01 }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp3({ xingFlags: 0x00 }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp3({ frameCount: 0 }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp3({ xingBytes: 0 }))).toBeUndefined();
      expect(
        await writeAndInspect(makeSyntheticMp3({ xingBytes: MP3_FRAME_SIZE - 1 })),
      ).toBeUndefined();
      const oversizedBytes = makeSyntheticMp3();
      oversizedBytes.writeUInt32BE(10_000_000, 48);
      expect(await writeAndInspect(oversizedBytes)).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp3({ frameCount: 0xffff_ffff }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp3({ frameCount: 2000 }))).toBeUndefined();

      for (const headerBytes of [
        Buffer.from([0xff, 0xfb, 0x9c, 0x00]),
        Buffer.from([0xff, 0xfb, 0x00, 0x00]),
        Buffer.from([0xff, 0xfb, 0xf0, 0x00]),
        Buffer.from([0xff, 0xea, 0x90, 0x00]),
        Buffer.from([0xff, 0xfc, 0x90, 0x00]),
        Buffer.from([0x00, 0xfb, 0x90, 0x00]),
      ]) {
        expect(await writeAndInspect(makeSyntheticMp3({ headerBytes }))).toBeUndefined();
      }
      await NodeFSP.writeFile(path, Buffer.from("truncated"));
      expect(await inspectMp3FastPath(path)).toBeUndefined();
    });
  });

  it("never throws on fuzzed MP3 header mutations", async () => {
    await withTempDir(async (dir) => {
      const path = NodePath.join(dir, "fuzzed.mp3");
      const base = makeSyntheticMp3({
        id3Tags: [{ version: 4, size: 48, footer: true }],
      });
      const random = seededRandom(0x179_0001);
      for (let iteration = 0; iteration < 120; iteration += 1) {
        const mutated = Buffer.from(base);
        const mutationCount = 1 + Math.floor(random() * 5);
        for (let i = 0; i < mutationCount; i += 1) {
          const index = Math.floor(random() * mutated.length);
          mutated[index] = Math.floor(random() * 256);
        }
        const bytes =
          iteration % 5 === 0
            ? mutated.subarray(0, Math.floor(random() * mutated.length))
            : mutated;
        await NodeFSP.writeFile(path, bytes);
        const result = await inspectMp3FastPath(path);
        if (result !== undefined) {
          expect(Number.isFinite(result.durationMs)).toBe(true);
          expect(result.durationMs).toBeGreaterThan(0);
          expect(Number.isFinite(result.bitrateKbps)).toBe(true);
          expect(result.bitrateKbps).toBeGreaterThan(0);
          expect(result.bitrateKbps).toBeLessThanOrEqual(2000);
        }
      }
    });
  });

  it("parses synthetic MP4 esds boxes and rejects malformed or ambiguous boxes", async () => {
    await withTempDir(async (dir) => {
      const path = NodePath.join(dir, "synthetic.m4a");
      const writeAndInspect = async (bytes: Buffer) => {
        await NodeFSP.writeFile(path, bytes);
        return await findMp4EsdsBitrate(path);
      };
      expect(await writeAndInspect(makeSyntheticMp4())).toBe(128_000);
      expect(await writeAndInspect(makeSyntheticMp4({ moovFirst: true }))).toBe(128_000);
      expect(await writeAndInspect(makeSyntheticMp4({ largeMoov: true }))).toBe(128_000);
      expect(await writeAndInspect(makeSyntheticMp4({ moovFirst: true, zeroMdat: true }))).toBe(
        128_000,
      );
      expect(
        await writeAndInspect(
          makeSyntheticMp4({
            esds: makeEsdsPayload({
              esFlags: 0xe0,
              esFlagsExtra: Buffer.from([0, 1, 2, 0x41, 0x42, 0, 0]),
            }),
          }),
        ),
      ).toBe(128_000);

      expect(await writeAndInspect(makeSyntheticMp4({ withMdat: false }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp4({ duplicateMoov: true }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp4({ entryType: "mp4v" }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp4({ omitEsds: true }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp4({ stsdEntryCount: 0 }))).toBeUndefined();
      expect(await writeAndInspect(makeSyntheticMp4({ stsdEntryCount: 2 }))).toBeUndefined();
      expect(
        await writeAndInspect(Buffer.concat([makeSyntheticMp4(), Buffer.from([1, 2, 3, 4])])),
      ).toBeUndefined();

      const badSizes = [
        Buffer.from([0, 0, 0, 4, 0x66, 0x72, 0x65, 0x65]),
        Buffer.from([0, 0, 0x03, 0xe8, 0x66, 0x72, 0x65, 0x65]),
        Buffer.concat([
          Buffer.from([0, 0, 0, 1, 0x6d, 0x64, 0x61, 0x74, 0x00, 0x20, 0x00, 0, 0, 0, 0, 0]),
          Buffer.alloc(16),
        ]),
      ];
      for (const bytes of badSizes) {
        expect(await writeAndInspect(bytes)).toBeUndefined();
      }

      const invalidEsds: ReadonlyArray<Buffer> = [
        makeEsdsPayload({ averageBitrate: 0 }),
        makeEsdsPayload({ maximumBitrate: 0 }),
        makeEsdsPayload({ averageBitrate: 200_000, maximumBitrate: 100_000 }),
        makeEsdsPayload({ averageBitrate: 11_000_000, maximumBitrate: 12_000_000 }),
        makeEsdsPayload({ objectTypeIndication: 0x20 }),
        makeEsdsPayload({ esLength: 12 }),
        makeEsdsPayload({ esLength: 999 }),
        makeEsdsPayload({ configLength: 12 }),
        makeEsdsPayload({ configLength: 999 }),
        makeEsdsPayload().subarray(0, 10),
        Buffer.concat([Buffer.alloc(4), Buffer.from([0x05, 0, 0, 0])]),
      ];
      for (const esds of invalidEsds) {
        expect(await writeAndInspect(makeSyntheticMp4({ esds }))).toBeUndefined();
      }

      const makeWithEntries = (
        entries: ReadonlyArray<{ readonly type: string; readonly esds: Buffer }>,
      ): Buffer => {
        const stsdPayload = Buffer.alloc(8);
        stsdPayload.writeUInt32BE(entries.length, 4);
        const sampleEntries = entries.map((entry) =>
          mp4Box(entry.type, Buffer.concat([Buffer.alloc(28), mp4Box("esds", entry.esds)])),
        );
        const stsd = mp4Box("stsd", Buffer.concat([stsdPayload, ...sampleEntries]));
        const trak = mp4Box("trak", mp4Box("mdia", mp4Box("minf", mp4Box("stbl", stsd))));
        return Buffer.concat([mp4Box("mdat", Buffer.alloc(64)), mp4Box("moov", trak)]);
      };
      expect(
        await writeAndInspect(
          makeWithEntries([
            { type: "mp4a", esds: makeEsdsPayload({ averageBitrate: 128_000 }) },
            { type: "mp4a", esds: makeEsdsPayload({ averageBitrate: 128_000 }) },
          ]),
        ),
      ).toBe(128_000);
      expect(
        await writeAndInspect(
          makeWithEntries([
            { type: "mp4a", esds: makeEsdsPayload({ averageBitrate: 128_000 }) },
            { type: "mp4a", esds: makeEsdsPayload({ averageBitrate: 192_000 }) },
          ]),
        ),
      ).toBeUndefined();
      const mixedEntries = mp4Box(
        "stsd",
        Buffer.concat([
          Buffer.from([0, 0, 0, 0, 0, 0, 0, 2]),
          mp4Box("mp4a", Buffer.concat([Buffer.alloc(28), mp4Box("esds", makeEsdsPayload())])),
          mp4Box("mp4a", Buffer.alloc(28)),
        ]),
      );
      const mixedTrak = mp4Box(
        "trak",
        mp4Box("mdia", mp4Box("minf", mp4Box("stbl", mixedEntries))),
      );
      expect(
        await writeAndInspect(
          Buffer.concat([mp4Box("mdat", Buffer.alloc(64)), mp4Box("moov", mixedTrak)]),
        ),
      ).toBeUndefined();

      const manyFreeBoxes = Array.from({ length: 10_001 }, () => mp4Box("free", Buffer.alloc(0)));
      expect(
        await writeAndInspect(makeSyntheticMp4({ extraTopLevel: manyFreeBoxes })),
      ).toBeUndefined();
    });
  });

  it("never throws on fuzzed MP4 box mutations", async () => {
    await withTempDir(async (dir) => {
      const path = NodePath.join(dir, "fuzzed.m4a");
      const base = makeSyntheticMp4({ moovFirst: true });
      const random = seededRandom(0x179_0002);
      for (let iteration = 0; iteration < 120; iteration += 1) {
        const mutated = Buffer.from(base);
        const mutationCount = 1 + Math.floor(random() * 5);
        for (let i = 0; i < mutationCount; i += 1) {
          const index = Math.floor(random() * mutated.length);
          mutated[index] = Math.floor(random() * 256);
        }
        const bytes =
          iteration % 5 === 0
            ? mutated.subarray(0, Math.floor(random() * mutated.length))
            : mutated;
        await NodeFSP.writeFile(path, bytes);
        const result = await findMp4EsdsBitrate(path);
        if (result !== undefined) {
          expect(Number.isInteger(result)).toBe(true);
          expect(result).toBeGreaterThan(0);
          expect(result).toBeLessThanOrEqual(10_000_000);
        }
      }
    });
  });

  it("parses synthetic multi-page Opus streams and rejects malformed Ogg pages", async () => {
    await withTempDir(async (dir) => {
      const path = NodePath.join(dir, "synthetic.opus");
      const writeAndInspect = async (bytes: Buffer) => {
        await NodeFSP.writeFile(path, bytes);
        return await inspectOggOpusFastPath(path);
      };
      const base = makeSyntheticOpus();
      expect(await writeAndInspect(base)).toEqual({ audioBytes: 1000, durationMs: 5000 });
      expect(await writeAndInspect(makeSyntheticOpus({ preSkip: 0 }))).toEqual({
        audioBytes: 1000,
        durationMs: 5000,
      });

      const pageOffsets = (bytes: Buffer): Array<number> => {
        const offsets: Array<number> = [];
        let pos = bytes.indexOf("OggS");
        while (pos >= 0) {
          offsets.push(pos);
          pos = bytes.indexOf("OggS", pos + 4);
        }
        return offsets;
      };
      const head = makeOpusHead(312);
      const toSegments = (length: number): Array<number> => {
        const segments: Array<number> = [];
        let remaining = length;
        while (remaining >= 255) {
          segments.push(255);
          remaining -= 255;
        }
        segments.push(remaining);
        return segments;
      };

      const tags = makeOpusTags(300);
      expect(
        await writeAndInspect(
          Buffer.concat([
            oggPage({
              headerType: 0x02,
              granule: 0,
              sequence: 0,
              segments: [19],
              payload: head,
            }),
            oggPage({
              granule: 0,
              sequence: 1,
              segments: [255],
              payload: tags.subarray(0, 255),
            }),
            oggPage({
              headerType: 0x01,
              granule: 120_312,
              sequence: 2,
              segments: [45, 90],
              payload: Buffer.concat([tags.subarray(255), Buffer.alloc(90)]),
            }),
            oggPage({
              headerType: 0x04,
              granule: 240_312,
              sequence: 3,
              segments: [255, 145],
              payload: Buffer.alloc(400),
            }),
          ]),
        ),
      ).toEqual({ audioBytes: 490, durationMs: 5000 });

      expect(
        await writeAndInspect(
          Buffer.concat([
            oggPage({
              headerType: 0x02,
              granule: 0,
              sequence: 0,
              segments: [19],
              payload: head,
            }),
            oggPage({
              granule: 0,
              sequence: 1,
              segments: [16],
              payload: makeOpusTags(16),
            }),
            oggPage({
              granule: -1,
              sequence: 2,
              segments: [255],
              payload: Buffer.alloc(255),
            }),
            oggPage({
              headerType: 0x05,
              granule: 240_312,
              sequence: 3,
              segments: [145],
              payload: Buffer.alloc(145),
            }),
          ]),
        ),
      ).toEqual({ audioBytes: 400, durationMs: 5000 });

      const chunkPages: Array<Buffer> = [
        oggPage({
          headerType: 0x02,
          granule: 0,
          sequence: 0,
          segments: [19],
          payload: head,
        }),
        oggPage({
          granule: 0,
          sequence: 1,
          segments: [16],
          payload: makeOpusTags(16),
        }),
      ];
      const payloadPerPage = 20_000;
      const pageCount = 30;
      for (let i = 0; i < pageCount; i += 1) {
        const isLast = i === pageCount - 1;
        chunkPages.push(
          oggPage({
            headerType: isLast ? 0x04 : 0,
            granule: isLast ? 312 + 240_000 : 312 + (i + 1) * 1000,
            sequence: i + 2,
            segments: toSegments(payloadPerPage),
            payload: Buffer.alloc(payloadPerPage),
          }),
        );
      }
      const longStream = Buffer.concat(chunkPages);
      expect(longStream.length).toBeGreaterThan(512 * 1024);
      expect(await writeAndInspect(longStream)).toEqual({
        audioBytes: pageCount * payloadPerPage,
        durationMs: 5000,
      });

      const expectMutationRejected = async (
        mutate: (bytes: Buffer, offsets: Array<number>) => void,
      ) => {
        const mutated = Buffer.from(base);
        const offsets = pageOffsets(mutated);
        mutate(mutated, offsets);
        expect(await writeAndInspect(mutated)).toBeUndefined();
      };

      expect(await writeAndInspect(base.subarray(0, 26))).toBeUndefined();
      expect(await writeAndInspect(base.subarray(0, base.length - 10))).toBeUndefined();
      expect(await writeAndInspect(Buffer.concat([base, Buffer.from("garbage")]))).toBeUndefined();
      expect(
        await writeAndInspect(
          oggPage({
            headerType: 0x02,
            granule: 0,
            sequence: 0,
            segments: [],
            payload: Buffer.alloc(0),
          }),
        ),
      ).toBeUndefined();
      expect(
        await writeAndInspect(
          Buffer.concat([
            oggPage({
              headerType: 0x02,
              granule: 0,
              sequence: 0,
              segments: [19, 0],
              payload: head,
            }),
            oggPage({
              granule: 0,
              sequence: 1,
              segments: [16],
              payload: makeOpusTags(16),
            }),
          ]),
        ),
      ).toBeUndefined();
      expect(
        await writeAndInspect(
          Buffer.concat([
            oggPage({
              headerType: 0x02,
              granule: 0,
              sequence: 0,
              segments: [19],
              payload: head,
            }),
            oggPage({
              granule: 0,
              sequence: 1,
              segments: [7],
              payload: Buffer.from("OpusTag", "ascii"),
            }),
          ]),
        ),
      ).toBeUndefined();

      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[0]!] = 0x58;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[0]! + 4] = 1;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[0]! + 5] = bytes[offsets[0]! + 5]! & ~0x02;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[0]! + 5] = bytes[offsets[0]! + 5]! | 0x01;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes.writeUInt32LE(1, offsets[0]! + 18);
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[0]! + 28] = 0x58;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[0]! + 28 + 8] = 2;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[0]! + 28 + 9] = 0;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes.writeUInt32LE(5, offsets[1]! + 18);
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes.writeUInt32LE(1, offsets[1]! + 14);
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[1]! + 5] = bytes[offsets[1]! + 5]! | 0x02;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[1]! + 5] = bytes[offsets[1]! + 5]! | 0x01;
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes[offsets[1]! + 28] = 0x58;
      });
      await expectMutationRejected((bytes, offsets) => {
        const last = offsets[offsets.length - 1]!;
        bytes[last + 5] = bytes[last + 5]! & ~0x04;
      });
      await expectMutationRejected((bytes, offsets) => {
        const last = offsets[offsets.length - 1]!;
        bytes.writeUInt32LE(0xffff_ffff, last + 6);
        bytes.writeUInt32LE(0xffff_ffff, last + 10);
      });
      await expectMutationRejected((bytes, offsets) => {
        bytes.writeUInt32LE(300_000, offsets[2]! + 6);
        bytes.writeUInt32LE(0, offsets[2]! + 10);
      });
      await expectMutationRejected((bytes, offsets) => {
        const last = offsets[offsets.length - 1]!;
        bytes.writeUInt32LE(100, last + 6);
        bytes.writeUInt32LE(0, last + 10);
      });
    });
  });

  it("never throws on fuzzed Opus page mutations", async () => {
    await withTempDir(async (dir) => {
      const path = NodePath.join(dir, "fuzzed.opus");
      const base = makeSyntheticOpus({ tagsLength: 32, audioBytes: 600 });
      const random = seededRandom(0x179_0003);
      for (let iteration = 0; iteration < 120; iteration += 1) {
        const mutated = Buffer.from(base);
        const mutationCount = 1 + Math.floor(random() * 6);
        for (let i = 0; i < mutationCount; i += 1) {
          const index = Math.floor(random() * mutated.length);
          mutated[index] = Math.floor(random() * 256);
        }
        const bytes =
          iteration % 5 === 0
            ? mutated.subarray(0, Math.floor(random() * mutated.length))
            : mutated;
        await NodeFSP.writeFile(path, bytes);
        const result = await inspectOggOpusFastPath(path);
        if (result !== undefined) {
          expect(Number.isFinite(result.durationMs)).toBe(true);
          expect(result.durationMs).toBeGreaterThan(0);
          expect(Number.isFinite(result.audioBytes)).toBe(true);
          expect(result.audioBytes).toBeGreaterThan(0);
          expect(result.audioBytes).toBeLessThanOrEqual(bytes.length);
        }
      }
    });
  });

  it("rejects every truncation and byte-sweep malformation of synthetic lossy containers", async () => {
    await withTempDir(async (dir) => {
      const random = seededRandom(0x179_0004);
      const mp3Path = NodePath.join(dir, "truncate.mp3");
      const m4aPath = NodePath.join(dir, "truncate.m4a");
      const opusPath = NodePath.join(dir, "truncate.opus");
      const baseMp3 = makeSyntheticMp3({ frameCount: 2, xingBytes: MP3_FRAME_SIZE * 3 });
      const baseM4a = makeSyntheticMp4({ moovFirst: true });
      const baseOpus = makeSyntheticOpus({ audioBytes: 64, tagsLength: 16 });

      const assertMp3Invariants = (result: Awaited<ReturnType<typeof inspectMp3FastPath>>) => {
        if (result === undefined) return;
        expect(Number.isFinite(result.durationMs)).toBe(true);
        expect(result.durationMs).toBeGreaterThan(0);
        expect(Number.isFinite(result.bitrateKbps)).toBe(true);
        expect(result.bitrateKbps).toBeGreaterThan(0);
        expect(result.bitrateKbps).toBeLessThanOrEqual(2000);
      };
      const assertMp4Invariants = (result: Awaited<ReturnType<typeof findMp4EsdsBitrate>>) => {
        if (result === undefined) return;
        expect(Number.isInteger(result)).toBe(true);
        expect(result).toBeGreaterThan(0);
        expect(result).toBeLessThanOrEqual(10_000_000);
      };
      const assertOpusInvariants = (
        result: Awaited<ReturnType<typeof inspectOggOpusFastPath>>,
        fileSize: number,
      ) => {
        if (result === undefined) return;
        expect(Number.isFinite(result.durationMs)).toBe(true);
        expect(result.durationMs).toBeGreaterThan(0);
        expect(Number.isFinite(result.audioBytes)).toBe(true);
        expect(result.audioBytes).toBeGreaterThan(0);
        expect(result.audioBytes).toBeLessThanOrEqual(fileSize);
      };

      for (const base of [baseMp3, baseM4a, baseOpus]) {
        const target = base === baseMp3 ? mp3Path : base === baseM4a ? m4aPath : opusPath;
        for (let cut = 0; cut < base.length; cut += 1) {
          await NodeFSP.writeFile(target, base.subarray(0, cut));
          if (target === mp3Path) {
            expect(await inspectMp3FastPath(target)).toBeUndefined();
          } else if (target === m4aPath) {
            expect(await findMp4EsdsBitrate(target)).toBeUndefined();
          } else {
            expect(await inspectOggOpusFastPath(target)).toBeUndefined();
          }
        }
      }

      const sweepLimit = 96;
      for (const [base, target] of [
        [baseMp3, mp3Path],
        [baseM4a, m4aPath],
        [baseOpus, opusPath],
      ] as const) {
        for (let index = 0; index < Math.min(base.length, sweepLimit); index += 1) {
          for (const value of [0x00, 0x7f, 0x80, 0xff]) {
            const mutated = Buffer.from(base);
            mutated[index] = value;
            await NodeFSP.writeFile(target, mutated);
            if (target === mp3Path) assertMp3Invariants(await inspectMp3FastPath(target));
            else if (target === m4aPath) assertMp4Invariants(await findMp4EsdsBitrate(target));
            else assertOpusInvariants(await inspectOggOpusFastPath(target), mutated.length);
          }
        }
      }

      for (const length of [0, 1, 2, 3, 7, 16, 26, 27, 28, 31, 63, 64, 127, 255, 256, 1024, 4096]) {
        const garbage = Buffer.alloc(length);
        for (let index = 0; index < garbage.length; index += 1) {
          garbage[index] = Math.floor(random() * 256);
        }
        for (const target of [mp3Path, m4aPath, opusPath]) {
          await NodeFSP.writeFile(target, garbage);
          if (target === mp3Path) assertMp3Invariants(await inspectMp3FastPath(target));
          else if (target === m4aPath) assertMp4Invariants(await findMp4EsdsBitrate(target));
          else assertOpusInvariants(await inspectOggOpusFastPath(target), garbage.length);
        }
      }
    });
  });

  it("keeps lossy fast paths within tolerance of exact packet stats and honors the kill switch", async () => {
    await withTempDir(async (dir) => {
      const cases = [
        {
          name: "vbr.mp3",
          codec: "mp3",
          args: ["-c:a", "libmp3lame", "-q:a", "3"],
        },
        {
          name: "low.m4a",
          codec: "aac",
          args: ["-c:a", "aac", "-b:a", "64k"],
        },
        {
          name: "low.opus",
          codec: "opus",
          args: ["-c:a", "libopus", "-b:a", "64k"],
        },
      ] as const;
      for (const entry of cases) {
        const path = NodePath.join(dir, entry.name);
        await runFfmpeg([
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=30",
          ...entry.args,
          path,
        ]);
        const quality = await inspectAudio(path);
        const exact = await exactPacketStats(path);
        if (quality === null || exact === null)
          throw new Error(`missing quality for ${entry.name}`);
        expect(quality).toMatchObject({ codec: entry.codec, lossless: false });
        expect(Math.abs(quality.durationMs - exact.durationMs)).toBeLessThanOrEqual(100);
        expect(Math.abs(quality.bitrateKbps - exact.bitrateKbps)).toBeLessThanOrEqual(2);
        if (entry.codec === "mp3") {
          expect(await inspectMp3FastPath(path)).toBeDefined();
        } else if (entry.codec === "aac") {
          expect(await findMp4EsdsBitrate(path)).toBeDefined();
        } else {
          expect(await inspectOggOpusFastPath(path)).toBeDefined();
        }
      }

      const mp3Path = NodePath.join(dir, "kill-switch.mp3");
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
        mp3Path,
      ]);
      const original = await NodeFSP.readFile(mp3Path);
      const xingIndex = original.indexOf("Xing");
      const infoIndex = original.indexOf("Info");
      const markerIndex =
        xingIndex >= 0 && infoIndex >= 0
          ? Math.min(xingIndex, infoIndex)
          : xingIndex >= 0
            ? xingIndex
            : infoIndex;
      expect(markerIndex).toBeGreaterThanOrEqual(0);
      const originalFrames = original.readUInt32BE(markerIndex + 8);
      const patched = Buffer.from(original);
      patched.writeUInt32BE(Math.max(1, Math.floor(originalFrames / 2)), markerIndex + 8);
      const patchedPath = NodePath.join(dir, "patched.mp3");
      await NodeFSP.writeFile(patchedPath, patched);

      const exact = await exactPacketStats(patchedPath);
      const fastQuality = await inspectAudio(patchedPath);
      if (exact === null || fastQuality === null) throw new Error("missing patched quality");
      expect(Math.abs(fastQuality.durationMs - exact.durationMs)).toBeGreaterThan(1000);

      const previous = process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH;
      process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH = "0";
      try {
        const fallback = await inspectAudio(patchedPath);
        if (fallback === null) throw new Error("missing fallback quality");
        expect(fallback.durationMs).toBe(exact.durationMs);
        expect(fallback.bitrateKbps).toBe(exact.bitrateKbps);
      } finally {
        if (previous === undefined) delete process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH;
        else process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH = previous;
      }
    });
  });
});
