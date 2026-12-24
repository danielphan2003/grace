// @effect-diagnostics nodeBuiltinImport:off -- Pure TypeScript atomic FLAC (Vorbis Comment + PICTURE) and MP3 (ID3v2.4 + APIC) retagger with zero external binaries.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  buildPictureMetadataBlock,
  type FlacCoverImage,
  matchesImageMagic,
  MAX_COVER_IMAGE_BYTES,
  normalizeCoverMime,
} from "./FlacCoverEmbed.ts";

export interface TrackTagPatch {
  readonly title?: string | undefined;
  readonly artist?: string | undefined;
  readonly album?: string | undefined;
  readonly albumArtist?: string | undefined;
  readonly year?: number | undefined;
  readonly trackNumber?: number | undefined;
  readonly discNumber?: number | undefined;
  readonly clearCompilation?: boolean | undefined;
  readonly cover?: FlacCoverImage | undefined;
}

export type RetagStatus = "retagged" | "unsupported_format" | "invalid";

export interface RetagResult {
  readonly status: RetagStatus;
  readonly format: string;
}

const MAX_FLAC_METADATA_BLOCK_BYTES = 0x00ff_ffff;
const COPY_CHUNK_BYTES = 256 * 1024;

const readUint24BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 16) | ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset + 2] ?? 0);

const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)) >>>
  0;

const readUint32LE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16) |
    ((bytes[offset + 3] ?? 0) << 24)) >>>
  0;

const readSyncsafeUint32 = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) & 0x7f) << 21) |
  (((bytes[offset + 1] ?? 0) & 0x7f) << 14) |
  (((bytes[offset + 2] ?? 0) & 0x7f) << 7) |
  ((bytes[offset + 3] ?? 0) & 0x7f);

const writeSyncsafeUint32 = (target: Buffer, value: number, offset: number): void => {
  target[offset] = (value >>> 21) & 0x7f;
  target[offset + 1] = (value >>> 14) & 0x7f;
  target[offset + 2] = (value >>> 7) & 0x7f;
  target[offset + 3] = value & 0x7f;
};

const readExact = async (
  handle: NodeFSP.FileHandle,
  buffer: Buffer,
  fileOffset: number,
): Promise<boolean> => {
  let filled = 0;
  while (filled < buffer.byteLength) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      buffer.byteLength - filled,
      fileOffset + filled,
    );
    if (bytesRead <= 0) return false;
    filled += bytesRead;
  }
  return true;
};

interface VorbisCommentEntry {
  readonly key: string;
  readonly raw: string;
}

const parseRawVorbisCommentBlock = (
  payload: Uint8Array,
): { readonly vendor: string; readonly entries: Array<VorbisCommentEntry> } => {
  if (payload.byteLength < 8) return { vendor: "Grace", entries: [] };
  const vendorLen = readUint32LE(payload, 0);
  let pos = 4;
  if (pos + vendorLen + 4 > payload.byteLength) return { vendor: "Grace", entries: [] };
  const vendor = Buffer.from(payload.subarray(pos, pos + vendorLen)).toString("utf8") || "Grace";
  pos += vendorLen;
  const count = readUint32LE(payload, pos);
  pos += 4;
  const entries: Array<VorbisCommentEntry> = [];
  for (let i = 0; i < count && pos + 4 <= payload.byteLength; i += 1) {
    const len = readUint32LE(payload, pos);
    pos += 4;
    if (pos + len > payload.byteLength) break;
    const raw = Buffer.from(payload.subarray(pos, pos + len)).toString("utf8");
    pos += len;
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    entries.push({ key: raw.slice(0, eq).toUpperCase(), raw });
  }
  return { vendor, entries };
};

