export interface EmbeddedPicture {
  readonly mimeType: string;
  readonly data: Uint8Array;
}

export interface FlacMetadata {
  readonly sampleRateHz: number | undefined;
  readonly bitDepth: number | undefined;
  readonly channels: number | undefined;
  readonly durationMs: number;
  readonly title: string | undefined;
  readonly artist: string | undefined;
  readonly artists: ReadonlyArray<string>;
  readonly album: string | undefined;
  readonly trackNumber: number | undefined;
  readonly discNumber: number | undefined;
  readonly replayGainTrackDb: number | undefined;
  readonly replayGainAlbumDb: number | undefined;
  readonly replayGainTrackPeak: number | undefined;
  readonly replayGainAlbumPeak: number | undefined;
  readonly embeddedLyrics: string | undefined;
  readonly picture: EmbeddedPicture | undefined;
}

const textDecoder = new TextDecoder("utf-8");

const readUint24BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 16) | ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset + 2] ?? 0);

export const isFlacMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x66 &&
  bytes[1] === 0x4c &&
  bytes[2] === 0x61 &&
  bytes[3] === 0x43;

export interface FlacBlockHeader {
  readonly isLast: boolean;
  readonly blockType: number;
  readonly blockLength: number;
}

export const readFlacBlockHeader = (
  bytes: Uint8Array,
  offset: number,
): FlacBlockHeader | undefined => {
  if (offset + 4 > bytes.length) return undefined;
  const header = bytes[offset] ?? 0;
  return {
    isLast: (header & 0x80) !== 0,
    blockType: header & 0x7f,
    blockLength: readUint24BE(bytes, offset + 1),
  };
};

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

