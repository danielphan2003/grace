// @effect-diagnostics nodeBuiltinImport:off -- Atomic RFC 9639 FLAC METADATA_BLOCK_PICTURE embedder with no external binaries.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const MAX_COVER_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_FLAC_METADATA_BLOCK_BYTES = 0x00ff_ffff;
const COPY_CHUNK_BYTES = 256 * 1024;
const ALLOWED_COVER_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

export const isFlacMagicBytes = (bytes: Uint8Array, offset = 0): boolean =>
  bytes.byteLength >= offset + 4 &&
  bytes[offset] === 0x66 &&
  bytes[offset + 1] === 0x4c &&
  bytes[offset + 2] === 0x61 &&
  bytes[offset + 3] === 0x43;

export const isFlacMagicFile = async (filePath: string): Promise<boolean> => {
  let handle: NodeFSP.FileHandle | null = null;
  try {
    handle = await NodeFSP.open(filePath, "r");
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    return bytesRead >= 4 && isFlacMagicBytes(header);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
};

export interface FlacCoverImage {
  readonly mimeType: string;
  readonly data: Uint8Array;
}

export type FlacCoverEmbedStatus = "embedded" | "already_present" | "invalid";

export const normalizeCoverMime = (raw: string): string | null => {
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpg") return "image/jpeg";
  return ALLOWED_COVER_MIMES.has(base) ? base : null;
};

export const matchesImageMagic = (mimeType: string, data: Uint8Array): boolean => {
  if (data.byteLength < 12) return false;
  if (mimeType === "image/jpeg") {
    return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mimeType === "image/png") {
    return (
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    );
  }
  if (mimeType === "image/webp") {
    return (
      data[0] === 0x52 &&
      data[1] === 0x49 &&
      data[2] === 0x46 &&
      data[3] === 0x46 &&
      data[8] === 0x57 &&
      data[9] === 0x45 &&
      data[10] === 0x42 &&
      data[11] === 0x50
    );
  }
  return false;
};

const readUint16BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);

export const readUint24BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 16) | ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset + 2] ?? 0);

export const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)) >>>
  0;

const parseImageDimensions = (
  mimeType: string,
  data: Uint8Array,
): { readonly width: number; readonly height: number } => {
  if (mimeType === "image/png" && data.byteLength >= 24) {
    return {
      width: readUint32BE(data, 16),
      height: readUint32BE(data, 20),
    };
  }
  if (mimeType === "image/jpeg") {
    let pos = 2;
    while (pos + 4 <= data.byteLength) {
      if (data[pos] !== 0xff) break;
      while (pos < data.byteLength && data[pos] === 0xff) pos += 1;
      if (pos >= data.byteLength) break;
      const marker = data[pos] ?? 0;
      pos += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > data.byteLength) break;
      const segLen = readUint16BE(data, pos);
      if (segLen < 2 || pos + segLen > data.byteLength) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        return {
          height: readUint16BE(data, pos + 3),
          width: readUint16BE(data, pos + 5),
        };
      }
      pos += segLen;
    }
  }
  return { width: 0, height: 0 };
};