const buildVorbisCommentPayload = (
  vendor: string,
  entries: ReadonlyArray<string>,
): Uint8Array | null => {
  const vendorBuf = Buffer.from(vendor || "Grace", "utf8");
  const encodedEntries = entries.map((entry) => Buffer.from(entry, "utf8"));
  let total = 4 + vendorBuf.byteLength + 4;
  for (const buf of encodedEntries) {
    total += 4 + buf.byteLength;
  }
  if (total > MAX_FLAC_METADATA_BLOCK_BYTES) return null;

  const out = Buffer.allocUnsafe(total);
  let pos = 0;
  out.writeUInt32LE(vendorBuf.byteLength, pos);
  pos += 4;
  vendorBuf.copy(out, pos);
  pos += vendorBuf.byteLength;
  out.writeUInt32LE(encodedEntries.length, pos);
  pos += 4;
  for (const buf of encodedEntries) {
    out.writeUInt32LE(buf.byteLength, pos);
    pos += 4;
    buf.copy(out, pos);
    pos += buf.byteLength;
  }
  return out;
};

const applyPatchToVorbisComments = (
  existingPayload: Uint8Array | undefined,
  patch: TrackTagPatch,
): Uint8Array | null => {
  const parsed =
    existingPayload !== undefined
      ? parseRawVorbisCommentBlock(existingPayload)
      : { vendor: "Grace", entries: [] };

  const dropKeys = new Set<string>();
  const additions: Array<string> = [];

  if (patch.title !== undefined && patch.title.trim().length > 0) {
    dropKeys.add("TITLE");
    additions.push(`TITLE=${patch.title.trim()}`);
  }
  if (patch.artist !== undefined && patch.artist.trim().length > 0) {
    dropKeys.add("ARTIST");
    dropKeys.add("ARTISTS");
    additions.push(`ARTIST=${patch.artist.trim()}`);
  }
  if (patch.album !== undefined && patch.album.trim().length > 0) {
    dropKeys.add("ALBUM");
    additions.push(`ALBUM=${patch.album.trim()}`);
  }
  if (patch.albumArtist !== undefined && patch.albumArtist.trim().length > 0) {
    dropKeys.add("ALBUMARTIST");
    dropKeys.add("ALBUM_ARTIST");
    dropKeys.add("ALBUM ARTIST");
    additions.push(`ALBUMARTIST=${patch.albumArtist.trim()}`);
  }
  if (
    patch.year !== undefined &&
    Number.isInteger(patch.year) &&
    patch.year >= 1900 &&
    patch.year <= 2100
  ) {
    dropKeys.add("DATE");
    dropKeys.add("YEAR");
    additions.push(`DATE=${patch.year}`);
  }
  if (
    patch.trackNumber !== undefined &&
    Number.isInteger(patch.trackNumber) &&
    patch.trackNumber > 0
  ) {
    dropKeys.add("TRACKNUMBER");
    additions.push(`TRACKNUMBER=${patch.trackNumber}`);
  }
  if (
    patch.discNumber !== undefined &&
    Number.isInteger(patch.discNumber) &&
    patch.discNumber > 0
  ) {
    dropKeys.add("DISCNUMBER");
    additions.push(`DISCNUMBER=${patch.discNumber}`);
  }
  if (patch.clearCompilation) {
    dropKeys.add("COMPILATION");
    dropKeys.add("ITUNESCOMPILATION");
    dropKeys.add("TCMP");
  }

  const kept = parsed.entries.filter((entry) => !dropKeys.has(entry.key)).map((entry) => entry.raw);
  return buildVorbisCommentPayload(parsed.vendor, [...kept, ...additions]);
};

interface FlacMetadataBlock {
  readonly blockType: number;
  readonly payload: Uint8Array;
}

const assembleFlacHeader = (blocks: ReadonlyArray<FlacMetadataBlock>): Uint8Array => {
  let total = 4;
  for (const block of blocks) {
    total += 4 + block.payload.byteLength;
  }
  const out = Buffer.allocUnsafe(total);
  out[0] = 0x66; // f
  out[1] = 0x4c; // L
  out[2] = 0x61; // a
  out[3] = 0x43; // C
  let pos = 4;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const isLast = i === blocks.length - 1;
    const len = block.payload.byteLength;
    out[pos] = (isLast ? 0x80 : 0x00) | (block.blockType & 0x7f);
    out[pos + 1] = (len >>> 16) & 0xff;
    out[pos + 2] = (len >>> 8) & 0xff;
    out[pos + 3] = len & 0xff;
    out.set(block.payload, pos + 4);
    pos += 4 + len;
  }
  return out;
};

