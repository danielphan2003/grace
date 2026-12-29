import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { TrackId } from "@grace/contracts";
import {
  createBoundedRunner,
  extractAudioMetadata,
  isLocalCoverHash,
  isLocalTrackId,
  LOCAL_AUDIO_ACCEPT,
  LocalLibrary,
  parseFilenameMetadata,
  parseFlacTags,
  parseId3v2Tags,
  parseLocalLyricsDocument,
  parseMp4Tags,
  parseOggTags,
  pickLocalDirectoryFiles,
  readXmlAttr,
  supportsDirectoryPicker,
} from "./LocalLibrary.ts";
import { resetSha256FallbackCacheForTests } from "./sha256.ts";

const FIXED_NOW_MS = 1_700_000_000_000;

const utf8 = new TextEncoder();

function concatBytes(...chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function uint32BE(n: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = (n >>> 24) & 0xff;
  b[1] = (n >>> 16) & 0xff;
  b[2] = (n >>> 8) & 0xff;
  b[3] = n & 0xff;
  return b;
}

function uint32LE(n: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = n & 0xff;
  b[1] = (n >>> 8) & 0xff;
  b[2] = (n >>> 16) & 0xff;
  b[3] = (n >>> 24) & 0xff;
  return b;
}

function uint16BE(n: number): Uint8Array {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

function uint16LE(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
}

function synchsafe32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f]);
}

function buildFlacFile(options: {
  readonly sampleRate?: number;
  readonly bitDepth?: number;
  readonly totalSamples?: number;
  readonly comments?: ReadonlyArray<string>;
  readonly coverBytes?: Uint8Array;
  readonly coverMime?: string;
}): Uint8Array {
  const sampleRate = options.sampleRate ?? 44_100;
  const bitDepth = options.bitDepth ?? 16;
  const totalSamples = options.totalSamples ?? 44_100 * 12; // 12s

  // STREAMINFO is 34 bytes.
  const streamInfo = new Uint8Array(34);
  streamInfo[10] = (sampleRate >> 12) & 0xff;
  streamInfo[11] = (sampleRate >> 4) & 0xff;
  streamInfo[12] = ((sampleRate & 0x0f) << 4) | (1 << 1) | ((bitDepth - 1) >> 4);
  streamInfo[13] = (((bitDepth - 1) & 0x0f) << 4) | Math.floor(totalSamples / 2 ** 32);
  streamInfo.set(uint32BE(totalSamples >>> 0), 14);

  const blocks: Array<{ readonly type: number; readonly payload: Uint8Array }> = [
    { type: 0, payload: streamInfo },
  ];

  if (options.comments !== undefined && options.comments.length > 0) {
    const vendor = utf8.encode("libFLAC");
    const commentChunks: Array<Uint8Array> = [
      uint32LE(vendor.length),
      vendor,
      uint32LE(options.comments.length),
    ];
    for (const c of options.comments) {
      const encoded = utf8.encode(c);
      commentChunks.push(uint32LE(encoded.length), encoded);
    }
    blocks.push({ type: 4, payload: concatBytes(...commentChunks) });
  }

  if (options.coverBytes !== undefined) {
    const mime = utf8.encode(options.coverMime ?? "image/png");
    const desc = utf8.encode("Front Cover");
    const picture = concatBytes(
      uint32BE(3), // Front cover
      uint32BE(mime.length),
      mime,
      uint32BE(desc.length),
      desc,
      uint32BE(32),
      uint32BE(32),
      uint32BE(24),
      uint32BE(0),
      uint32BE(options.coverBytes.length),
      options.coverBytes,
    );
    blocks.push({ type: 6, payload: picture });
  }

  const encodedBlocks: Array<Uint8Array> = [utf8.encode("fLaC")];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const isLast = i === blocks.length - 1;
    const len = block.payload.length;
    const header = new Uint8Array([
      (isLast ? 0x80 : 0x00) | (block.type & 0x7f),
      (len >>> 16) & 0xff,
      (len >>> 8) & 0xff,
      len & 0xff,
    ]);
    encodedBlocks.push(header, block.payload);
  }
  encodedBlocks.push(new Uint8Array([0xff, 0xf8, 0x00, 0x00]));
  return concatBytes(...encodedBlocks);
}

function buildId3v23Frame(id: string, payload: Uint8Array): Uint8Array {
  return concatBytes(utf8.encode(id), uint32BE(payload.length), new Uint8Array([0, 0]), payload);
}

function buildId3v24Frame(id: string, payload: Uint8Array): Uint8Array {
  return concatBytes(utf8.encode(id), synchsafe32(payload.length), new Uint8Array([0, 0]), payload);
}

function buildTextFramePayload(text: string, encoding: 0 | 3 = 3): Uint8Array {
  return concatBytes(new Uint8Array([encoding]), utf8.encode(text));
}

function buildMp3WithId3(options: {
  readonly version: 3 | 4;
  readonly frames: ReadonlyArray<Uint8Array>;
  readonly audioBytesLength?: number;
}): Uint8Array {
  const body = concatBytes(...options.frames);
  const header = concatBytes(
    utf8.encode("ID3"),
    new Uint8Array([options.version, 0, 0]),
    synchsafe32(body.length),
  );
  // Add a fake MPEG1 Layer3 128kbps 44.1kHz frame header right after ID3.
  const mpegFrame = new Uint8Array(options.audioBytesLength ?? 1600);
  mpegFrame[0] = 0xff;
  mpegFrame[1] = 0xfb; // MPEG1 Layer 3
  mpegFrame[2] = 0x90; // 128 kbps (index 9), 44100 Hz (index 0)
  mpegFrame[3] = 0x00;
  return concatBytes(header, body, mpegFrame);
}

function mp4Atom(type: string, ...payloads: ReadonlyArray<Uint8Array>): Uint8Array {
  const body = concatBytes(...payloads);
  const tagBytes = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    tagBytes[i] = type.charCodeAt(i) & 0xff;
  }
  return concatBytes(uint32BE(8 + body.length), tagBytes, body);
}

function buildM4aFile(options: {
  readonly durationSec?: number;
  readonly timescale?: number;
  readonly title?: string;
  readonly artist?: string;
  readonly album?: string;
  readonly albumArtist?: string;
  readonly trackNumber?: number;
  readonly trackTotal?: number;
  readonly discNumber?: number;
  readonly year?: string;
  readonly coverBytes?: Uint8Array;
  readonly coverType?: "png" | "jpeg";
}): Uint8Array {
  const timescale = options.timescale ?? 1000;
  const durationUnits = Math.round((options.durationSec ?? 25) * timescale);
  const mvhdPayload = new Uint8Array(96);
  mvhdPayload.set(uint32BE(timescale), 12);
  mvhdPayload.set(uint32BE(durationUnits), 16);
  const mvhd = mp4Atom("mvhd", mvhdPayload);

  const ilstChildren: Array<Uint8Array> = [];
  const addTextItem = (tag: string, value: string | undefined) => {
    if (!value) return;
    const data = mp4Atom("data", uint32BE(1), uint32BE(0), utf8.encode(value));
    ilstChildren.push(mp4Atom(tag, data));
  };
  addTextItem("\u00a9nam", options.title);
  addTextItem("\u00a9ART", options.artist);
  addTextItem("\u00a9alb", options.album);
  addTextItem("aART", options.albumArtist);
  addTextItem("\u00a9day", options.year);

  if (options.trackNumber !== undefined) {
    const buf = new Uint8Array(8);
    buf.set(uint16BE(options.trackNumber), 2);
    buf.set(uint16BE(options.trackTotal ?? 10), 4);
    ilstChildren.push(mp4Atom("trkn", mp4Atom("data", uint32BE(0), uint32BE(0), buf)));
  }
  if (options.discNumber !== undefined) {
    const buf = new Uint8Array(6);
    buf.set(uint16BE(options.discNumber), 2);
    buf.set(uint16BE(2), 4);
    ilstChildren.push(mp4Atom("disk", mp4Atom("data", uint32BE(0), uint32BE(0), buf)));
  }
  if (options.coverBytes !== undefined) {
    const typeFlag = options.coverType === "png" ? 14 : 13;
    ilstChildren.push(
      mp4Atom("covr", mp4Atom("data", uint32BE(typeFlag), uint32BE(0), options.coverBytes)),
    );
  }

  const ilst = mp4Atom("ilst", ...ilstChildren);
  const meta = mp4Atom("meta", new Uint8Array(4), ilst); // FullBox version+flags
  const udta = mp4Atom("udta", meta);
  const moov = mp4Atom("moov", mvhd, udta);
  const ftyp = mp4Atom("ftyp", utf8.encode("M4A "), uint32BE(0), utf8.encode("M4A isom"));
  return concatBytes(ftyp, moov);
}

function buildWavFile(sampleRate = 48_000, bitsPerSample = 24, channels = 2, dataBytes = 288_000) {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const fmt = concatBytes(
    utf8.encode("fmt "),
    uint32LE(16),
    uint16LE(1),
    uint16LE(channels),
    uint32LE(sampleRate),
    uint32LE(byteRate),
    uint16LE(blockAlign),
    uint16LE(bitsPerSample),
  );
  const data = concatBytes(utf8.encode("data"), uint32LE(dataBytes), new Uint8Array(16));
  const riffBody = concatBytes(utf8.encode("WAVE"), fmt, data);
  return concatBytes(utf8.encode("RIFF"), uint32LE(riffBody.length), riffBody);
}

function createFakeFile(
  name: string,
  bytes: Uint8Array | string,
  type = "",
  lastModified = FIXED_NOW_MS,
): File {
  const rawBytes = typeof bytes === "string" ? utf8.encode(bytes) : bytes;
  const ab = rawBytes.buffer.slice(
    rawBytes.byteOffset,
    rawBytes.byteOffset + rawBytes.byteLength,
  ) as ArrayBuffer;
  return {
    name,
    type,
    size: rawBytes.byteLength,
    lastModified,
    arrayBuffer: async () => ab.slice(0),
    text: async () => (typeof bytes === "string" ? bytes : new TextDecoder().decode(rawBytes)),
  } as unknown as File;
}

