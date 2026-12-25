// @effect-diagnostics globalDate:off -- browser Takeout bundle export timestamp.
import {
  isYoutubeMusicTakeoutCsvPath,
  isYoutubeMusicTakeoutWatchHistoryPath,
  parseYoutubeWatchHistoryJson,
  type YoutubeMusicExport,
  type YoutubeMusicPlayEvent,
  type YoutubeMusicTakeoutBundle,
  type YoutubeMusicTakeoutFile,
} from "@grace/contracts";

interface ZipCentralEntry {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

const SHAZAM_EXPORT_LIMIT_BYTES = 5 * 1024 * 1024;
const TAKEOUT_ENTRY_LIMIT_BYTES = 200 * 1024 * 1024;
const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_ENTRY_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;

function readUint64AsNumber(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  return high * 0x1_0000_0000 + low;
}

async function readZipEntries(blob: Blob): Promise<Array<ZipCentralEntry>> {
  const tailSize = Math.min(blob.size, 65_557);
  if (tailSize < 22) {
    throw new Error("File is too small to be a valid ZIP archive.");
  }
  const tailStart = blob.size - tailSize;
  const tailBuf = await blob.slice(tailStart, blob.size).arrayBuffer();
  const tailView = new DataView(tailBuf);

  let eocdPos = -1;
  for (let i = tailBuf.byteLength - 22; i >= 0; i -= 1) {
    if (tailView.getUint32(i, true) === EOCD_SIG) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error("Could not find ZIP directory header. Choose a valid .zip file.");
  }

  let entryCount = tailView.getUint16(eocdPos + 10, true);
  let cdSize = tailView.getUint32(eocdPos + 12, true);
  let cdOffset = tailView.getUint32(eocdPos + 16, true);

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locatorPos = eocdPos - 20;
    if (locatorPos >= 0 && tailView.getUint32(locatorPos, true) === ZIP64_LOCATOR_SIG) {
      const zip64Offset = readUint64AsNumber(tailView, locatorPos + 8);
      const z64Buf = await blob.slice(zip64Offset, zip64Offset + 56).arrayBuffer();
      const z64View = new DataView(z64Buf);
      if (z64View.byteLength >= 56 && z64View.getUint32(0, true) === ZIP64_EOCD_SIG) {
        entryCount = readUint64AsNumber(z64View, 32);
        cdSize = readUint64AsNumber(z64View, 40);
        cdOffset = readUint64AsNumber(z64View, 48);
      }
    }
  }

  const cdBuf = await blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdView = new DataView(cdBuf);
  const cdBytes = new Uint8Array(cdBuf);
  const decoder = new TextDecoder("utf-8");
  const entries: Array<ZipCentralEntry> = [];

  let offset = 0;
  for (let i = 0; i < entryCount && offset + 46 <= cdBuf.byteLength; i += 1) {
    if (cdView.getUint32(offset, true) !== CD_ENTRY_SIG) {
      throw new Error("Corrupted ZIP central directory.");
    }
    const method = cdView.getUint16(offset + 10, true);
    let compressedSize = cdView.getUint32(offset + 20, true);
    let uncompressedSize = cdView.getUint32(offset + 24, true);
    const nameLen = cdView.getUint16(offset + 28, true);
    const extraLen = cdView.getUint16(offset + 30, true);
    const commentLen = cdView.getUint16(offset + 32, true);
    let localHeaderOffset = cdView.getUint32(offset + 42, true);

    const name = decoder.decode(cdBytes.subarray(offset + 46, offset + 46 + nameLen));

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let extraPos = offset + 46 + nameLen;
      const extraEnd = extraPos + extraLen;
      while (extraPos + 4 <= extraEnd) {
        const tag = cdView.getUint16(extraPos, true);
        const size = cdView.getUint16(extraPos + 2, true);
        let fieldPos = extraPos + 4;
        if (tag === 0x0001) {
          if (uncompressedSize === 0xffffffff && fieldPos + 8 <= extraPos + 4 + size) {
            uncompressedSize = readUint64AsNumber(cdView, fieldPos);
            fieldPos += 8;
          }
          if (compressedSize === 0xffffffff && fieldPos + 8 <= extraPos + 4 + size) {
            compressedSize = readUint64AsNumber(cdView, fieldPos);
            fieldPos += 8;
          }
          if (localHeaderOffset === 0xffffffff && fieldPos + 8 <= extraPos + 4 + size) {
            localHeaderOffset = readUint64AsNumber(cdView, fieldPos);
          }
          break;
        }
        extraPos += 4 + size;
      }
    }

    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

async function readZipEntryText(
  blob: Blob,
  entry: ZipCentralEntry,
  limit: number,
): Promise<string> {
  const localHeaderBuf = await blob
    .slice(entry.localHeaderOffset, entry.localHeaderOffset + 30)
    .arrayBuffer();
  const localView = new DataView(localHeaderBuf);
  if (localView.byteLength < 30 || localView.getUint32(0, true) !== LOCAL_HEADER_SIG) {
    throw new Error(`Invalid local ZIP header for ${entry.name}`);
  }
  const localNameLen = localView.getUint16(26, true);
  const localExtraLen = localView.getUint16(28, true);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataSlice = blob.slice(dataStart, dataStart + entry.compressedSize);

  if (entry.uncompressedSize > limit || entry.compressedSize > limit)
    throw new Error("CSV is too large.");
  if (entry.method === 0) {
    return dataSlice.text();
  }
  if (entry.method === 8) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error(
        "Your browser cannot stream-decompress ZIP files. Unzip the archive and select the CSV and watch-history JSON files directly.",
      );
    }
    const stream = dataSlice.stream().pipeThrough(new DecompressionStream("deflate-raw"));
    let remaining = limit;
    const bounded = stream.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          remaining -= chunk.byteLength;
          if (remaining < 0) throw new Error("CSV is too large.");
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(bounded).text();
  }
  throw new Error(`Unsupported ZIP compression method (${entry.method}) for ${entry.name}`);
}