const buildRewrittenFlacHeader = (
  sourceBlocks: ReadonlyArray<FlacMetadataBlock>,
  patch: TrackTagPatch,
): Uint8Array | null => {
  let pictureBlockPayload: Uint8Array | undefined;
  if (patch.cover !== undefined) {
    const built = buildPictureMetadataBlock(patch.cover, false);
    if (built === null) return null;
    pictureBlockPayload = built.subarray(4);
  }

  let existingVorbis: Uint8Array | undefined;
  const outputBlocks: Array<FlacMetadataBlock> = [];
  for (const block of sourceBlocks) {
    if (block.blockType === 4) {
      if (existingVorbis === undefined) existingVorbis = block.payload;
      continue;
    }
    if (block.blockType === 6 && pictureBlockPayload !== undefined) {
      // Replace existing embedded artwork with the new official cover.
      continue;
    }
    if (block.blockType === 1) {
      // Drop stale padding blocks.
      continue;
    }
    outputBlocks.push(block);
  }

  const vorbisPayload = applyPatchToVorbisComments(existingVorbis, patch);
  if (vorbisPayload === null) return null;
  outputBlocks.push({ blockType: 4, payload: vorbisPayload });

  if (pictureBlockPayload !== undefined) {
    outputBlocks.push({ blockType: 6, payload: pictureBlockPayload });
  }

  return assembleFlacHeader(outputBlocks);
};

export const retagFlacBytes = (
  flacBytes: Uint8Array,
  patch: TrackTagPatch,
): { readonly status: "retagged" | "invalid"; readonly bytes?: Uint8Array } => {
  if (
    flacBytes.byteLength < 42 ||
    flacBytes[0] !== 0x66 ||
    flacBytes[1] !== 0x4c ||
    flacBytes[2] !== 0x61 ||
    flacBytes[3] !== 0x43
  ) {
    return { status: "invalid" };
  }

  const blocks: Array<FlacMetadataBlock> = [];
  let pos = 4;
  let sawStreamInfo = false;
  let audioFramesOffset = -1;

  while (pos + 4 <= flacBytes.byteLength) {
    const headerOffset = pos;
    const header = flacBytes[pos] ?? 0;
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    if (blockType === 127) return { status: "invalid" };
    const length = readUint24BE(flacBytes, pos + 1);
    pos += 4;
    if (pos + length > flacBytes.byteLength) return { status: "invalid" };
    if (headerOffset === 4) {
      if (blockType !== 0 || length < 34) return { status: "invalid" };
      sawStreamInfo = true;
    }
    blocks.push({ blockType, payload: flacBytes.subarray(pos, pos + length) });
    pos += length;
    if (isLast) {
      audioFramesOffset = pos;
      break;
    }
  }

  if (!sawStreamInfo || audioFramesOffset < 0) return { status: "invalid" };

  const newHeader = buildRewrittenFlacHeader(blocks, patch);
  if (newHeader === null) return { status: "invalid" };

  const audioFrames = flacBytes.subarray(audioFramesOffset);
  const out = new Uint8Array(newHeader.byteLength + audioFrames.byteLength);
  out.set(newHeader, 0);
  out.set(audioFrames, newHeader.byteLength);
  return { status: "retagged", bytes: out };
};

