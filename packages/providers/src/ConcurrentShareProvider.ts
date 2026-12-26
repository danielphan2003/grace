// @effect-diagnostics nodeBuiltinImport:off -- Bounded-concurrency filesystem walk for Soulseek share listings.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  fsShareProvider,
  type FsLike,
  type FsLikeStats,
  type FsShareProviderOptions,
  type ShareEntry,
  type ShareProvider,
} from "slsk-client";

const SEPARATOR = "\\";
const DEFAULT_MAX_DEPTH = 32;
const DEFAULT_CONCURRENCY = 16;

export class Semaphore {
  private active = 0;
  private readonly waiters: Array<(() => void) | undefined> = [];
  private head = 0;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  private dequeue(): (() => void) | undefined {
    if (this.head >= this.waiters.length) return undefined;
    const next = this.waiters[this.head];
    this.waiters[this.head] = undefined;
    this.head += 1;
    if (this.head === this.waiters.length) {
      this.waiters.length = 0;
      this.head = 0;
    } else if (this.head >= 64 && this.head * 2 >= this.waiters.length) {
      this.waiters.splice(0, this.head);
      this.head = 0;
    }
    return next;
  }

  async use<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.dequeue();
      if (next !== undefined) next();
      else this.active -= 1;
    }
  }
}

export function createConcurrentShareProvider(
  options: FsShareProviderOptions,
  concurrency = DEFAULT_CONCURRENCY,
): ShareProvider {
  const base = fsShareProvider(options);
  const files: FsLike = options.fs ?? (NodeFSP as unknown as FsLike);
  const followSymlinks = options.followSymlinks !== false;
  const includeHidden = options.includeHidden === true;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const gate = new Semaphore(Math.max(1, concurrency));

  const rootOf = (folder: string): string => {
    if (typeof options.root === "function") return options.root(folder);
    if (typeof options.root === "string") return options.root;
    return NodePath.basename(folder) || folder;
  };

  const statOf = async (path: string): Promise<FsLikeStats | undefined> => {
    try {
      return await gate.use(() =>
        followSymlinks || !files.lstat ? files.stat(path) : files.lstat(path),
      );
    } catch {
      return undefined;
    }
  };

  const readNames = async (folder: string): Promise<string[]> => {
    try {
      return await gate.use(() => files.readdir(folder));
    } catch {
      return [];
    }
  };

  const scan = async (folder: string, virtual: string, depth: number): Promise<ShareEntry[]> => {
    if (depth > maxDepth) return [];
    const names = await readNames(folder);
    names.sort();
    const visible = includeHidden ? names : names.filter((name) => !name.startsWith("."));
    const children = await Promise.all(
      visible.map(async (name): Promise<ShareEntry[]> => {
        const path = NodePath.join(folder, name);
        const stats = await statOf(path);
        if (stats === undefined) return [];
        if (stats.isDirectory()) {
          return scan(path, virtual + SEPARATOR + name, depth + 1);
        }
        if (stats.isFile()) {
          return [
            {
              path: virtual + SEPARATOR + name,
              size: stats.size,
              id: path,
            },
          ];
        }
        return [];
      }),
    );
    return children.flat();
  };

  return {
    ...base,
    list: async () => {
      const folders = await Promise.all(
        options.folders.map(async (folder) => scan(folder, rootOf(folder), 1)),
      );
      return folders.flat();
    },
  };
}
