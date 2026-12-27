// @effect-diagnostics globalDate:off globalTimers:off cryptoRandomUUID:off -- browser-local IndexedDB + OPFS audio library with pure-TypeScript binary metadata parsing and debounced metadata writes.
import {
  isNonEmptyString,
  type AudioCodec,
  type CreateMusicMemoryInput,
  type ListeningHistoryEntry,
  type LyricLine,
  type LyricsDocument,
  type LyricsFormat,
  type LyricVoice,
  type LyricWord,
  type MemoryId,
  type MusicMemory,
  type Track,
  type TrackId,
  type UserId,
} from "@grace/contracts";
import { isInt } from "@grace/client-runtime";
import * as Predicate from "effect/Predicate";
import { LruCache } from "../lib/lruCache.ts";

const IDB_NAME = "grace-local-library-v1";
const IDB_VERSION = 1;
const STORE_TRACKS = "tracks";
const STORE_COVERS = "covers";
const STORE_AUDIO_BLOBS = "audioBlobs";
const STORE_LYRICS = "lyrics";
const STORE_META = "meta";

const OPFS_AUDIO_DIR = "grace-local-audio-v1";

const COVER_CACHE_MAX_ENTRIES = 256;
const COVER_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const LYRICS_CACHE_MAX_ENTRIES = 128;
const DIRECTORY_WALK_CONCURRENCY = 16;
const GET_FILE_CONCURRENCY = 16;

const META_KEY_FAVORITES = "local_favorites";
const META_KEY_MEMORIES = "local_memories";
const META_KEY_HISTORY = "local_history";

const LS_FAVORITES_KEY = "grace.local_favorites.v1";
const LS_MEMORIES_KEY = "grace.local_memories.v1";
const LS_HISTORY_KEY = "grace.local_history.v1";
const LOCAL_USER_ID = "local_user" as UserId;

export const LOCAL_AUDIO_ACCEPT =
  ".flac,.mp3,.m4a,.mp4,.aac,.ogg,.opus,.wav,.lrc,.elrc,.ttml,audio/*";

const SUPPORTED_AUDIO_EXTENSIONS = new Map<string, AudioCodec>([
  [".flac", "flac"],
  [".mp3", "mp3"],
  [".m4a", "aac"],
  [".mp4", "aac"],
  [".aac", "aac"],
  [".ogg", "opus"],
  [".opus", "opus"],
  [".wav", "wav"],
]);

const SUPPORTED_LYRICS_EXTENSIONS = new Set([".ttml", ".elrc", ".lrc"]);

export const isLocalTrackId = (trackId: string): boolean => trackId.startsWith("local_");

export const isLocalCoverHash = (coverHash: string): boolean => coverHash.startsWith("local_cov_");

export interface LocalFileInput {
  readonly file: File;
  readonly relativePath?: string;
}

export interface LocalTrackRecord {
  readonly track: Track;
  readonly fileName: string;
  readonly baseKey: string;
  readonly dirBaseKey: string;
  readonly mimeType: string;
  readonly addedAtMs: number;
}

export interface LocalImportResult {
  readonly importedTracks: ReadonlyArray<Track>;
  readonly skippedCount: number;
  readonly updatedLyricsCount: number;
}

export interface ExtractedCoverArt {
  readonly mimeType: string;
  readonly data: Uint8Array;
}

export interface ExtractedAudioMetadata {
  readonly title?: string;
  readonly artist?: string;
  readonly artists: ReadonlyArray<string>;
  readonly album?: string;
  readonly albumArtist?: string;
  readonly trackNumber?: number;
  readonly discNumber?: number;
  readonly year?: string;
  readonly genre?: string;
  readonly durationMs: number;
  readonly sampleRateHz?: number;
  readonly bitDepth?: number;
  readonly bitrateKbps?: number;
  readonly codec?: AudioCodec;
  readonly replayGainTrackDb?: number;
  readonly replayGainAlbumDb?: number;
  readonly replayGainTrackPeak?: number;
  readonly replayGainAlbumPeak?: number;
  readonly embeddedLyrics?: string;
  readonly cover?: ExtractedCoverArt;
}

interface StoredCoverRecord {
  readonly hash: string;
  readonly mimeType: string;
  readonly bytes: ArrayBuffer;
}

interface CoverUrlCacheEntry {
  readonly url: string;
  readonly bytes: number;
}

interface StoredAudioBlobRecord {
  readonly trackId: string;
  readonly mimeType: string;
  readonly bytes: ArrayBuffer;
}

interface StoredLyricsRecord {
  readonly trackId: string;
  readonly document: LyricsDocument;
}

interface StoredFavoritesPayload {
  readonly trackIds: ReadonlyArray<TrackId>;
  readonly addedAtMs: Readonly<Record<string, number>>;
}

const textDecoderUtf8 = new TextDecoder("utf-8");
const textDecoderLatin1 = new TextDecoder("latin1");

const readUint16BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);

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

const readUint16LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);

const readSynchsafe32 = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) & 0x7f) << 21) |
  (((bytes[offset + 1] ?? 0) & 0x7f) << 14) |
  (((bytes[offset + 2] ?? 0) & 0x7f) << 7) |
  ((bytes[offset + 3] ?? 0) & 0x7f);

const parsePositiveInt = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const first = raw.split("/")[0]?.trim() ?? "";
  const parsed = Number.parseInt(first, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

const parseReplayGainDb = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(/\s*db\s*$/iu, "").trim();
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const parseFiniteFloat = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
};

const normalizeArtists = (values: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of values) {
    for (const part of raw.split(";")) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
};

const stripNullBytes = (value: string): string => value.replaceAll("\u0000", "").trim();

const decodeUtf16 = (bytes: Uint8Array, littleEndian: boolean): string => {
  if (bytes.length < 2) return "";
  const evenLen = bytes.length - (bytes.length % 2);
  let out = "";
  for (let i = 0; i < evenLen; i += 2) {
    const code = littleEndian ? bytes[i]! | (bytes[i + 1]! << 8) : (bytes[i]! << 8) | bytes[i + 1]!;
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out.trim();
};

const decodeId3Text = (encoding: number, payload: Uint8Array): ReadonlyArray<string> => {
  if (payload.length === 0) return [];
  if (encoding === 0) {
    return textDecoderLatin1
      .decode(payload)
      .split("\u0000")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  if (encoding === 3) {
    return textDecoderUtf8
      .decode(payload)
      .split("\u0000")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  if (encoding === 1 || encoding === 2) {
    const parts: Array<string> = [];
    let start = 0;
    const len = payload.length - (payload.length % 2);
    while (start < len) {
      let end = start;
      while (end + 1 < len && (payload[end] !== 0 || payload[end + 1] !== 0)) {
        end += 2;
      }
      const slice = payload.subarray(start, end);
      if (slice.length >= 2) {
        let littleEndian = encoding !== 2;
        let textBytes = slice;
        if (slice[0] === 0xff && slice[1] === 0xfe) {
          littleEndian = true;
          textBytes = slice.subarray(2);
        } else if (slice[0] === 0xfe && slice[1] === 0xff) {
          littleEndian = false;
          textBytes = slice.subarray(2);
        }
        const decoded = decodeUtf16(textBytes, littleEndian);
        if (decoded.length > 0) parts.push(decoded);
      }
      start = end + 2;
    }
    return parts;
  }
  const fallback = stripNullBytes(textDecoderUtf8.decode(payload));
  return fallback.length > 0 ? [fallback] : [];
};

const sniffImageMime = (bytes: Uint8Array, hint?: string): string => {
  if (hint && hint.startsWith("image/")) return hint;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return hint || "image/jpeg";
};

// Pure-TypeScript SHA-256 fallback for insecure HTTP contexts where crypto.subtle is unavailable.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const sha256FallbackHex = (input: Uint8Array): string => {
  const len = input.length;
  const bitLen = BigInt(len) * 8n;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Number((bitLen >> 32n) & 0xffffffffn), false);
  view.setUint32(paddedLen - 4, Number(bitLen & 0xffffffffn), false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
};

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  if (typeof crypto !== "undefined" && crypto.subtle !== undefined) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
      return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      // Fall through to pure-TS SHA-256.
    }
  }
  return sha256FallbackHex(bytes);
};

const parseFlacStreamInfo = (
  block: Uint8Array,
): { readonly sampleRateHz: number; readonly bitDepth: number; readonly durationMs: number } => {
  if (block.length < 18) {
    return { sampleRateHz: 0, bitDepth: 0, durationMs: 0 };
  }
  const b10 = block[10] ?? 0;
  const b11 = block[11] ?? 0;
  const b12 = block[12] ?? 0;
  const b13 = block[13] ?? 0;
  const sampleRateHz = (b10 << 12) | (b11 << 4) | (b12 >>> 4);
  const bitDepth = (((b12 & 0x01) << 4) | (b13 >>> 4)) + 1;
  const highSamples = BigInt(b13 & 0x0f);
  const lowSamples = BigInt(readUint32BE(block, 14));
  const totalSamples = Number((highSamples << 32n) | lowSamples);
  const durationMs = sampleRateHz > 0 ? Math.round((totalSamples / sampleRateHz) * 1_000) : 0;
  return { sampleRateHz, bitDepth, durationMs };
};

const parseVorbisCommentPayload = (
  block: Uint8Array,
): { readonly first: Map<string, string>; readonly multi: Map<string, Array<string>> } => {
  const first = new Map<string, string>();
  const multi = new Map<string, Array<string>>();
  if (block.length < 8) return { first, multi };
  const vendorLen = readUint32LE(block, 0);
  let pos = 4 + vendorLen;
  if (pos + 4 > block.length) return { first, multi };
  const commentCount = readUint32LE(block, pos);
  pos += 4;
  for (let idx = 0; idx < commentCount && pos + 4 <= block.length; idx += 1) {
    const len = readUint32LE(block, pos);
    pos += 4;
    if (pos + len > block.length) break;
    const entry = textDecoderUtf8.decode(block.subarray(pos, pos + len));
    pos += len;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).toUpperCase();
    const value = entry.slice(eq + 1).trim();
    if (value.length > 0) {
      if (!first.has(key)) first.set(key, value);
      const list = multi.get(key);
      if (list === undefined) multi.set(key, [value]);
      else list.push(value);
    }
  }
  return { first, multi };
};

const parseFlacPictureBlock = (
  block: Uint8Array,
): { readonly pictureType: number; readonly cover: ExtractedCoverArt } | undefined => {
  if (block.length < 32) return undefined;
  const pictureType = readUint32BE(block, 0);
  let pos = 4;
  const mimeLen = readUint32BE(block, pos);
  pos += 4;
  if (pos + mimeLen + 4 > block.length) return undefined;
  const mimeType = textDecoderUtf8.decode(block.subarray(pos, pos + mimeLen));
  pos += mimeLen;
  const descLen = readUint32BE(block, pos);
  pos += 4 + descLen + 16;
  if (pos + 4 > block.length) return undefined;
  const dataLen = readUint32BE(block, pos);
  pos += 4;
  if (dataLen === 0 || pos + dataLen > block.length) return undefined;
  const data = block.slice(pos, pos + dataLen);
  return {
    pictureType,
    cover: {
      mimeType: sniffImageMime(data, mimeType),
      data,
    },
  };
};

