import type { AudioCodec } from "@grace/contracts";
import * as Mediabunny from "mediabunny";

import { parseFlacMetadata } from "./FlacParser.ts";

export const audioFormats = [
  Mediabunny.FLAC,
  Mediabunny.MP3,
  Mediabunny.MP4,
  Mediabunny.OGG,
  Mediabunny.WAVE,
  Mediabunny.ADTS,
  Mediabunny.WEBM,
  Mediabunny.MATROSKA,
];

// Mediabunny exposes the ALAC sample entry but has no WebCodecs decoder config
// for it. Read the ALACSpecificConfig from a bounded prefix/suffix of the MP4.
const alacDepth = async (path: string, sampleRate: number, channels: number) => {
  const file = Bun.file(path);
  const window = 1024 * 1024;
  for (const offset of new Set([0, Math.max(0, file.size - window)])) {
    const bytes = Buffer.from(await file.slice(offset, offset + window).arrayBuffer());
    for (let pos = bytes.indexOf("alac"); pos >= 0; pos = bytes.indexOf("alac", pos + 4)) {
      if (pos < 4 || pos + 32 > bytes.length || bytes.readUInt32BE(pos - 4) !== 36) continue;
      const depth = bytes[pos + 13]!;
      if (
        bytes[pos + 17] === channels &&
        bytes.readUInt32BE(pos + 28) === sampleRate &&
        [16, 20, 24, 32].includes(depth)
      )
        return depth;
    }
  }
  return undefined;
};

export const audioEncoding = async (
  track: Mediabunny.InputAudioTrack,
  path: string,
): Promise<
  | {
      readonly codec: AudioCodec;
      readonly bitDepth: number | undefined;
    }
  | undefined
> => {
  const codec = await track.getCodec();
  if (codec === "flac") {
    const description = (await track.getDecoderConfig())?.description;
    const bytes = ArrayBuffer.isView(description)
      ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
      : description === undefined
        ? undefined
        : new Uint8Array(description);
    return { codec, bitDepth: bytes && parseFlacMetadata(bytes)?.bitDepth };
  }
  if ((await track.getInternalCodecId()) === "alac") {
    return {
      codec: "alac",
      bitDepth: await alacDepth(
        path,
        await track.getSampleRate(),
        await track.getNumberOfChannels(),
      ),
    };
  }
  const pcm = /^pcm-[suf](8|16|24|32|64)/u.exec(codec ?? "");
  if (pcm) return { codec: "wav", bitDepth: Number(pcm[1]) };
  if (codec === "aac" || codec === "mp3" || codec === "opus") return { codec, bitDepth: undefined };
  return undefined;
};

export const inspectAudio = async (path: string) => {
  const input = new Mediabunny.Input({
    source: new Mediabunny.FilePathSource(path),
    formats: audioFormats,
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (track === null) return null;
    const encoding = await audioEncoding(track, path);
    if (!encoding) return null;
    const lossless = ["flac", "alac", "wav"].includes(encoding.codec);
    if (lossless && !encoding.bitDepth) return null;
    const sampleRateHz = await track.getSampleRate();
    const channels = await track.getNumberOfChannels();
    // Count encoded audio packets only. Cover art, padding and container
    // metadata can otherwise make a low-bitrate file appear better.
    const stats = await track.computePacketStats();
    const durationMs = Math.round((1000 * stats.packetCount) / stats.averagePacketRate);
    const bitrateKbps = Math.round(stats.averageBitrate / 1000);
    if (
      ![sampleRateHz, channels, durationMs, bitrateKbps].every((n) => Number.isFinite(n) && n > 0)
    )
      return null;
    const score = lossless
      ? 1_000_000 + (encoding.bitDepth ?? 0) * 10_000 + Math.round(sampleRateHz / 100)
      : bitrateKbps;
    return { ...encoding, lossless, sampleRateHz, channels, durationMs, bitrateKbps, score };
  } catch {
    return null;
  } finally {
    input.dispose();
  }
};

type AudioQuality = NonNullable<Awaited<ReturnType<typeof inspectAudio>>>;

export const improvesQuality = (existing: AudioQuality, candidate: AudioQuality): boolean => {
  if (candidate.channels < existing.channels) return false;
  if (candidate.lossless !== existing.lossless) return candidate.lossless;
  if (!candidate.lossless) return candidate.bitrateKbps > existing.bitrateKbps;
  // Different compression ratios say nothing about lossless fidelity.
  return (
    candidate.bitDepth! >= existing.bitDepth! &&
    candidate.sampleRateHz >= existing.sampleRateHz &&
    (candidate.bitDepth! > existing.bitDepth! || candidate.sampleRateHz > existing.sampleRateHz)
  );
};