export const retagFlacFile = async (
  filePath: string,
  patch: TrackTagPatch,
): Promise<"retagged" | "invalid"> => {
  const src = await NodeFSP.open(filePath, "r");
  let temporary: string | null = null;
  try {
    const stat = await src.stat();
    if (!stat.isFile() || stat.size < 42) return "invalid";
    const magic = Buffer.allocUnsafe(4);
    if (!(await readExact(src, magic, 0))) return "invalid";
    if (magic[0] !== 0x66 || magic[1] !== 0x4c || magic[2] !== 0x61 || magic[3] !== 0x43) {
      return "invalid";
    }

    const blocks: Array<FlacMetadataBlock> = [];
    const blockHdr = Buffer.allocUnsafe(4);
    let pos = 4;
    let sawStreamInfo = false;
    let audioFramesOffset = -1;

    while (pos + 4 <= stat.size) {
      const headerOffset = pos;
      if (!(await readExact(src, blockHdr, pos))) return "invalid";
      const header = blockHdr[0] ?? 0;
      const isLast = (header & 0x80) !== 0;
      const blockType = header & 0x7f;
      if (blockType === 127) return "invalid";
      const length = readUint24BE(blockHdr, 1);
      pos += 4;
      if (pos + length > stat.size) return "invalid";
      if (headerOffset === 4) {
        if (blockType !== 0 || length < 34) return "invalid";
        sawStreamInfo = true;
      }
      // Skip reading padding or old pictures if replacing them.
      if (blockType === 1 || (blockType === 6 && patch.cover !== undefined)) {
        pos += length;
      } else {
        const payload = Buffer.allocUnsafe(length);
        if (length > 0 && !(await readExact(src, payload, pos))) return "invalid";
        blocks.push({ blockType, payload });
        pos += length;
      }
      if (isLast) {
        audioFramesOffset = pos;
        break;
      }
    }

    if (!sawStreamInfo || audioFramesOffset < 0) return "invalid";

    const newHeader = buildRewrittenFlacHeader(blocks, patch);
    if (newHeader === null) return "invalid";

    const dir = NodePath.dirname(filePath);
    temporary = NodePath.join(dir, `.retag-${NodeCrypto.randomUUID()}.flac`);
    const dst = await NodeFSP.open(temporary, "wx", 0o644);
    try {
      await dst.writeFile(newHeader);
      const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      let offset = audioFramesOffset;
      while (offset < stat.size) {
        const toRead = Math.min(COPY_CHUNK_BYTES, stat.size - offset);
        const { bytesRead } = await src.read(chunk, 0, toRead, offset);
        if (bytesRead <= 0) break;
        await dst.writeFile(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead));
        offset += bytesRead;
      }
      await dst.sync();
    } finally {
      await dst.close();
    }

    await NodeFSP.chmod(temporary, 0o644).catch(() => {});
    await NodeFSP.rename(temporary, filePath);
    temporary = null;
    return "retagged";
  } finally {
    await src.close().catch(() => {});
    if (temporary !== null) {
      await NodeFSP.rm(temporary, { force: true }).catch(() => {});
    }
  }
};

interface Id3Frame {
  readonly id: string;
  readonly flags: number;
  readonly body: Uint8Array;
}

const isValidId3FrameId = (id: string): boolean => /^[A-Z0-9]{4}$/u.test(id);

const parseId3v2Frames = (tagBody: Uint8Array, majorVersion: number): Array<Id3Frame> => {
  const frames: Array<Id3Frame> = [];
  if (majorVersion !== 3 && majorVersion !== 4) return frames;
  let pos = 0;
  while (pos + 10 <= tagBody.byteLength) {
    if (tagBody[pos] === 0) break; // Padding reached.
    const id = Buffer.from(tagBody.subarray(pos, pos + 4)).toString("ascii");
    if (!isValidId3FrameId(id)) break;
    const size =
      majorVersion === 4 ? readSyncsafeUint32(tagBody, pos + 4) : readUint32BE(tagBody, pos + 4);
    pos += 10;
    if (size === 0 || pos + size > tagBody.byteLength) break;
    // Skip frame-level unsynchronisation/data-length indicator conversion complexity by keeping plain frames.
    const body = tagBody.subarray(pos, pos + size);
    pos += size;
    frames.push({ id, flags: 0, body });
  }
  return frames;
};

const encodeId3v24TextFrame = (id: string, text: string): Id3Frame => {
  const textBytes = Buffer.from(text, "utf8");
  const body = Buffer.allocUnsafe(1 + textBytes.byteLength);
  body[0] = 0x03; // UTF-8
  textBytes.copy(body, 1);
  return { id, flags: 0, body };
};