const parseVorbisBaseTags = (
  firstTags: ReadonlyMap<string, string>,
  multiTags: ReadonlyMap<string, ReadonlyArray<string>>,
): {
  readonly title?: string;
  readonly artist?: string;
  readonly artists: ReadonlyArray<string>;
  readonly album?: string;
  readonly albumArtist?: string;
  readonly trackNumber?: number;
  readonly discNumber?: number;
} => {
  const pluralArtists = multiTags.get("ARTISTS") ?? [];
  const singularArtists = multiTags.get("ARTIST") ?? [];
  const albumArtist = firstTags.get("ALBUMARTIST") ?? firstTags.get("ALBUM_ARTIST");
  const rawArtistValues = pluralArtists.length > 0 ? pluralArtists : singularArtists;
  const artists = normalizeArtists(
    rawArtistValues.length > 0 ? rawArtistValues : albumArtist ? [albumArtist] : [],
  );

  const title = firstTags.get("TITLE");
  const album = firstTags.get("ALBUM");
  const trackNumber = parsePositiveInt(firstTags.get("TRACKNUMBER"));
  const discNumber = parsePositiveInt(firstTags.get("DISCNUMBER"));

  return {
    ...(title !== undefined ? { title } : {}),
    ...(artists.length > 0 ? { artist: artists.join(", ") } : {}),
    artists,
    ...(album !== undefined ? { album } : {}),
    ...(albumArtist !== undefined ? { albumArtist } : {}),
    ...(trackNumber !== undefined ? { trackNumber } : {}),
    ...(discNumber !== undefined ? { discNumber } : {}),
  };
};

export const parseFlacTags = (bytes: Uint8Array): ExtractedAudioMetadata | undefined => {
  if (
    bytes.length < 42 ||
    bytes[0] !== 0x66 ||
    bytes[1] !== 0x4c ||
    bytes[2] !== 0x61 ||
    bytes[3] !== 0x43
  ) {
    return undefined;
  }

  let sampleRateHz: number | undefined;
  let bitDepth: number | undefined;
  let durationMs = 0;
  let firstTags = new Map<string, string>();
  let multiTags = new Map<string, Array<string>>();
  let bestPicture: { readonly pictureType: number; readonly cover: ExtractedCoverArt } | undefined;

  let pos = 4;
  while (pos + 4 <= bytes.length) {
    const header = bytes[pos] ?? 0;
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const length = readUint24BE(bytes, pos + 1);
    pos += 4;
    if (pos + length > bytes.length) break;
    const block = bytes.subarray(pos, pos + length);
    pos += length;

    if (blockType === 0) {
      const info = parseFlacStreamInfo(block);
      sampleRateHz = info.sampleRateHz > 0 ? info.sampleRateHz : undefined;
      bitDepth = info.bitDepth > 0 ? info.bitDepth : undefined;
      durationMs = info.durationMs;
    } else if (blockType === 4) {
      const parsed = parseVorbisCommentPayload(block);
      firstTags = parsed.first;
      multiTags = parsed.multi;
    } else if (blockType === 6) {
      const pic = parseFlacPictureBlock(block);
      if (pic !== undefined && (bestPicture === undefined || pic.pictureType === 3)) {
        bestPicture = pic;
      }
    }

    if (isLast) break;
  }

  const baseTags = parseVorbisBaseTags(firstTags, multiTags);
  const year = firstTags.get("DATE") ?? firstTags.get("YEAR");
  const genre = firstTags.get("GENRE");
  const replayGainTrackDb = parseReplayGainDb(firstTags.get("REPLAYGAIN_TRACK_GAIN"));
  const replayGainAlbumDb = parseReplayGainDb(firstTags.get("REPLAYGAIN_ALBUM_GAIN"));
  const replayGainTrackPeak = parseFiniteFloat(firstTags.get("REPLAYGAIN_TRACK_PEAK"));
  const replayGainAlbumPeak = parseFiniteFloat(firstTags.get("REPLAYGAIN_ALBUM_PEAK"));
  const embeddedLyrics = firstTags.get("LYRICS") ?? firstTags.get("UNSYNCEDLYRICS");

  return {
    ...baseTags,
    ...(year ? { year } : {}),
    ...(genre !== undefined ? { genre } : {}),
    durationMs,
    ...(sampleRateHz !== undefined ? { sampleRateHz } : {}),
    ...(bitDepth !== undefined ? { bitDepth } : {}),
    codec: "flac",
    ...(replayGainTrackDb !== undefined ? { replayGainTrackDb } : {}),
    ...(replayGainAlbumDb !== undefined ? { replayGainAlbumDb } : {}),
    ...(replayGainTrackPeak !== undefined ? { replayGainTrackPeak } : {}),
    ...(replayGainAlbumPeak !== undefined ? { replayGainAlbumPeak } : {}),
    ...(embeddedLyrics ? { embeddedLyrics } : {}),
    ...(bestPicture !== undefined ? { cover: bestPicture.cover } : {}),
  };
};

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG1_RATES = [44100, 48000, 32000, 0];
const MPEG2_RATES = [22050, 24000, 16000, 0];
const MPEG25_RATES = [11025, 12000, 8000, 0];

const probeMp3AudioInfo = (
  bytes: Uint8Array,
  startOffset: number,
): {
  readonly durationMs: number;
  readonly sampleRateHz?: number;
  readonly bitrateKbps?: number;
} => {
  const limit = Math.min(bytes.length - 4, startOffset + 65_536);
  for (let i = Math.max(0, startOffset); i < limit; i += 1) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1]!;
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) continue;
    const versionBits = (b1 >> 3) & 0x03;
    const layerBits = (b1 >> 1) & 0x03;
    if (versionBits === 1 || layerBits === 0) continue;
    const b2 = bytes[i + 2]!;
    const b3 = bytes[i + 3]!;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const rateIdx = (b2 >> 2) & 0x03;
    if (bitrateIdx === 0 || bitrateIdx === 15 || rateIdx === 3) continue;
    const isMpeg1 = versionBits === 3;
    const sampleRateHz = isMpeg1
      ? MPEG1_RATES[rateIdx]!
      : versionBits === 2
        ? MPEG2_RATES[rateIdx]!
        : MPEG25_RATES[rateIdx]!;
    const bitrateKbps =
      layerBits === 1
        ? isMpeg1
          ? MPEG1_L3_BITRATES[bitrateIdx]!
          : MPEG2_L3_BITRATES[bitrateIdx]!
        : 0;
    if (sampleRateHz <= 0 || bitrateKbps <= 0) continue;

    const channelMode = (b3 >> 6) & 0x03;
    const sideInfoSize = isMpeg1 ? (channelMode === 3 ? 17 : 32) : channelMode === 3 ? 9 : 17;
    const xingOffset = i + 4 + sideInfoSize;
    if (xingOffset + 12 <= bytes.length) {
      const tag = textDecoderLatin1.decode(bytes.subarray(xingOffset, xingOffset + 4));
      if (tag === "Xing" || tag === "Info") {
        const flags = readUint32BE(bytes, xingOffset + 4);
        if ((flags & 0x01) !== 0) {
          const frameCount = readUint32BE(bytes, xingOffset + 8);
          const samplesPerFrame = isMpeg1 ? 1152 : 576;
          if (frameCount > 0) {
            return {
              durationMs: Math.round(((frameCount * samplesPerFrame) / sampleRateHz) * 1_000),
              sampleRateHz,
              bitrateKbps,
            };
          }
        }
      }
    }

    const audioBytes = Math.max(0, bytes.length - i);
    const durationMs = Math.round((audioBytes * 8) / bitrateKbps);
    return { durationMs, sampleRateHz, bitrateKbps };
  }
  return { durationMs: 0 };
};

const removeUnsync = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(bytes.length);
  let write = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const cur = bytes[i]!;
    out[write] = cur;
    write += 1;
    if (cur === 0xff && i + 1 < bytes.length && bytes[i + 1] === 0x00) {
      i += 1;
    }
  }
  return out.subarray(0, write);
};

const findNullTerminator = (bytes: Uint8Array, start: number, wide: boolean): number => {
  if (!wide) {
    for (let i = start; i < bytes.length; i += 1) {
      if (bytes[i] === 0) return i;
    }
    return bytes.length;
  }
  for (let i = start; i + 1 < bytes.length; i += 2) {
    if (bytes[i] === 0 && bytes[i + 1] === 0) return i;
  }
  return bytes.length;
};

const parseId3Apic = (
  payload: Uint8Array,
): { readonly pictureType: number; readonly cover: ExtractedCoverArt } | undefined => {
  if (payload.length < 4) return undefined;
  const encoding = payload[0] ?? 0;
  const mimeEnd = findNullTerminator(payload, 1, false);
  const mimeRaw = textDecoderLatin1.decode(payload.subarray(1, mimeEnd)).trim();
  const picTypeOffset = mimeEnd + 1;
  if (picTypeOffset >= payload.length) return undefined;
  const pictureType = payload[picTypeOffset] ?? 0;
  if (mimeRaw === "-->") return undefined;
  const wideDesc = encoding === 1 || encoding === 2;
  const descStart = picTypeOffset + 1;
  const descEnd = findNullTerminator(payload, descStart, wideDesc);
  const imageStart = Math.min(payload.length, descEnd + (wideDesc ? 2 : 1));
  if (imageStart >= payload.length) return undefined;
  const data = payload.slice(imageStart);
  if (data.length === 0) return undefined;
  return {
    pictureType,
    cover: {
      mimeType: sniffImageMime(data, mimeRaw || undefined),
      data,
    },
  };
};

const parseId3Uslt = (payload: Uint8Array): string | undefined => {
  if (payload.length < 5) return undefined;
  const encoding = payload[0] ?? 0;
  const wide = encoding === 1 || encoding === 2;
  const descEnd = findNullTerminator(payload, 4, wide);
  const textStart = Math.min(payload.length, descEnd + (wide ? 2 : 1));
  const parts = decodeId3Text(encoding, payload.subarray(textStart));
  return parts.length > 0 ? parts.join("\n") : undefined;
};

