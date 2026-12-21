// @effect-diagnostics nodeBuiltinImport:off -- tests atomic FLAC picture embedding against fixture audio files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "bun:test";

import * as FlacParser from "../scanner/FlacParser.ts";
import { FIXTURES_TRACKS_DIR } from "../testing/app.testkit.ts";
import { embedFlacCoverBytes, embedFlacCoverInFile } from "./FlacCoverEmbed.ts";

describe("@grace/server/acquisition/FlacCoverEmbed", () => {
  it("embeds a front cover PICTURE block into a coverless FLAC without losing tags", async () => {
    const flacBytes = new Uint8Array(
      await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac")),
    );
    const coverBytes = new Uint8Array(
      await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png")),
    );

    const before = FlacParser.parseFlacMetadata(flacBytes);
    expect(before?.picture).toBeUndefined();

    const embedded = embedFlacCoverBytes(flacBytes, {
      mimeType: "image/png",
      data: coverBytes,
    });
    expect(embedded.status).toBe("embedded");
    expect(embedded.bytes).toBeDefined();

    const after = FlacParser.parseFlacMetadata(embedded.bytes!);
    expect(after?.title).toBe(before?.title);
    expect(after?.artist).toBe(before?.artist);
    expect(after?.durationMs).toBe(before?.durationMs);
    expect(after?.sampleRateHz).toBe(before?.sampleRateHz);
    expect(after?.picture?.mimeType).toBe("image/png");
    expect(after?.picture?.data).toEqual(coverBytes);
  });

  it("embeds atomically on disk and never overwrites an existing embedded cover", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-flac-cover-"));
    try {
      const target = NodePath.join(dir, "02-tau-ceti-dawn.flac");
      await NodeFSP.copyFile(NodePath.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"), target);
      const coverBytes = new Uint8Array(
        await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png")),
      );

      const first = await embedFlacCoverInFile(target, {
        mimeType: "image/png",
        data: coverBytes,
      });
      expect(first).toBe("embedded");

      const parsed = FlacParser.parseFlacMetadata(new Uint8Array(await NodeFSP.readFile(target)));
      expect(parsed?.picture?.mimeType).toBe("image/png");
      expect(parsed?.picture?.data).toEqual(coverBytes);

      const second = await embedFlacCoverInFile(target, {
        mimeType: "image/png",
        data: coverBytes,
      });
      expect(second).toBe("already_present");

      const withCover = NodePath.join(dir, "01-grace-note.flac");
      await NodeFSP.copyFile(NodePath.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"), withCover);
      const untouched = await embedFlacCoverInFile(withCover, {
        mimeType: "image/png",
        data: coverBytes,
      });
      expect(untouched).toBe("already_present");
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects mismatched image magic bytes and non-FLAC inputs", async () => {
    const flacBytes = new Uint8Array(
      await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac")),
    );
    const badMime = embedFlacCoverBytes(flacBytes, {
      mimeType: "image/jpeg",
      data: new Uint8Array(await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png"))),
    });
    expect(badMime.status).toBe("invalid");

    const badFlac = embedFlacCoverBytes(new Uint8Array([0x00, 0x01, 0x02, 0x03]), {
      mimeType: "image/png",
      data: new Uint8Array(await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png"))),
    });
    expect(badFlac.status).toBe("invalid");
  });
});