const encodeId3v24ApicFrame = (image: FlacCoverImage): Id3Frame | null => {
  const mimeType = normalizeCoverMime(image.mimeType);
  if (mimeType === null) return null;
  if (image.data.byteLength === 0 || image.data.byteLength > MAX_COVER_IMAGE_BYTES) return null;
  if (!matchesImageMagic(mimeType, image.data)) return null;

  const mimeBytes = Buffer.from(mimeType, "ascii");
  // encoding(1) + mime + 0x00 + pictureType(3=cover front) + desc(empty) + 0x00 + imageData
  const body = Buffer.allocUnsafe(1 + mimeBytes.byteLength + 1 + 1 + 1 + image.data.byteLength);
  let pos = 0;
  body[pos++] = 0x03; // UTF-8
  mimeBytes.copy(body, pos);
  pos += mimeBytes.byteLength;
  body[pos++] = 0x00;
  body[pos++] = 0x03; // Front cover
  body[pos++] = 0x00; // Empty description NUL
  body.set(image.data, pos);
  return { id: "APIC", flags: 0, body };
};

const serializeId3v24Tag = (frames: ReadonlyArray<Id3Frame>): Buffer => {
  let bodySize = 0;
  for (const frame of frames) {
    bodySize += 10 + frame.body.byteLength;
  }
  const out = Buffer.allocUnsafe(10 + bodySize);
  out.write("ID3", 0, 3, "ascii");
  out[3] = 0x04;
  out[4] = 0x00;
  out[5] = 0x00;
  writeSyncsafeUint32(out, bodySize, 6);

  let pos = 10;
  for (const frame of frames) {
    out.write(frame.id, pos, 4, "ascii");
    writeSyncsafeUint32(out, frame.body.byteLength, pos + 4);
    out[pos + 8] = (frame.flags >>> 8) & 0xff;
    out[pos + 9] = frame.flags & 0xff;
    out.set(frame.body, pos + 10);
    pos += 10 + frame.body.byteLength;
  }
  return out;
};

const buildUpdatedId3v24Tag = (
  existingFrames: ReadonlyArray<Id3Frame>,
  patch: TrackTagPatch,
): Buffer | null => {
  const dropIds = new Set<string>();
  const added: Array<Id3Frame> = [];

  if (patch.title !== undefined && patch.title.trim().length > 0) {
    dropIds.add("TIT2");
    added.push(encodeId3v24TextFrame("TIT2", patch.title.trim()));
  }
  if (patch.artist !== undefined && patch.artist.trim().length > 0) {
    dropIds.add("TPE1");
    added.push(encodeId3v24TextFrame("TPE1", patch.artist.trim()));
  }
  if (patch.album !== undefined && patch.album.trim().length > 0) {
    dropIds.add("TALB");
    added.push(encodeId3v24TextFrame("TALB", patch.album.trim()));
  }
  if (patch.albumArtist !== undefined && patch.albumArtist.trim().length > 0) {
    dropIds.add("TPE2");
    added.push(encodeId3v24TextFrame("TPE2", patch.albumArtist.trim()));
  }
  if (
    patch.year !== undefined &&
    Number.isInteger(patch.year) &&
    patch.year >= 1900 &&
    patch.year <= 2100
  ) {
    dropIds.add("TDRC");
    dropIds.add("TYER");
    dropIds.add("TDAT");
    added.push(encodeId3v24TextFrame("TDRC", String(patch.year)));
  }
  if (
    patch.trackNumber !== undefined &&
    Number.isInteger(patch.trackNumber) &&
    patch.trackNumber > 0
  ) {
    dropIds.add("TRCK");
    added.push(encodeId3v24TextFrame("TRCK", String(patch.trackNumber)));
  }
  if (
    patch.discNumber !== undefined &&
    Number.isInteger(patch.discNumber) &&
    patch.discNumber > 0
  ) {
    dropIds.add("TPOS");
    added.push(encodeId3v24TextFrame("TPOS", String(patch.discNumber)));
  }
  if (patch.clearCompilation) {
    dropIds.add("TCMP");
  }
  if (patch.cover !== undefined) {
    const apic = encodeId3v24ApicFrame(patch.cover);
    if (apic === null) return null;
    dropIds.add("APIC");
    added.push(apic);
  }

  const COMPILATION_TXXX_DESCRIPTIONS = new Set(["COMPILATION", "TCMP", "ITUNESCOMPILATION"]);

  const readId3TxxxDescription = (payload: Uint8Array): string | null => {
    if (payload.byteLength < 2) return null;
    const encoding = payload[0];
    if (encoding === 0 || encoding === 3) {
      const end = payload.indexOf(0, 1);
      const slice = payload.subarray(1, end === -1 ? payload.byteLength : end);
      return Buffer.from(slice).toString(encoding === 3 ? "utf8" : "latin1");
    }
    if (encoding === 1 || encoding === 2) {
      let end = payload.byteLength;
      for (let i = 1; i + 1 < payload.byteLength; i += 2) {
        if (payload[i] === 0 && payload[i + 1] === 0) {
          end = i;
          break;
        }
      }
      let slice = payload.subarray(1, end);
      let littleEndian = false;
      if (encoding === 1 && slice.byteLength >= 2) {
        if (slice[0] === 0xff && slice[1] === 0xfe) {
          littleEndian = true;
          slice = slice.subarray(2);
        } else if (slice[0] === 0xfe && slice[1] === 0xff) {
          littleEndian = false;
          slice = slice.subarray(2);
        }
      }
      if (littleEndian) {
        return Buffer.from(slice).toString("utf16le");
      }
      const swapped = Buffer.allocUnsafe(slice.byteLength - (slice.byteLength % 2));
      for (let i = 0; i + 1 < slice.byteLength; i += 2) {
        swapped[i] = slice[i + 1]!;
        swapped[i + 1] = slice[i]!;
      }
      return swapped.toString("utf16le");
    }
    return null;
  };

  const kept = existingFrames.filter((frame) => {
    if (dropIds.has(frame.id)) return false;
    if (patch.clearCompilation && frame.id === "TXXX") {
      const desc = readId3TxxxDescription(frame.body)?.trim().toUpperCase();
      if (desc !== undefined && COMPILATION_TXXX_DESCRIPTIONS.has(desc)) {
        return false;
      }
    }
    return true;
  });
  return serializeId3v24Tag([...kept, ...added]);
};