class MemoryStorage {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

class MemoryOpfsDir {
  readonly kind = "directory" as const;
  readonly name: string;
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Map<string, MemoryOpfsDir>();

  constructor(name: string) {
    this.name = name;
  }

  async getDirectoryHandle(name: string, opts?: { readonly create?: boolean }) {
    const existing = this.dirs.get(name);
    if (existing) return existing;
    if (!opts?.create) throw new Error("Not found");
    const next = new MemoryOpfsDir(name);
    this.dirs.set(name, next);
    return next;
  }

  async getFileHandle(name: string, opts?: { readonly create?: boolean }) {
    if (!this.files.has(name) && !opts?.create) throw new Error("Not found");
    const files = this.files;
    return {
      kind: "file" as const,
      name,
      async getFile() {
        const bytes = files.get(name) ?? new Uint8Array();
        return new Blob([bytes.slice()]) as unknown as File;
      },
      async createWritable() {
        return {
          async write(data: BufferSource | Blob | string) {
            if (data instanceof ArrayBuffer) {
              files.set(name, new Uint8Array(data.slice(0)));
            } else if (ArrayBuffer.isView(data)) {
              files.set(
                name,
                new Uint8Array(
                  data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
                ),
              );
            } else if (typeof data === "string") {
              files.set(name, utf8.encode(data));
            }
          },
          async close() {},
        };
      },
    };
  }

  async removeEntry(name: string) {
    this.files.delete(name);
    this.dirs.delete(name);
  }

  async *entries(): AsyncIterable<[string, { readonly kind: string; readonly name: string }]> {
    for (const name of this.files.keys()) {
      yield [name, await this.getFileHandle(name)];
    }
    for (const [name, dir] of this.dirs) {
      yield [name, dir];
    }
  }
}

class MemoryIndexedDbFactory {
  private readonly dbs = new Map<
    string,
    Map<string, { readonly keyPath: string; readonly records: Map<string, unknown> }>
  >();
  readonly transactions: Array<{
    readonly stores: ReadonlyArray<string>;
    readonly mode: string;
    puts: number;
    gets: number;
  }> = [];

  open(name: string): IDBOpenDBRequest {
    let stores = this.dbs.get(name);
    const needsUpgrade = stores === undefined;
    if (!stores) {
      stores = new Map();
      this.dbs.set(name, stores);
    }

    const db = {
      objectStoreNames: {
        contains: (storeName: string) => stores!.has(storeName),
      },
      createObjectStore: (storeName: string, options?: { readonly keyPath?: string }) => {
        const keyPath = options?.keyPath ?? "id";
        if (!stores!.has(storeName)) {
          stores!.set(storeName, { keyPath, records: new Map() });
        }
        return {};
      },
      transaction: (storeName: string | ReadonlyArray<string>, mode = "readonly") => {
        const txListeners = new Map<string, Array<() => void>>();
        const emitTx = (ev: string) => {
          for (const fn of txListeners.get(ev) ?? []) fn();
        };
        const storeNames = Array.isArray(storeName) ? storeName : [storeName];
        const record = { stores: storeNames, mode, puts: 0, gets: 0 };
        this.transactions.push(record);
        return {
          addEventListener: (ev: string, fn: () => void) => {
            const list = txListeners.get(ev) ?? [];
            list.push(fn);
            txListeners.set(ev, list);
          },
          objectStore: (name?: string) => {
            const store = stores!.get(name ?? storeNames[0]!);
            return {
              get: (key: string) => {
                record.gets += 1;
                const req = {
                  result: undefined as unknown,
                  addEventListener: (ev: string, fn: () => void) => {
                    if (ev === "success") {
                      queueMicrotask(() => {
                        req.result = store?.records.get(key);
                        fn();
                        emitTx("complete");
                      });
                    }
                  },
                };
                return req;
              },
              getAll: () => {
                const req = {
                  result: [] as Array<unknown>,
                  addEventListener: (ev: string, fn: () => void) => {
                    if (ev === "success") {
                      queueMicrotask(() => {
                        req.result = store ? [...store.records.values()] : [];
                        fn();
                        emitTx("complete");
                      });
                    }
                  },
                };
                return req;
              },
              put: (value: Record<string, unknown>) => {
                record.puts += 1;
                if (store) {
                  const key = String(value[store.keyPath]);
                  store.records.set(key, value);
                }
                queueMicrotask(() => emitTx("complete"));
              },
              delete: (key: string) => {
                store?.records.delete(String(key));
                queueMicrotask(() => emitTx("complete"));
              },
            };
          },
        };
      },
      close: () => {},
    };

    const listeners = new Map<string, Array<() => void>>();
    const request = {
      result: db,
      addEventListener: (ev: string, fn: () => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
    } as unknown as IDBOpenDBRequest;

    queueMicrotask(() => {
      if (needsUpgrade) {
        for (const fn of listeners.get("upgradeneeded") ?? []) fn();
      }
      for (const fn of listeners.get("success") ?? []) fn();
    });

    return request;
  }
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetSha256FallbackCacheForTests();
});

const stubInsecureCrypto = (): void => {
  const realCrypto = globalThis.crypto;
  vi.stubGlobal("crypto", {
    getRandomValues: realCrypto.getRandomValues.bind(realCrypto),
  });
};

describe("LocalLibrary metadata parsers", () => {
  it("extracts FLAC STREAMINFO, VORBIS_COMMENT, and PICTURE cover art", () => {
    const coverPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const flac = buildFlacFile({
      sampleRate: 96_000,
      bitDepth: 24,
      totalSamples: 96_000 * 185,
      comments: [
        "TITLE=Digital Love",
        "ARTIST=Daft Punk",
        "ALBUM=Discovery",
        "ALBUMARTIST=Daft Punk",
        "TRACKNUMBER=03/14",
        "DISCNUMBER=1/1",
        "DATE=2001",
        "GENRE=Electronic",
        "REPLAYGAIN_TRACK_GAIN=-5.25 dB",
        "REPLAYGAIN_TRACK_PEAK=0.98",
      ],
      coverBytes: coverPng,
      coverMime: "image/png",
    });

    const meta = parseFlacTags(flac);
    expect(meta).not.toBeNull();
    expect(meta?.codec).toBe("flac");
    expect(meta?.title).toBe("Digital Love");
    expect(meta?.artist).toBe("Daft Punk");
    expect(meta?.album).toBe("Discovery");
    expect(meta?.albumArtist).toBe("Daft Punk");
    expect(meta?.trackNumber).toBe(3);
    expect(meta?.discNumber).toBe(1);
    expect(meta?.year).toBe("2001");
    expect(meta?.genre).toBe("Electronic");
    expect(meta?.sampleRateHz).toBe(96_000);
    expect(meta?.bitDepth).toBe(24);
    expect(meta?.durationMs).toBe(185_000);
    expect(meta?.replayGainTrackDb).toBe(-5.25);
    expect(meta?.replayGainTrackPeak).toBe(0.98);
    expect(meta?.cover?.mimeType).toBe("image/png");
    expect(meta?.cover?.data).toEqual(coverPng);
  });

  it("extracts ID3v2.3 frames including APIC, TLEN, and USLT lyrics", () => {
    const coverJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7]);
    const apicPayload = concatBytes(
      new Uint8Array([0]), // latin1 encoding
      utf8.encode("image/jpeg\0"),
      new Uint8Array([3]), // cover front
      utf8.encode("cover\0"),
      coverJpg,
    );
    const usltPayload = concatBytes(
      new Uint8Array([3]), // utf-8
      utf8.encode("eng"),
      new Uint8Array([0]), // empty descriptor
      utf8.encode("[00:01.00]Hello world"),
    );

    const mp3 = buildMp3WithId3({
      version: 3,
      frames: [
        buildId3v23Frame("TIT2", buildTextFramePayload("Midnight City")),
        buildId3v23Frame("TPE1", buildTextFramePayload("M83")),
        buildId3v23Frame("TALB", buildTextFramePayload("Hurry Up, We're Dreaming")),
        buildId3v23Frame("TPE2", buildTextFramePayload("M83")),
        buildId3v23Frame("TRCK", buildTextFramePayload("4/22")),
        buildId3v23Frame("TPOS", buildTextFramePayload("1/2")),
        buildId3v23Frame("TYER", buildTextFramePayload("2011")),
        buildId3v23Frame("TCON", buildTextFramePayload("Synthpop")),
        buildId3v23Frame("TLEN", buildTextFramePayload("244000")),
        buildId3v23Frame("USLT", usltPayload),
        buildId3v23Frame("APIC", apicPayload),
      ],
    });

    const meta = parseId3v2Tags(mp3);
    expect(meta).not.toBeNull();
    expect(meta?.title).toBe("Midnight City");
    expect(meta?.artist).toBe("M83");
    expect(meta?.album).toBe("Hurry Up, We're Dreaming");
    expect(meta?.albumArtist).toBe("M83");
    expect(meta?.trackNumber).toBe(4);
    expect(meta?.discNumber).toBe(1);
    expect(meta?.year).toBe("2011");
    expect(meta?.genre).toBe("Synthpop");
    expect(meta?.durationMs).toBe(244_000);
    expect(meta?.embeddedLyrics).toBe("[00:01.00]Hello world");
    expect(meta?.cover?.mimeType).toBe("image/jpeg");
    expect(meta?.cover?.data).toEqual(coverJpg);
  });

  it("extracts ID3v2.4 frames with synchsafe frame sizes and TDRC", () => {
    const mp3 = buildMp3WithId3({
      version: 4,
      frames: [
        buildId3v24Frame("TIT2", buildTextFramePayload("Nautilus")),
        buildId3v24Frame("TPE1", buildTextFramePayload("Anna Meredith")),
        buildId3v24Frame("TDRC", buildTextFramePayload("2016-03-04")),
      ],
    });

    const meta = parseId3v2Tags(mp3);
    expect(meta?.title).toBe("Nautilus");
    expect(meta?.artist).toBe("Anna Meredith");
    expect(meta?.year).toBe("2016-03-04");
    expect(meta?.durationMs).toBe(100);
  });

