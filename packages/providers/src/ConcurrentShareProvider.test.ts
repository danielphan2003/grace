// @effect-diagnostics nodeBuiltinImport:off -- Local filesystem fixtures verify share provider parity.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { describe, expect, test } from "bun:test";
import {
  fsShareProvider,
  iterate,
  type FsLike,
  type FsLikeFileHandle,
  type FsShareProviderOptions,
  type ShareEntry,
  type ShareProvider,
} from "slsk-client";
import { createConcurrentShareProvider, Semaphore } from "./ConcurrentShareProvider.ts";

const collect = async (provider: ShareProvider): Promise<ShareEntry[]> => {
  const entries: ShareEntry[] = [];
  for await (const entry of iterate(provider.list())) {
    entries.push(entry);
  }
  return entries;
};

const withTempDir = async <A>(prefix: string, fn: (dir: string) => Promise<A>): Promise<A> => {
  const dir = await NodeFSP.mkdtemp(NodePath.resolve(prefix));
  try {
    return await fn(dir);
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
};

const readStream = async (stream: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
};

describe("concurrent Soulseek share provider", () => {
  test("matches fsShareProvider order, filtering, symlink refusal, and empty directories", async () => {
    await withTempDir(".grace-share-parity-", async (tmpDir) => {
      const rootA = NodePath.join(tmpDir, "Library A");
      const rootB = NodePath.join(tmpDir, "Library B");
      const albumA = NodePath.join(rootA, "Album A");
      const emptyDir = NodePath.join(albumA, "Empty");
      const hiddenDir = NodePath.join(albumA, ".hidden-dir");
      const nested = NodePath.join(rootB, "nested");

      await NodeFSP.mkdir(emptyDir, { recursive: true });
      await NodeFSP.mkdir(hiddenDir, { recursive: true });
      await NodeFSP.mkdir(nested, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(albumA, "01 Track.flac"), "first");
      await NodeFSP.writeFile(NodePath.join(albumA, "02 Track.mp3"), "second");
      await NodeFSP.writeFile(NodePath.join(albumA, ".hidden.flac"), "hidden");
      await NodeFSP.writeFile(NodePath.join(hiddenDir, "secret.flac"), "secret");
      await NodeFSP.mkdir(NodePath.join(rootA, "Album B"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(rootA, "Album B", "song.flac"), "song");
      await NodeFSP.writeFile(NodePath.join(rootA, "z.flac"), "last");
      await NodeFSP.writeFile(NodePath.join(rootA, ".DS_Store"), "metadata");
      await NodeFSP.writeFile(NodePath.join(rootB, "a.wav"), "wave");
      await NodeFSP.writeFile(NodePath.join(nested, "b.ogg"), "ogg");
      await NodeFSP.symlink("z.flac", NodePath.join(rootA, "link-file.flac"));
      await NodeFSP.symlink("Album A", NodePath.join(rootA, "link-dir"));
      await NodeFSP.symlink("missing.flac", NodePath.join(rootA, "broken-link.flac"));

      const options: FsShareProviderOptions = {
        folders: [rootA, rootB, NodePath.join(tmpDir, "missing-root")],
        root: "music",
        followSymlinks: false,
      };
      const base = fsShareProvider(options);
      const sequential = createConcurrentShareProvider(options, 1);
      const concurrent = createConcurrentShareProvider(options, 16);

      const expected = await collect(base);
      expect(expected.map((entry) => entry.path)).toEqual([
        "music\\Album A\\01 Track.flac",
        "music\\Album A\\02 Track.mp3",
        "music\\Album B\\song.flac",
        "music\\z.flac",
        "music\\a.wav",
        "music\\nested\\b.ogg",
      ]);
      expect(await collect(sequential)).toEqual(expected);
      expect(await collect(concurrent)).toEqual(expected);
      expect(await collect(concurrent)).toEqual(expected);

      const zEntry = expected.find((entry) => entry.path === "music\\z.flac")!;
      expect(await concurrent.stat!(zEntry)).toEqual({ size: 4 });
      expect(await base.stat!(zEntry)).toEqual({ size: 4 });
      expect(await readStream(await concurrent.read(zEntry, { start: 1 }))).toBe("ast");

      const linkEntry: ShareEntry = {
        path: "music\\link-file.flac",
        size: 0,
        id: NodePath.join(rootA, "link-file.flac"),
      };
      expect(await concurrent.stat!(linkEntry)).toBeUndefined();
      expect(await base.stat!(linkEntry)).toBeUndefined();

      const hiddenBase = fsShareProvider({ ...options, includeHidden: true });
      const hiddenConcurrent = createConcurrentShareProvider(
        { ...options, includeHidden: true },
        8,
      );
      const hiddenEntries = await collect(hiddenBase);
      expect(await collect(hiddenConcurrent)).toEqual(hiddenEntries);
      expect(hiddenEntries.map((entry) => entry.path)).toContain("music\\Album A\\.hidden.flac");
      expect(hiddenEntries.map((entry) => entry.path)).toContain(
        "music\\Album A\\.hidden-dir\\secret.flac",
      );
      expect(hiddenEntries.map((entry) => entry.path)).toContain("music\\.DS_Store");
      expect(hiddenEntries.map((entry) => entry.path)).not.toContain("music\\link-file.flac");
    });
  });

  test("matches fsShareProvider when directories and files fail with permission or ENOENT errors", async () => {
    await withTempDir(".grace-share-errors-", async (tmpDir) => {
      const root = NodePath.join(tmpDir, "root");
      const deniedDir = NodePath.join(root, "denied");
      const missingDir = NodePath.join(root, "missing");
      const deniedFile = NodePath.join(root, "denied.flac");
      await NodeFSP.mkdir(deniedDir, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(deniedDir, "secret.flac"), "secret");
      await NodeFSP.writeFile(deniedFile, "denied");
      await NodeFSP.writeFile(NodePath.join(root, "ok.flac"), "ok");

      const failWith = (code: string): Error => {
        const error = new Error(code) as NodeJS.ErrnoException;
        error.code = code;
        return error;
      };
      const fsLike: FsLike = {
        readdir: async (path) => {
          if (path === deniedDir) throw failWith("EACCES");
          if (path === missingDir) throw failWith("ENOENT");
          return NodeFSP.readdir(path);
        },
        stat: async (path) => {
          if (path === deniedFile) throw failWith("EACCES");
          return NodeFSP.stat(path);
        },
        lstat: async (path) => {
          if (path === deniedFile) throw failWith("EACCES");
          return NodeFSP.lstat(path);
        },
        open: async (path, flags) => {
          const handle = await NodeFSP.open(path, flags);
          return handle as unknown as FsLikeFileHandle;
        },
      };

      const options: FsShareProviderOptions = {
        folders: [root],
        root: (folder) => NodePath.basename(folder),
        fs: fsLike,
        followSymlinks: false,
      };
      const base = fsShareProvider(options);
      const concurrent = createConcurrentShareProvider(options, 4);
      const expected = await collect(base);
      expect(expected.map((entry) => entry.path)).toEqual(["root\\ok.flac"]);
      expect(await collect(concurrent)).toEqual(expected);
      expect(await concurrent.stat!(expected[0]!)).toEqual({ size: 2 });
      expect(
        await concurrent.stat!({
          path: "root\\denied.flac",
          size: 0,
          id: deniedFile,
        }),
      ).toBeUndefined();
    });
  });

  test("refuses symlinked directories when followSymlinks is disabled", async () => {
    await withTempDir(".grace-share-symlink-", async (tmpDir) => {
      const root = NodePath.join(tmpDir, "root");
      const target = NodePath.join(tmpDir, "outside");
      await NodeFSP.mkdir(root, { recursive: true });
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, "outside.flac"), "outside");
      await NodeFSP.symlink(target, NodePath.join(root, "linked-dir"));

      const options: FsShareProviderOptions = {
        folders: [root],
        root: "music",
        followSymlinks: false,
      };
      const base = await collect(fsShareProvider(options));
      const concurrent = await collect(createConcurrentShareProvider(options, 16));
      expect(concurrent).toEqual(base);
      expect(concurrent).toEqual([]);
    });
  });

  test("Semaphore preserves FIFO order, concurrency bounds, compaction, and rejection release", async () => {
    const semaphore = new Semaphore(3);
    let active = 0;
    let maxActive = 0;
    const order: Array<number> = [];
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const jobs = Array.from({ length: 180 }, (_, index) =>
      semaphore
        .use(async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          order.push(index);
          try {
            if (index < 3) await gate;
            if (index === 5) throw new Error("task failure");
            return index;
          } finally {
            active -= 1;
          }
        })
        .catch(() => -1),
    );

    releaseGate();
    const results = await Promise.all(jobs);
    expect(maxActive).toBe(3);
    expect(active).toBe(0);
    expect(order).toEqual(Array.from({ length: 180 }, (_, i) => i));
    expect(results[5]).toBe(-1);
    expect(results[179]).toBe(179);
  });
});