export async function readShazamExport(file: File) {
  const limit = SHAZAM_EXPORT_LIMIT_BYTES;
  if (/\.csv$/iu.test(file.name)) {
    if (file.size > limit) throw new Error("CSV is too large.");
    return file.text();
  }
  const entries = await readZipEntries(file);
  const entry = entries.find((item) => /(?:^|\/)SyncedSongs\.csv$/iu.test(item.name));
  if (!entry) throw new Error("Choose a Shazam archive containing SyncedSongs.csv.");
  return readZipEntryText(file, entry, limit);
}

export interface ExtractedTakeoutArchive {
  readonly bundle: YoutubeMusicTakeoutBundle;
  readonly csvCount: number;
  readonly playHistoryCount: number;
}

export function createYoutubeMusicTakeoutBundle(
  files: Array<YoutubeMusicTakeoutFile>,
  playHistory: Array<YoutubeMusicPlayEvent>,
  snippetExport?: YoutubeMusicExport,
): YoutubeMusicTakeoutBundle {
  return {
    schemaVersion: 1,
    source: "ytmusic-takeout-bundle",
    exportedAt: new Date().toISOString(),
    files,
    ...(playHistory.length > 0 ? { playHistory } : {}),
    ...(snippetExport ? { snippetExport } : {}),
  };
}

/**
 * Extracts only YouTube Music CSVs and filtered YouTube Music watch-history plays
 * from a Google Takeout .zip archive via random-access Blob slicing, skipping large
 * unrelated entries such as uploaded .mp4 videos without loading them into memory.
 */
export async function extractYoutubeTakeoutZip(
  blob: Blob,
  entryLimitBytes = TAKEOUT_ENTRY_LIMIT_BYTES,
): Promise<ExtractedTakeoutArchive> {
  const entries = await readZipEntries(blob);
  const files: Array<YoutubeMusicTakeoutFile> = [];
  const playHistory: Array<YoutubeMusicPlayEvent> = [];

  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    if (isYoutubeMusicTakeoutCsvPath(entry.name)) {
      const content = await readZipEntryText(blob, entry, entryLimitBytes);
      files.push({ filename: entry.name, content });
    } else if (isYoutubeMusicTakeoutWatchHistoryPath(entry.name)) {
      const text = await readZipEntryText(blob, entry, entryLimitBytes);
      for (const play of parseYoutubeWatchHistoryJson(text)) {
        playHistory.push(play);
      }
    }
  }

  if (files.length === 0 && playHistory.length === 0) {
    throw new Error(
      "No YouTube Music library CSVs, playlists, or watch history were found in this Takeout ZIP.",
    );
  }

  return {
    bundle: createYoutubeMusicTakeoutBundle(files, playHistory),
    csvCount: files.length,
    playHistoryCount: playHistory.length,
  };
}
