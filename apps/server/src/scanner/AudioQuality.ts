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

const FLAC_HEADER_SLICE_BYTES = 64 * 1024;

const positiveFinite = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

type AudioFile = ReturnType<typeof Bun.file>;

const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset]! << 24) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!) >>>
  0;

const readUint32LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)) >>>
  0;

const matchesAscii = (bytes: Uint8Array, offset: number, text: string): boolean => {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

interface Mp4Box {
  readonly type: string;
  readonly headerSize: number;
  readonly payloadStart: number;
  readonly end: number;
  readonly size: number;
}

const readMp4Box = async (
  file: AudioFile,
  offset: number,
  limit: number,
): Promise<Mp4Box | undefined> => {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(limit) ||
    offset < 0 ||
    limit < 0 ||
    offset + 8 > limit
  ) {
    return undefined;
  }
  const header = new Uint8Array(
    await file.slice(offset, Math.min(offset + 16, limit)).arrayBuffer(),
  );
  if (header.length < 8) return undefined;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const size32 = view.getUint32(0, false);
  const type = String.fromCharCode(header[4]!, header[5]!, header[6]!, header[7]!);
  let size = size32;
  let headerSize = 8;
  if (size32 === 1) {
    if (header.length < 16) return undefined;
    const high = view.getUint32(8, false);
    const low = view.getUint32(12, false);
    size = high * 4_294_967_296 + low;
    headerSize = 16;
  } else if (size32 === 0) {
    size = limit - offset;
  }
  if (!Number.isSafeInteger(size) || size < headerSize || size > limit - offset) {
    return undefined;
  }
  return { type, headerSize, payloadStart: offset + headerSize, end: offset + size, size };
};

const readEsdsAverageBitrate = async (
  file: AudioFile,
  box: Mp4Box,
): Promise<number | undefined> => {
  const payloadLength = Math.min(box.size - box.headerSize, 64 * 1024);
  if (payloadLength < 4) return undefined;
  const bytes = new Uint8Array(
    await file.slice(box.payloadStart, box.payloadStart + payloadLength).arrayBuffer(),
  );
  if (bytes.length !== payloadLength) return undefined;
  let pos = 4; // version + flags
  const readDescriptorLength = (limit: number): number | undefined => {
    let value = 0;
    for (let i = 0; i < 4; i += 1) {
      if (pos >= limit) return undefined;
      const byte = bytes[pos]!;
      pos += 1;
      value = (value << 7) | (byte & 0x7f);
      if ((byte & 0x80) === 0) return value;
    }
    return undefined;
  };
  if (bytes[pos] !== 0x03) return undefined;
  pos += 1;
  const esDescriptorLength = readDescriptorLength(bytes.length);
  if (esDescriptorLength === undefined || esDescriptorLength > bytes.length - pos) {
    return undefined;
  }
  const esEnd = pos + esDescriptorLength;
  if (pos + 3 > esEnd) return undefined;
  pos += 2; // ES_ID
  const flags = bytes[pos]!;
  pos += 1;
  if ((flags & 0x80) !== 0) {
    if (pos + 2 > esEnd) return undefined;
    pos += 2;
  }
  if ((flags & 0x40) !== 0) {
    if (pos >= esEnd) return undefined;
    const urlLength = bytes[pos]!;
    pos += 1;
    if (pos + urlLength > esEnd) return undefined;
    pos += urlLength;
  }
  if ((flags & 0x20) !== 0) {
    if (pos + 2 > esEnd) return undefined;
    pos += 2;
  }
  if (pos >= esEnd || bytes[pos] !== 0x04) return undefined;
  pos += 1;
  const configDescriptorLength = readDescriptorLength(esEnd);
  if (
    configDescriptorLength === undefined ||
    configDescriptorLength < 13 ||
    configDescriptorLength > esEnd - pos ||
    pos + 13 > esEnd
  ) {
    return undefined;
  }
  const objectTypeIndication = bytes[pos]!;
  pos += 1;
  pos += 1 + 3; // stream type + buffer size
  const maxBitrate = readUint32BE(bytes, pos);
  pos += 4;
  const averageBitrate = readUint32BE(bytes, pos);
  if (![0x40, 0x66, 0x67, 0x69, 0x6b].includes(objectTypeIndication)) return undefined;
  if (!positiveFinite(maxBitrate) || !positiveFinite(averageBitrate)) return undefined;
  if (averageBitrate > maxBitrate || averageBitrate > 10_000_000) return undefined;
  return averageBitrate;
};