const isLikelyMp3Audio = (bytes: Uint8Array, offset: number): boolean => {
  if (offset + 2 > bytes.byteLength) return false;
  return bytes[offset] === 0xff && ((bytes[offset + 1] ?? 0) & 0xe0) === 0xe0;
};

export const retagMp3Bytes = (
  mp3Bytes: Uint8Array,
  patch: TrackTagPatch,
): { readonly status: "retagged" | "invalid"; readonly bytes?: Uint8Array } => {
  if (mp3Bytes.byteLength < 4) return { status: "invalid" };
  let audioOffset = 0;
  let existingFrames: Array<Id3Frame> = [];

  if (mp3Bytes[0] === 0x49 && mp3Bytes[1] === 0x44 && mp3Bytes[2] === 0x33) {
    if (mp3Bytes.byteLength < 10) return { status: "invalid" };
    const major = mp3Bytes[3] ?? 0;
    const flags = mp3Bytes[5] ?? 0;
    const tagSize = readSyncsafeUint32(mp3Bytes, 6);
    const hasFooter = (flags & 0x10) !== 0;
    const hasExtended = (flags & 0x40) !== 0;
    const unsync = (flags & 0x80) !== 0;
    audioOffset = 10 + tagSize + (hasFooter ? 10 : 0);
    if (audioOffset > mp3Bytes.byteLength) return { status: "invalid" };
    if (!unsync && !hasExtended && (major === 3 || major === 4)) {
      existingFrames = parseId3v2Frames(mp3Bytes.subarray(10, 10 + tagSize), major);
    }
  } else if (!isLikelyMp3Audio(mp3Bytes, 0)) {
    return { status: "invalid" };
  }

  const tagBuf = buildUpdatedId3v24Tag(existingFrames, patch);
  if (tagBuf === null) return { status: "invalid" };

  const audioFrames = mp3Bytes.subarray(audioOffset);
  const out = new Uint8Array(tagBuf.byteLength + audioFrames.byteLength);
  out.set(tagBuf, 0);
  out.set(audioFrames, tagBuf.byteLength);
  return { status: "retagged", bytes: out };
};