  it("extracts MP4/M4A moov/mvhd duration and ilst tags + covr", () => {
    const coverPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const m4a = buildM4aFile({
      durationSec: 192,
      title: "Motion Sickness",
      artist: "Phoebe Bridgers",
      album: "Stranger in the Alps",
      albumArtist: "Phoebe Bridgers",
      trackNumber: 2,
      discNumber: 1,
      year: "2017",
      coverBytes: coverPng,
      coverType: "png",
    });

    const meta = parseMp4Tags(m4a);
    expect(meta).not.toBeNull();
    expect(meta?.title).toBe("Motion Sickness");
    expect(meta?.artist).toBe("Phoebe Bridgers");
    expect(meta?.album).toBe("Stranger in the Alps");
    expect(meta?.albumArtist).toBe("Phoebe Bridgers");
    expect(meta?.trackNumber).toBe(2);
    expect(meta?.discNumber).toBe(1);
    expect(meta?.year).toBe("2017");
    expect(meta?.durationMs).toBe(192_000);
    expect(meta?.cover?.mimeType).toBe("image/png");
    expect(meta?.cover?.data).toEqual(coverPng);
  });

  it("extracts WAV header metadata and falls back to filename patterns when tags are absent", () => {
    const wav = buildWavFile(48_000, 24, 2, 288_000);
    const meta = extractAudioMetadata(
      wav,
      "07Boards of Canada - Roygbiv.mp3",
      "wav",
      "Music/Geogaddi/07 - Boards of Canada - Roygbiv.wav",
    );
    expect(meta.sampleRateHz).toBe(48_000);
    expect(meta.bitDepth).toBe(24);
    expect(meta.durationMs).toBe(1_000);
    expect(meta.title).toBe("Roygbiv");
    expect(meta.artist).toBe("07Boards of Canada");
    expect(meta.artists).toEqual(["07Boards of Canada"]);
    expect(meta.album).toBe("Geogaddi");
    expect(meta.trackNumber).toBeUndefined();

    expect(parseFilenameMetadata("Daft Punk - Harder Better Faster.mp3")).toEqual({
      artist: "Daft Punk",
      title: "Harder Better Faster",
    });
    expect(parseFilenameMetadata("04 - Weird Fishes.flac")).toEqual({
      trackNumber: 4,
      title: "Weird Fishes",
    });
  });

  it("parses LRC, enhanced LRC, and TTML sidecar lyrics", () => {
    const tid = TrackId.make("local_abc");
    const lrc = parseLocalLyricsDocument(
      tid,
      "[00:05.50]First line\n[00:10.00]Second line",
      ".lrc",
    );
    expect(lrc?.format).toBe("lrc");
    expect(lrc?.lines.map((l) => [l.startMs, l.text])).toEqual([
      [5_500, "First line"],
      [10_000, "Second line"],
    ]);

    const ttml = parseLocalLyricsDocument(
      tid,
      `<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="00:01.00" end="00:04.00">Hello <span begin="00:01.50" end="00:02.00">again</span></p></div></body></tt>`,
      ".ttml",
    );
    expect(ttml?.format).toBe("ttml");
    expect(ttml?.lines[0]?.startMs).toBe(1_000);
    expect(ttml?.lines[0]?.words.length).toBeGreaterThan(0);
  });
});