const MAX_MP4_BOX_SCAN = 10_000;

export const findMp4EsdsBitrate = async (path: string): Promise<number | undefined> => {
  const file = Bun.file(path);
  const fileSize = file.size;
  if (!positiveFinite(fileSize) || !Number.isSafeInteger(fileSize)) return undefined;
  let scannedBoxes = 0;
  const readScannedBox = async (offset: number, limit: number): Promise<Mp4Box | undefined> => {
    if (scannedBoxes >= MAX_MP4_BOX_SCAN) return undefined;
    scannedBoxes += 1;
    return await readMp4Box(file, offset, limit);
  };
  let offset = 0;
  let moov: Mp4Box | undefined;
  let sawMediaData = false;
  while (offset < fileSize) {
    const box = await readScannedBox(offset, fileSize);
    if (box === undefined) return undefined;
    if (box.type === "moov") {
      if (moov !== undefined) return undefined;
      moov = box;
    } else if (box.type === "mdat") {
      sawMediaData = true;
    }
    offset = box.end;
  }
  if (offset !== fileSize || moov === undefined || !sawMediaData) return undefined;
  const scanState: {
    bitrate?: number;
    ambiguous: boolean;
    audioEntries: number;
  } = { ambiguous: false, audioEntries: 0 };
  const applyBitrate = (
    state: { bitrate?: number; ambiguous: boolean },
    bitrate: number | undefined,
  ) => {
    if (bitrate === undefined) {
      state.ambiguous = true;
    } else if (state.bitrate === undefined) {
      state.bitrate = bitrate;
    } else if (state.bitrate !== bitrate) {
      state.ambiguous = true;
    }
  };
  const containerTypes = new Set(["moov", "trak", "mdia", "minf", "stbl", "wave"]);
  const scanBox = async (
    box: Mp4Box,
    depth: number,
    state: { bitrate?: number; ambiguous: boolean },
  ): Promise<void> => {
    if (depth > 6) {
      state.ambiguous = true;
      return;
    }
    if (box.type === "esds") {
      applyBitrate(state, await readEsdsAverageBitrate(file, box));
      return;
    }
    if (box.type === "stsd") {
      if (box.payloadStart + 8 > box.end) {
        state.ambiguous = true;
        return;
      }
      const header = new Uint8Array(
        await file.slice(box.payloadStart, box.payloadStart + 8).arrayBuffer(),
      );
      if (header.length !== 8 || header[0] !== 0) {
        state.ambiguous = true;
        return;
      }
      const entryCount = readUint32BE(header, 4);
      if (!positiveFinite(entryCount) || entryCount > MAX_MP4_BOX_SCAN) {
        state.ambiguous = true;
        return;
      }
      let cursor = box.payloadStart + 8;
      let seenEntries = 0;
      while (cursor < box.end) {
        const entry = await readScannedBox(cursor, box.end);
        if (entry === undefined) {
          state.ambiguous = true;
          return;
        }
        seenEntries += 1;
        if (seenEntries > entryCount) {
          state.ambiguous = true;
          return;
        }
        if (entry.type === "mp4a" || entry.type === "mp3 ") {
          const entryState: { bitrate?: number; ambiguous: boolean } = { ambiguous: false };
          let childCursor = entry.payloadStart + 28;
          if (childCursor > entry.end) {
            state.ambiguous = true;
            return;
          }
          while (childCursor < entry.end) {
            const child = await readScannedBox(childCursor, entry.end);
            if (child === undefined) {
              state.ambiguous = true;
              return;
            }
            await scanBox(child, depth + 1, entryState);
            childCursor = child.end;
          }
          scanState.audioEntries += 1;
          if (entryState.ambiguous || entryState.bitrate === undefined) {
            state.ambiguous = true;
          } else {
            applyBitrate(state, entryState.bitrate);
          }
        }
        cursor = entry.end;
      }
      if (seenEntries !== entryCount) state.ambiguous = true;
      return;
    }
    if (containerTypes.has(box.type)) {
      let cursor = box.payloadStart;
      while (cursor < box.end) {
        const child = await readScannedBox(cursor, box.end);
        if (child === undefined) {
          state.ambiguous = true;
          return;
        }
        await scanBox(child, depth + 1, state);
        cursor = child.end;
      }
    }
  };
  await scanBox(moov, 0, scanState);
  if (scanState.ambiguous || scanState.audioEntries === 0) return undefined;
  return scanState.bitrate;
};