export const parseId3v2Tags = (bytes: Uint8Array): ExtractedAudioMetadata | undefined => {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) {
    return undefined;
  }

  const majorVersion = bytes[3] ?? 0;
  if (majorVersion < 3 || majorVersion > 4) {
    return undefined;
  }
  const flags = bytes[5] ?? 0;
  const tagSize = readSynchsafe32(bytes, 6);
  const tagEnd = Math.min(bytes.length, 10 + tagSize);

  let tagSlice = bytes.subarray(10, tagEnd);
  if (majorVersion === 3 && (flags & 0x80) !== 0) {
    tagSlice = removeUnsync(tagSlice);
  }

  let pos = 0;
  if ((flags & 0x40) !== 0 && tagSlice.length >= 4) {
    const extSize =
      majorVersion === 4 ? readSynchsafe32(tagSlice, 0) : 4 + readUint32BE(tagSlice, 0);
    pos = Math.min(tagSlice.length, extSize);
  }

  let title: string | undefined;
  const artistValues: Array<string> = [];
  let album: string | undefined;
  let albumArtist: string | undefined;
  let trackNumber: number | undefined;
  let discNumber: number | undefined;
  let year: string | undefined;
  let genre: string | undefined;
  let durationMs = 0;
  let embeddedLyrics: string | undefined;
  let bestPicture: { readonly pictureType: number; readonly cover: ExtractedCoverArt } | undefined;

  while (pos + 10 <= tagSlice.length) {
    const b0 = tagSlice[pos]!;
    if (b0 === 0) break;
    const frameId = textDecoderLatin1.decode(tagSlice.subarray(pos, pos + 4));
    if (!/^[A-Z0-9]{4}$/u.test(frameId)) break;
    const frameSize =
      majorVersion === 4 ? readSynchsafe32(tagSlice, pos + 4) : readUint32BE(tagSlice, pos + 4);
    const frameFlags = readUint16BE(tagSlice, pos + 8);
    pos += 10;
    if (frameSize <= 0 || pos + frameSize > tagSlice.length) break;

    let payload = tagSlice.subarray(pos, pos + frameSize);
    pos += frameSize;

    if (majorVersion === 4 && ((frameFlags & 0x02) !== 0 || (flags & 0x80) !== 0)) {
      payload = removeUnsync(payload);
    }

    if (frameId === "APIC") {
      const pic = parseId3Apic(payload);
      if (pic !== undefined && (bestPicture === undefined || pic.pictureType === 3)) {
        bestPicture = pic;
      }
      continue;
    }

    if (frameId === "USLT") {
      if (embeddedLyrics === undefined) {
        embeddedLyrics = parseId3Uslt(payload);
      }
      continue;
    }

    if (frameId.startsWith("T") && payload.length >= 1) {
      const encoding = payload[0] ?? 0;
      const values = decodeId3Text(encoding, payload.subarray(1));
      if (values.length === 0) continue;
      switch (frameId) {
        case "TIT2":
          title ??= values[0];
          break;
        case "TPE1":
          for (const val of values) artistValues.push(val);
          break;
        case "TALB":
          album ??= values[0];
          break;
        case "TPE2":
          albumArtist ??= values[0];
          break;
        case "TRCK":
          trackNumber ??= parsePositiveInt(values[0]);
          break;
        case "TPOS":
          discNumber ??= parsePositiveInt(values[0]);
          break;
        case "TDRC":
        case "TYER":
          year ??= values[0];
          break;
        case "TCON":
          genre ??= values[0];
          break;
        case "TLEN": {
          const parsed = Number.parseInt(values[0]!, 10);
          if (Number.isFinite(parsed) && parsed > 0) durationMs = parsed;
          break;
        }
        default:
          break;
      }
    }
  }

  const audioInfo = probeMp3AudioInfo(bytes, tagEnd);
  if (durationMs <= 0) durationMs = audioInfo.durationMs;

  const artists = normalizeArtists(
    artistValues.length > 0 ? artistValues : albumArtist ? [albumArtist] : [],
  );

  return {
    ...(title !== undefined ? { title } : {}),
    ...(artists.length > 0 ? { artist: artists.join(", ") } : {}),
    artists,
    ...(album !== undefined ? { album } : {}),
    ...(albumArtist !== undefined ? { albumArtist } : {}),
    ...(trackNumber !== undefined ? { trackNumber } : {}),
    ...(discNumber !== undefined ? { discNumber } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(genre !== undefined ? { genre } : {}),
    durationMs,
    ...(audioInfo.sampleRateHz !== undefined ? { sampleRateHz: audioInfo.sampleRateHz } : {}),
    ...(audioInfo.bitrateKbps !== undefined ? { bitrateKbps: audioInfo.bitrateKbps } : {}),
    codec: "mp3",
    ...(embeddedLyrics !== undefined ? { embeddedLyrics } : {}),
    ...(bestPicture !== undefined ? { cover: bestPicture.cover } : {}),
  };
};

const MP4_FOURCC = (bytes: Uint8Array, offset: number): string =>
  String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );

const forEachMp4Box = (
  bytes: Uint8Array,
  start: number,
  end: number,
  visit: (type: string, dataStart: number, dataEnd: number) => void,
): void => {
  let pos = start;
  while (pos + 8 <= end) {
    let size = readUint32BE(bytes, pos);
    const type = MP4_FOURCC(bytes, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const hi = readUint32BE(bytes, pos + 8);
      const lo = readUint32BE(bytes, pos + 12);
      size = hi * 4_294_967_296 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    visit(type, pos + headerSize, pos + size);
    pos += size;
  }
};

const readMp4DataSubBoxes = (
  bytes: Uint8Array,
  start: number,
  end: number,
): ReadonlyArray<{ readonly dataType: number; readonly payload: Uint8Array }> => {
  const results: Array<{ readonly dataType: number; readonly payload: Uint8Array }> = [];
  forEachMp4Box(bytes, start, end, (type, dataStart, dataEnd) => {
    if (type !== "data" || dataEnd - dataStart < 8) return;
    const dataType = readUint32BE(bytes, dataStart);
    results.push({ dataType, payload: bytes.subarray(dataStart + 8, dataEnd) });
  });
  return results;
};

const decodeMp4TextData = (dataType: number, payload: Uint8Array): string => {
  if (dataType === 2) {
    return decodeUtf16(payload, false);
  }
  return stripNullBytes(textDecoderUtf8.decode(payload));
};

export const parseMp4Tags = (bytes: Uint8Array): ExtractedAudioMetadata | undefined => {
  if (bytes.length < 16) return undefined;
  const firstType = MP4_FOURCC(bytes, 4);
  if (
    firstType !== "ftyp" &&
    firstType !== "moov" &&
    firstType !== "mdat" &&
    firstType !== "free"
  ) {
    return undefined;
  }

  let durationMs = 0;
  let sampleRateHz: number | undefined;
  let codec: AudioCodec = "aac";
  let title: string | undefined;
  const artistValues: Array<string> = [];
  let album: string | undefined;
  let albumArtist: string | undefined;
  let trackNumber: number | undefined;
  let discNumber: number | undefined;
  let year: string | undefined;
  let genre: string | undefined;
  let embeddedLyrics: string | undefined;
  let cover: ExtractedCoverArt | undefined;

  const parseIlst = (start: number, end: number): void => {
    forEachMp4Box(bytes, start, end, (type, boxStart, boxEnd) => {
      const entries = readMp4DataSubBoxes(bytes, boxStart, boxEnd);
      if (entries.length === 0) return;
      const first = entries[0]!;
      switch (type) {
        case "\u00a9nam":
          title ??= decodeMp4TextData(first.dataType, first.payload);
          break;
        case "\u00a9ART":
          for (const entry of entries) {
            const val = decodeMp4TextData(entry.dataType, entry.payload);
            if (val.length > 0) artistValues.push(val);
          }
          break;
        case "\u00a9alb":
          album ??= decodeMp4TextData(first.dataType, first.payload);
          break;
        case "aART":
          albumArtist ??= decodeMp4TextData(first.dataType, first.payload);
          break;
        case "\u00a9day":
          year ??= decodeMp4TextData(first.dataType, first.payload);
          break;
        case "\u00a9gen":
          genre ??= decodeMp4TextData(first.dataType, first.payload);
          break;
        case "\u00a9lyr":
          embeddedLyrics ??= decodeMp4TextData(first.dataType, first.payload);
          break;
        case "trkn":
          if (first.payload.length >= 4) {
            const n = readUint16BE(first.payload, 2);
            if (n > 0) trackNumber ??= n;
          }
          break;
        case "disk":
          if (first.payload.length >= 4) {
            const n = readUint16BE(first.payload, 2);
            if (n > 0) discNumber ??= n;
          }
          break;
        case "covr": {
          if (cover === undefined && first.payload.length > 0) {
            const hint =
              first.dataType === 13
                ? "image/jpeg"
                : first.dataType === 14
                  ? "image/png"
                  : first.dataType === 27
                    ? "image/bmp"
                    : undefined;
            const data = first.payload.slice();
            cover = {
              mimeType: sniffImageMime(data, hint),
              data,
            };
          }
          break;
        }
        default:
          break;
      }
    });
  };

  const walkMoov = (start: number, end: number): void => {
    forEachMp4Box(bytes, start, end, (type, boxStart, boxEnd) => {
      if (type === "mvhd") {
        const version = bytes[boxStart] ?? 0;
        if (version === 0 && boxEnd - boxStart >= 20) {
          const timescale = readUint32BE(bytes, boxStart + 12);
          const duration = readUint32BE(bytes, boxStart + 16);
          if (timescale > 0) durationMs = Math.round((duration / timescale) * 1_000);
        } else if (version === 1 && boxEnd - boxStart >= 32) {
          const timescale = readUint32BE(bytes, boxStart + 20);
          const hi = readUint32BE(bytes, boxStart + 24);
          const lo = readUint32BE(bytes, boxStart + 28);
          const duration = hi * 4_294_967_296 + lo;
          if (timescale > 0) durationMs = Math.round((duration / timescale) * 1_000);
        }
      } else if (
        type === "udta" ||
        type === "trak" ||
        type === "mdia" ||
        type === "minf" ||
        type === "stbl"
      ) {
        walkMoov(boxStart, boxEnd);
      } else if (type === "stsd" && boxEnd - boxStart >= 16) {
        const entryStart = boxStart + 8;
        const entryType = MP4_FOURCC(bytes, entryStart + 4);
        if (entryType === "alac") codec = "alac";
        if (entryStart + 34 <= boxEnd) {
          const sr = readUint16BE(bytes, entryStart + 32);
          if (sr > 0) sampleRateHz ??= sr;
        }
      } else if (type === "meta") {
        const maybeChild = boxStart + 8 <= boxEnd ? MP4_FOURCC(bytes, boxStart + 4) : "";
        const childStart =
          maybeChild === "hdlr" || maybeChild === "ilst" || maybeChild === "keys"
            ? boxStart
            : boxStart + 4;
        forEachMp4Box(bytes, childStart, boxEnd, (metaChild, cs, ce) => {
          if (metaChild === "ilst") parseIlst(cs, ce);
        });
      }
    });
  };

  forEachMp4Box(bytes, 0, bytes.length, (type, boxStart, boxEnd) => {
    if (type === "moov") {
      walkMoov(boxStart, boxEnd);
    }
  });

  const artists = normalizeArtists(
    artistValues.length > 0 ? artistValues : albumArtist ? [albumArtist] : [],
  );

  return {
    ...(title !== undefined && title.length > 0 ? { title } : {}),
    ...(artists.length > 0 ? { artist: artists.join(", ") } : {}),
    artists,
    ...(album !== undefined && album.length > 0 ? { album } : {}),
    ...(albumArtist !== undefined && albumArtist.length > 0 ? { albumArtist } : {}),
    ...(trackNumber !== undefined ? { trackNumber } : {}),
    ...(discNumber !== undefined ? { discNumber } : {}),
    ...(year !== undefined && year.length > 0 ? { year } : {}),
    ...(genre !== undefined && genre.length > 0 ? { genre } : {}),
    durationMs,
    ...(sampleRateHz !== undefined ? { sampleRateHz } : {}),
    codec,
    ...(embeddedLyrics !== undefined && embeddedLyrics.length > 0 ? { embeddedLyrics } : {}),
    ...(cover !== undefined ? { cover } : {}),
  };
};

const parseWavTags = (bytes: Uint8Array): ExtractedAudioMetadata | undefined => {
  if (bytes.length < 44 || MP4_FOURCC(bytes, 0) !== "RIFF" || MP4_FOURCC(bytes, 8) !== "WAVE") {
    return undefined;
  }
  let sampleRateHz: number | undefined;
  let bitDepth: number | undefined;
  let byteRate = 0;
  let dataSize = 0;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = MP4_FOURCC(bytes, pos);
    const chunkSize = readUint32LE(bytes, pos + 4);
    const chunkStart = pos + 8;
    const chunkEnd = Math.min(bytes.length, chunkStart + chunkSize);
    if (id === "fmt " && chunkEnd - chunkStart >= 16) {
      sampleRateHz = readUint32LE(bytes, chunkStart + 4);
      byteRate = readUint32LE(bytes, chunkStart + 8);
      bitDepth = readUint16LE(bytes, chunkStart + 14);
    } else if (id === "data") {
      dataSize = chunkSize;
    }
    pos = chunkStart + chunkSize + (chunkSize % 2);
  }
  const durationMs = byteRate > 0 && dataSize > 0 ? Math.round((dataSize / byteRate) * 1_000) : 0;
  return {
    artists: [],
    durationMs,
    ...(sampleRateHz !== undefined && sampleRateHz > 0 ? { sampleRateHz } : {}),
    ...(bitDepth !== undefined && bitDepth > 0 ? { bitDepth } : {}),
    codec: "wav",
  };
};

const OGG_TAIL_SCAN_BYTES = 131_072;
const OGG_INVALID_GRANULE = 0xffffffffffffffffn;

interface OggPageHeader {
  readonly granule: bigint;
  readonly serialNo: number;
  readonly bodyStart: number;
  readonly bodyLen: number;
  readonly nextPos: number;
}