describe("LocalLibrary storage and import", () => {
  it("imports audio files and matched sidecar lyrics with IDB fallback when OPFS is absent", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const cover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]);
    const flacBytes = buildFlacFile({
      comments: ["TITLE=Starlight", "ARTIST=Muse", "ALBUM=Black Holes"],
      coverBytes: cover,
    });
    const flacFile = createFakeFile("01 - Starlight.flac", flacBytes, "audio/flac");
    const lrcFile = createFakeFile("01 - Starlight.lrc", "[00:02.00]Far away\n");
    const ignored = createFakeFile("notes.txt", "ignore me", "text/plain");

    const result = await lib.importFiles([flacFile, lrcFile, ignored], FIXED_NOW_MS);
    expect(result.skippedCount).toBe(1);
    expect(result.importedTracks).toHaveLength(1);

    const track = result.importedTracks[0]!;
    expect(isLocalTrackId(track.id)).toBe(true);
    expect(isLocalCoverHash(track.coverHash!)).toBe(true);
    expect(track.hasLyrics).toBe(true);
    expect(track.lyricsFormat).toBe("lrc");
    expect(track.title).toBe("Starlight");

    const audioBlob = await lib.readAudioBlob(track.id);
    expect(audioBlob).not.toBeNull();
    expect(new Uint8Array(await audioBlob!.arrayBuffer())).toEqual(flacBytes);

    const coverBlob = await lib.readCoverBlob(track.coverHash!);
    expect(coverBlob).not.toBeNull();
    expect(new Uint8Array(await coverBlob!.arrayBuffer())).toEqual(cover);

    const lyrics = await lib.readLyrics(track.id);
    expect(lyrics?.lines[0]?.text).toBe("Far away");

    // Verify reloads from IndexedDB.
    const reloaded = new LocalLibrary();
    const loadedTracks = await reloaded.loadTracks();
    expect(loadedTracks).toHaveLength(1);
    expect(loadedTracks[0]?.id).toBe(track.id);
    const reloadedAudio = await reloaded.readAudioBlob(track.id);
    expect(reloadedAudio?.size).toBe(flacBytes.byteLength);

    await reloaded.removeTrack(track.id);
    expect(await reloaded.loadTracks()).toHaveLength(0);
    expect(await reloaded.readAudioBlob(track.id)).toBeNull();
    expect(await reloaded.readCoverBlob(track.coverHash!)).toBeNull();
  });

  it("bounds the local lyrics cache to 128 entries and reloads evicted lyrics from IndexedDB", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const files: Array<File> = [];
    for (let i = 0; i < 129; i += 1) {
      const bytes = buildFlacFile({ comments: [`TITLE=Lyrics Track ${i}`] });
      files.push(createFakeFile(`lyrics-${i}.flac`, bytes, "audio/flac"));
      files.push(createFakeFile(`lyrics-${i}.lrc`, `[00:01.00]Line ${i}\n`));
    }
    const result = await lib.importFiles(files, FIXED_NOW_MS);
    expect(result.importedTracks).toHaveLength(129);
    const internals = lib as unknown as {
      memoryLyrics: { readonly size: number; has(id: TrackId): boolean };
    };
    expect(internals.memoryLyrics.size).toBe(128);
    const first = result.importedTracks[0]!;
    const second = result.importedTracks[1]!;
    expect(internals.memoryLyrics.has(first.id)).toBe(false);
    expect(internals.memoryLyrics.has(second.id)).toBe(true);

    const reloaded = await lib.readLyrics(first.id);
    expect(reloaded?.lines[0]?.text).toBe("Line 0");
    expect(internals.memoryLyrics.size).toBe(128);
    expect(internals.memoryLyrics.has(first.id)).toBe(true);
    expect(internals.memoryLyrics.has(second.id)).toBe(false);
  });

  it("stores audio in OPFS when navigator.storage.getDirectory is available", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const rootDir = new MemoryOpfsDir("root");
    vi.stubGlobal("navigator", {
      storage: {
        getDirectory: async () => rootDir,
      },
    });
    const lib = new LocalLibrary();
    const mp3 = buildMp3WithId3({
      version: 3,
      frames: [buildId3v23Frame("TIT2", buildTextFramePayload("OPFS Track"))],
    });
    const res = await lib.importFiles([createFakeFile("opfs.mp3", mp3)], FIXED_NOW_MS);
    const track = res.importedTracks[0]!;
    const audioDir = rootDir.dirs.get("grace-local-audio-v1");
    expect(audioDir).toBeDefined();
    expect(audioDir!.files.size).toBe(1);
    const blob = await lib.readAudioBlob(track.id);
    expect(blob?.size).toBe(mp3.byteLength);
  });

  it("persists local_favorites, local_memories, and local_history", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const tid = TrackId.make("local_track_1");

    await lib.setLocalFavorite(tid, true, FIXED_NOW_MS);
    const favs = await lib.loadLocalFavorites();
    expect(favs.trackIds).toEqual([tid]);
    expect(favs.addedAtMs.get(tid)).toBe(FIXED_NOW_MS);

    await lib.setLocalFavorite(tid, false, FIXED_NOW_MS + 1000);
    expect((await lib.loadLocalFavorites()).trackIds).toEqual([]);

    const saved = await lib.saveLocalMemory(
      {
        trackId: tid,
        recognizedTitle: "Song A",
        recognizedArtist: "Artist A",
        placeLabel: "Home",
      },
      FIXED_NOW_MS,
    );
    expect(saved.id.startsWith("local_mem_")).toBe(true);
    expect(await lib.loadLocalMemories()).toHaveLength(1);
    expect(await lib.deleteLocalMemory(saved.id)).toBe(true);
    expect(await lib.loadLocalMemories()).toHaveLength(0);

    const entry = await lib.recordLocalPlay(tid, 12_345, FIXED_NOW_MS);
    expect(entry).toEqual({
      trackId: tid,
      lastPlayedAtMs: FIXED_NOW_MS,
      lastPositionMs: 12_345,
      playCount: 1,
    });
    expect(await lib.loadLocalHistory()).toHaveLength(1);
  });

  it("supports directory picker detection and traversal", async () => {
    expect(LOCAL_AUDIO_ACCEPT).toContain(".flac");
    expect(supportsDirectoryPicker()).toBe(false);
    expect(await pickLocalDirectoryFiles()).toBeNull();

    const dir = new MemoryOpfsDir("Music");
    const sub = await dir.getDirectoryHandle("Album", { create: true });
    const writable = await (
      await sub.getFileHandle("song.flac", { create: true })
    ).createWritable();
    await writable.write(utf8.encode("abc"));
    vi.stubGlobal("window", {
      showDirectoryPicker: async () => dir,
    });

    expect(supportsDirectoryPicker()).toBe(true);
    const picked = await pickLocalDirectoryFiles();
    expect(picked).toHaveLength(1);
    expect(picked![0]?.relativePath).toBe("Music/Album/song.flac");
  });

  it("shares one readonly transaction across simultaneous cold cover reads", async () => {
    const factory = new MemoryIndexedDbFactory();
    vi.stubGlobal("indexedDB", factory);
    const covers = Array.from({ length: 24 }, (_, i) => new Uint8Array([137, 80, 78, 71, i]));
    const files = covers.map((coverBytes, i) =>
      createFakeFile(i + ".flac", buildFlacFile({ coverBytes }), "audio/flac"),
    );
    const { importedTracks } = await new LocalLibrary().importFiles(files, FIXED_NOW_MS);
    const lib = new LocalLibrary();
    const open = vi.spyOn(factory, "open");
    const start = factory.transactions.length;
    const blobs = await Promise.all(
      importedTracks.map((track) => lib.readCoverBlob(track.coverHash!)),
    );
    expect(blobs).toHaveLength(covers.length);
    for (const [i, blob] of blobs.entries()) {
      expect(blob?.type).toBe("image/png");
      expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(covers[i]);
    }
    const reads = factory.transactions.slice(start);
    expect(open).toHaveBeenCalledOnce();
    expect(reads).toEqual([{ stores: ["covers"], mode: "readonly", gets: 24, puts: 0 }]);
  });

  it("keeps cold reads on either side of a cover write in separate transactions", async () => {
    const factory = new MemoryIndexedDbFactory();
    vi.stubGlobal("indexedDB", factory);
    const reader = new LocalLibrary();
    await Promise.all([
      reader.readCoverBlob("a"),
      new LocalLibrary()["idbDelete"]("covers", "b"),
      reader.readCoverBlob("b"),
    ]);
    expect(factory.transactions.map((tx) => tx.mode)).toEqual([
      "readonly",
      "readwrite",
      "readonly",
    ]);
  });

  it("settles all cold reads when opening IndexedDB fails and allows retries", async () => {
    const factory = new MemoryIndexedDbFactory();
    vi.stubGlobal("indexedDB", factory);
    const open = vi.spyOn(factory, "open").mockImplementationOnce(() => {
      throw new DOMException("Unavailable");
    });
    const lib = new LocalLibrary();
    expect(await Promise.all([lib.readCoverBlob("a"), lib.readCoverBlob("b")])).toEqual([
      null,
      null,
    ]);
    expect(open).toHaveBeenCalledOnce();
    expect(await lib.readCoverBlob("a")).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("loads tracks lazily without reading covers or creating cover object URLs", async () => {
    const factory = new MemoryIndexedDbFactory();
    vi.stubGlobal("indexedDB", factory);
    const lib = new LocalLibrary();
    const cover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const flac = buildFlacFile({
      comments: ["TITLE=Lazy Cover"],
      coverBytes: cover,
    });
    const result = await lib.importFiles(
      [createFakeFile("lazy.flac", flac, "audio/flac")],
      FIXED_NOW_MS,
    );
    const track = result.importedTracks[0]!;
    const createObjectUrl = vi.fn(
      (_blob: Blob | MediaSource) => `blob:lazy-${createObjectUrl.mock.calls.length}`,
    );
    const originalCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = createObjectUrl;
    try {
      const reloaded = new LocalLibrary();
      const txBefore = factory.transactions.length;
      const tracks = await reloaded.loadTracks();
      expect(tracks.map((item) => item.id)).toEqual([track.id]);
      expect(createObjectUrl).not.toHaveBeenCalled();
      expect(reloaded.getCoverObjectUrl(track.coverHash)).toBeUndefined();
      const loadTransactions = factory.transactions.slice(txBefore);
      expect(loadTransactions.map((tx) => tx.stores)).toEqual([["tracks"]]);

      const blob = await reloaded.readCoverBlob(track.coverHash!);
      expect(blob).not.toBeNull();
      expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(cover);
      expect(createObjectUrl).toHaveBeenCalledOnce();
      expect(reloaded.getCoverObjectUrl(track.coverHash)).toBeDefined();
    } finally {
      URL.createObjectURL = originalCreateObjectUrl;
    }
  });

  it("keeps metadata memory-first and coalesces debounced favorite and history writes", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
      const stored = new Map<string, string>();
      const setItem = vi.fn((key: string, value: string) => {
        stored.set(key, value);
      });
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem,
        removeItem: (key: string) => {
          stored.delete(key);
        },
      });
      const lib = new LocalLibrary();
      const first = TrackId.make("local_meta_1");
      const second = TrackId.make("local_meta_2");

      await lib.setLocalFavorite(first, true, FIXED_NOW_MS);
      await lib.setLocalFavorite(second, true, FIXED_NOW_MS + 1);
      await lib.setLocalFavorite(first, false, FIXED_NOW_MS + 2);
      await lib.recordLocalPlay(first, 100, FIXED_NOW_MS);
      await lib.recordLocalPlay(first, 250, FIXED_NOW_MS + 5);

      expect(setItem).not.toHaveBeenCalled();
      expect((await lib.loadLocalFavorites()).trackIds).toEqual([second]);
      expect((await lib.loadLocalHistory())[0]).toMatchObject({
        trackId: first,
        lastPositionMs: 250,
        playCount: 2,
      });

      await vi.advanceTimersByTimeAsync(250);
      await lib.flushMeta();
      expect(setItem.mock.calls.filter(([key]) => key === "grace.local_favorites.v1")).toHaveLength(
        1,
      );
      expect(setItem.mock.calls.filter(([key]) => key === "grace.local_history.v1")).toHaveLength(
        1,
      );

      const reloaded = new LocalLibrary();
      expect((await reloaded.loadLocalFavorites()).trackIds).toEqual([second]);
      expect((await reloaded.loadLocalHistory())[0]?.lastPositionMs).toBe(250);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pending debounced metadata writes on dispose", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
      const stored = new Map<string, string>();
      const setItem = vi.fn((key: string, value: string) => {
        stored.set(key, value);
      });
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem,
        removeItem: (key: string) => {
          stored.delete(key);
        },
      });
      const lib = new LocalLibrary();
      const id = TrackId.make("local_dispose_1");
      await lib.setLocalFavorite(id, true, FIXED_NOW_MS);
      expect(setItem).not.toHaveBeenCalled();
      lib.dispose();
      await vi.advanceTimersByTimeAsync(500);
      await lib.flushMeta();
      expect(setItem).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("batches import IndexedDB writes into one transaction and passes byte views to WebCrypto", async () => {
    const factory = new MemoryIndexedDbFactory();
    vi.stubGlobal("indexedDB", factory);
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    try {
      const lib = new LocalLibrary();
      const cover = new Uint8Array([1, 2, 3, 4]);
      const flac = buildFlacFile({
        comments: ["TITLE=Batch One"],
        coverBytes: cover,
      });
      const mp3 = buildMp3WithId3({
        version: 3,
        frames: [buildId3v23Frame("TIT2", buildTextFramePayload("Batch Two"))],
      });
      const result = await lib.importFiles(
        [
          createFakeFile("batch-one.flac", flac, "audio/flac"),
          createFakeFile("batch-two.mp3", mp3, "audio/mpeg"),
        ],
        FIXED_NOW_MS,
      );
      expect(result.importedTracks).toHaveLength(2);
      const writeTransactions = factory.transactions.filter((tx) => tx.mode === "readwrite");
      expect(writeTransactions).toHaveLength(1);
      expect(writeTransactions[0]!.stores).toEqual(
        expect.arrayContaining(["tracks", "covers", "audioBlobs"]),
      );
      expect(writeTransactions[0]!.puts).toBeGreaterThanOrEqual(5);
      expect(digestSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      for (const call of digestSpy.mock.calls) {
        expect(ArrayBuffer.isView(call[1])).toBe(true);
      }
    } finally {
      digestSpy.mockRestore();
    }
  });

  it("skips unchanged files on re-import and picks up newly added sidecar lyrics", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const flacBytes = buildFlacFile({ comments: ["TITLE=Starlight"] });
    const flacFile = createFakeFile("01 - Starlight.flac", flacBytes, "audio/flac");
    const arrayBufferSpy = vi.spyOn(flacFile, "arrayBuffer");

    const first = await lib.importFiles([flacFile], FIXED_NOW_MS);
    expect(arrayBufferSpy).toHaveBeenCalledTimes(1);
    const trackId = first.importedTracks[0]!.id;
    expect(first.importedTracks[0]?.hasLyrics).toBe(false);

    const lrcFile = createFakeFile("01 - Starlight.lrc", "[00:02.00]Far away\n");
    const withLyrics = await lib.importFiles([flacFile, lrcFile], FIXED_NOW_MS + 5_000);
    expect(arrayBufferSpy).toHaveBeenCalledTimes(1);
    expect(withLyrics.importedTracks).toHaveLength(1);
    expect(withLyrics.importedTracks[0]?.id).toBe(trackId);
    expect(withLyrics.importedTracks[0]?.hasLyrics).toBe(true);
    expect(withLyrics.importedTracks[0]?.lyricsFormat).toBe("lrc");
    expect(withLyrics.updatedLyricsCount).toBe(1);
    expect((await lib.readLyrics(trackId))?.lines[0]?.text).toBe("Far away");

    const again = await lib.importFiles([flacFile, lrcFile], FIXED_NOW_MS + 10_000);
    expect(arrayBufferSpy).toHaveBeenCalledTimes(1);
    expect(again.importedTracks[0]?.hasLyrics).toBe(true);
    expect(again.updatedLyricsCount).toBe(0);

    const reloaded = new LocalLibrary();
    const loaded = await reloaded.loadTracks();
    expect(loaded[0]?.hasLyrics).toBe(true);
    expect((await reloaded.readLyrics(trackId))?.lines[0]?.text).toBe("Far away");
  });

  it("re-imports files when lastModified or size changes, or when lastModified is zero", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const flacBytes = buildFlacFile({ comments: ["TITLE=Version One"] });
    const original = createFakeFile("track.flac", flacBytes, "audio/flac");
    const originalSpy = vi.spyOn(original, "arrayBuffer");

    const first = await lib.importFiles([original], FIXED_NOW_MS);
    expect(originalSpy).toHaveBeenCalledTimes(1);
    expect(first.importedTracks[0]?.updatedAtMs).toBe(FIXED_NOW_MS);

    const sameSize = createFakeFile("track.flac", flacBytes, "audio/flac", FIXED_NOW_MS + 1_000);
    const sameSizeSpy = vi.spyOn(sameSize, "arrayBuffer");
    const second = await lib.importFiles([sameSize], FIXED_NOW_MS + 2_000);
    expect(sameSizeSpy).toHaveBeenCalledTimes(1);
    expect(second.importedTracks[0]?.updatedAtMs).toBe(FIXED_NOW_MS + 1_000);

    const biggerBytes = buildFlacFile({ comments: ["TITLE=Version Two", "ARTIST=Longer"] });
    const bigger = createFakeFile("track.flac", biggerBytes, "audio/flac", FIXED_NOW_MS + 1_000);
    const biggerSpy = vi.spyOn(bigger, "arrayBuffer");
    const third = await lib.importFiles([bigger], FIXED_NOW_MS + 3_000);
    expect(biggerSpy).toHaveBeenCalledTimes(1);
    expect(third.importedTracks[0]?.updatedAtMs).toBe(FIXED_NOW_MS + 1_000);

    const zeroMtime = createFakeFile("track.flac", biggerBytes, "audio/flac", 0);
    const zeroSpy = vi.spyOn(zeroMtime, "arrayBuffer");
    const fourth = await lib.importFiles([zeroMtime], FIXED_NOW_MS + 4_000);
    expect(zeroSpy).toHaveBeenCalledTimes(1);
    expect(fourth.importedTracks[0]?.updatedAtMs).toBe(FIXED_NOW_MS + 4_000);
  });

  it("keeps audio only in IndexedDB when available and falls back to memoryAudio on IDB failure", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const bytes = buildFlacFile({ comments: ["TITLE=IDB Only"] });
    const track = (await lib.importFiles([createFakeFile("idb.flac", bytes)], FIXED_NOW_MS))
      .importedTracks[0]!;
    const memoryAudio = (lib as unknown as { readonly memoryAudio: Map<string, unknown> })
      .memoryAudio;
    expect(memoryAudio.size).toBe(0);
    const stored = await lib.readAudioBlob(track.id);
    expect(stored).not.toBeNull();
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(bytes);

    vi.stubGlobal("indexedDB", undefined);
    const fallbackLib = new LocalLibrary();
    const fallbackTrack = (
      await fallbackLib.importFiles([createFakeFile("fallback.flac", bytes)], FIXED_NOW_MS)
    ).importedTracks[0]!;
    const fallbackMemory = (
      fallbackLib as unknown as { readonly memoryAudio: Map<string, unknown> }
    ).memoryAudio;
    expect(fallbackMemory.size).toBe(1);
    const fallbackBlob = await fallbackLib.readAudioBlob(fallbackTrack.id);
    expect(fallbackBlob).not.toBeNull();
    expect(new Uint8Array(await fallbackBlob!.arrayBuffer())).toEqual(bytes);
  });

  it("bounds local cover cache by entry count and revokes evicted object URLs", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    let seq = 0;
    const createObjectURL = vi.fn(() => `blob:local-${++seq}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const lib = new LocalLibrary();
    const files = Array.from({ length: 257 }, (_, index) => {
      const cover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, index & 0xff, (index >> 8) & 0xff]);
      const bytes = buildFlacFile({ comments: [`TITLE=Track ${index}`], coverBytes: cover });
      return createFakeFile(`track-${index}.flac`, bytes, "audio/flac");
    });

    const result = await lib.importFiles(files, FIXED_NOW_MS);
    expect(result.importedTracks).toHaveLength(257);
    expect(createObjectURL).toHaveBeenCalledTimes(257);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:local-1");
    expect(lib.getCoverObjectUrl(result.importedTracks[0]?.coverHash)).toBeUndefined();
    expect(lib.getCoverObjectUrl(result.importedTracks[256]?.coverHash)).toBe("blob:local-257");
    const internal = lib as unknown as { readonly coverCacheBytes: number };
    expect(internal.coverCacheBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
  });

  it("bounds local cover cache by retained byte size", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    let seq = 0;
    const createObjectURL = vi.fn(() => `blob:big-${++seq}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const lib = new LocalLibrary();
    const files = Array.from({ length: 17 }, (_, index) => {
      const cover = new Uint8Array(1024 * 1024);
      cover[0] = index;
      cover[1] = 0x89;
      const bytes = buildFlacFile({ coverBytes: cover });
      return createFakeFile(`big-${index}.flac`, bytes, "audio/flac");
    });

    const result = await lib.importFiles(files, FIXED_NOW_MS);
    expect(result.importedTracks).toHaveLength(17);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:big-1");
    expect(lib.getCoverObjectUrl(result.importedTracks[0]?.coverHash)).toBeUndefined();
    expect(lib.getCoverObjectUrl(result.importedTracks[16]?.coverHash)).toBe("blob:big-17");
    const internal = lib as unknown as {
      readonly coverCacheBytes: number;
      readonly coverUrlCacheBytes: number;
    };
    expect(internal.coverCacheBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(internal.coverUrlCacheBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
  });

  it("pre-filters unsupported files and reads supported files with bounded concurrency in order", async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const makeHandle = (name: string, getFile: () => Promise<File>) => ({
      kind: "file" as const,
      name,
      getFile,
    });
    const unsupportedGetFile = vi.fn(async () => createFakeFile("notes.txt", "ignore"));
    const gate = deferred();
    const started = deferred();
    let active = 0;
    let maxActive = 0;
    const audioFiles = Array.from({ length: 40 }, (_, index) => {
      const name = `track-${String(index).padStart(2, "0")}.flac`;
      const handle = makeHandle(name, async () => {
        active += 1;
        if (active > maxActive) maxActive = active;
        if (active === 16) started.resolve();
        await gate.promise;
        active -= 1;
        return createFakeFile(name, "abc", "audio/flac");
      });
      return { name, handle };
    });
    const albumDir = {
      kind: "directory" as const,
      name: "Album",
      async *entries() {
        yield [
          "nested.flac",
          makeHandle("nested.flac", async () => createFakeFile("nested.flac", "abc", "audio/flac")),
        ] as const;
      },
    };
    const rootDir = {
      kind: "directory" as const,
      name: "Music",
      async *entries() {
        yield ["notes.txt", makeHandle("notes.txt", unsupportedGetFile)] as const;
        yield ["ignored.jpg", makeHandle("ignored.jpg", unsupportedGetFile)] as const;
        for (const { name, handle } of audioFiles) yield [name, handle] as const;
        yield ["Album", albumDir] as const;
      },
    };
    vi.stubGlobal("window", { showDirectoryPicker: async () => rootDir });

    const pickPromise = pickLocalDirectoryFiles();
    await started.promise;
    expect(maxActive).toBe(16);
    gate.resolve();
    const picked = await pickPromise;

    expect(unsupportedGetFile).not.toHaveBeenCalled();
    expect(picked).toHaveLength(41);
    expect(picked?.map((item) => item.relativePath)).toEqual([
      ...audioFiles.map((file) => `Music/${file.name}`),
      "Music/Album/nested.flac",
    ]);
    expect(maxActive).toBeLessThanOrEqual(16);
  });

  it("createBoundedRunner enforces FIFO order, concurrency cap without permit leaks, and rejection release", async () => {
    const run = createBoundedRunner(2);
    let active = 0;
    let maxActive = 0;
    const order: Array<number> = [];
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const firstWave = Array.from({ length: 160 }, (_, index) =>
      run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(index);
        try {
          if (index < 2) await gate;
          if (index === 3) throw new Error("boom");
          return index;
        } finally {
          active -= 1;
        }
      }).catch(() => -3),
    );
    releaseGate();
    const results = await Promise.all(firstWave);
    expect(maxActive).toBe(2);
    expect(active).toBe(0);
    expect(order).toEqual(Array.from({ length: 160 }, (_, i) => i));
    expect(results[3]).toBe(-3);

    // Ensure no permit leak occurred after draining the first wave.
    const followUp = await Promise.all([run(async () => "a"), run(async () => "b")]);
    expect(followUp).toEqual(["a", "b"]);
  });

  it("readXmlAttr matches regex semantics across edge cases", () => {
    const decodeXmlEntities = (raw: string): string =>
      raw
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&amp;", "&");
    const refReadXmlAttr = (attrs: string, name: string): string | undefined => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*"([^"]*)"`, "u").exec(attrs);
      return match?.[1] !== undefined ? decodeXmlEntities(match[1]) : undefined;
    };

    const cases: ReadonlyArray<readonly [string, string]> = [
      ['begin="00:01.00"', "begin"],
      ['  begin = "00:02.00"  ', "begin"],
      ['\tbegin\t=\n"00:03.00"', "begin"],
      ['\u00a0begin="nbsp"\u3000end="ideographic"', "begin"],
      ['\u00a0begin="nbsp"\u3000end="ideographic"', "end"],
      ['data-begin="1s" begin="2s"', "begin"],
      ['data-begin="1s"', "begin"],
      ['beginx="1s" begin="2s"', "begin"],
      ['title=\'begin="fake"\' begin="2s"', "begin"],
      ['title=\'foo begin="fake"\' begin="2s"', "begin"],
      ['a="begin=\\"x\\"" begin="2s"', "begin"],
      ['a="foo begin=\\"x\\"" begin="2s"', "begin"],
      ['begin=""', "begin"],
      ['begin=unquoted begin="2s"', "begin"],
      ['begin="unclosed', "begin"],
      ['begin="first" begin="second"', "begin"],
      ['begin="1"end="2"', "end"],
      ['text="a&amp;b &lt;c&gt; &quot;d&quot; &apos;e&apos;"', "text"],
      ['foo.bar="literal"', "foo.bar"],
      ['fooxbar="wrong"', "foo.bar"],
      ['begin  begin="ok"', "begin"],
      ['="emptyName"', ""],
      ['ttm:role="x-bg" ttm:agent="v2" itunes:key="L1"', "ttm:role"],
      ['ttm:role="x-bg" ttm:agent="v2" itunes:key="L1"', "missing"],
    ];

    for (const [attrs, name] of cases) {
      expect(readXmlAttr(attrs, name)).toBe(refReadXmlAttr(attrs, name));
    }
  });

  it("skips existingByKey scan when importing no audio files while preserving lyrics-only and mixed parity", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const internals = lib as unknown as {
      memoryTracks: Map<TrackId, unknown>;
    };
    const valuesSpy = vi.spyOn(internals.memoryTracks, "values");

    // Empty import: zero memoryTracks scans.
    const emptyRes = await lib.importFiles([], FIXED_NOW_MS);
    expect(emptyRes).toEqual({ importedTracks: [], skippedCount: 0, updatedLyricsCount: 0 });
    expect(valuesSpy).toHaveBeenCalledTimes(0);

    // Unsupported-only import: zero memoryTracks scans.
    const ignored = createFakeFile("notes.txt", "ignore", "text/plain");
    const unsupportedRes = await lib.importFiles([ignored], FIXED_NOW_MS);
    expect(unsupportedRes).toEqual({ importedTracks: [], skippedCount: 1, updatedLyricsCount: 0 });
    expect(valuesSpy).toHaveBeenCalledTimes(0);

    // Seed one audio track without lyrics.
    const flacBytes = buildFlacFile({ comments: ["TITLE=Echoes", "ARTIST=Test"] });
    const seedRes = await lib.importFiles(
      [createFakeFile("echoes.flac", flacBytes, "audio/flac")],
      FIXED_NOW_MS,
    );
    expect(seedRes.importedTracks).toHaveLength(1);
    const seededTrack = seedRes.importedTracks[0]!;
    expect(seededTrack.hasLyrics).toBe(false);
    valuesSpy.mockClear();

    // Lyrics-only import skips existingByKey (1 scan for sidecar attach instead of 2).
    const lyricsRes = await lib.importFiles(
      [createFakeFile("echoes.lrc", "[00:01.00]Hello\n")],
      FIXED_NOW_MS + 1,
    );
    expect(lyricsRes.importedTracks).toHaveLength(0);
    expect(lyricsRes.skippedCount).toBe(0);
    expect(lyricsRes.updatedLyricsCount).toBe(1);
    expect(valuesSpy).toHaveBeenCalledTimes(1);
    const attached = await lib.readLyrics(seededTrack.id);
    expect(attached?.lines[0]?.text).toBe("Hello");

    // Mixed import (audio + sidecar + unsupported) updates counts and imports properly.
    valuesSpy.mockClear();
    const flac2 = buildFlacFile({ comments: ["TITLE=Wave", "ARTIST=Test"] });
    const mixedRes = await lib.importFiles(
      [
        createFakeFile("wave.flac", flac2, "audio/flac"),
        createFakeFile("wave.lrc", "[00:02.00]World\n"),
        createFakeFile("cover.txt", "nope", "text/plain"),
      ],
      FIXED_NOW_MS + 2,
    );
    expect(mixedRes.importedTracks).toHaveLength(1);
    expect(mixedRes.skippedCount).toBe(1);
    expect(mixedRes.importedTracks[0]?.hasLyrics).toBe(true);
    expect(valuesSpy).toHaveBeenCalledTimes(2);
  });

  it("removeTrack preserves shared cover across first, middle, and last positions and exits early", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const sharedCover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const files = [0, 1, 2].map((i) =>
      createFakeFile(
        `shared-${i}.flac`,
        buildFlacFile({ comments: [`TITLE=Shared ${i}`], coverBytes: sharedCover }),
        "audio/flac",
      ),
    );
    const res = await lib.importFiles(files, FIXED_NOW_MS);
    expect(res.importedTracks).toHaveLength(3);
    const [first, middle, last] = res.importedTracks;
    const coverHash = first!.coverHash!;
    expect(middle!.coverHash).toBe(coverHash);
    expect(last!.coverHash).toBe(coverHash);

    // Removing first leaves cover intact.
    await lib.removeTrack(first!.id);
    expect(await lib.readCoverBlob(coverHash)).not.toBeNull();

    // Removing last leaves cover intact.
    await lib.removeTrack(last!.id);
    expect(await lib.readCoverBlob(coverHash)).not.toBeNull();

    // Removing final (middle) reference deletes cover.
    await lib.removeTrack(middle!.id);
    expect(await lib.readCoverBlob(coverHash)).toBeNull();

    // Verify early exit on shared cover match without allocating an array of all records.
    const internals = lib as unknown as {
      memoryTracks: Map<TrackId, { readonly track: { readonly coverHash?: string } }>;
    };
    const origValues = internals.memoryTracks.values.bind(internals.memoryTracks);
    let yielded = 0;
    internals.memoryTracks.set("local_keep" as TrackId, {
      track: { coverHash: "local_cov_early" },
    });
    internals.memoryTracks.set("local_other" as TrackId, {
      track: { coverHash: "local_cov_other" },
    });
    internals.memoryTracks.set("local_drop" as TrackId, {
      track: { coverHash: "local_cov_early" },
    });
    vi.spyOn(internals.memoryTracks, "values").mockImplementation(function* () {
      for (const entry of origValues()) {
        yielded += 1;
        yield entry;
      }
    } as never);
    await lib.removeTrack("local_drop" as TrackId);
    expect(yielded).toBe(1);
  });

  it("reads IndexedDB once per instance while import and remove reuse sorted memory tracks", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const lib = new LocalLibrary();
    const internals = lib as unknown as {
      tracksLoaded: boolean;
      idbGetAll: (storeName: string) => Promise<unknown>;
    };
    const idbSpy = vi.spyOn(internals, "idbGetAll");

    expect(await lib.loadTracks()).toEqual([]);
    expect(internals.tracksLoaded).toBe(true);
    expect(idbSpy).toHaveBeenCalledTimes(1);

    const olderBytes = buildFlacFile({ comments: ["TITLE=Older"] });
    const newerBytes = buildFlacFile({ comments: ["TITLE=Newer"] });
    const older = createFakeFile("older.flac", olderBytes, "audio/flac", FIXED_NOW_MS);
    const newer = createFakeFile("newer.flac", newerBytes, "audio/flac", FIXED_NOW_MS + 5_000);
    const imported = await lib.importFiles([older, newer], FIXED_NOW_MS);
    expect(imported.importedTracks).toHaveLength(2);
    expect(internals.tracksLoaded).toBe(true);
    expect(idbSpy).toHaveBeenCalledTimes(1);
    const olderTrack = imported.importedTracks.find((track) => track.title === "Older")!;
    const newerTrack = imported.importedTracks.find((track) => track.title === "Newer")!;

    const sorted = await lib.loadTracks();
    expect(sorted.map((track) => track.title)).toEqual(["Newer", "Older"]);
    expect(idbSpy).toHaveBeenCalledTimes(1);

    const reimport = await lib.importFiles([older], FIXED_NOW_MS + 10_000);
    expect(reimport.importedTracks.map((track) => track.id)).toEqual([olderTrack.id]);
    expect(reimport.importedTracks[0]?.updatedAtMs).toBe(FIXED_NOW_MS);
    expect(idbSpy).toHaveBeenCalledTimes(1);

    await lib.removeTrack(newerTrack.id);
    expect(internals.tracksLoaded).toBe(true);
    expect(idbSpy).toHaveBeenCalledTimes(1);
    const remaining = await lib.loadTracks();
    expect(remaining.map((track) => track.id)).toEqual([olderTrack.id]);
    expect(idbSpy).toHaveBeenCalledTimes(1);

    const reloaded = new LocalLibrary();
    const reloadedInternals = reloaded as unknown as {
      idbGetAll: (storeName: string) => Promise<unknown>;
    };
    const reloadedSpy = vi.spyOn(reloadedInternals, "idbGetAll");
    expect((await reloaded.loadTracks()).map((track) => track.id)).toEqual([olderTrack.id]);
    expect(reloadedSpy).toHaveBeenCalledTimes(1);
    expect((await reloaded.loadTracks()).map((track) => track.id)).toEqual([olderTrack.id]);
    expect(reloadedSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps tracks unloaded after a failed IndexedDB read and retries until it succeeds", async () => {
    const factory = new MemoryIndexedDbFactory();
    vi.stubGlobal("indexedDB", factory);
    const seeded = new LocalLibrary();
    const seededBytes = buildFlacFile({ comments: ["TITLE=Retry Me"] });
    const seededTrack = (
      await seeded.importFiles(
        [createFakeFile("retry.flac", seededBytes, "audio/flac")],
        FIXED_NOW_MS,
      )
    ).importedTracks[0]!;

    vi.stubGlobal("indexedDB", {
      open: () => {
        throw new Error("IndexedDB unavailable");
      },
    });
    const lib = new LocalLibrary();
    const internals = lib as unknown as {
      tracksLoaded: boolean;
      idbGetAll: (storeName: string) => Promise<unknown>;
    };
    const idbSpy = vi.spyOn(internals, "idbGetAll");

    expect(await lib.loadTracks()).toEqual([]);
    expect(await lib.loadTracks()).toEqual([]);
    expect(internals.tracksLoaded).toBe(false);
    expect(idbSpy).toHaveBeenCalledTimes(2);

    vi.stubGlobal("indexedDB", factory);
    expect((await lib.loadTracks()).map((track) => track.id)).toEqual([seededTrack.id]);
    expect(internals.tracksLoaded).toBe(true);
    expect(idbSpy).toHaveBeenCalledTimes(3);

    expect((await lib.loadTracks()).map((track) => track.id)).toEqual([seededTrack.id]);
    expect(idbSpy).toHaveBeenCalledTimes(3);
  });

  it("hashes local track and cover IDs identically on secure and insecure origins", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const cover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    const flacBytes = buildFlacFile({
      comments: ["TITLE=Origin Parity", "ARTIST=Test"],
      coverBytes: cover,
    });
    const secureLib = new LocalLibrary();
    const secureTrack = (
      await secureLib.importFiles(
        [createFakeFile("parity.flac", flacBytes, "audio/flac")],
        FIXED_NOW_MS,
      )
    ).importedTracks[0]!;

    stubInsecureCrypto();
    resetSha256FallbackCacheForTests();
    const insecureLib = new LocalLibrary();
    const insecureTrack = (
      await insecureLib.importFiles(
        [createFakeFile("parity.flac", flacBytes, "audio/flac")],
        FIXED_NOW_MS,
      )
    ).importedTracks[0]!;

    expect(secureTrack.id).toMatch(/^local_[0-9a-f]{24}$/u);
    expect(secureTrack.coverHash).toMatch(/^local_cov_[0-9a-f]{24}$/u);
    expect(insecureTrack.id).toBe(secureTrack.id);
    expect(insecureTrack.coverHash).toBe(secureTrack.coverHash);
    expect(isLocalTrackId(insecureTrack.id)).toBe(true);
    expect(isLocalCoverHash(insecureTrack.coverHash!)).toBe(true);
    const insecureCover = await insecureLib.readCoverBlob(insecureTrack.coverHash!);
    expect(new Uint8Array(await insecureCover!.arrayBuffer())).toEqual(cover);
    const reloaded = new LocalLibrary();
    expect((await reloaded.loadTracks()).map((track) => track.id)).toEqual([secureTrack.id]);
  });

  it("keeps stable IDs, skip-key reuse, and content dedup under insecure fallback", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    stubInsecureCrypto();
    resetSha256FallbackCacheForTests();
    const lib = new LocalLibrary();
    const cover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const bytes = buildFlacFile({ comments: ["TITLE=Dedup"], coverBytes: cover });
    const original = createFakeFile("original.flac", bytes, "audio/flac");
    const originalSpy = vi.spyOn(original, "arrayBuffer");
    const first = await lib.importFiles([original], FIXED_NOW_MS);
    const firstTrack = first.importedTracks[0]!;
    expect(originalSpy).toHaveBeenCalledTimes(1);

    const repeated = await lib.importFiles([original], FIXED_NOW_MS + 5_000);
    expect(repeated.importedTracks[0]?.id).toBe(firstTrack.id);
    expect(originalSpy).toHaveBeenCalledTimes(1);

    const renamed = createFakeFile("renamed.flac", bytes, "audio/flac", FIXED_NOW_MS + 1_000);
    const renamedSpy = vi.spyOn(renamed, "arrayBuffer");
    const byContent = await lib.importFiles([renamed], FIXED_NOW_MS + 10_000);
    expect(renamedSpy).toHaveBeenCalledTimes(1);
    expect(byContent.importedTracks[0]?.id).toBe(firstTrack.id);
    expect(byContent.importedTracks[0]?.coverHash).toBe(firstTrack.coverHash);
    expect(await lib.loadTracks()).toHaveLength(1);
    const internals = lib as unknown as { readonly memoryCovers: Map<string, unknown> };
    expect(internals.memoryCovers.size).toBe(1);

    const duplicateLib = new LocalLibrary();
    const duplicate = await duplicateLib.importFiles(
      [
        createFakeFile("dup-a.flac", bytes, "audio/flac"),
        createFakeFile("dup-b.flac", bytes, "audio/flac"),
      ],
      FIXED_NOW_MS,
    );
    expect(duplicate.importedTracks.map((track) => track.id)).toEqual([
      firstTrack.id,
      firstTrack.id,
    ]);
    expect(await duplicateLib.loadTracks()).toHaveLength(1);
  });

  it("preserves persisted track IDs and skip-key matches after switching to insecure fallback", async () => {
    const factory = new MemoryIndexedDbFactory();
    vi.stubGlobal("indexedDB", factory);
    const flacBytes = buildFlacFile({ comments: ["TITLE=Migrate"] });
    const flacFile = createFakeFile("migrate.flac", flacBytes, "audio/flac");
    const seeded = new LocalLibrary();
    const first = await seeded.importFiles([flacFile], FIXED_NOW_MS);
    const trackId = first.importedTracks[0]!.id;
    expect(first.importedTracks[0]?.hasLyrics).toBe(false);

    stubInsecureCrypto();
    resetSha256FallbackCacheForTests();
    const migrated = new LocalLibrary();
    expect((await migrated.loadTracks()).map((track) => track.id)).toEqual([trackId]);
    const lrc = createFakeFile("migrate.lrc", "[00:03.00]Migrated\n");
    const audioReadSpy = vi.spyOn(flacFile, "arrayBuffer");
    const result = await migrated.importFiles([flacFile, lrc], FIXED_NOW_MS + 10_000);
    expect(audioReadSpy).not.toHaveBeenCalled();
    expect(result.importedTracks[0]?.id).toBe(trackId);
    expect(result.importedTracks[0]?.hasLyrics).toBe(true);
    expect(result.updatedLyricsCount).toBe(1);
    expect((await migrated.readLyrics(trackId))?.lines[0]?.text).toBe("Migrated");

    await migrated.setLocalFavorite(trackId, true, FIXED_NOW_MS + 20_000);
    await migrated.flushMeta();
    const reloaded = new LocalLibrary();
    expect((await reloaded.loadTracks()).map((track) => track.id)).toEqual([trackId]);
    expect((await reloaded.readLyrics(trackId))?.lines[0]?.text).toBe("Migrated");
    expect((await reloaded.loadLocalFavorites()).trackIds).toEqual([trackId]);
  });

  it("imports multi-file large inputs and deduplicates covers under insecure fallback", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const cover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x55, 0x66, 0x77, 0x88]);
    const largeBytes = concatBytes(
      buildFlacFile({ comments: ["TITLE=Large A"], coverBytes: cover }),
      new Uint8Array(2 * 1024 * 1024 + 123).fill(7),
    );
    const smallBytes = buildFlacFile({ comments: ["TITLE=Small B"], coverBytes: cover });
    const makeFiles = () => [
      createFakeFile("large.flac", largeBytes, "audio/flac"),
      createFakeFile("small.flac", smallBytes, "audio/flac"),
      createFakeFile("large.lrc", "[00:01.00]Sidecar\n"),
    ];

    const secureLib = new LocalLibrary();
    const secure = await secureLib.importFiles(makeFiles(), FIXED_NOW_MS);
    stubInsecureCrypto();
    resetSha256FallbackCacheForTests();
    const insecureLib = new LocalLibrary();
    const insecure = await insecureLib.importFiles(makeFiles(), FIXED_NOW_MS);

    expect(secure.importedTracks).toHaveLength(2);
    expect(insecure.importedTracks).toHaveLength(2);
    expect(insecure.importedTracks.map((track) => track.id)).toEqual(
      secure.importedTracks.map((track) => track.id),
    );
    expect(insecure.importedTracks.map((track) => track.coverHash)).toEqual([
      secure.importedTracks[0]?.coverHash,
      secure.importedTracks[0]?.coverHash,
    ]);
    expect(insecure.importedTracks[0]?.hasLyrics).toBe(true);
    const largeTrack = insecure.importedTracks.find(
      (track) => track.sizeBytes === largeBytes.byteLength,
    )!;
    expect(largeTrack.id).toMatch(/^local_[0-9a-f]{24}$/u);
    const audioBlob = await insecureLib.readAudioBlob(largeTrack.id);
    expect(audioBlob?.size).toBe(largeBytes.byteLength);
    const internals = insecureLib as unknown as { readonly memoryCovers: Map<string, unknown> };
    expect(internals.memoryCovers.size).toBe(1);
    const reloaded = new LocalLibrary();
    expect((await reloaded.loadTracks()).map((track) => track.id).sort()).toEqual(
      secure.importedTracks.map((track) => track.id).sort(),
    );
  });

  it("imports with pure-JS hashing when insecure and WebAssembly is unavailable", async () => {
    vi.stubGlobal("indexedDB", new MemoryIndexedDbFactory());
    const cover = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 3, 2, 1]);
    const bytes = buildFlacFile({ comments: ["TITLE=No WASM"], coverBytes: cover });
    const secureLib = new LocalLibrary();
    const secureTrack = (
      await secureLib.importFiles(
        [createFakeFile("nowasm.flac", bytes, "audio/flac")],
        FIXED_NOW_MS,
      )
    ).importedTracks[0]!;

    stubInsecureCrypto();
    resetSha256FallbackCacheForTests();
    vi.stubGlobal("WebAssembly", undefined);
    const lib = new LocalLibrary();
    const track = (
      await lib.importFiles([createFakeFile("nowasm.flac", bytes, "audio/flac")], FIXED_NOW_MS)
    ).importedTracks[0]!;
    expect(track.id).toBe(secureTrack.id);
    expect(track.coverHash).toBe(secureTrack.coverHash);
  });
});