export const buildPictureMetadataBlock = (
  image: FlacCoverImage,
  isLast = true,
): Uint8Array | null => {
  const mimeType = normalizeCoverMime(image.mimeType);
  if (mimeType === null) return null;
  if (image.data.byteLength === 0 || image.data.byteLength > MAX_COVER_IMAGE_BYTES) return null;
  if (!matchesImageMagic(mimeType, image.data)) return null;

  const mimeBytes = Buffer.from(mimeType, "ascii");
  const { width, height } = parseImageDimensions(mimeType, image.data);
  const payloadLength = 4 + 4 + mimeBytes.byteLength + 4 + 16 + 4 + image.data.byteLength;
  if (payloadLength > MAX_FLAC_METADATA_BLOCK_BYTES) return null;

  const block = Buffer.allocUnsafe(4 + payloadLength);
  // Metadata block header: isLast flag (0x80) | blockType=6 (PICTURE)
  block[0] = (isLast ? 0x80 : 0x00) | 0x06;
  block[1] = (payloadLength >>> 16) & 0xff;
  block[2] = (payloadLength >>> 8) & 0xff;
  block[3] = payloadLength & 0xff;

  let pos = 4;
  block.writeUInt32BE(3, pos); // Picture type 3: Cover (front)
  pos += 4;
  block.writeUInt32BE(mimeBytes.byteLength, pos);
  pos += 4;
  mimeBytes.copy(block, pos);
  pos += mimeBytes.byteLength;
  block.writeUInt32BE(0, pos); // Description length = 0
  pos += 4;
  block.writeUInt32BE(width, pos);
  pos += 4;
  block.writeUInt32BE(height, pos);
  pos += 4;
  block.writeUInt32BE(0, pos); // Color depth (0 = unspecified)
  pos += 4;
  block.writeUInt32BE(0, pos); // Indexed colors (0 = non-indexed)
  pos += 4;
  block.writeUInt32BE(image.data.byteLength, pos);
  pos += 4;
  block.set(image.data, pos);
  return block;
};

interface FlacHeaderScan {
  readonly hasPicture: boolean;
  readonly lastBlockHeaderOffset: number;
  readonly audioFramesOffset: number;
}

const scanFlacHeaderBytes = (bytes: Uint8Array): FlacHeaderScan | null => {
  if (bytes.byteLength < 42 || !isFlacMagicBytes(bytes)) {
    return null;
  }

  let pos = 4;
  let sawStreamInfo = false;
  let hasPicture = false;
  while (pos + 4 <= bytes.byteLength) {
    const headerOffset = pos;
    const header = bytes[pos] ?? 0;
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    if (blockType === 127) return null;
    const length = readUint24BE(bytes, pos + 1);
    pos += 4 + length;
    if (pos > bytes.byteLength) return null;
    if (headerOffset === 4) {
      if (blockType !== 0 || length < 34) return null;
      sawStreamInfo = true;
    }
    if (blockType === 6) hasPicture = true;
    if (isLast) {
      if (!sawStreamInfo) return null;
      return {
        hasPicture,
        lastBlockHeaderOffset: headerOffset,
        audioFramesOffset: pos,
      };
    }
  }
  return null;
};