const isOggMagic = (bytes: Uint8Array, pos: number): boolean =>
  bytes[pos] === 0x4f &&
  bytes[pos + 1] === 0x67 &&
  bytes[pos + 2] === 0x67 &&
  bytes[pos + 3] === 0x53;

const readOggPageHeader = (
  bytes: Uint8Array,
  pos: number,
  strictTail: boolean,
): OggPageHeader | undefined => {
  if (pos + 27 > bytes.length || !isOggMagic(bytes, pos)) return undefined;
  if (strictTail && (bytes[pos + 4] !== 0 || ((bytes[pos + 5] ?? 0) & 0xf8) !== 0)) {
    return undefined;
  }
  const segCount = bytes[pos + 26] ?? 0;
  const segTableStart = pos + 27;
  if (segTableStart + segCount > bytes.length) return undefined;
  let bodyLen = 0;
  for (let i = 0; i < segCount; i += 1) {
    bodyLen += bytes[segTableStart + i] ?? 0;
  }
  const bodyStart = segTableStart + segCount;
  const nextPos = bodyStart + bodyLen;
  if (nextPos > bytes.length) return undefined;
  const granuleLo = BigInt(readUint32LE(bytes, pos + 6));
  const granuleHi = BigInt(readUint32LE(bytes, pos + 10));
  return {
    granule: (granuleHi << 32n) | granuleLo,
    serialNo: readUint32LE(bytes, pos + 14),
    bodyStart,
    bodyLen,
    nextPos,
  };
};

const findOggTailGranule = (
  bytes: Uint8Array,
  minPos: number,
  headSerialNo: number,
): bigint | undefined => {
  let tailEnd = bytes.length;
  const searchFloor = Math.max(minPos, bytes.length - OGG_TAIL_SCAN_BYTES);
  let candidate = tailEnd - 27;
  while (candidate >= searchFloor) {
    if (
      bytes[candidate] === 0x4f &&
      bytes[candidate + 1] === 0x67 &&
      bytes[candidate + 2] === 0x67 &&
      bytes[candidate + 3] === 0x53 &&
      bytes[candidate + 4] === 0 &&
      ((bytes[candidate + 5] ?? 0) & 0xf8) === 0
    ) {
      const page = readOggPageHeader(bytes, candidate, true);
      if (page !== undefined && page.nextPos === tailEnd && page.serialNo === headSerialNo) {
        if (page.granule !== OGG_INVALID_GRANULE) {
          return page.granule;
        }
        // Continuation page with no completed packet: walk back along the validated chain.
        tailEnd = candidate;
        candidate = tailEnd - 27;
        continue;
      }
    }
    candidate -= 1;
  }
  return undefined;
};

export const parseOggTags = (bytes: Uint8Array): ExtractedAudioMetadata | undefined => {
  if (bytes.length < 28 || !isOggMagic(bytes, 0)) return undefined;
  let sampleRateHz: number | undefined;
  let firstTags = new Map<string, string>();
  let multiTags = new Map<string, Array<string>>();
  let maxGranule = 0n;
  let isOpus = false;
  let headSerialNo: number | undefined;

  let pos = 0;
  let packetCount = 0;
  while (pos + 27 <= bytes.length && packetCount < 4) {
    const page = readOggPageHeader(bytes, pos, false);
    if (page === undefined) break;
    if (headSerialNo === undefined) headSerialNo = page.serialNo;
    if (page.granule > maxGranule && page.granule !== OGG_INVALID_GRANULE) {
      maxGranule = page.granule;
    }
    const body = bytes.subarray(page.bodyStart, page.bodyStart + page.bodyLen);
    const headerStr = textDecoderLatin1.decode(body.subarray(0, Math.min(8, body.length)));
    if (headerStr.startsWith("OpusHead") && body.length >= 16) {
      isOpus = true;
      sampleRateHz = readUint32LE(body, 12) || 48_000;
    } else if (headerStr.startsWith("\u0001vorbis") && body.length >= 16) {
      sampleRateHz = readUint32LE(body, 12);
    } else if (headerStr.startsWith("OpusTags")) {
      const parsed = parseVorbisCommentPayload(body.subarray(8));
      firstTags = parsed.first;
      multiTags = parsed.multi;
    } else if (headerStr.startsWith("\u0003vorbis")) {
      const parsed = parseVorbisCommentPayload(body.subarray(7));
      firstTags = parsed.first;
      multiTags = parsed.multi;
    }
    packetCount += 1;
    pos = page.nextPos;
  }

  if (pos < bytes.length) {
    const tailGranule =
      packetCount === 4 && headSerialNo !== undefined
        ? findOggTailGranule(bytes, pos, headSerialNo)
        : undefined;
    if (tailGranule !== undefined) {
      if (tailGranule > maxGranule) maxGranule = tailGranule;
    } else if (packetCount === 4) {
      // Fallback forward scan for trailing junk, truncation, or chained streams.
      while (pos + 27 <= bytes.length) {
        const page = readOggPageHeader(bytes, pos, false);
        if (page === undefined) break;
        if (page.granule > maxGranule && page.granule !== OGG_INVALID_GRANULE) {
          maxGranule = page.granule;
        }
        pos = page.nextPos;
      }
    }
  }

  const rateForGranule = isOpus ? 48_000 : (sampleRateHz ?? 0);
  const durationMs =
    rateForGranule > 0 && maxGranule > 0n
      ? Math.round((Number(maxGranule) / rateForGranule) * 1_000)
      : 0;
  const baseTags = parseVorbisBaseTags(firstTags, multiTags);

  return {
    ...baseTags,
    durationMs,
    ...(sampleRateHz !== undefined ? { sampleRateHz } : {}),
    codec: "opus",
  };
};

export const parseFilenameMetadata = (
  fileName: string,
  relativePath?: string,
): {
  readonly title: string;
  readonly artist?: string;
  readonly album?: string;
  readonly trackNumber?: number;
} => {
  const dotIdx = fileName.lastIndexOf(".");
  const rawBase = (dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName).trim();
  let working = rawBase;
  let trackNumber: number | undefined;

  const numPrefix = /^(\d{1,3})\s*(?:[-._]|\s)\s*(.+)$/u.exec(working);
  if (numPrefix !== null) {
    const num = Number.parseInt(numPrefix[1]!, 10);
    if (Number.isInteger(num) && num > 0 && num < 500) {
      trackNumber = num;
      working = numPrefix[2]!.trim();
    }
  }

  let artist: string | undefined;
  let title = working || rawBase || "Untitled";
  const dashIdx = working.indexOf(" - ");
  if (dashIdx > 0) {
    const left = working.slice(0, dashIdx).trim();
    const right = working.slice(dashIdx + 3).trim();
    if (left.length > 0 && right.length > 0) {
      artist = left;
      title = right;
    }
  }

  let album: string | undefined;
  if (relativePath) {
    const parts = relativePath.replaceAll("\\", "/").split("/").filter(Boolean);
    if (parts.length >= 2) {
      album = parts[parts.length - 2];
    }
  }

  return {
    title,
    ...(artist !== undefined ? { artist } : {}),
    ...(album !== undefined ? { album } : {}),
    ...(trackNumber !== undefined ? { trackNumber } : {}),
  };
};

export const extractAudioMetadata = (
  bytes: Uint8Array,
  fileName: string,
  fallbackCodec: AudioCodec,
  relativePath?: string,
): ExtractedAudioMetadata => {
  const parsed =
    parseFlacTags(bytes) ??
    parseId3v2Tags(bytes) ??
    parseMp4Tags(bytes) ??
    parseWavTags(bytes) ??
    parseOggTags(bytes);

  const fallback = parseFilenameMetadata(fileName, relativePath);
  const title = parsed?.title?.trim() || fallback.title;
  const parsedArtists = parsed?.artists ?? [];
  const artist = parsed?.artist?.trim() || fallback.artist || "Unknown Artist";
  const artists = parsedArtists.length > 0 ? parsedArtists : normalizeArtists([artist]);
  const album = parsed?.album?.trim() || fallback.album || "Local Library";
  const trackNumber = parsed?.trackNumber ?? fallback.trackNumber;

  return {
    ...parsed,
    title,
    artist,
    artists,
    album,
    ...(trackNumber !== undefined ? { trackNumber } : {}),
    durationMs: parsed?.durationMs ?? 0,
    codec: parsed?.codec ?? fallbackCodec,
  };
};

const decodeXmlEntities = (raw: string): string =>
  raw
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

const parseTimestampMs = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.endsWith("ms")) {
    const ms = Number.parseFloat(trimmed.slice(0, -2));
    return Number.isFinite(ms) ? Math.round(ms) : undefined;
  }
  if (trimmed.endsWith("s")) {
    const secs = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(secs) ? Math.round(secs * 1_000) : undefined;
  }
  const parts = trimmed.split(":");
  if (parts.length === 2) {
    const minutes = Number.parseInt(parts[0] ?? "", 10);
    const seconds = Number.parseFloat(parts[1] ?? "");
    if (Number.isFinite(minutes) && Number.isFinite(seconds)) {
      return Math.round((minutes * 60 + seconds) * 1_000);
    }
  } else if (parts.length === 3) {
    const hours = Number.parseInt(parts[0] ?? "", 10);
    const minutes = Number.parseInt(parts[1] ?? "", 10);
    const seconds = Number.parseFloat(parts[2] ?? "");
    if (Number.isFinite(hours) && Number.isFinite(minutes) && Number.isFinite(seconds)) {
      return Math.round((hours * 3_600 + minutes * 60 + seconds) * 1_000);
    }
  }
  const plainSeconds = Number.parseFloat(trimmed);
  return Number.isFinite(plainSeconds) ? Math.round(plainSeconds * 1_000) : undefined;
};

const isJsWhitespace = (code: number): boolean => {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
};

export const readXmlAttr = (attrs: string, name: string): string | undefined => {
  const nameLen = name.length;
  let searchFrom = 0;
  while (searchFrom <= attrs.length - nameLen) {
    const idx = attrs.indexOf(name, searchFrom);
    if (idx === -1) return undefined;
    if (idx === 0 || isJsWhitespace(attrs.charCodeAt(idx - 1))) {
      let cursor = idx + nameLen;
      while (cursor < attrs.length && isJsWhitespace(attrs.charCodeAt(cursor))) {
        cursor += 1;
      }
      if (cursor < attrs.length && attrs.charCodeAt(cursor) === 0x3d /* = */) {
        cursor += 1;
        while (cursor < attrs.length && isJsWhitespace(attrs.charCodeAt(cursor))) {
          cursor += 1;
        }
        if (cursor < attrs.length && attrs.charCodeAt(cursor) === 0x22 /* " */) {
          const valueStart = cursor + 1;
          const valueEnd = attrs.indexOf('"', valueStart);
          if (valueEnd === -1) return undefined;
          const raw = attrs.slice(valueStart, valueEnd);
          return raw.includes("&") ? decodeXmlEntities(raw) : raw;
        }
      }
    }
    searchFrom = idx + 1;
  }
  return undefined;
};

const parseLrcTimestampMs = (minutes: string, seconds: string, frac: string): number => {
  const min = Number.parseInt(minutes, 10);
  const sec = Number.parseInt(seconds, 10);
  const ms =
    frac.length === 1
      ? Number.parseInt(frac, 10) * 100
      : frac.length === 2
        ? Number.parseInt(frac, 10) * 10
        : Number.parseInt(frac.slice(0, 3), 10);
  return (min * 60 + sec) * 1_000 + ms;
};