function buildOggPage(options: {
  readonly granule: bigint;
  readonly serialNo: number;
  readonly pageSeq: number;
  readonly headerType?: number;
  readonly payload: Uint8Array;
}): Uint8Array {
  const segTable: Array<number> = [];
  let remaining = options.payload.length;
  while (remaining >= 255) {
    segTable.push(255);
    remaining -= 255;
  }
  segTable.push(remaining);
  const page = new Uint8Array(27 + segTable.length + options.payload.length);
  page.set(utf8.encode("OggS"), 0);
  page[4] = 0; // version
  page[5] = options.headerType ?? 0;
  page.set(uint32LE(Number(options.granule & 0xffffffffn)), 6);
  page.set(uint32LE(Number((options.granule >> 32n) & 0xffffffffn)), 10);
  page.set(uint32LE(options.serialNo), 14);
  page.set(uint32LE(options.pageSeq), 18);
  page.set(uint32LE(0), 22); // CRC placeholder
  page[26] = segTable.length;
  page.set(segTable, 27);
  page.set(options.payload, 27 + segTable.length);
  return page;
}

function buildVorbisCommentBody(prefix: string, comments: ReadonlyArray<string>): Uint8Array {
  const vendor = utf8.encode("grace-test");
  const chunks: Array<Uint8Array> = [
    utf8.encode(prefix),
    uint32LE(vendor.length),
    vendor,
    uint32LE(comments.length),
  ];
  for (const comment of comments) {
    const encoded = utf8.encode(comment);
    chunks.push(uint32LE(encoded.length), encoded);
  }
  return concatBytes(...chunks);
}