const skipId3v2Tags = async (file: AudioFile, fileSize: number): Promise<number | undefined> => {
  let offset = 0;
  for (let count = 0; count < 16; count += 1) {
    if (offset + 10 > fileSize) return undefined;
    const header = new Uint8Array(await file.slice(offset, offset + 10).arrayBuffer());
    if (header.length !== 10) return undefined;
    if (!matchesAscii(header, 0, "ID3")) return offset;
    const version = header[3]!;
    if (version !== 2 && version !== 3 && version !== 4) return undefined;
    if ((header[6]! & 0x80) !== 0 || (header[7]! & 0x80) !== 0) return undefined;
    if ((header[8]! & 0x80) !== 0 || (header[9]! & 0x80) !== 0) return undefined;
    const size =
      ((header[6]! & 0x7f) << 21) |
      ((header[7]! & 0x7f) << 14) |
      ((header[8]! & 0x7f) << 7) |
      (header[9]! & 0x7f);
    const footer = version === 4 && (header[5]! & 0x10) !== 0 ? 10 : 0;
    const next = offset + 10 + size + footer;
    if (next > fileSize) return undefined;
    offset = next;
  }
  return undefined;
};

export const inspectMp3FastPath = async (
  path: string,
): Promise<
  | {
      readonly durationMs: number;
      readonly bitrateKbps: number;
    }
  | undefined
> => {
  const file = Bun.file(path);
  const fileSize = file.size;
  if (!positiveFinite(fileSize)) return undefined;
  const audioStart = await skipId3v2Tags(file, fileSize);
  if (audioStart === undefined || audioStart + 4 > fileSize) return undefined;
  const header = new Uint8Array(await file.slice(audioStart, audioStart + 4).arrayBuffer());
  if (header.length !== 4) return undefined;
  if (header[0] !== 0xff || (header[1]! & 0xe0) !== 0xe0) return undefined;
  const mpegVersionId = (header[1]! >> 3) & 0x03;
  const layer = (header[1]! >> 1) & 0x03;
  if (mpegVersionId === 1 || layer !== 1) return undefined;
  const bitrateIndex = (header[2]! >> 4) & 0x0f;
  const sampleRateIndex = (header[2]! >> 2) & 0x03;
  const padding = (header[2]! >> 1) & 0x01;
  const channelMode = (header[3]! >> 6) & 0x03;
  if (bitrateIndex === 0 || bitrateIndex === 0x0f || sampleRateIndex === 3) return undefined;
  const table =
    mpegVersionId === 3
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const bitrateKbpsFrame = table[bitrateIndex]!;
  const sampleRateHz =
    mpegVersionId === 3
      ? [44_100, 48_000, 32_000][sampleRateIndex]!
      : mpegVersionId === 2
        ? [22_050, 24_000, 16_000][sampleRateIndex]!
        : [11_025, 12_000, 8000][sampleRateIndex]!;
  if (!positiveFinite(bitrateKbpsFrame) || !positiveFinite(sampleRateHz)) return undefined;
  const samplesPerFrame = mpegVersionId === 3 ? 1152 : 576;
  const frameSize =
    Math.floor(((mpegVersionId === 3 ? 144 : 72) * bitrateKbpsFrame * 1000) / sampleRateHz) +
    padding;
  if (!positiveFinite(frameSize) || audioStart + frameSize > fileSize) return undefined;
  const frame = new Uint8Array(await file.slice(audioStart, audioStart + frameSize).arrayBuffer());
  if (frame.length !== frameSize) return undefined;
  const xingOffset =
    mpegVersionId === 3 ? (channelMode === 3 ? 21 : 36) : channelMode === 3 ? 13 : 21;
  if (xingOffset + 8 > frame.length) return undefined;
  const isXing = matchesAscii(frame, xingOffset, "Xing");
  const isInfo = matchesAscii(frame, xingOffset, "Info");
  if (!isXing && !isInfo) return undefined;
  const flags = readUint32BE(frame, xingOffset + 4);
  if ((flags & 0x03) !== 0x03) return undefined; // require frame count and byte count
  if (xingOffset + 16 > frame.length) return undefined;
  const frameCount = readUint32BE(frame, xingOffset + 8);
  const xingBytes = readUint32BE(frame, xingOffset + 12);
  if (!positiveFinite(frameCount) || !positiveFinite(xingBytes)) return undefined;
  if (xingBytes < frameSize || audioStart + xingBytes > fileSize) return undefined;
  const durationMs = Math.round(((frameCount * samplesPerFrame) / sampleRateHz) * 1000);
  const audioBytes = xingBytes - frameSize;
  const coefficient = mpegVersionId === 3 ? 144 : 72;
  const minimumFrameBytes = Math.floor((coefficient * table[1]! * 1000) / sampleRateHz);
  const maximumFrameBytes = Math.floor((coefficient * table[14]! * 1000) / sampleRateHz) + 1;
  const averageFrameBytes = audioBytes / frameCount;
  if (averageFrameBytes < minimumFrameBytes * 0.9 || averageFrameBytes > maximumFrameBytes * 1.1) {
    return undefined;
  }
  const bitrateKbps = Math.round((audioBytes * 8) / durationMs);
  if (!positiveFinite(durationMs) || !positiveFinite(bitrateKbps) || bitrateKbps > 2000) {
    return undefined;
  }
  return { durationMs, bitrateKbps };
};

