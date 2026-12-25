import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { extractYoutubeTakeoutZip, readShazamExport } from "./takeoutZip.ts";

function buildZip(
  entries: ReadonlyArray<{
    name: string;
    content: string;
    deflate?: boolean;
    uncompressedSize?: number;
  }>,
) {
  const localParts: Array<Uint8Array<ArrayBuffer>> = [];
  const cdParts: Array<Uint8Array<ArrayBuffer>> = [];
  let offset = 0;
  const encoder = new TextEncoder();

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const rawBytes = encoder.encode(entry.content);
    const dataBytes = entry.deflate ? Uint8Array.from(NodeZlib.deflateRawSync(rawBytes)) : rawBytes;
    const method = entry.deflate ? 8 : 0;
    const uncompressedSize = entry.uncompressedSize ?? rawBytes.length;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, uncompressedSize, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, uncompressedSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    localParts.push(local, dataBytes);
    cdParts.push(cd);
    offset += local.length + dataBytes.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const part of cdParts) cdSize += part.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  return new Blob([...localParts, ...cdParts, eocd], { type: "application/zip" });
}

describe("extractYoutubeTakeoutZip", () => {
  it("extracts localized CSVs and filtered YouTube Music watch history while skipping videos and Kids profiles", async () => {
    const zip = buildZip([
      {
        name: "Takeout/YouTube và YouTube Music/video/huge-upload.mp4",
        content: "not-read-video-bytes",
        deflate: false,
      },
      {
        name: "Takeout/YouTube và YouTube Music/Kids/Profile/nhật ký xem.json",
        content: JSON.stringify([
          {
            header: "YouTube Âm nhạc",
            title: "Đã xem Kids Song",
            titleUrl: "https://music.youtube.com/watch?v=kid1",
            time: "2025-01-01T00:00:00Z",
          },
        ]),
        deflate: true,
      },
      {
        name: "Takeout/YouTube và YouTube Music/music (library and uploads)/music library songs.csv",
        content: "Mã video,Song Title,Album Title,Artist Name 1\nvid1,Night Drive,Neon,Luna\n",
        deflate: true,
      },
      {
        name: "Takeout/YouTube và YouTube Music/danh sách phát/danh sách phát.csv",
        content: "Mã nhận dạng danh sách phát,Tiêu đề gốc của danh sách phát\nPL1,Night Vibes\n",
        deflate: false,
      },
      {
        name: "Takeout/YouTube và YouTube Music/lịch sử/nhật ký xem.json",
        content: JSON.stringify([
          {
            header: "YouTube Âm nhạc",
            title: "Đã xem Night Drive",
            titleUrl: "https://music.youtube.com/watch?v=vid1",
            subtitles: [{ name: "Luna - Topic" }],
            time: "2026-01-01T12:00:00.000Z",
          },
          {
            header: "YouTube",
            title: "Đã xem Non Music Video",
            titleUrl: "https://www.youtube.com/watch?v=other",
            time: "2026-01-01T13:00:00.000Z",
          },
        ]),
        deflate: true,
      },
    ]);

    const extracted = await extractYoutubeTakeoutZip(zip);
    expect(extracted.csvCount).toBe(2);
    expect(extracted.playHistoryCount).toBe(1);
    expect(extracted.bundle.source).toBe("ytmusic-takeout-bundle");
    expect(extracted.bundle.files.map((f) => f.filename)).toEqual([
      "Takeout/YouTube và YouTube Music/music (library and uploads)/music library songs.csv",
      "Takeout/YouTube và YouTube Music/danh sách phát/danh sách phát.csv",
    ]);
    expect(extracted.bundle.playHistory).toEqual([
      {
        videoId: "vid1",
        title: "Night Drive",
        artists: ["Luna"],
        playedAtMs: Date.parse("2026-01-01T12:00:00.000Z"),
      },
    ]);
  });

  it("rejects deflated Takeout entries that expand beyond the decompression limit", async () => {
    const zip = buildZip([
      {
        name: "Takeout/YouTube và YouTube Music/music (library and uploads)/music library songs.csv",
        content: "x".repeat(4096),
        deflate: true,
        uncompressedSize: 32,
      },
    ]);
    await expect(extractYoutubeTakeoutZip(zip, 1024)).rejects.toThrow("too large");
  });
});

it("reads only SyncedSongs.csv from a Shazam ZIP and accepts the CSV directly", async () => {
  const csv = "artist,title,status,date,longitude,latitude";
  const archive = buildZip([
    { name: "other.csv", content: "ignored" },
    { name: "data/SyncedSongs.csv", content: csv, deflate: true },
  ]);
  expect(await readShazamExport(new File([archive], "data.zip"))).toBe(csv);
  expect(await readShazamExport(new File([csv], "SyncedSongs.csv"))).toBe(csv);
  await expect(readShazamExport(new File([buildZip([])], "data.zip"))).rejects.toThrow(
    "SyncedSongs.csv",
  );
});