function buildTestOggFile(options: {
  readonly codec: "opus" | "vorbis";
  readonly sampleRateHz: number;
  readonly audioPages: number;
  readonly payloadBytes?: number;
  readonly embedFakeOggS?: boolean;
  readonly lastPageGranuleOverride?: bigint;
  readonly lastPageSerialOverride?: number;
  readonly trailingJunk?: Uint8Array;
  readonly truncateLastBytes?: number;
  readonly comments?: ReadonlyArray<string>;
}): { readonly bytes: Uint8Array; readonly expectedGranule: bigint } {
  const serialNo = 0x1a2b3c4d;
  const comments = options.comments ?? ["TITLE=Tail Seek", "ARTIST=Grace Test"];
  const pages: Array<Uint8Array> = [];

  if (options.codec === "opus") {
    const opusHead = new Uint8Array(19);
    opusHead.set(utf8.encode("OpusHead"), 0);
    opusHead[8] = 1;
    opusHead[9] = 2;
    opusHead.set(uint32LE(options.sampleRateHz), 12);
    pages.push(
      buildOggPage({
        granule: 0n,
        serialNo,
        pageSeq: 0,
        headerType: 2,
        payload: opusHead,
      }),
    );
    pages.push(
      buildOggPage({
        granule: 0n,
        serialNo,
        pageSeq: 1,
        payload: buildVorbisCommentBody("OpusTags", comments),
      }),
    );
  } else {
    const vorbisHead = new Uint8Array(30);
    vorbisHead.set(utf8.encode("\u0001vorbis"), 0);
    vorbisHead.set(uint32LE(0), 7);
    vorbisHead[11] = 2;
    vorbisHead.set(uint32LE(options.sampleRateHz), 12);
    pages.push(
      buildOggPage({
        granule: 0n,
        serialNo,
        pageSeq: 0,
        headerType: 2,
        payload: vorbisHead,
      }),
    );
    pages.push(
      buildOggPage({
        granule: 0n,
        serialNo,
        pageSeq: 1,
        payload: buildVorbisCommentBody("\u0003vorbis", comments),
      }),
    );
    const setup = new Uint8Array(16);
    setup.set(utf8.encode("\u0005vorbis"), 0);
    pages.push(
      buildOggPage({
        granule: 0n,
        serialNo,
        pageSeq: 2,
        payload: setup,
      }),
    );
  }

  const payloadBytes = options.payloadBytes ?? 2048;
  const audioPayload = new Uint8Array(payloadBytes).fill(0x55);
  if (options.embedFakeOggS && payloadBytes >= 64) {
    // Valid-looking fake OggS header with a bogus higher granule inside the audio payload.
    audioPayload.set(utf8.encode("OggS"), 16);
    audioPayload[20] = 0; // version 0
    audioPayload[21] = 0; // headerType 0
    audioPayload.set(uint32LE(0x7fffffff), 22);
    audioPayload.set(uint32LE(0), 26);
    audioPayload.set(uint32LE(serialNo), 30);
    audioPayload[42] = 1;
    audioPayload[43] = 4; // does not reach EOF
  }

  let granule = 0n;
  let lastValidGranule = 0n;
  const startSeq = pages.length;
  for (let i = 0; i < options.audioPages; i += 1) {
    const isLast = i === options.audioPages - 1;
    granule += 48_000n;
    const pageGranule =
      isLast && options.lastPageGranuleOverride !== undefined
        ? options.lastPageGranuleOverride
        : granule;
    if (pageGranule !== 0xffffffffffffffffn && pageGranule > lastValidGranule) {
      lastValidGranule = pageGranule;
    }
    pages.push(
      buildOggPage({
        granule: pageGranule,
        serialNo:
          isLast && options.lastPageSerialOverride !== undefined
            ? options.lastPageSerialOverride
            : serialNo,
        pageSeq: startSeq + i,
        headerType: isLast ? 4 : 0,
        payload: audioPayload,
      }),
    );
  }

  if (options.trailingJunk !== undefined) {
    pages.push(options.trailingJunk);
  }
  let bytes = concatBytes(...pages);
  if (options.truncateLastBytes !== undefined && options.truncateLastBytes > 0) {
    bytes = bytes.subarray(0, bytes.length - options.truncateLastBytes);
  }
  return { bytes, expectedGranule: lastValidGranule };
}