export const parsePositiveInt = (raw: unknown): number | undefined => {
  const text =
    typeof raw === "string"
      ? raw
      : typeof raw === "number" && Number.isFinite(raw)
        ? String(raw)
        : undefined;
  if (text === undefined) return undefined;
  const first = text.split("/")[0]?.trim() ?? "";
  const parsed = Number.parseInt(first, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

export const parseReplayGainDb = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(/\s*db\s*$/iu, "").trim();
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export const parseFiniteFloat = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
};

const parseStreamInfo = (
  block: Uint8Array,
): {
  readonly sampleRateHz: number;
  readonly bitDepth: number;
  readonly channels: number;
  readonly durationMs: number;
} => {
  if (block.length < 18) {
    return { sampleRateHz: 0, bitDepth: 0, channels: 0, durationMs: 0 };
  }
  const b10 = block[10] ?? 0;
  const b11 = block[11] ?? 0;
  const b12 = block[12] ?? 0;
  const b13 = block[13] ?? 0;
  const sampleRateHz = (b10 << 12) | (b11 << 4) | (b12 >>> 4);
  const channels = ((b12 >>> 1) & 0x07) + 1;
  const bitDepth = (((b12 & 0x01) << 4) | (b13 >>> 4)) + 1;
  const highSamples = BigInt(b13 & 0x0f);
  const lowSamples = BigInt(readUint32BE(block, 14));
  const totalSamples = Number((highSamples << 32n) | lowSamples);
  const durationMs = sampleRateHz > 0 ? Math.round((totalSamples / sampleRateHz) * 1_000) : 0;
  return { sampleRateHz, bitDepth, channels, durationMs };
};

const EXPLICIT_ARTIST_SPLIT_RE = /\s*;\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/iu;
const AMBIGUOUS_ARTIST_SPLIT_RE = /\s*(?:&|,)\s*/u;

export interface NormalizeArtistsOptions {
  /** Existing artist names (lower-cased) used to safely split credits like "A & B". */
  readonly knownArtists?: ReadonlySet<string>;
}

/**
 * Splits explicit multi-artist delimiters and repeated tag entries into ordered,
 * case-insensitively deduplicated artist names. Ambiguous credits using `&` or
 * commas are split only when every resulting name is already known in the
 * library, preserving compound band names such as "Tyler, The Creator" and
 * "Selena Gomez & The Scene" unless their parts are independently established.
 */
export const normalizeArtists = (
  values: ReadonlyArray<string>,
  options: NormalizeArtistsOptions = {},
): ReadonlyArray<string> => {
  const out: Array<string> = [];
  const seen = new Set<string>();
  const pushArtist = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  const known = options.knownArtists;
  for (const raw of values) {
    for (const explicitPart of raw.split(EXPLICIT_ARTIST_SPLIT_RE)) {
      const trimmed = explicitPart.trim();
      if (trimmed.length === 0) continue;
      if (known !== undefined && AMBIGUOUS_ARTIST_SPLIT_RE.test(trimmed)) {
        const parts = trimmed
          .split(AMBIGUOUS_ARTIST_SPLIT_RE)
          .map((piece) => piece.trim())
          .filter((piece) => piece.length > 0);
        if (
          parts.length > 1 &&
          parts.every((piece) => known.has(piece.toLowerCase()))
        ) {
          for (const piece of parts) pushArtist(piece);
          continue;
        }
      }
      pushArtist(trimmed);
    }
  }
  return out;
};

const parseVorbisComments = (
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
    const entry = textDecoder.decode(block.subarray(pos, pos + len));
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

const parsePictureBlock = (block: Uint8Array): EmbeddedPicture | undefined => {
  if (block.length < 32) return undefined;
  let pos = 4; // Skip picture type uint32.
  const mimeLen = readUint32BE(block, pos);
  pos += 4;
  if (pos + mimeLen + 4 > block.length) return undefined;
  const mimeType = textDecoder.decode(block.subarray(pos, pos + mimeLen));
  pos += mimeLen;
  const descLen = readUint32BE(block, pos);
  pos += 4 + descLen + 16; // Skip description, width, height, depth, indexed colors.
  if (pos + 4 > block.length) return undefined;
  const dataLen = readUint32BE(block, pos);
  pos += 4;
  if (dataLen === 0 || pos + dataLen > block.length) return undefined;
  return {
    mimeType: mimeType || "image/jpeg",
    data: block.subarray(pos, pos + dataLen),
  };
};

export interface FlacMetadataBlock {
  readonly blockType: number;
  readonly payload: Uint8Array;
}

export const parseFlacMetadataFromBlocks = (
  blocks: ReadonlyArray<FlacMetadataBlock>,
): FlacMetadata => {
  let sampleRateHz: number | undefined;
  let bitDepth: number | undefined;
  let channels: number | undefined;
  let durationMs = 0;
  let tags = new Map<string, string>();
  let multiTags = new Map<string, Array<string>>();
  let picture: EmbeddedPicture | undefined;

  for (const { blockType, payload } of blocks) {
    if (blockType === 0) {
      const info = parseStreamInfo(payload);
      sampleRateHz = info.sampleRateHz > 0 ? info.sampleRateHz : undefined;
      bitDepth = info.bitDepth > 0 ? info.bitDepth : undefined;
      channels = info.channels > 0 ? info.channels : undefined;
      durationMs = info.durationMs;
    } else if (blockType === 4) {
      const parsed = parseVorbisComments(payload);
      tags = parsed.first;
      multiTags = parsed.multi;
    } else if (blockType === 6 && picture === undefined) {
      picture = parsePictureBlock(payload);
    }
  }

  const pluralArtists = multiTags.get("ARTISTS") ?? [];
  const singularArtists = multiTags.get("ARTIST") ?? [];
  const rawArtistValues = pluralArtists.length > 0 ? pluralArtists : singularArtists;
  const artists = normalizeArtists(
    rawArtistValues.length > 0
      ? rawArtistValues
      : (multiTags.get("ALBUMARTIST") ?? multiTags.get("ALBUM_ARTIST") ?? []),
  );

  return {
    sampleRateHz,
    bitDepth,
    channels,
    durationMs,
    title: tags.get("TITLE"),
    artist: artists.length > 0 ? artists.join(", ") : undefined,
    artists,
    album: tags.get("ALBUM"),
    trackNumber: parsePositiveInt(tags.get("TRACKNUMBER")),
    discNumber: parsePositiveInt(tags.get("DISCNUMBER")),
    replayGainTrackDb: parseReplayGainDb(tags.get("REPLAYGAIN_TRACK_GAIN")),
    replayGainAlbumDb: parseReplayGainDb(tags.get("REPLAYGAIN_ALBUM_GAIN")),
    replayGainTrackPeak: parseFiniteFloat(tags.get("REPLAYGAIN_TRACK_PEAK")),
    replayGainAlbumPeak: parseFiniteFloat(tags.get("REPLAYGAIN_ALBUM_PEAK")),
    embeddedLyrics: tags.get("LYRICS") ?? tags.get("UNSYNCEDLYRICS"),
    picture,
  };
};

export const parseFlacMetadata = (bytes: Uint8Array): FlacMetadata | undefined => {
  if (bytes.length < 42 || !isFlacMagic(bytes)) {
    return undefined;
  }

  const blocks: Array<FlacMetadataBlock> = [];
  let pos = 4;
  while (pos + 4 <= bytes.length) {
    const header = readFlacBlockHeader(bytes, pos);
    if (header === undefined) break;
    pos += 4;
    if (pos + header.blockLength > bytes.length) break;
    blocks.push({
      blockType: header.blockType,
      payload: bytes.subarray(pos, pos + header.blockLength),
    });
    pos += header.blockLength;
    if (header.isLast) break;
  }

  return parseFlacMetadataFromBlocks(blocks);
};