export const parseLocalLyricsDocument = (
  trackId: TrackId,
  content: string,
  hintExt?: string,
): LyricsDocument | null => {
  const trimmed = content.trim();
  if (trimmed.length === 0) return null;

  const normalizedHint = hintExt?.toLowerCase().replace(/^\./u, "");
  const isTtml = normalizedHint === "ttml" || /^(?:<\?xml\b[^>]*>\s*)?<tt\b/iu.test(trimmed);

  if (isTtml) {
    const langMatch = /<tt\b[^>]*\bxml:lang="([^"]+)"/u.exec(trimmed);
    const language = langMatch?.[1]?.trim();
    const lines: Array<LyricLine> = [];
    const pPattern = /<p\b([^>]*)>([\s\S]*?)<\/p>/gu;
    const spanPattern = /<span\b([^>]*)>([\s\S]*?)<\/span>/gu;

    for (const match of trimmed.matchAll(pPattern)) {
      const attrs = match[1] ?? "";
      const inner = match[2] ?? "";
      const startMs = parseTimestampMs(readXmlAttr(attrs, "begin") ?? "") ?? 0;
      const endMs = parseTimestampMs(readXmlAttr(attrs, "end") ?? "") ?? startMs + 3_000;
      const role = readXmlAttr(attrs, "ttm:role");
      const agent = readXmlAttr(attrs, "ttm:agent");
      const voice: LyricVoice = role === "x-bg" ? "background" : agent === "v2" ? "duet" : "lead";

      const spanMatches = [...inner.matchAll(spanPattern)];
      const hasVisibleSpan = spanMatches.some((spanMatch) => {
        const spanRole = readXmlAttr(spanMatch[1] ?? "", "ttm:role");
        return spanRole !== "x-roman" && spanRole !== "x-translation";
      });
      const words: Array<LyricWord> = [];
      if (hasVisibleSpan) {
        let cursor = 0;
        const pushPlain = (raw: string) => {
          const plainText = decodeXmlEntities(raw.replace(/<[^>]+>/gu, ""))
            .replace(/\s+/gu, " ")
            .trim();
          if (!plainText) return;
          words.push({
            startMs,
            endMs: Math.max(startMs, endMs),
            text: plainText,
            spaceBefore: words.length > 0 && /\s/u.test(raw),
          });
        };
        for (const spanMatch of spanMatches) {
          const idx = spanMatch.index ?? 0;
          const between = inner.slice(cursor, idx);
          pushPlain(between);
          cursor = idx + spanMatch[0].length;
          const spanAttrs = spanMatch[1] ?? "";
          const spanRole = readXmlAttr(spanAttrs, "ttm:role");
          if (spanRole === "x-roman" || spanRole === "x-translation") continue;
          const spanText = decodeXmlEntities((spanMatch[2] ?? "").replace(/<[^>]+>/gu, ""))
            .replace(/\s+/gu, " ")
            .trim();
          if (!spanText) continue;
          const wStart = parseTimestampMs(readXmlAttr(spanAttrs, "begin") ?? "") ?? startMs;
          const wEnd = parseTimestampMs(readXmlAttr(spanAttrs, "end") ?? "") ?? endMs;
          words.push({
            startMs: wStart,
            endMs: Math.max(wStart, wEnd),
            text: spanText,
            spaceBefore: words.length > 0 && /\s/u.test(between),
          });
        }
        pushPlain(inner.slice(cursor));
      }

      const text =
        words.length > 0
          ? words.map((w, i) => (i > 0 && w.spaceBefore ? " " : "") + w.text).join("")
          : decodeXmlEntities(inner.replace(/<[^>]+>/gu, ""))
              .replace(/\s+/gu, " ")
              .trim();
      if (!text) continue;
      lines.push({
        startMs,
        endMs: Math.max(startMs, endMs),
        text,
        voice,
        words,
      });
    }

    if (lines.length === 0) return null;
    lines.sort((a, b) => a.startMs - b.startMs);
    return {
      trackId,
      format: "ttml",
      ...(language ? { language } : {}),
      lines,
    };
  }

  const lineTagPattern = /^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/u;
  const wordTagPattern = /<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>([^<]*)/gu;
  const parsedEntries: Array<{
    readonly startMs: number;
    readonly text: string;
    readonly words: Array<{
      readonly startMs: number;
      readonly text: string;
      readonly spaceBefore: boolean;
    }>;
  }> = [];

  for (const rawLine of trimmed.split(/\r?\n/u)) {
    const match = lineTagPattern.exec(rawLine.trim());
    if (match === null) continue;
    const startMs = parseLrcTimestampMs(match[1] ?? "0", match[2] ?? "0", match[3] ?? "0");
    const rest = match[4] ?? "";
    const words: Array<{
      readonly startMs: number;
      readonly text: string;
      readonly spaceBefore: boolean;
    }> = [];
    let pendingSpace = false;
    let sawWord = false;
    for (const wordMatch of rest.matchAll(wordTagPattern)) {
      if (!sawWord) {
        pendingSpace = /\s/u.test(rest.slice(0, wordMatch.index ?? 0));
        sawWord = true;
      }
      const rawText = wordMatch[4] ?? "";
      const leadingSpace = /^\s/u.test(rawText);
      const trailingSpace = /\s$/u.test(rawText);
      const text = rawText.replace(/\s+/gu, " ").trim();
      const wStart = parseLrcTimestampMs(
        wordMatch[1] ?? "0",
        wordMatch[2] ?? "0",
        wordMatch[3] ?? "0",
      );
      if (text.length > 0) {
        words.push({
          startMs: wStart,
          text,
          spaceBefore: words.length === 0 ? false : pendingSpace || leadingSpace,
        });
      }
      pendingSpace = trailingSpace || (text.length === 0 && /\s/u.test(rawText));
    }
    const plainText = rest
      .replace(/<[^>]+>/gu, "")
      .replace(/\s+/gu, " ")
      .trim();
    if (!plainText && words.length === 0) continue;
    parsedEntries.push({
      startMs,
      text:
        words.length > 0
          ? words.map((w, i) => (i > 0 && w.spaceBefore ? " " : "") + w.text).join("")
          : plainText,
      words,
    });
  }

  if (parsedEntries.length > 0) {
    parsedEntries.sort((a, b) => a.startMs - b.startMs);
    const hasWords = parsedEntries.some((entry) => entry.words.length > 0);
    const format: LyricsFormat = normalizedHint === "elrc" || hasWords ? "elrc" : "lrc";
    const lines: Array<LyricLine> = parsedEntries.map((entry, idx) => {
      const nextStart = parsedEntries[idx + 1]?.startMs;
      const lineEnd =
        nextStart !== undefined && nextStart > entry.startMs ? nextStart : entry.startMs + 3_000;
      const words: Array<LyricWord> = entry.words.map((word, wIdx) => {
        const nextWord = entry.words[wIdx + 1];
        const wEnd =
          nextWord !== undefined && nextWord.startMs >= word.startMs ? nextWord.startMs : lineEnd;
        return {
          startMs: word.startMs,
          endMs: Math.max(word.startMs, wEnd),
          text: word.text,
          spaceBefore: word.spaceBefore,
        };
      });
      return {
        startMs: entry.startMs,
        endMs: lineEnd,
        text: entry.text,
        voice: "lead",
        words,
      };
    });
    return { trackId, format, lines };
  }

  const plainLines: Array<LyricLine> = trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((text) => ({ startMs: 0, endMs: 0, text, voice: "lead", words: [] }));
  return plainLines.length > 0 ? { trackId, format: "plain", lines: plainLines } : null;
};

interface DirectoryPickerWindow {
  readonly showDirectoryPicker?: (options?: {
    readonly mode?: "read" | "readwrite";
  }) => Promise<FileSystemDirectoryHandle>;
}

export const supportsDirectoryPicker = (): boolean =>
  typeof window !== "undefined" &&
  typeof (window as unknown as DirectoryPickerWindow).showDirectoryPicker === "function";

export const createBoundedRunner = (limit: number): (<T>(task: () => Promise<T>) => Promise<T>) => {
  let active = 0;
  const waiting: Array<(() => void) | undefined> = [];
  let head = 0;
  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
  };
  const release = (): void => {
    if (head < waiting.length) {
      const next = waiting[head];
      waiting[head] = undefined;
      head += 1;
      if (head === waiting.length) {
        waiting.length = 0;
        head = 0;
      } else if (head >= 64 && head * 2 >= waiting.length) {
        waiting.splice(0, head);
        head = 0;
      }
      next?.();
    } else {
      active -= 1;
    }
  };
  return async <T>(task: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  };
};

const directoryListRunner = createBoundedRunner(DIRECTORY_WALK_CONCURRENCY);

interface CollectedDirectoryFile {
  readonly handle: FileSystemFileHandle;
  readonly rel: string;
}

type DirectoryEntryPlan =
  | { readonly kind: "file"; readonly handle: FileSystemFileHandle; readonly rel: string }
  | {
      readonly kind: "directory";
      readonly handle: FileSystemDirectoryHandle;
      readonly rel: string;
    };

const collectDirectoryFiles = async (
  dir: FileSystemDirectoryHandle,
  prefix: string,
): Promise<Array<CollectedDirectoryFile>> => {
  const entriesFn = (
    dir as FileSystemDirectoryHandle & {
      entries?: () => AsyncIterable<[string, FileSystemHandle]>;
    }
  ).entries;
  if (typeof entriesFn !== "function") return [];
  const plan = await directoryListRunner(async () => {
    const entries: Array<DirectoryEntryPlan> = [];
    for await (const [name, handle] of entriesFn.call(dir)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === "file") {
        const ext = fileExtension(name);
        if (SUPPORTED_AUDIO_EXTENSIONS.has(ext) || SUPPORTED_LYRICS_EXTENSIONS.has(ext)) {
          entries.push({ kind: "file", handle: handle as FileSystemFileHandle, rel });
        }
      } else if (handle.kind === "directory") {
        entries.push({ kind: "directory", handle: handle as FileSystemDirectoryHandle, rel });
      }
    }
    return entries;
  });
  const nested = await Promise.all(
    plan.map(async (entry) =>
      entry.kind === "file"
        ? [{ handle: entry.handle, rel: entry.rel }]
        : await collectDirectoryFiles(entry.handle, entry.rel),
    ),
  );
  const out: Array<CollectedDirectoryFile> = [];
  for (const part of nested) out.push(...part);
  return out;
};

export const pickLocalDirectoryFiles = async (): Promise<ReadonlyArray<LocalFileInput> | null> => {
  if (!supportsDirectoryPicker()) return null;
  const picker = (window as unknown as DirectoryPickerWindow).showDirectoryPicker!;
  const root = await picker({ mode: "read" });
  const collected = await collectDirectoryFiles(root, root.name || "");
  const filesByIndex = new Array<LocalFileInput | undefined>(collected.length);
  let nextIndex = 0;
  const readFiles = async (): Promise<void> => {
    while (nextIndex < collected.length) {
      const index = nextIndex;
      nextIndex += 1;
      const entry = collected[index]!;
      try {
        const file = await entry.handle.getFile();
        filesByIndex[index] = { file, relativePath: entry.rel };
      } catch {
        // Skip unreadable files.
      }
    }
  };
  const workerCount = Math.min(GET_FILE_CONCURRENCY, collected.length);
  await Promise.all(Array.from({ length: workerCount }, () => readFiles()));
  return filesByIndex.filter((item): item is LocalFileInput => item !== undefined);
};

const fileExtension = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
};

const stripExtension = (pathOrName: string): string => {
  const lastSlash = pathOrName.lastIndexOf("/");
  const dot = pathOrName.lastIndexOf(".");
  if (dot > lastSlash + 1) return pathOrName.slice(0, dot);
  return pathOrName;
};

const normalizeMatchKey = (value: string): string => value.normalize("NFC").toLowerCase().trim();

const fileSkipKey = (
  dirBaseKey: string,
  fileName: string,
  sizeBytes: number,
  updatedAtMs: number,
): string => `${dirBaseKey}\0${fileName}\0${sizeBytes}\0${updatedAtMs}`;