function refParseOggDurationMs(bytes: Uint8Array): number {
  let pos = 0;
  let isOpus = false;
  let sampleRateHz = 0;
  let maxGranule = 0n;
  let packetCount = 0;
  while (pos + 27 <= bytes.length) {
    if (
      bytes[pos] !== 0x4f ||
      bytes[pos + 1] !== 0x67 ||
      bytes[pos + 2] !== 0x67 ||
      bytes[pos + 3] !== 0x53
    ) {
      break;
    }
    const segCount = bytes[pos + 26] ?? 0;
    if (pos + 27 + segCount > bytes.length) break;
    let bodyLen = 0;
    for (let i = 0; i < segCount; i += 1) bodyLen += bytes[pos + 27 + i] ?? 0;
    const bodyStart = pos + 27 + segCount;
    if (bodyStart + bodyLen > bytes.length) break;
    const lo = BigInt(new DataView(bytes.buffer, bytes.byteOffset + pos + 6, 4).getUint32(0, true));
    const hi = BigInt(
      new DataView(bytes.buffer, bytes.byteOffset + pos + 10, 4).getUint32(0, true),
    );
    const granule = (hi << 32n) | lo;
    if (granule > maxGranule && granule !== 0xffffffffffffffffn) maxGranule = granule;
    if (packetCount < 4) {
      const body = bytes.subarray(bodyStart, bodyStart + bodyLen);
      const header = new TextDecoder("latin1").decode(body.subarray(0, Math.min(8, body.length)));
      if (header.startsWith("OpusHead") && body.length >= 16) {
        isOpus = true;
        sampleRateHz =
          new DataView(body.buffer, body.byteOffset + 12, 4).getUint32(0, true) || 48_000;
      } else if (header.startsWith("\u0001vorbis") && body.length >= 16) {
        sampleRateHz = new DataView(body.buffer, body.byteOffset + 12, 4).getUint32(0, true);
      }
      packetCount += 1;
    }
    pos = bodyStart + bodyLen;
  }
  const rate = isOpus ? 48_000 : sampleRateHz;
  return rate > 0 && maxGranule > 0n ? Math.round((Number(maxGranule) / rate) * 1_000) : 0;
}