export const readExact = async (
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

export const writeAtomicFile = async (
  filePath: string,
  tempPrefix: string,
  tempExtension: string,
  write: (dst: NodeFSP.FileHandle) => Promise<void>,
): Promise<void> => {
  const temporary = NodePath.join(
    NodePath.dirname(filePath),
    `.${tempPrefix}-${NodeCrypto.randomUUID()}${tempExtension}`,
  );
  let renamed = false;
  try {
    const dst = await NodeFSP.open(temporary, "wx", 0o644);
    try {
      await write(dst);
      await dst.sync();
    } finally {
      await dst.close();
    }
    await NodeFSP.chmod(temporary, 0o644).catch(() => {});
    await NodeFSP.rename(temporary, filePath);
    renamed = true;
  } finally {
    if (!renamed) await NodeFSP.rm(temporary, { force: true }).catch(() => {});
  }
};

export const writeAtomicReplacement = (options: {
  readonly filePath: string;
  readonly source: NodeFSP.FileHandle;
  readonly sourceSize: number;
  readonly copyFromOffset: number;
  readonly tempPrefix: string;
  readonly tempExtension: string;
  readonly writePrefix: (dst: NodeFSP.FileHandle) => Promise<void>;
}): Promise<void> =>
  writeAtomicFile(options.filePath, options.tempPrefix, options.tempExtension, async (dst) => {
    await options.writePrefix(dst);
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let offset = options.copyFromOffset;
    while (offset < options.sourceSize) {
      const toRead = Math.min(COPY_CHUNK_BYTES, options.sourceSize - offset);
      const { bytesRead } = await options.source.read(chunk, 0, toRead, offset);
      if (bytesRead <= 0) break;
      await dst.writeFile(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
  });

const scanFlacHeaderFile = async (
  handle: NodeFSP.FileHandle,
  fileSize: number,
): Promise<FlacHeaderScan | null> => {
  if (fileSize < 42) return null;
  const magic = Buffer.allocUnsafe(4);
  if (!(await readExact(handle, magic, 0))) return null;
  if (!isFlacMagicBytes(magic)) return null;

  const blockHdr = Buffer.allocUnsafe(4);
  let pos = 4;
  let sawStreamInfo = false;
  let hasPicture = false;
  while (pos + 4 <= fileSize) {
    const headerOffset = pos;
    if (!(await readExact(handle, blockHdr, pos))) return null;
    const header = blockHdr[0] ?? 0;
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    if (blockType === 127) return null;
    const length = readUint24BE(blockHdr, 1);
    pos += 4 + length;
    if (pos > fileSize) return null;
    if (headerOffset === 4) {
      if (blockType !== 0 || length < 34) return null;
      sawStreamInfo = true;
    }
    if (blockType === 6) hasPicture = true;
    if (isLast) {
      if (!sawStreamInfo) return null;
      return {
        hasPicture,
        lastBlockHeaderOffset: headerOffset,
        audioFramesOffset: pos,
      };
    }
  }
  return null;
};

export const embedFlacCoverBytes = (
  flacBytes: Uint8Array,
  image: FlacCoverImage,
): { readonly status: FlacCoverEmbedStatus; readonly bytes?: Uint8Array } => {
  const scan = scanFlacHeaderBytes(flacBytes);
  if (scan === null) return { status: "invalid" };
  if (scan.hasPicture) return { status: "already_present", bytes: flacBytes };

  const pictureBlock = buildPictureMetadataBlock(image);
  if (pictureBlock === null) return { status: "invalid" };

  const out = new Uint8Array(flacBytes.byteLength + pictureBlock.byteLength);
  out.set(flacBytes.subarray(0, scan.audioFramesOffset), 0);
  out[scan.lastBlockHeaderOffset] = (out[scan.lastBlockHeaderOffset] ?? 0) & 0x7f;
  out.set(pictureBlock, scan.audioFramesOffset);
  out.set(
    flacBytes.subarray(scan.audioFramesOffset),
    scan.audioFramesOffset + pictureBlock.byteLength,
  );
  return { status: "embedded", bytes: out };
};

export const embedFlacCoverInFile = async (
  filePath: string,
  image: FlacCoverImage,
): Promise<FlacCoverEmbedStatus> => {
  const pictureBlock = buildPictureMetadataBlock(image);
  if (pictureBlock === null) return "invalid";

  const src = await NodeFSP.open(filePath, "r");
  try {
    const stat = await src.stat();
    if (!stat.isFile()) return "invalid";
    const scan = await scanFlacHeaderFile(src, stat.size);
    if (scan === null) return "invalid";
    if (scan.hasPicture) return "already_present";

    const headerRegion = Buffer.allocUnsafe(scan.audioFramesOffset);
    if (!(await readExact(src, headerRegion, 0))) return "invalid";
    headerRegion[scan.lastBlockHeaderOffset] =
      (headerRegion[scan.lastBlockHeaderOffset] ?? 0) & 0x7f;

    await writeAtomicReplacement({
      filePath,
      source: src,
      sourceSize: stat.size,
      copyFromOffset: scan.audioFramesOffset,
      tempPrefix: "cover",
      tempExtension: ".flac",
      writePrefix: async (dst) => {
        await dst.writeFile(headerRegion);
        await dst.writeFile(pictureBlock);
      },
    });
    return "embedded";
  } finally {
    await src.close().catch(() => {});
  }
};
