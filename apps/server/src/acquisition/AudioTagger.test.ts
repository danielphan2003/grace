// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Tests atomic FLAC/MP3 retagging and LibraryImporter POST /retag endpoint.
import * as NodeFSP from "node:fs/promises";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "bun:test";
import * as Mediabunny from "mediabunny";

import * as FlacParser from "../scanner/FlacParser.ts";
import { FIXTURES_TRACKS_DIR } from "../testing/app.testkit.ts";
import { retagAudioFile, retagFlacBytes, retagMp3Bytes } from "./AudioTagger.ts";
import { createLibraryImporterServer } from "./LibraryImporter.ts";

const findFlacAudioOffset = (bytes: Uint8Array): number => {
  let pos = 4;
  while (pos + 4 <= bytes.byteLength) {
    const hdr = bytes[pos] ?? 0;
    const isLast = (hdr & 0x80) !== 0;
    const len =
      ((bytes[pos + 1] ?? 0) << 16) | ((bytes[pos + 2] ?? 0) << 8) | (bytes[pos + 3] ?? 0);
    pos += 4 + len;
    if (isLast) return pos;
  }
  return -1;
};

const makeSyntheticMp3Frame = (): Uint8Array => {
  // Minimal valid MPEG1 Layer3 128kbps 44.1kHz frame (417 bytes: sync 0xFF 0xFB 0x90 0x00).
  const frame = new Uint8Array(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  for (let i = 4; i < frame.byteLength; i += 1) {
    frame[i] = (i * 13) & 0xff;
  }
  return frame;
};

describe("@grace/server/acquisition/AudioTagger", () => {
  it("atomically retags FLAC Vorbis comments and replaces cover art without altering audio frames", async () => {
    const original = new Uint8Array(
      await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac")),
    );
    const coverBytes = new Uint8Array(
      await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png")),
    );
    const beforeAudioOffset = findFlacAudioOffset(original);
    expect(beforeAudioOffset).toBeGreaterThan(42);
    const beforeAudioFrames = original.subarray(beforeAudioOffset);

    const beforeMeta = FlacParser.parseFlacMetadata(original);
    expect(beforeMeta).toBeDefined();

    const updated = retagFlacBytes(original, {
      title: "Blinding Lights",
      artist: "The Weeknd",
      album: "After Hours",
      albumArtist: "The Weeknd",
      year: 2020,
      trackNumber: 9,
      discNumber: 1,
      clearCompilation: true,
      cover: { mimeType: "image/png", data: coverBytes },
    });
    expect(updated.status).toBe("retagged");
    expect(updated.bytes).toBeDefined();

    const afterMeta = FlacParser.parseFlacMetadata(updated.bytes!);
    expect(afterMeta?.title).toBe("Blinding Lights");
    expect(afterMeta?.artist).toBe("The Weeknd");
    expect(afterMeta?.album).toBe("After Hours");
    expect(afterMeta?.trackNumber).toBe(9);
    expect(afterMeta?.discNumber).toBe(1);
    expect(afterMeta?.durationMs).toBe(beforeMeta?.durationMs);
    expect(afterMeta?.sampleRateHz).toBe(beforeMeta?.sampleRateHz);
    expect(afterMeta?.picture?.mimeType).toBe("image/png");
    expect(afterMeta?.picture?.data).toEqual(coverBytes);

    const afterAudioOffset = findFlacAudioOffset(updated.bytes!);
    const afterAudioFrames = updated.bytes!.subarray(afterAudioOffset);
    expect(afterAudioFrames).toEqual(beforeAudioFrames);
  });

  it("atomically writes ID3v2.4 tags and APIC cover on MP3 without altering MPEG audio frames", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-mp3-retag-"));
    try {
      const audioFrames = makeSyntheticMp3Frame();
      const coverBytes = new Uint8Array(
        await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png")),
      );

      const first = retagMp3Bytes(audioFrames, {
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
        albumArtist: "M83",
        year: 2011,
        trackNumber: 2,
        discNumber: 1,
        clearCompilation: true,
        cover: { mimeType: "image/png", data: coverBytes },
      });
      expect(first.status).toBe("retagged");
      expect(first.bytes).toBeDefined();

      // Verify audio frames at the tail are byte-for-byte identical.
      const tail = first.bytes!.subarray(first.bytes!.byteLength - audioFrames.byteLength);
      expect(tail).toEqual(audioFrames);

      // Write to disk and verify Mediabunny reads the exact tags & cover back.
      const mp3Path = NodePath.join(dir, "track.mp3");
      await NodeFSP.writeFile(mp3Path, first.bytes!);

      const input = new Mediabunny.Input({
        source: new Mediabunny.FilePathSource(mp3Path),
        formats: [Mediabunny.MP3],
      });
      try {
        const tags = await input.getMetadataTags();
        expect(tags.title).toBe("Midnight City");
        expect(tags.artist).toBe("M83");
        expect(tags.album).toBe("Hurry Up, We're Dreaming");
        expect(tags.albumArtist).toBe("M83");
        expect(tags.trackNumber).toBe(2);
        expect(tags.images?.[0]?.mimeType).toBe("image/png");
        expect(tags.images?.[0]?.data).toEqual(coverBytes);
      } finally {
        input.dispose();
      }
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("returns unsupported_format without modifying non-FLAC/MP3 files", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-unsupported-retag-"));
    try {
      const m4aPath = NodePath.join(dir, "sample.m4a");
      const original = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
      await NodeFSP.writeFile(m4aPath, original);
      const res = await retagAudioFile(m4aPath, { album: "Canonical Album" });
      expect(res).toEqual({ status: "unsupported_format", format: "m4a" });
      expect(new Uint8Array(await NodeFSP.readFile(m4aPath))).toEqual(original);
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("exposes POST /retag on LibraryImporter to atomically update tags and cover on disk", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-importer-retag-"));
    const musicDir = NodePath.join(dir, "music");
    const incomingDir = NodePath.join(dir, "incoming");
    await NodeFSP.mkdir(NodePath.join(musicDir, "Grace Inbox", "Artist"), { recursive: true });
    await NodeFSP.mkdir(incomingDir, { recursive: true });

    const relPath = "Grace Inbox/Artist/track.flac";
    const absPath = NodePath.join(musicDir, relPath);
    await NodeFSP.copyFile(NodePath.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"), absPath);
    const coverBytes = new Uint8Array(
      await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png")),
    );

    const server = createLibraryImporterServer({
      incomingDir,
      musicDir,
      rsgainPath: "",
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as NodeNet.AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const response = await fetch(`${baseUrl}/retag`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          relativePath: relPath,
          title: "Tau Ceti Dawn",
          artist: "Vesper",
          album: "Canonical Release",
          albumArtist: "Vesper",
          year: 2024,
          trackNumber: 3,
          clearCompilation: true,
          cover: {
            mimeType: "image/png",
            dataBase64: Buffer.from(coverBytes).toString("base64"),
          },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        status: string;
        format: string;
        relativePath: string;
      };
      expect(body.status).toBe("retagged");
      expect(body.format).toBe("flac");
      expect(body.relativePath).toBe(relPath);

      const parsed = FlacParser.parseFlacMetadata(new Uint8Array(await NodeFSP.readFile(absPath)));
      expect(parsed?.title).toBe("Tau Ceti Dawn");
      expect(parsed?.artist).toBe("Vesper");
      expect(parsed?.album).toBe("Canonical Release");
      expect(parsed?.trackNumber).toBe(3);
      expect(parsed?.picture?.mimeType).toBe("image/png");
      expect(parsed?.picture?.data).toEqual(coverBytes);

      // Path traversal must be rejected.
      const badPath = await fetch(`${baseUrl}/retag`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          relativePath: "../escape.flac",
          album: "Bad",
        }),
      });
      expect(badPath.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