const OGG_READ_CHUNK_BYTES = 512 * 1024;
const MAX_OGG_PAGE_SCAN = 1_000_000;
const MAX_OGG_SEGMENT_SCAN = 10_000_000;

const OPUS_SAMPLE_RATE_HZ = 48_000;

export const inspectOggOpusFastPath = async (
  path: string,
): Promise<
  | {
      readonly audioBytes: number;
      readonly durationMs: number;
    }
  | undefined
> => {
  const file = Bun.file(path);
  const fileSize = file.size;
  if (!positiveFinite(fileSize) || fileSize < 27) return undefined;
  let buffer = new Uint8Array(0);
  let bufferStart = 0;
  let loadedEnd = 0;
  let expectedSerial: number | undefined;
  let expectedSequence = 0;
  let pageIndex = 0;
  let sawEos = false;
  let continuationExpected = false;
  let totalPageDataBytes = 0;
  let firstPacketBytes: number | undefined;
  let secondPacketBytes = 0;
  let secondPacketDone = false;
  let preSkip: number | undefined;
  let lastGranule: number | undefined;
  let eosGranule: number | undefined;
  let scannedSegments = 0;
  while (true) {
    let offset = 0;
    while (offset + 27 <= buffer.length) {
      if (
        buffer[offset] !== 0x4f ||
        buffer[offset + 1] !== 0x67 ||
        buffer[offset + 2] !== 0x67 ||
        buffer[offset + 3] !== 0x53 ||
        buffer[offset + 4] !== 0
      ) {
        return undefined;
      }
      const headerType = buffer[offset + 5]!;
      const granuleLow = readUint32LE(buffer, offset + 6);
      const granuleHigh = readUint32LE(buffer, offset + 10);
      const serial = readUint32LE(buffer, offset + 14);
      const sequence = readUint32LE(buffer, offset + 18);
      const segmentCount = buffer[offset + 26]!;
      let pageGranule: number | undefined;
      if (granuleHigh < 0x8000_0000) {
        const granule = granuleHigh * 4_294_967_296 + granuleLow;
        if (!Number.isSafeInteger(granule)) return undefined;
        pageGranule = granule;
      }
      if (segmentCount === 0 || pageIndex >= MAX_OGG_PAGE_SCAN) return undefined;
      scannedSegments += segmentCount;
      if (!Number.isSafeInteger(scannedSegments) || scannedSegments > MAX_OGG_SEGMENT_SCAN) {
        return undefined;
      }
      const headerSize = 27 + segmentCount;
      if (offset + headerSize > buffer.length) break;
      let dataSize = 0;
      for (let i = 0; i < segmentCount; i += 1) {
        dataSize += buffer[offset + 27 + i]!;
      }
      const totalSize = headerSize + dataSize;
      if (offset + totalSize > buffer.length) break;
      const dataStart = offset + headerSize;
      if (pageIndex === 0) {
        if (
          (headerType & 0x02) === 0 ||
          (headerType & 0x01) !== 0 ||
          sequence !== 0 ||
          dataSize < 19 ||
          !matchesAscii(buffer, dataStart, "OpusHead")
        ) {
          return undefined;
        }
        if (buffer[dataStart + 8] !== 1 || buffer[dataStart + 9] === 0) return undefined;
        let packetBytes = 0;
        let terminatorIndex = -1;
        for (let i = 0; i < segmentCount; i += 1) {
          const lacing = buffer[offset + 27 + i]!;
          packetBytes += lacing;
          if (lacing < 255) {
            terminatorIndex = i;
            break;
          }
        }
        if (terminatorIndex !== segmentCount - 1 || packetBytes !== dataSize) return undefined;
        preSkip = buffer[dataStart + 10]! | (buffer[dataStart + 11]! << 8);
        firstPacketBytes = packetBytes;
        expectedSerial = serial;
        expectedSequence = 1;
        totalPageDataBytes += dataSize;
        pageIndex += 1;
      } else {
        if (
          serial !== expectedSerial ||
          sequence !== expectedSequence ||
          (headerType & 0x02) !== 0 ||
          sawEos ||
          Boolean(headerType & 0x01) !== continuationExpected
        ) {
          return undefined;
        }
        if (!secondPacketDone) {
          if (pageIndex === 1) {
            if (dataSize < 8 || !matchesAscii(buffer, dataStart, "OpusTags")) return undefined;
          }
          for (let i = 0; i < segmentCount && !secondPacketDone; i += 1) {
            const lacing = buffer[offset + 27 + i]!;
            secondPacketBytes += lacing;
            if (lacing < 255) secondPacketDone = true;
          }
        }
        const lastLacing = buffer[offset + 27 + segmentCount - 1] ?? 0;
        continuationExpected = lastLacing === 255;
        totalPageDataBytes += dataSize;
        pageIndex += 1;
        expectedSequence += 1;
      }
      if (pageGranule !== undefined) {
        if (lastGranule !== undefined && pageGranule < lastGranule) return undefined;
        lastGranule = pageGranule;
      }
      if ((headerType & 0x04) !== 0) {
        if (pageGranule === undefined) return undefined;
        eosGranule = pageGranule;
        sawEos = true;
      }
      if (!Number.isSafeInteger(totalPageDataBytes)) return undefined;
      offset += totalSize;
    }
    const consumedEnd = bufferStart + offset;
    if (consumedEnd === fileSize) {
      if (offset !== buffer.length) return undefined;
      break;
    }
    if (loadedEnd >= fileSize) return undefined;
    const remaining = buffer.subarray(offset);
    const nextLength = Math.min(OGG_READ_CHUNK_BYTES, fileSize - loadedEnd);
    const nextChunk = new Uint8Array(
      await file.slice(loadedEnd, loadedEnd + nextLength).arrayBuffer(),
    );
    if (nextChunk.length !== nextLength) return undefined;
    const merged = new Uint8Array(remaining.length + nextChunk.length);
    merged.set(remaining, 0);
    merged.set(nextChunk, remaining.length);
    bufferStart = consumedEnd;
    buffer = merged;
    loadedEnd += nextLength;
  }
  if (
    pageIndex < 2 ||
    firstPacketBytes === undefined ||
    !secondPacketDone ||
    !sawEos ||
    eosGranule === undefined ||
    continuationExpected ||
    preSkip === undefined ||
    eosGranule <= preSkip
  ) {
    return undefined;
  }
  const audioBytes = totalPageDataBytes - firstPacketBytes - secondPacketBytes;
  const durationMs = Math.round(((eosGranule - preSkip) / OPUS_SAMPLE_RATE_HZ) * 1000);
  if (!positiveFinite(audioBytes) || !positiveFinite(durationMs)) return undefined;
  return { audioBytes, durationMs };
};