const audioMimeForCodec = (codec: AudioCodec, fileType?: string): string => {
  if (fileType && fileType.startsWith("audio/")) return fileType;
  switch (codec) {
    case "flac":
      return "audio/flac";
    case "mp3":
      return "audio/mpeg";
    case "aac":
    case "alac":
      return "audio/mp4";
    case "opus":
      return "audio/ogg";
    case "wav":
      return "audio/wav";
  }
};

const readLsJson = (key: string): unknown => {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
};

const writeLsJson = (key: string, value: unknown): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private browsing can disable localStorage.
  }
};

interface PendingIdbWrite {
  readonly storeName: string;
  readonly value: unknown;
}

export class LocalLibrary {
  private static readonly META_FLUSH_DEBOUNCE_MS = 250;
  private readonly memoryTracks = new Map<TrackId, LocalTrackRecord>();
  private tracksLoaded = false;
  private readonly memoryCovers = new Map<string, StoredCoverRecord>();
  private readonly memoryAudio = new Map<string, StoredAudioBlobRecord>();
  private readonly memoryLyrics = new LruCache<TrackId, LyricsDocument>(LYRICS_CACHE_MAX_ENTRIES);
  private readonly memoryMeta = new Map<string, unknown>();
  private readonly pendingMetaWrites = new Map<
    string,
    { readonly lsKey: string; readonly value: unknown }
  >();
  private metaFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private metaFlushChain: Promise<void> = Promise.resolve();
  private readonly coverUrlCache = new Map<string, CoverUrlCacheEntry>();
  private coverCacheBytes = 0;
  private coverUrlCacheBytes = 0;
  private opfsDirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const request = indexedDB.open(IDB_NAME, IDB_VERSION);
        request.addEventListener(
          "upgradeneeded",
          () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_TRACKS)) {
              db.createObjectStore(STORE_TRACKS, { keyPath: "id" });
            }
            if (!db.objectStoreNames.contains(STORE_COVERS)) {
              db.createObjectStore(STORE_COVERS, { keyPath: "hash" });
            }
            if (!db.objectStoreNames.contains(STORE_AUDIO_BLOBS)) {
              db.createObjectStore(STORE_AUDIO_BLOBS, { keyPath: "trackId" });
            }
            if (!db.objectStoreNames.contains(STORE_LYRICS)) {
              db.createObjectStore(STORE_LYRICS, { keyPath: "trackId" });
            }
            if (!db.objectStoreNames.contains(STORE_META)) {
              db.createObjectStore(STORE_META, { keyPath: "key" });
            }
          },
          { once: true },
        );
        request.addEventListener("success", () => resolve(request.result), { once: true });
        request.addEventListener("error", () => resolve(null), { once: true });
        request.addEventListener("blocked", () => resolve(null), { once: true });
      } catch {
        resolve(null);
      }
    });
  }

  private async idbRead<T>(
    storeName: string,
    run: (store: IDBObjectStore) => IDBRequest,
    fallback: T,
    mapResult: (result: unknown) => T,
  ): Promise<T> {
    const db = await this.openDb();
    if (db === null) return fallback;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readonly");
        const req = run(tx.objectStore(storeName));
        req.addEventListener("success", () => resolve(mapResult(req.result)), { once: true });
        req.addEventListener("error", () => resolve(fallback), { once: true });
        tx.addEventListener("complete", () => db.close(), { once: true });
        tx.addEventListener(
          "abort",
          () => {
            db.close();
            resolve(fallback);
          },
          { once: true },
        );
      } catch {
        db.close();
        resolve(fallback);
      }
    });
  }

  private async idbWrite(
    storeName: string,
    run: (store: IDBObjectStore) => void,
    failureMessage: string,
  ): Promise<boolean> {
    const db = await this.openDb();
    if (db === null) return false;
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(storeName, "readwrite");
        run(tx.objectStore(storeName));
        tx.addEventListener(
          "complete",
          () => {
            db.close();
            resolve(true);
          },
          { once: true },
        );
        tx.addEventListener(
          "error",
          () => {
            db.close();
            reject(new Error(failureMessage));
          },
          { once: true },
        );
        tx.addEventListener(
          "abort",
          () => {
            db.close();
            reject(new Error(failureMessage));
          },
          { once: true },
        );
      } catch (err) {
        db.close();
        reject(err instanceof Error ? err : new Error(failureMessage));
      }
    });
  }

  private idbGet<T>(storeName: string, key: IDBValidKey): Promise<T | null> {
    return this.idbRead<T | null>(
      storeName,
      (store) => store.get(key),
      null,
      (result) => (result as T | undefined) ?? null,
    );
  }

  private idbGetAll<T>(storeName: string): Promise<ReadonlyArray<T> | null> {
    return this.idbRead<ReadonlyArray<T> | null>(
      storeName,
      (store) => store.getAll(),
      null,
      (result) => (Array.isArray(result) ? (result as ReadonlyArray<T>) : []),
    );
  }

  private idbPut(storeName: string, value: unknown): Promise<boolean> {
    return this.idbWrite(
      storeName,
      (store) => {
        store.put(value);
      },
      "Could not save local library data.",
    );
  }

  private async idbPutBatch(ops: ReadonlyArray<PendingIdbWrite>): Promise<boolean> {
    if (ops.length === 0) return true;
    const db = await this.openDb();
    if (db === null) return false;
    const storeNames = [...new Set(ops.map((op) => op.storeName))];
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(storeNames, "readwrite");
        for (const op of ops) {
          tx.objectStore(op.storeName).put(op.value);
        }
        tx.addEventListener(
          "complete",
          () => {
            db.close();
            resolve(true);
          },
          { once: true },
        );
        tx.addEventListener(
          "error",
          () => {
            db.close();
            reject(new Error("Could not save local library data."));
          },
          { once: true },
        );
        tx.addEventListener(
          "abort",
          () => {
            db.close();
            reject(new Error("Could not save local library data."));
          },
          { once: true },
        );
      } catch (err) {
        db.close();
        reject(err instanceof Error ? err : new Error("Could not save local library data."));
      }
    });
  }

  private async idbDelete(storeName: string, key: IDBValidKey): Promise<boolean> {
    try {
      return await this.idbWrite(
        storeName,
        (store) => {
          store.delete(key);
        },
        "Could not delete local library data.",
      );
    } catch {
      return false;
    }
  }

  private getOpfsDir(): Promise<FileSystemDirectoryHandle | null> {
    if (this.opfsDirPromise !== null) return this.opfsDirPromise;
    this.opfsDirPromise = (async () => {
      if (
        typeof navigator === "undefined" ||
        navigator.storage === undefined ||
        typeof navigator.storage.getDirectory !== "function"
      ) {
        return null;
      }
      try {
        const root = await navigator.storage.getDirectory();
        return await root.getDirectoryHandle(OPFS_AUDIO_DIR, { create: true });
      } catch {
        return null;
      }
    })();
    return this.opfsDirPromise;
  }

  private opfsFileName(trackId: string): string {
    return `${trackId.replace(/[^a-zA-Z0-9_-]/gu, "_")}.bin`;
  }

  private revokeCoverUrl(hash: string): void {
    const entry = this.coverUrlCache.get(hash);
    if (entry === undefined) return;
    this.coverUrlCache.delete(hash);
    this.coverUrlCacheBytes -= entry.bytes;
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(entry.url);
    }
  }

  private evictCoverUrlCache(): void {
    while (
      this.coverUrlCache.size > COVER_CACHE_MAX_ENTRIES ||
      this.coverUrlCacheBytes > COVER_CACHE_MAX_BYTES
    ) {
      const oldest = this.coverUrlCache.keys().next().value;
      if (oldest === undefined) break;
      this.revokeCoverUrl(oldest);
    }
  }

  private evictMemoryCovers(): void {
    while (
      this.memoryCovers.size > COVER_CACHE_MAX_ENTRIES ||
      this.coverCacheBytes > COVER_CACHE_MAX_BYTES
    ) {
      const oldest = this.memoryCovers.entries().next().value;
      if (oldest === undefined) break;
      const [hash, record] = oldest;
      this.memoryCovers.delete(hash);
      this.coverCacheBytes -= record.bytes.byteLength;
      this.revokeCoverUrl(hash);
    }
  }

  private touchMemoryCover(hash: string): StoredCoverRecord | undefined {
    const record = this.memoryCovers.get(hash);
    if (record === undefined) return undefined;
    this.memoryCovers.delete(hash);
    this.memoryCovers.set(hash, record);
    return record;
  }

  private setMemoryCover(record: StoredCoverRecord): void {
    const existing = this.memoryCovers.get(record.hash);
    if (existing !== undefined) {
      this.memoryCovers.delete(record.hash);
      this.coverCacheBytes -= existing.bytes.byteLength;
      if (existing.bytes !== record.bytes) this.revokeCoverUrl(record.hash);
    }
    this.memoryCovers.set(record.hash, record);
    this.coverCacheBytes += record.bytes.byteLength;
    this.evictMemoryCovers();
  }

  private rememberCover(record: StoredCoverRecord): void {
    this.setMemoryCover(record);
    if (this.memoryCovers.has(record.hash)) {
      this.cacheCoverObjectUrl(record.hash, record.mimeType, record.bytes);
    }
  }

  private cacheCoverObjectUrl(hash: string, mimeType: string, bytes: ArrayBuffer): void {
    const existing = this.coverUrlCache.get(hash);
    if (existing !== undefined) {
      this.coverUrlCache.delete(hash);
      this.coverUrlCache.set(hash, existing);
      return;
    }
    if (
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function" ||
      typeof Blob === "undefined"
    ) {
      return;
    }
    try {
      const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
      const entry: CoverUrlCacheEntry = { url, bytes: bytes.byteLength };
      this.coverUrlCache.set(hash, entry);
      this.coverUrlCacheBytes += entry.bytes;
      this.evictCoverUrlCache();
    } catch {
      // Ignore environments without Blob/URL support.
    }
  }

  getCoverObjectUrl(coverHash: string | undefined): string | undefined {
    if (!coverHash) return undefined;
    const entry = this.coverUrlCache.get(coverHash);
    if (entry === undefined) return undefined;
    this.coverUrlCache.delete(coverHash);
    this.coverUrlCache.set(coverHash, entry);
    this.touchMemoryCover(coverHash);
    return entry.url;
  }

  private async storeAudioBytes(
    trackId: TrackId,
    mimeType: string,
    buffer: ArrayBuffer,
    pendingWrites: Array<PendingIdbWrite>,
  ): Promise<StoredAudioBlobRecord | null> {
    const dir = await this.getOpfsDir();
    if (dir !== null) {
      try {
        const handle = await dir.getFileHandle(this.opfsFileName(trackId), { create: true });
        const writable = await handle.createWritable();
        await writable.write(buffer);
        await writable.close();
        this.memoryAudio.delete(trackId);
        return null;
      } catch {
        // Fall through to IndexedDB Blob storage when OPFS write is unavailable.
      }
    }
    const record: StoredAudioBlobRecord = { trackId, mimeType, bytes: buffer };
    pendingWrites.push({ storeName: STORE_AUDIO_BLOBS, value: record });
    return record;
  }

  async readAudioBlob(trackId: TrackId): Promise<Blob | null> {
    const meta =
      this.memoryTracks.get(trackId) ??
      (await this.idbGet<{ readonly id: TrackId } & LocalTrackRecord>(STORE_TRACKS, trackId));
    const mimeType = meta?.mimeType || "audio/mpeg";

    const dir = await this.getOpfsDir();
    if (dir !== null) {
      try {
        const handle = await dir.getFileHandle(this.opfsFileName(trackId));
        const file = await handle.getFile();
        if (file.size > 0) return file;
      } catch {
        // Try IDB fallback below.
      }
    }

    const idbRecord = await this.idbGet<StoredAudioBlobRecord>(STORE_AUDIO_BLOBS, trackId);
    if (idbRecord !== null) {
      return new Blob([idbRecord.bytes], { type: idbRecord.mimeType || mimeType });
    }
    const memRecord = this.memoryAudio.get(trackId);
    if (memRecord !== undefined) {
      return new Blob([memRecord.bytes], { type: memRecord.mimeType || mimeType });
    }
    return null;
  }

  async readCoverBlob(coverHash: string): Promise<Blob | null> {
    const mem = this.touchMemoryCover(coverHash);
    if (mem !== undefined) {
      this.cacheCoverObjectUrl(coverHash, mem.mimeType, mem.bytes);
      return new Blob([mem.bytes], { type: mem.mimeType });
    }
    const idb = await this.idbGet<StoredCoverRecord>(STORE_COVERS, coverHash);
    if (idb !== null) {
      this.rememberCover(idb);
      return new Blob([idb.bytes], { type: idb.mimeType });
    }
    return null;
  }

  async readLyrics(trackId: TrackId): Promise<LyricsDocument | null> {
    const mem = this.memoryLyrics.get(trackId);
    if (mem !== undefined) return mem;
    const idb = await this.idbGet<StoredLyricsRecord>(STORE_LYRICS, trackId);
    if (idb !== null) {
      this.memoryLyrics.set(trackId, idb.document);
      return idb.document;
    }
    return null;
  }

  async loadTracks(): Promise<ReadonlyArray<Track>> {
    if (!this.tracksLoaded) {
      const stored = await this.idbGetAll<{ readonly id: TrackId } & LocalTrackRecord>(
        STORE_TRACKS,
      );
      if (stored !== null) {
        for (const item of stored) {
          if (!item?.track?.id) continue;
          this.memoryTracks.set(item.track.id, item);
        }
        this.tracksLoaded = true;
      }
    }
    return [...this.memoryTracks.values()]
      .sort((a, b) => b.addedAtMs - a.addedAtMs || a.track.id.localeCompare(b.track.id))
      .map((record) => record.track);
  }

  async importFiles(
    input: FileList | ReadonlyArray<File | LocalFileInput>,
    nowMs = Date.now(),
  ): Promise<LocalImportResult> {
    const rawItems: Array<LocalFileInput> = [];
    if ("length" in input && !Array.isArray(input)) {
      const fileList = input as FileList;
      for (let i = 0; i < fileList.length; i += 1) {
        const file = fileList.item(i);
        if (file !== null) rawItems.push({ file });
      }
    } else {
      for (const item of input as ReadonlyArray<File | LocalFileInput>) {
        if ("file" in item) rawItems.push(item);
        else {
          const rel = (item as File & { readonly webkitRelativePath?: string }).webkitRelativePath;
          rawItems.push(rel ? { file: item, relativePath: rel } : { file: item });
        }
      }
    }

    const lyricsByDirBase = new Map<string, { readonly ext: string; readonly file: File }>();
    const lyricsByBase = new Map<string, { readonly ext: string; readonly file: File }>();
    const audioItems: Array<{
      readonly file: File;
      readonly relativePath?: string;
      readonly codec: AudioCodec;
      readonly baseKey: string;
      readonly dirBaseKey: string;
    }> = [];

    const lyricsPriority = (ext: string): number => (ext === ".ttml" ? 3 : ext === ".elrc" ? 2 : 1);

    let skippedCount = 0;
    for (const entry of rawItems) {
      const file = entry.file;
      const rel =
        entry.relativePath ??
        ((file as File & { readonly webkitRelativePath?: string }).webkitRelativePath || undefined);
      const ext = fileExtension(file.name);
      const baseKey = normalizeMatchKey(stripExtension(file.name));
      const dirBaseKey = normalizeMatchKey(stripExtension(rel ?? file.name));

      if (SUPPORTED_LYRICS_EXTENSIONS.has(ext)) {
        const existingDir = lyricsByDirBase.get(dirBaseKey);
        if (!existingDir || lyricsPriority(ext) > lyricsPriority(existingDir.ext)) {
          lyricsByDirBase.set(dirBaseKey, { ext, file });
        }
        const existingBase = lyricsByBase.get(baseKey);
        if (!existingBase || lyricsPriority(ext) > lyricsPriority(existingBase.ext)) {
          lyricsByBase.set(baseKey, { ext, file });
        }
        continue;
      }

      const codec = SUPPORTED_AUDIO_EXTENSIONS.get(ext);
      if (codec !== undefined) {
        audioItems.push({
          file,
          ...(rel !== undefined ? { relativePath: rel } : {}),
          codec,
          baseKey,
          dirBaseKey,
        });
      } else {
        skippedCount += 1;
      }
    }

    const importedTracks: Array<Track> = [];
    const matchedLyricsKeys = new Set<string>();
    const pendingWrites: Array<PendingIdbWrite> = [];
    const pendingAudioRecords = new Map<TrackId, StoredAudioBlobRecord>();
    const queuedCoverHashes = new Set<string>();
    const existingByKey = new Map<string, LocalTrackRecord>();
    if (audioItems.length > 0) {
      for (const record of this.memoryTracks.values()) {
        existingByKey.set(
          fileSkipKey(
            record.dirBaseKey,
            record.fileName,
            record.track.sizeBytes,
            record.track.updatedAtMs,
          ),
          record,
        );
      }
    }
    let updatedLyricsCount = 0;

    for (let idx = 0; idx < audioItems.length; idx += 1) {
      const item = audioItems[idx]!;
      const sidecar =
        lyricsByDirBase.get(item.dirBaseKey) ?? lyricsByBase.get(item.baseKey) ?? null;
      const existingRecord =
        item.file.lastModified > 0
          ? existingByKey.get(
              fileSkipKey(item.dirBaseKey, item.file.name, item.file.size, item.file.lastModified),
            )
          : undefined;
      if (existingRecord !== undefined) {
        if (sidecar !== null) {
          matchedLyricsKeys.add(item.dirBaseKey);
          matchedLyricsKeys.add(item.baseKey);
          matchedLyricsKeys.add(existingRecord.dirBaseKey);
          matchedLyricsKeys.add(existingRecord.baseKey);
        }
        let existingTrack = existingRecord.track;
        if (!existingTrack.hasLyrics && sidecar !== null) {
          const rawLyrics = await sidecar.file.text();
          const lyricsDoc = parseLocalLyricsDocument(existingTrack.id, rawLyrics, sidecar.ext);
          if (lyricsDoc !== null) {
            this.memoryLyrics.set(existingTrack.id, lyricsDoc);
            await this.idbPut(STORE_LYRICS, {
              trackId: existingTrack.id,
              document: lyricsDoc,
            });
            existingTrack = {
              ...existingTrack,
              hasLyrics: true,
              lyricsFormat: lyricsDoc.format,
            };
            const updatedRecord: LocalTrackRecord = {
              ...existingRecord,
              track: existingTrack,
            };
            this.memoryTracks.set(existingTrack.id, updatedRecord);
            await this.idbPut(STORE_TRACKS, { id: existingTrack.id, ...updatedRecord });
            updatedLyricsCount += 1;
          }
        }
        importedTracks.push(existingTrack);
        continue;
      }

      const arrayBuffer = await item.file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      const trackHash = await sha256Hex(bytes);
      const trackId = `local_${trackHash.slice(0, 24)}` as TrackId;
      const meta = extractAudioMetadata(bytes, item.file.name, item.codec, item.relativePath);
      const mimeType = audioMimeForCodec(meta.codec ?? item.codec, item.file.type);

      let coverHash: string | undefined;
      if (meta.cover !== undefined && meta.cover.data.length > 0) {
        const covDigest = await sha256Hex(meta.cover.data);
        coverHash = `local_cov_${covDigest.slice(0, 24)}`;
        if (!queuedCoverHashes.has(coverHash)) {
          queuedCoverHashes.add(coverHash);
          const covBytes = meta.cover.data.buffer.slice(
            meta.cover.data.byteOffset,
            meta.cover.data.byteOffset + meta.cover.data.byteLength,
          ) as ArrayBuffer;
          const coverRecord: StoredCoverRecord = {
            hash: coverHash,
            mimeType: meta.cover.mimeType,
            bytes: covBytes,
          };
          this.rememberCover(coverRecord);
          pendingWrites.push({
            storeName: STORE_COVERS,
            value: coverRecord,
          });
        }
      }

      let lyricsDoc: LyricsDocument | null = null;
      if (sidecar !== null) {
        matchedLyricsKeys.add(item.dirBaseKey);
        matchedLyricsKeys.add(item.baseKey);
        const rawLyrics = await sidecar.file.text();
        lyricsDoc = parseLocalLyricsDocument(trackId, rawLyrics, sidecar.ext);
      } else if (meta.embeddedLyrics !== undefined) {
        lyricsDoc = parseLocalLyricsDocument(trackId, meta.embeddedLyrics);
      }

      const addedAtMs = Math.round(
        item.file.lastModified > 0 ? item.file.lastModified : nowMs + idx,
      );
      const track: Track = {
        id: trackId,
        title: meta.title || item.file.name,
        artist: meta.artist || "Unknown Artist",
        artists: meta.artists.length > 0 ? meta.artists : [meta.artist || "Unknown Artist"],
        album: meta.album || "Local Library",
        ...(meta.trackNumber !== undefined ? { trackNumber: meta.trackNumber } : {}),
        ...(meta.discNumber !== undefined ? { discNumber: meta.discNumber } : {}),
        durationMs: Math.max(0, Math.round(meta.durationMs)),
        sizeBytes: bytes.byteLength,
        ...(meta.sampleRateHz !== undefined ? { sampleRateHz: meta.sampleRateHz } : {}),
        ...(meta.bitDepth !== undefined ? { bitDepth: meta.bitDepth } : {}),
        ...(meta.bitrateKbps !== undefined ? { bitrateKbps: meta.bitrateKbps } : {}),
        codec: meta.codec ?? item.codec,
        ...(meta.replayGainTrackDb !== undefined
          ? { replayGainTrackDb: meta.replayGainTrackDb }
          : {}),
        ...(meta.replayGainAlbumDb !== undefined
          ? { replayGainAlbumDb: meta.replayGainAlbumDb }
          : {}),
        ...(meta.replayGainTrackPeak !== undefined
          ? { replayGainTrackPeak: meta.replayGainTrackPeak }
          : {}),
        ...(meta.replayGainAlbumPeak !== undefined
          ? { replayGainAlbumPeak: meta.replayGainAlbumPeak }
          : {}),
        hasLyrics: lyricsDoc !== null,
        ...(lyricsDoc !== null ? { lyricsFormat: lyricsDoc.format } : {}),
        ...(coverHash !== undefined ? { coverHash } : {}),
        updatedAtMs: addedAtMs,
        audioUpdatedAtMs: addedAtMs,
      };

      const pendingAudio = await this.storeAudioBytes(
        trackId,
        mimeType,
        arrayBuffer,
        pendingWrites,
      );
      if (pendingAudio !== null) {
        pendingAudioRecords.set(trackId, pendingAudio);
      }
      if (lyricsDoc !== null) {
        this.memoryLyrics.set(trackId, lyricsDoc);
        pendingWrites.push({
          storeName: STORE_LYRICS,
          value: { trackId, document: lyricsDoc },
        });
      }
      const trackRecord: LocalTrackRecord = {
        track,
        fileName: item.file.name,
        baseKey: item.baseKey,
        dirBaseKey: item.dirBaseKey,
        mimeType,
        addedAtMs: nowMs + idx,
      };
      this.memoryTracks.set(trackId, trackRecord);
      existingByKey.set(
        fileSkipKey(
          trackRecord.dirBaseKey,
          trackRecord.fileName,
          track.sizeBytes,
          track.updatedAtMs,
        ),
        trackRecord,
      );
      pendingWrites.push({ storeName: STORE_TRACKS, value: { id: trackId, ...trackRecord } });
      importedTracks.push(track);
    }

    if (lyricsByBase.size > 0 && this.memoryTracks.size > 0) {
      for (const record of this.memoryTracks.values()) {
        if (matchedLyricsKeys.has(record.dirBaseKey) || matchedLyricsKeys.has(record.baseKey)) {
          continue;
        }
        const sidecar =
          lyricsByDirBase.get(record.dirBaseKey) ?? lyricsByBase.get(record.baseKey) ?? null;
        if (sidecar === null) continue;
        const rawLyrics = await sidecar.file.text();
        const lyricsDoc = parseLocalLyricsDocument(record.track.id, rawLyrics, sidecar.ext);
        if (lyricsDoc === null) continue;
        this.memoryLyrics.set(record.track.id, lyricsDoc);
        pendingWrites.push({
          storeName: STORE_LYRICS,
          value: { trackId: record.track.id, document: lyricsDoc },
        });
        const updatedTrack: Track = {
          ...record.track,
          hasLyrics: true,
          lyricsFormat: lyricsDoc.format,
        };
        const updatedRecord: LocalTrackRecord = { ...record, track: updatedTrack };
        this.memoryTracks.set(record.track.id, updatedRecord);
        pendingWrites.push({
          storeName: STORE_TRACKS,
          value: { id: record.track.id, ...updatedRecord },
        });
        updatedLyricsCount += 1;
      }
    }

    let persisted = false;
    try {
      persisted = await this.idbPutBatch(pendingWrites);
    } catch {
      persisted = false;
    }
    for (const [trackId, record] of pendingAudioRecords) {
      if (persisted) {
        this.memoryAudio.delete(trackId);
      } else {
        this.memoryAudio.set(trackId, record);
      }
    }
    this.tracksLoaded = true;
    return { importedTracks, skippedCount, updatedLyricsCount };
  }

  async removeTrack(trackId: TrackId): Promise<void> {
    const existing = this.memoryTracks.get(trackId);
    const removedCoverHash = existing?.track.coverHash;
    this.memoryTracks.delete(trackId);
    this.memoryAudio.delete(trackId);
    this.memoryLyrics.delete(trackId);
    await Promise.all([
      this.idbDelete(STORE_TRACKS, trackId),
      this.idbDelete(STORE_AUDIO_BLOBS, trackId),
      this.idbDelete(STORE_LYRICS, trackId),
      (async () => {
        const dir = await this.getOpfsDir();
        if (dir !== null) {
          await dir.removeEntry(this.opfsFileName(trackId)).catch(() => undefined);
        }
      })(),
    ]);

    if (removedCoverHash) {
      let stillUsed = false;
      for (const rec of this.memoryTracks.values()) {
        if (rec.track.coverHash === removedCoverHash) {
          stillUsed = true;
          break;
        }
      }
      if (!stillUsed) {
        const removedCover = this.memoryCovers.get(removedCoverHash);
        if (removedCover !== undefined) {
          this.memoryCovers.delete(removedCoverHash);
          this.coverCacheBytes -= removedCover.bytes.byteLength;
        }
        this.revokeCoverUrl(removedCoverHash);
        await this.idbDelete(STORE_COVERS, removedCoverHash);
      }
    }
    this.tracksLoaded = true;
  }

  private async readMeta<T>(key: string, lsKey: string): Promise<T | null> {
    if (this.memoryMeta.has(key)) {
      return this.memoryMeta.get(key) as T;
    }
    const idb = await this.idbGet<{ readonly key: string; readonly value: T }>(STORE_META, key);
    if (idb !== null && idb.value !== undefined) {
      if (!this.memoryMeta.has(key)) this.memoryMeta.set(key, idb.value);
      return this.memoryMeta.get(key) as T;
    }
    if (this.memoryMeta.has(key)) {
      return this.memoryMeta.get(key) as T;
    }
    const ls = readLsJson(lsKey);
    if (ls !== null) {
      this.memoryMeta.set(key, ls);
      return ls as T;
    }
    return null;
  }

  private writeMeta(key: string, lsKey: string, value: unknown): Promise<void> {
    this.memoryMeta.set(key, value);
    this.pendingMetaWrites.set(key, { lsKey, value });
    this.scheduleMetaFlush();
    return Promise.resolve();
  }

  private scheduleMetaFlush(): void {
    if (this.metaFlushTimer !== undefined) return;
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      this.metaFlushTimer = undefined;
      void this.flushMeta();
    }, LocalLibrary.META_FLUSH_DEBOUNCE_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.metaFlushTimer = timer;
  }

  dispose(): void {
    if (this.metaFlushTimer !== undefined) {
      clearTimeout(this.metaFlushTimer);
      this.metaFlushTimer = undefined;
    }
    this.pendingMetaWrites.clear();
  }

  async flushMeta(): Promise<void> {
    if (this.metaFlushTimer !== undefined) {
      clearTimeout(this.metaFlushTimer);
      this.metaFlushTimer = undefined;
    }
    const run = this.metaFlushChain.then(async () => {
      if (this.pendingMetaWrites.size === 0) return;
      const entries = [...this.pendingMetaWrites.entries()];
      this.pendingMetaWrites.clear();
      for (const [, entry] of entries) {
        writeLsJson(entry.lsKey, entry.value);
      }
      try {
        await this.idbPutBatch(
          entries.map(([key, entry]) => ({
            storeName: STORE_META,
            value: { key, value: entry.value },
          })),
        );
      } catch {
        for (const [key, entry] of entries) {
          if (!this.pendingMetaWrites.has(key)) this.pendingMetaWrites.set(key, entry);
        }
        this.scheduleMetaFlush();
      }
    });
    this.metaFlushChain = run.catch(() => undefined);
    await run;
  }

  async loadLocalFavorites(): Promise<{
    readonly trackIds: ReadonlyArray<TrackId>;
    readonly addedAtMs: ReadonlyMap<TrackId, number>;
  }> {
    const raw = await this.readMeta<unknown>(META_KEY_FAVORITES, LS_FAVORITES_KEY);
    const trackIds: Array<TrackId> = [];
    const addedAtMs = new Map<TrackId, number>();
    if (Predicate.isObject(raw) && Array.isArray(raw.trackIds)) {
      for (const id of raw.trackIds) {
        if (isNonEmptyString(id) && isLocalTrackId(id)) {
          trackIds.push(id as TrackId);
        }
      }
      if (Predicate.isObject(raw.addedAtMs)) {
        for (const [id, ts] of Object.entries(raw.addedAtMs)) {
          if (isLocalTrackId(id) && typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
            addedAtMs.set(id as TrackId, Math.round(ts));
          }
        }
      }
    }
    return { trackIds, addedAtMs };
  }

  async setLocalFavorite(trackId: TrackId, favorite: boolean, nowMs = Date.now()): Promise<void> {
    const current = await this.loadLocalFavorites();
    const nextIds = favorite
      ? [trackId, ...current.trackIds.filter((id) => id !== trackId)]
      : current.trackIds.filter((id) => id !== trackId);
    const nextAdded: Record<string, number> = {};
    for (const [id, ts] of current.addedAtMs) {
      if (id !== trackId) nextAdded[id] = ts;
    }
    if (favorite) {
      nextAdded[trackId] = Math.round(nowMs);
    }
    const payload: StoredFavoritesPayload = { trackIds: nextIds, addedAtMs: nextAdded };
    await this.writeMeta(META_KEY_FAVORITES, LS_FAVORITES_KEY, payload);
  }

  async loadLocalMemories(): Promise<ReadonlyArray<MusicMemory>> {
    const raw = await this.readMeta<unknown>(META_KEY_MEMORIES, LS_MEMORIES_KEY);
    if (!Array.isArray(raw)) return [];
    const out: Array<MusicMemory> = [];
    for (const item of raw) {
      if (
        Predicate.isObject(item) &&
        isNonEmptyString(item.id) &&
        isNonEmptyString(item.recognizedTitle) &&
        isNonEmptyString(item.recognizedArtist) &&
        isInt(item.heardAtMs) &&
        (item.source === "listen" || item.source === "playback")
      ) {
        out.push({
          id: item.id as MemoryId,
          userId: (isNonEmptyString(item.userId) ? item.userId : LOCAL_USER_ID) as UserId,
          ...(isNonEmptyString(item.trackId) ? { trackId: item.trackId as TrackId } : {}),
          recognizedTitle: item.recognizedTitle,
          recognizedArtist: item.recognizedArtist,
          heardAtMs: item.heardAtMs,
          ...(isNonEmptyString(item.placeLabel) ? { placeLabel: item.placeLabel } : {}),
          ...(typeof item.note === "string" && item.note.length > 0 ? { note: item.note } : {}),
          source: item.source,
        });
      }
    }
    return out;
  }

  async saveLocalMemory(input: CreateMusicMemoryInput, nowMs = Date.now()): Promise<MusicMemory> {
    const current = await this.loadLocalMemories();
    const idSeed =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().replaceAll("-", "").slice(0, 16)
        : `${Math.round(nowMs)}_${current.length + 1}`;
    const memory: MusicMemory = {
      id: `local_mem_${idSeed}` as MemoryId,
      userId: LOCAL_USER_ID,
      ...(input.trackId !== undefined ? { trackId: input.trackId } : {}),
      recognizedTitle: input.recognizedTitle,
      recognizedArtist: input.recognizedArtist,
      heardAtMs: input.heardAtMs ?? Math.round(nowMs),
      ...(input.placeLabel ? { placeLabel: input.placeLabel } : {}),
      ...(input.note ? { note: input.note } : {}),
      source: input.source ?? "playback",
    };
    await this.writeMeta(META_KEY_MEMORIES, LS_MEMORIES_KEY, [memory, ...current]);
    return memory;
  }

  async deleteLocalMemory(id: MemoryId): Promise<boolean> {
    const current = await this.loadLocalMemories();
    const next = current.filter((item) => item.id !== id);
    if (next.length === current.length) return false;
    await this.writeMeta(META_KEY_MEMORIES, LS_MEMORIES_KEY, next);
    return true;
  }

  async loadLocalHistory(): Promise<ReadonlyArray<ListeningHistoryEntry>> {
    const raw = await this.readMeta<unknown>(META_KEY_HISTORY, LS_HISTORY_KEY);
    if (!Array.isArray(raw)) return [];
    const out: Array<ListeningHistoryEntry> = [];
    for (const item of raw) {
      if (
        Predicate.isObject(item) &&
        isNonEmptyString(item.trackId) &&
        isInt(item.lastPlayedAtMs) &&
        isInt(item.lastPositionMs) &&
        isInt(item.playCount)
      ) {
        out.push({
          trackId: item.trackId as TrackId,
          lastPlayedAtMs: item.lastPlayedAtMs,
          lastPositionMs: Math.max(0, item.lastPositionMs),
          playCount: Math.max(1, item.playCount),
        });
      }
    }
    return out;
  }

  async recordLocalPlay(
    trackId: TrackId,
    positionMs: number,
    nowMs = Date.now(),
  ): Promise<ListeningHistoryEntry> {
    const current = await this.loadLocalHistory();
    const existing = current.find((entry) => entry.trackId === trackId);
    const updated: ListeningHistoryEntry = {
      trackId,
      lastPlayedAtMs: Math.round(nowMs),
      lastPositionMs: Math.max(0, Math.floor(positionMs)),
      playCount: (existing?.playCount ?? 0) + 1,
    };
    const next = [updated, ...current.filter((entry) => entry.trackId !== trackId)].slice(0, 48);
    await this.writeMeta(META_KEY_HISTORY, LS_HISTORY_KEY, next);
    return updated;
  }
}

export const localLibrary = new LocalLibrary();
