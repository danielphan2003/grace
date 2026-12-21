// @effect-diagnostics nodeBuiltinImport:off -- Filesystem fixture test for incoming audio resolver.
import { afterEach, describe, expect, it } from "bun:test";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { resolveIncomingAudioSource } from "./LibraryImporterResolve.ts";

const makeFlacBuffer = (size = 8192): Buffer => {
  const buf = Buffer.alloc(size);
  buf.write("fLaC", 0, "ascii");
  return buf;
};

describe("@grace/server/acquisition/LibraryImporterResolve", () => {
  const tempDirs: Array<string> = [];

  const createTempDir = async (): Promise<string> => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-importer-test-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves exact remote path layout under peer directory", async () => {
    const incoming = await createTempDir();
    const target = NodePath.join(incoming, "peerA", "Music", "Ashe", "Stop The Wedding!.flac");
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.writeFile(target, makeFlacBuffer());

    const resolved = await resolveIncomingAudioSource(
      incoming,
      "peerA",
      "Music\\Ashe\\Stop The Wedding!.flac",
    );
    expect(resolved).toEqual({
      path: await NodeFSP.realpath(target),
      ext: ".flac",
    });
  });

  it("resolves slskR completed_path_template layout with remote_parent and stem subdir", async () => {
    const incoming = await createTempDir();
    const jaydunnFile = NodePath.join(
      incoming,
      "Jaydunn",
      "Ashe",
      "Stop the Wedding!",
      "Stop the Wedding!.flac",
    );
    const korveckFile = NodePath.join(
      incoming,
      "Korveck",
      "Stop The Wedding!",
      "01 - Stop The Wedding!",
      "01 - Stop The Wedding!.flac",
    );
    await NodeFSP.mkdir(NodePath.dirname(jaydunnFile), { recursive: true });
    await NodeFSP.mkdir(NodePath.dirname(korveckFile), { recursive: true });
    await NodeFSP.writeFile(jaydunnFile, makeFlacBuffer());
    await NodeFSP.writeFile(korveckFile, makeFlacBuffer());

    const resolved1 = await resolveIncomingAudioSource(
      incoming,
      "Jaydunn",
      "Music\\Non-Album\\Ashe\\Stop the Wedding!.flac",
    );
    expect(resolved1?.path).toBe(await NodeFSP.realpath(jaydunnFile));
    expect(resolved1?.ext).toBe(".flac");

    const resolved2 = await resolveIncomingAudioSource(
      incoming,
      "Korveck",
      "library\\Ashe\\Stop The Wedding!\\01 - Stop The Wedding!.flac",
    );
    expect(resolved2?.path).toBe(await NodeFSP.realpath(korveckFile));
    expect(resolved2?.ext).toBe(".flac");
  });

  it("resolves slskR collision-suffixed duplicates inside the peer directory", async () => {
    const incoming = await createTempDir();
    const dupFile = NodePath.join(
      incoming,
      "BoulderBadgeDad",
      "Ashe - 2026 Stop The Wedding!",
      "01 - Stop The Wedding!",
      "01 - Stop The Wedding!_639334334078520000.flac",
    );
    await NodeFSP.mkdir(NodePath.dirname(dupFile), { recursive: true });
    await NodeFSP.writeFile(dupFile, makeFlacBuffer());

    const resolved = await resolveIncomingAudioSource(
      incoming,
      "BoulderBadgeDad",
      "@@music\\Ashe - 2026 Stop The Wedding!\\01 - Stop The Wedding!.flac",
    );
    expect(resolved?.path).toBe(await NodeFSP.realpath(dupFile));
    expect(resolved?.ext).toBe(".flac");
  });

  it("rejects path traversal, escaping symlinks, and invalid magic bytes", async () => {
    const incoming = await createTempDir();
    const outside = await createTempDir();

    const outsideFlac = NodePath.join(outside, "secret.flac");
    await NodeFSP.writeFile(outsideFlac, makeFlacBuffer());

    const peerDir = NodePath.join(incoming, "peerA");
    await NodeFSP.mkdir(peerDir, { recursive: true });
    await NodeFSP.symlink(outsideFlac, NodePath.join(peerDir, "secret.flac"));

    const fakeFlac = NodePath.join(peerDir, "fake.flac");
    await NodeFSP.writeFile(fakeFlac, Buffer.alloc(8192, 0x41));

    expect(await resolveIncomingAudioSource(incoming, "../outside", "secret.flac")).toBeNull();
    expect(
      await resolveIncomingAudioSource(incoming, "peerA", "../outside/secret.flac"),
    ).toBeNull();
    expect(await resolveIncomingAudioSource(incoming, "peerA", "secret.flac")).toBeNull();
    expect(await resolveIncomingAudioSource(incoming, "peerA", "fake.flac")).toBeNull();
  });
});