const trackDurationSeconds = async (
  track: Mediabunny.InputAudioTrack,
): Promise<number | undefined> => {
  let durationSec = await track.getDurationFromMetadata();
  if (!positiveFinite(durationSec)) {
    const computed = await track.computeDuration();
    durationSec = positiveFinite(computed) ? computed : null;
  }
  return positiveFinite(durationSec) ? durationSec : undefined;
};

const inspectLossyFastPath = async (
  path: string,
  track: Mediabunny.InputAudioTrack,
  codec: string,
): Promise<
  | {
      readonly durationMs: number;
      readonly bitrateKbps: number;
    }
  | undefined
> => {
  if (codec === "mp3") return await inspectMp3FastPath(path);
  if (codec === "aac") {
    const averageBitrate = await findMp4EsdsBitrate(path);
    if (averageBitrate === undefined) return undefined;
    const durationSec = await trackDurationSeconds(track);
    if (durationSec === undefined) return undefined;
    const durationMs = Math.round(durationSec * 1_000);
    const bitrateKbps = Math.round(averageBitrate / 1_000);
    if (!positiveFinite(durationMs) || !positiveFinite(bitrateKbps) || bitrateKbps > 2000) {
      return undefined;
    }
    return { durationMs, bitrateKbps };
  }
  if (codec === "opus") {
    const fast = await inspectOggOpusFastPath(path);
    if (fast === undefined) return undefined;
    const bitrateKbps = Math.round((fast.audioBytes * 8) / fast.durationMs);
    if (!positiveFinite(fast.durationMs) || !positiveFinite(bitrateKbps) || bitrateKbps > 2000) {
      return undefined;
    }
    return { durationMs: fast.durationMs, bitrateKbps };
  }
  return undefined;
};