describe("parseOggTags tail seek parity", () => {
  it("matches forward scan for multi-page Opus with embedded fake OggS markers", () => {
    const { bytes, expectedGranule } = buildTestOggFile({
      codec: "opus",
      sampleRateHz: 44_100,
      audioPages: 120,
      payloadBytes: 2048,
      embedFakeOggS: true,
    });
    expect(bytes.length).toBeGreaterThan(200_000);
    const parsed = parseOggTags(bytes);
    expect(parsed?.title).toBe("Tail Seek");
    expect(parsed?.artist).toBe("Grace Test");
    expect(parsed?.sampleRateHz).toBe(44_100);
    expect(parsed?.durationMs).toBe(Math.round((Number(expectedGranule) / 48_000) * 1_000));
    expect(parsed?.durationMs).toBe(refParseOggDurationMs(bytes));
  });

  it("handles Vorbis streams and short (<64 KB) files with exact parity", () => {
    const vorbis = buildTestOggFile({
      codec: "vorbis",
      sampleRateHz: 44_100,
      audioPages: 80,
      payloadBytes: 2048,
      embedFakeOggS: true,
    });
    const parsedVorbis = parseOggTags(vorbis.bytes);
    expect(parsedVorbis?.sampleRateHz).toBe(44_100);
    expect(parsedVorbis?.durationMs).toBe(refParseOggDurationMs(vorbis.bytes));

    const shortOpus = buildTestOggFile({
      codec: "opus",
      sampleRateHz: 48_000,
      audioPages: 10,
      payloadBytes: 512,
      embedFakeOggS: true,
    });
    expect(shortOpus.bytes.length).toBeLessThan(64_000);
    expect(parseOggTags(shortOpus.bytes)?.durationMs).toBe(refParseOggDurationMs(shortOpus.bytes));

    const tinyOpus = buildTestOggFile({
      codec: "opus",
      sampleRateHz: 48_000,
      audioPages: 1,
      payloadBytes: 128,
    });
    expect(parseOggTags(tinyOpus.bytes)?.durationMs).toBe(refParseOggDurationMs(tinyOpus.bytes));
  });

  it("walks back across continuation pages and falls back on trailing junk, truncation, and chained serials", () => {
    const continuationTail = buildTestOggFile({
      codec: "opus",
      sampleRateHz: 48_000,
      audioPages: 100,
      payloadBytes: 2048,
      lastPageGranuleOverride: 0xffffffffffffffffn,
      embedFakeOggS: true,
    });
    expect(parseOggTags(continuationTail.bytes)?.durationMs).toBe(
      refParseOggDurationMs(continuationTail.bytes),
    );

    const trailingJunk = buildTestOggFile({
      codec: "opus",
      sampleRateHz: 48_000,
      audioPages: 100,
      payloadBytes: 2048,
      trailingJunk: new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22, 0x33]),
    });
    expect(parseOggTags(trailingJunk.bytes)?.durationMs).toBe(
      refParseOggDurationMs(trailingJunk.bytes),
    );

    const truncated = buildTestOggFile({
      codec: "opus",
      sampleRateHz: 48_000,
      audioPages: 100,
      payloadBytes: 2048,
      truncateLastBytes: 50,
    });
    expect(parseOggTags(truncated.bytes)?.durationMs).toBe(refParseOggDurationMs(truncated.bytes));

    const chainedSerial = buildTestOggFile({
      codec: "opus",
      sampleRateHz: 48_000,
      audioPages: 100,
      payloadBytes: 2048,
      lastPageSerialOverride: 0x99887766,
    });
    expect(parseOggTags(chainedSerial.bytes)?.durationMs).toBe(
      refParseOggDurationMs(chainedSerial.bytes),
    );
  });
});
