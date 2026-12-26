// @effect-diagnostics nodeBuiltinImport:off globalFetch:off cryptoRandomUUID:off -- The acquisition daemon owns the TCP client and its incoming files.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { FileAttribute, SlskClient, type SearchResult, type SlskClientOptions } from "slsk-client";
import { createConcurrentShareProvider } from "./ConcurrentShareProvider.ts";
import type { MusicProvider } from "./index.ts";

export interface SoulseekProvider extends MusicProvider {
  readonly mode: "native" | "slskr";
  search(query: string): Promise<Response>;
  searchStatus(id: string): Promise<Response>;
  download(peer: string, filename: string): Promise<Response>;
  status(id?: string): Promise<Response>;
  dispose(): void;
}

const metadata = {
  id: "soulseek",
  name: "Soulseek",
  capabilities: ["search", "download", "lossless", "p2p"],
  supportedEnvironments: ["server", "desktop"],
} as const;

export class SlskrHttpProvider implements SoulseekProvider {
  readonly id = metadata.id;
  readonly name = metadata.name;
  readonly capabilities = metadata.capabilities;
  readonly supportedEnvironments = metadata.supportedEnvironments;
  readonly mode = "slskr";
  private readonly url: string;
  private readonly token: string;
  private readonly controller = new AbortController();
  private state = "configured";

  constructor(url: string, token: string) {
    this.url = new URL(url).origin;
    this.token = token;
  }

  health() {
    return { state: this.state, mode: this.mode };
  }