const lossyFastPathEnabled = (): boolean => process.env.GRACE_AUDIO_QUALITY_LOSSY_FAST_PATH !== "0";

const inspectFlacFastPath = async (path: string) => {
  if (!path.toLowerCase().endsWith(".flac")) return undefined;
  const file = Bun.file(path);
  const sizeBytes = file.size;
  if (!positiveFinite(sizeBytes)) return undefined;
  const header = new Uint8Array(
    await file.slice(0, Math.min(FLAC_HEADER_SLICE_BYTES, sizeBytes)).arrayBuffer(),
  );
  const meta = parseFlacMetadata(header);
  if (meta === undefined) return undefined;
  const { sampleRateHz, bitDepth, channels, durationMs } = meta;
  if (
    !positiveFinite(sampleRateHz) ||
    !positiveFinite(bitDepth) ||
    !positiveFinite(channels) ||
    !positiveFinite(durationMs)
  )
    return undefined;
  const bitrateKbps = Math.round((sizeBytes * 8) / durationMs);
  if (!positiveFinite(bitrateKbps)) return undefined;
  const score = 1_000_000 + bitDepth * 10_000 + Math.round(sampleRateHz / 100);
  return {
    codec: "flac" as const,
    bitDepth,
    lossless: true,
    sampleRateHz,
    channels,
    durationMs,
    bitrateKbps,
    score,
  };
};

export const inspectAudio = async (path: string) => {
  const fastFlac = await inspectFlacFastPath(path);
  if (fastFlac !== undefined) return fastFlac;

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

    let durationMs: number;
    let bitrateKbps: number;
    if (lossless) {
      // Lossless scoring ignores bitrate, so metadata duration avoids a full packet scan.
      let durationSec = await track.getDurationFromMetadata();
      if (!positiveFinite(durationSec)) {
        const computed = await track.computeDuration();
        durationSec = positiveFinite(computed) ? computed : null;
      }
      if (positiveFinite(durationSec)) {
        durationMs = Math.round(durationSec * 1_000);
        const averageBitrate = await track.getAverageBitrate();
        if (positiveFinite(averageBitrate)) {
          bitrateKbps = Math.round(averageBitrate / 1_000);
        } else {
          const sizeBytes = Bun.file(path).size;
          bitrateKbps = positiveFinite(sizeBytes) ? Math.round((sizeBytes * 8) / durationMs) : 0;
        }
      } else {
        const stats = await track.computePacketStats();
        durationMs = Math.round((1_000 * stats.packetCount) / stats.averagePacketRate);
        bitrateKbps = Math.round(stats.averageBitrate / 1_000);
      }
    } else {
      // Prefer bounded header metadata for lossy codecs so inspection does not
      // scan every packet; fall back to an exact packet scan when headers are
      // missing, implausible, or truncated.
      const fast = lossyFastPathEnabled()
        ? await inspectLossyFastPath(path, track, encoding.codec)
        : undefined;
      if (fast !== undefined) {
        durationMs = fast.durationMs;
        bitrateKbps = fast.bitrateKbps;
      } else {
        // Count encoded audio packets only. Cover art, padding and container
        // metadata can otherwise make a low-bitrate file appear better.
        const stats = await track.computePacketStats();
        durationMs = Math.round((1_000 * stats.packetCount) / stats.averagePacketRate);
        bitrateKbps = Math.round(stats.averageBitrate / 1_000);
      }
    }

    if (![sampleRateHz, channels, durationMs, bitrateKbps].every(positiveFinite)) return null;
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