const retagMp3File = async (
  filePath: string,
  patch: TrackTagPatch,
): Promise<"retagged" | "invalid"> => {
  const src = await NodeFSP.open(filePath, "r");
  let temporary: string | null = null;
  try {
    const stat = await src.stat();
    if (!stat.isFile() || stat.size < 4) return "invalid";

    const header = Buffer.allocUnsafe(Math.min(10, stat.size));
    if (!(await readExact(src, header, 0))) return "invalid";

    let audioOffset = 0;
    let existingFrames: Array<Id3Frame> = [];

    if (header.byteLength >= 10 && header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) {
      const major = header[3] ?? 0;
      const flags = header[5] ?? 0;
      const tagSize = readSyncsafeUint32(header, 6);
      const hasFooter = (flags & 0x10) !== 0;
      const hasExtended = (flags & 0x40) !== 0;
      const unsync = (flags & 0x80) !== 0;
      audioOffset = 10 + tagSize + (hasFooter ? 10 : 0);
      if (audioOffset > stat.size) return "invalid";
      if (!unsync && !hasExtended && (major === 3 || major === 4) && tagSize <= 32 * 1024 * 1024) {
        const tagBody = Buffer.allocUnsafe(tagSize);
        if (tagSize > 0 && (await readExact(src, tagBody, 10))) {
          existingFrames = parseId3v2Frames(tagBody, major);
        }
      }
    } else if (!isLikelyMp3Audio(header, 0)) {
      return "invalid";
    }

    const tagBuf = buildUpdatedId3v24Tag(existingFrames, patch);
    if (tagBuf === null) return "invalid";

    const dir = NodePath.dirname(filePath);
    temporary = NodePath.join(dir, `.retag-${NodeCrypto.randomUUID()}.mp3`);
    const dst = await NodeFSP.open(temporary, "wx", 0o644);
    try {
      await dst.writeFile(tagBuf);
      const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      let offset = audioOffset;
      while (offset < stat.size) {
        const toRead = Math.min(COPY_CHUNK_BYTES, stat.size - offset);
        const { bytesRead } = await src.read(chunk, 0, toRead, offset);
        if (bytesRead <= 0) break;
        await dst.writeFile(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead));
        offset += bytesRead;
      }
      await dst.sync();
    } finally {
      await dst.close();
    }

    await NodeFSP.chmod(temporary, 0o644).catch(() => {});
    await NodeFSP.rename(temporary, filePath);
    temporary = null;
    return "retagged";
  } finally {
    await src.close().catch(() => {});
    if (temporary !== null) {
      await NodeFSP.rm(temporary, { force: true }).catch(() => {});
    }
  }
};

const sniffAudioContainer = async (filePath: string): Promise<"flac" | "mp3" | null> => {
  let handle: NodeFSP.FileHandle | null = null;
  try {
    handle = await NodeFSP.open(filePath, "r");
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    if (
      bytesRead >= 4 &&
      header[0] === 0x66 &&
      header[1] === 0x4c &&
      header[2] === 0x61 &&
      header[3] === 0x43
    ) {
      return "flac";
    }
    if (bytesRead >= 3 && header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) {
      return "mp3";
    }
    if (bytesRead >= 2 && header[0] === 0xff && ((header[1] ?? 0) & 0xe0) === 0xe0) {
      return "mp3";
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
};

export const retagAudioFile = async (
  filePath: string,
  patch: TrackTagPatch,
): Promise<RetagResult> => {
  const sniffed = await sniffAudioContainer(filePath);
  if (sniffed === "flac") {
    return { status: await retagFlacFile(filePath, patch), format: "flac" };
  }
  if (sniffed === "mp3") {
    return { status: await retagMp3File(filePath, patch), format: "mp3" };
  }
  const ext = NodePath.extname(filePath).toLowerCase();
  const format = ext.startsWith(".") ? ext.slice(1) : ext;
  if (ext === ".flac") {
    return { status: await retagFlacFile(filePath, patch), format: "flac" };
  }
  if (ext === ".mp3") {
    return { status: await retagMp3File(filePath, patch), format: "mp3" };
  }
  return { status: "unsupported_format", format: format || "unknown" };
};