  private async call(path: string, body?: object) {
    try {
      const response = await fetch(new URL("/api/v0/" + path, this.url), {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${this.token}`,
          origin: this.url,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(8000)]),
      });
      this.state = response.status === 401 || response.status >= 500 ? "unavailable" : "ready";
      return response;
    } catch (error) {
      this.state = "unavailable";
      throw error;
    }
  }
  search(query: string) {
    return this.call("searches", { query, target: "global" });
  }
  searchStatus(id: string) {
    return this.call("searches/" + encodeURIComponent(id));
  }
  download(peer: string, filename: string) {
    return this.call("transfers", { direction: "download", peer_username: peer, filename });
  }
  status(id?: string) {
    return this.call(id ? "transfers/" + encodeURIComponent(id) : "transfers");
  }
  dispose() {
    this.controller.abort();
  }
}

interface NativeConfig {
  username: string;
  password: string;
  downloadsDir: string;
  musicDir?: string;
}

interface Transfer {
  id: string;
  direction: "download";
  peer_username: string;
  filename: string;
  status: string;
  bytes_transferred: number;
  size?: number;
}

interface Search {
  id: string;
  isComplete: boolean;
  results: SearchResult[];
  status: string;
}

function makeRoom<T>(jobs: Map<string, T>, limit: number, finished: (job: T) => boolean) {
  if (jobs.size < limit) return true;
  for (const [key, job] of jobs) {
    if (finished(job)) return jobs.delete(key);
  }
  return false;
}

const missing = () => Response.json({ error: "not found" }, { status: 404 });
const busy = () => Response.json({ error: "provider busy" }, { status: 429 });
export class NativeSoulseekProvider implements SoulseekProvider {
  readonly id = metadata.id;
  readonly name = metadata.name;
  readonly capabilities = metadata.capabilities;
  readonly supportedEnvironments = metadata.supportedEnvironments;
  readonly mode = "native";
  private readonly config: NativeConfig;
  private readonly create: (options: SlskClientOptions) => SlskClient;
  private readonly searches = new Map<string, Search>();
  private readonly transfers = new Map<string, Transfer>();
  private readonly active = new Set<Promise<void>>();
  private client: SlskClient | undefined;
  private pending: Promise<SlskClient> | undefined;
  private state = "idle";

  constructor(
    config: NativeConfig,
    create = (options: SlskClientOptions) => new SlskClient(options),
  ) {
    this.config = config;
    this.create = create;
  }

  health() {
    return { state: this.state, mode: this.mode, sharing: !!this.config.musicDir };
  }

  private connect() {
    if (this.state === "disposed") throw new Error("Provider closed");
    if (this.pending) return this.pending;
    const { username, password, musicDir } = this.config;
    const client = this.create({
      timeout: 8000,
      downloadTimeout: 120_000,
      ...(musicDir
        ? {
            shares: createConcurrentShareProvider({
              folders: [musicDir],
              root: "music",
              followSymlinks: false,
            }),
            uploads: { slots: 1, queueLimit: 10 },
          }
        : {}),
    });
    this.client = client;
    this.state = "connecting";
    client.on("server-disconnect", ({ reconnecting }) => {
      if (this.client !== client) return;
      this.state = reconnecting ? "connecting" : "unavailable";
      if (!reconnecting) {
        this.pending = undefined;
        this.client = undefined;
        client.destroy();
      }
    });
    client.on("server-reconnect", () => {
      this.state = "ready";
    });
    this.pending = client
      .login(username, password)
      .then(() => {
        if (this.client !== client) throw new Error("Client closed");
        this.state = "ready";
        return client;
      })
      .catch((error) => {
        if (this.client === client) {
          this.state = "unavailable";
          this.pending = undefined;
          this.client = undefined;
          client.destroy();
        }
        throw error;
      });
    return this.pending;
  }

  async search(query: string) {
    const client = await this.connect();
    if (!makeRoom(this.searches, 64, (job) => job.isComplete)) return busy();
    const job: Search = {
      id: crypto.randomUUID(),
      status: "searching",
      isComplete: false,
      results: [],
    };
    this.searches.set(job.id, job);
    void client.search({ req: query, timeout: 5000 }).then(
      (results) => {
        job.results = results.slice(0, 500);
        job.status = "complete";
        job.isComplete = true;
      },
      () => {
        job.status = "failed";
        job.isComplete = true;
      },
    );
    return Response.json({ id: job.id });
  }

  async searchStatus(id: string) {
    const job = this.searches.get(id);
    if (!job) return missing();
    const results = job.results.map(({ user, file, size, slots, attribs }) => ({
      username: user,
      filename: file,
      size,
      hasFreeUploadSlot: slots,
      bitrate: attribs[FileAttribute.Bitrate],
      length: attribs[FileAttribute.Duration],
    }));
    return Response.json({ ...job, results });
  }

  async download(peer: string, filename: string) {
    const base = NodePath.win32
      .basename(filename)
      .replace(/[\\:*?"<>|]/gu, "_")
      .trim();
    if (
      !peer ||
      peer.length > 160 ||
      peer.includes("..") ||
      peer === "." ||
      /[\\/:\p{Cc}]/u.test(peer) ||
      filename.length > 4096 ||
      filename.split(/[\\/]/u).some((part) => !part || part === "." || part === "..") ||
      !base ||
      base.startsWith(".") ||
      /\p{Cc}/u.test(base) ||
      !/\.(?:flac|m4a|opus|ogg|mp3|wav)$/iu.test(base)
    ) {
      return Response.json({ error: "invalid transfer target" }, { status: 400 });
    }
    const client = await this.connect();
    if (
      !makeRoom(this.transfers, 256, (item) => ["completed", "failed"].includes(item.status)) ||
      this.active.size >= 8
    )
      return busy();
    const job: Transfer = {
      id: crypto.randomUUID(),
      direction: "download",
      peer_username: peer,
      filename,
      status: "queued",
      bytes_transferred: 0,
    };
    this.transfers.set(job.id, job);
    const done = this.receive(client, job, base).catch(() => {
      job.status = "failed";
    });
    this.active.add(done);
    void done.then(() => this.active.delete(done));
    return Response.json(job);
  }

  async drain() {
    await Promise.all(this.active);
  }

  private async receive(client: SlskClient, job: Transfer, base: string) {
    const dir = NodePath.join(this.config.downloadsDir, job.peer_username);
    await NodeFSP.mkdir(dir, { recursive: true });
    if (!(await NodeFSP.lstat(dir)).isDirectory()) throw new Error("Invalid peer directory");
    // A private directory per transfer prevents overwrites and keeps partial files out of the importer.
    const folder = NodePath.join(dir, job.id);
    await NodeFSP.mkdir(folder);
    const path = NodePath.join(folder, ".partial");
    try {
      if (client !== this.client) throw new Error("Client closed");
      const controller = new AbortController();
      const download = client.download({
        user: job.peer_username,
        file: job.filename,
        path,
        signal: controller.signal,
      });
      download.on("progress", ({ receivedBytes, totalBytes }) => {
        if (Math.max(receivedBytes, totalBytes ?? 0) > 1024 ** 3) controller.abort();
        job.status = "transferring";
        job.bytes_transferred = receivedBytes;
        if (totalBytes !== undefined) job.size = totalBytes;
      });
      const { receivedBytes } = await download;
      if (!receivedBytes || controller.signal.aborted) throw new Error("Invalid file size");
      job.size = receivedBytes;
      job.bytes_transferred = receivedBytes;
      await NodeFSP.rename(path, NodePath.join(folder, base));
      job.status = "completed";
    } catch (error) {
      await NodeFSP.rm(path, { force: true });
      await NodeFSP.rmdir(folder);
      throw error;
    }
  }

  async status(id?: string) {
    if (!id) return Response.json([...this.transfers.values()]);
    const transfer = this.transfers.get(id);
    return transfer ? Response.json(transfer) : missing();
  }

  dispose() {
    const client = this.client;
    this.state = "disposed";
    this.client = undefined;
    this.pending = undefined;
    client?.destroy();
  }
}

export function createSoulseekProvider(
  env: Readonly<Record<string, string | undefined>>,
  downloadsDir: string,
): SoulseekProvider | undefined {
  const mode = env.GRACE_SLSK_MODE ?? "auto";
  const url = env.GRACE_SLSKR_URL?.trim();
  const token = env.GRACE_SLSKR_TOKEN?.trim();
  const username = env.SLSK_USERNAME?.trim();
  const password = env.SLSK_PASSWORD;
  const musicDir = env.GRACE_MUSIC_DIR?.trim();
  if ((mode === "slskr" || mode === "auto") && url && token)
    return new SlskrHttpProvider(url, token);
  if ((mode === "native" || (mode === "auto" && !url)) && username && password) {
    return new NativeSoulseekProvider({
      username,
      password,
      downloadsDir,
      ...(musicDir ? { musicDir } : {}),
    });
  }
  return undefined;
}
