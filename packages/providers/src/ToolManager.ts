// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Managed tools run in the acquisition daemon.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

export const MANAGED_TOOLS = ["yt-dlp", "slskr", "bgutil-pot"] as const;
export type ManagedTool = (typeof MANAGED_TOOLS)[number];

const isManagedTool = (value: string): value is ManagedTool =>
  (MANAGED_TOOLS as ReadonlyArray<string>).includes(value);

export interface Release {
  toolId: ManagedTool;
  version: string;
  releaseUrl: string;
  asset: string;
  checksumAsset?: string;
  expectedSha256?: string;
  archiveMember?: string;
}

export interface ToolSource {
  readonly repo: string;
  readonly asset: (tag: string, arch: string) => string | null;
  readonly checksumAsset?: string;
  readonly archiveMember?: string;
  readonly useReleaseDigest?: boolean;
}

const TOOL_VERSION_ARGS: Readonly<Record<ManagedTool, ReadonlyArray<string>>> = {
  "yt-dlp": ["--version"],
  slskr: ["version"],
  "bgutil-pot": ["--version"],
};

export const DEFAULT_TOOL_SOURCES: Readonly<Record<ManagedTool, ToolSource>> = {
  "yt-dlp": {
    repo: "yt-dlp/yt-dlp",
    asset: (_tag, arch) =>
      arch === "x64" ? "yt-dlp_linux" : arch === "arm64" ? "yt-dlp_linux_aarch64" : null,
    checksumAsset: "SHA2-256SUMS",
  },
  slskr: {
    repo: "snapetech-org/slskr",
    asset: (tag, arch) =>
      arch === "x64"
        ? `slskr-${tag}-x86_64-unknown-linux-musl.tar.gz`
        : arch === "arm64"
          ? `slskr-${tag}-aarch64-unknown-linux-musl.tar.gz`
          : null,
    checksumAsset: "SHA256SUMS.txt",
    archiveMember: "slskr",
  },
  "bgutil-pot": {
    repo: "jim60105/bgutil-ytdlp-pot-provider-rs",
    asset: (_tag, arch) =>
      arch === "x64"
        ? "bgutil-pot-linux-x86_64"
        : arch === "arm64"
          ? "bgutil-pot-linux-aarch64"
          : null,
    useReleaseDigest: true,
  },
};

const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/u;

function segment(name: string) {
  if (!SAFE_SEGMENT.test(name) || name === "current" || name === "previous")
    throw new Error("Invalid tool path");
  return name;
}

async function pointer(dir: string, name: string) {
  try {
    return segment(await NodeFSP.readlink(NodePath.join(dir, name)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function link(dir: string, name: string, version: string) {
  const temp = NodePath.join(dir, ".link-" + NodeCrypto.randomUUID());
  await NodeFSP.symlink(version, temp, "dir");
  try {
    await NodeFSP.rename(temp, NodePath.join(dir, name));
  } finally {
    await NodeFSP.unlink(temp).catch(() => {});
  }
}

const DEFAULT_ALLOWED_RELEASE_HOSTS: ReadonlySet<string> = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const MAX_CHECKSUMS_BYTES = 1024 * 1024;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_BYTES = 128 * 1024 * 1024;
const MAX_REDIRECTS = 3;

const digest = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const run = NodeUtil.promisify(NodeChildProcess.execFile);

const readBoundedBytes = async (response: Response, maxBytes: number): Promise<Uint8Array> => {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error("Release too large");
    }
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error("Release too large");
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("Release too large");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const matchesArchiveMember = (name: string, member: string): boolean => {
  if (name === member || name === `./${member}`) return true;
  const normalized = name.startsWith("./") ? name.slice(2) : name;
  const parts = normalized.split("/");
  return parts.length === 2 && parts[1] === member && SAFE_SEGMENT.test(parts[0] ?? "");
};

async function extractTarGzMember(archivePath: string, member: string): Promise<Uint8Array> {
  segment(member);
  const { stdout: listing } = await run("tar", ["-tzf", archivePath], {
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  const entry = listing
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((name) => matchesArchiveMember(name, member));
  if (!entry) throw new Error("Missing archive member");
  return new Promise<Uint8Array>((resolve, reject) => {
    const child = NodeChildProcess.spawn("tar", ["-xzf", archivePath, "-O", "--", entry], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new Error("Archive extraction timed out"));
    }, 30_000);
    child.stdout.on("data", (chunk: Uint8Array) => {
      total += chunk.byteLength;
      if (total > MAX_TOOL_BYTES) {
        child.kill("SIGKILL");
        fail(new Error("Release too large"));
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", fail);
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error("Archive extraction failed"));
        return;
      }
      resolve(new Uint8Array(Buffer.concat(chunks)));
    });
  });
}

const loaderEnv = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const key of [
    "NIX_LD",
    "NIX_LD_LIBRARY_PATH",
    "LD_LIBRARY_PATH",
    "SSL_CERT_FILE",
    "TMPDIR",
  ]) {
    const value = process.env[key];
    if (value !== undefined && value.length > 0) out[key] = value;
  }
  return out;
};

async function verifyToolBinary(toolId: ManagedTool, executable: string): Promise<void> {
  const attempts: ReadonlyArray<ReadonlyArray<string>> =
    toolId === "slskr" ? [TOOL_VERSION_ARGS.slskr, ["--version"]] : [TOOL_VERSION_ARGS[toolId]];
  const env = loaderEnv();
  let lastError: unknown;
  for (const args of attempts) {
    try {
      await run(executable, [...args], { timeout: 10_000, maxBuffer: 64 * 1024, env });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error("Tool verification failed", { cause: lastError });
}

export class ToolManager {
  private readonly root: string;
  private readonly request: typeof fetch;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly sources: Readonly<Record<ManagedTool, ToolSource>>;
  private readonly active = new Set<ManagedTool>();

  constructor(
    dataDir: string,
    request = fetch,
    allowedHosts?: ReadonlyArray<string>,
    sources: Readonly<Record<ManagedTool, ToolSource>> = DEFAULT_TOOL_SOURCES,
  ) {
    this.root = NodePath.resolve(dataDir, "tools");
    this.request = request;
    this.allowedHosts =
      allowedHosts !== undefined
        ? new Set(allowedHosts.map((h) => h.toLowerCase()))
        : DEFAULT_ALLOWED_RELEASE_HOSTS;
    this.sources = sources;
  }

  private assertAllowedUrl(url: URL) {
    if (url.protocol !== "https:" || url.port !== "") {
      throw new Error("Release must use HTTPS");
    }
    if (!this.allowedHosts.has(url.hostname.toLowerCase())) {
      throw new Error("Disallowed release host");
    }
  }

  private async fetchReleaseBytes(
    initialUrl: URL,
    maxBytes: number,
    headers?: Readonly<Record<string, string>>,
  ): Promise<Uint8Array> {
    let current = initialUrl;
    for (let hop = 0; ; hop += 1) {
      this.assertAllowedUrl(current);
      const response = await this.request(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
        ...(headers ? { headers } : {}),
      });
      if (
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308
      ) {
        const location = response.headers.get("location");
        if (!location || hop === MAX_REDIRECTS) {
          throw new Error("Invalid release redirect");
        }
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) throw new Error("Release unavailable");
      return readBoundedBytes(response, maxBytes);
    }
  }

  async resolveExecutable(toolId: ManagedTool): Promise<string | null> {
    if (!isManagedTool(toolId)) return null;
    const dir = NodePath.join(this.root, toolId);
    const current = await pointer(dir, "current");
    if (!current) return null;
    const executable = NodePath.join(dir, current, toolId);
    const stat = await NodeFSP.stat(executable).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat?.isFile()) return null;
    try {
      await NodeFSP.access(executable, NodeFSP.constants.X_OK);
      return executable;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EACCES") return null;
      throw error;
    }
  }

  status() {
    return Promise.all(
      MANAGED_TOOLS.map(async (toolId) => {
        const dir = NodePath.join(this.root, toolId);
        return {
          toolId,
          current: await pointer(dir, "current"),
          previous: await pointer(dir, "previous"),
          updating: this.active.has(toolId),
        };
      }),
    );
  }

  private async update(tool: ManagedTool, prepare: (dir: string) => Promise<string>) {
    if (!isManagedTool(tool) || this.active.has(tool)) throw new Error("Invalid or busy tool");
    this.active.add(tool);
    try {
      const dir = NodePath.join(this.root, tool);
      await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
      const version = await prepare(dir);
      const current = await pointer(dir, "current");
      if (current === version) return;
      if (current) await link(dir, "previous", current);
      await link(dir, "current", version);
    } finally {
      this.active.delete(tool);
    }
  }

  install(release: Release) {
    const { toolId, asset, version } = release;
    return this.update(toolId, async (dir) => {
      const target = NodePath.join(dir, segment(version));
      const base = new URL(release.releaseUrl);
      this.assertAllowedUrl(base);
      if (!base.pathname.endsWith("/")) base.pathname += "/";
      segment(asset);
      let expectedHash: string;
      if (release.expectedSha256 !== undefined) {
        const normalized = release.expectedSha256
          .trim()
          .toLowerCase()
          .replace(/^sha256:/u, "");
        if (!/^[a-f\d]{64}$/u.test(normalized)) throw new Error("Missing checksum");
        expectedHash = normalized;
      } else {
        const checksumAsset = segment(release.checksumAsset ?? "SHA2-256SUMS");
        const sumsBytes = await this.fetchReleaseBytes(
          new URL(checksumAsset, base),
          MAX_CHECKSUMS_BYTES,
        );
        const sums = new TextDecoder().decode(sumsBytes);
        const line = sums
          .split(/\r?\n/u)
          .map((row) => /^([a-f\d]{64})\s+\*?(.+)$/iu.exec(row.trim()))
          .find((match) => match?.[2] === asset);
        if (!line) throw new Error("Missing checksum");
        expectedHash = line[1]!.toLowerCase();
      }
      const bytes = await this.fetchReleaseBytes(new URL(asset, base), MAX_TOOL_BYTES);
      const downloadHash = digest(bytes);
      if (downloadHash !== expectedHash) throw new Error("Checksum mismatch");
      const stage = await NodeFSP.mkdtemp(NodePath.join(dir, ".stage-"));
      let backup: string | null = null;
      try {
        let executableBytes = bytes;
        if (release.archiveMember !== undefined) {
          const archivePath = NodePath.join(stage, "release.tar.gz");
          await NodeFSP.writeFile(archivePath, bytes, { mode: 0o600 });
          executableBytes = await extractTarGzMember(archivePath, release.archiveMember);
          await NodeFSP.unlink(archivePath).catch(() => {});
        }
        const executableHash = digest(executableBytes);
        const executable = NodePath.join(stage, toolId);
        await NodeFSP.writeFile(executable, executableBytes, { mode: 0o700 });
        await NodeFSP.writeFile(NodePath.join(stage, "sha256"), executableHash);
        await verifyToolBinary(toolId, executable);
        try {
          await NodeFSP.rename(stage, target);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
          backup = NodePath.join(dir, ".old-" + NodeCrypto.randomUUID());
          await NodeFSP.rename(target, backup);
          try {
            await NodeFSP.rename(stage, target);
          } catch (renameError) {
            await NodeFSP.rename(backup, target).catch(() => {});
            backup = null;
            throw renameError;
          }
          await NodeFSP.rm(backup, { recursive: true, force: true }).catch(() => {});
          backup = null;
        }
      } finally {
        if (backup !== null) {
          await NodeFSP.rm(backup, { recursive: true, force: true }).catch(() => {});
        }
        await NodeFSP.rm(stage, { recursive: true, force: true });
      }
      return version;
    });
  }

  async checkAndUpdate(
    toolId: ManagedTool,
    arch: string,
  ): Promise<{
    readonly toolId: ManagedTool;
    readonly updated: boolean;
    readonly version: string;
  }> {
    if (!isManagedTool(toolId)) throw new Error("Invalid tool");
    const source = this.sources[toolId];
    const metaBytes = await this.fetchReleaseBytes(
      new URL(`https://api.github.com/repos/${source.repo}/releases/latest`),
      MAX_METADATA_BYTES,
      { accept: "application/vnd.github+json", "user-agent": "Grace/1.0" },
    );
    const meta = JSON.parse(new TextDecoder().decode(metaBytes)) as {
      tag_name?: unknown;
      assets?: ReadonlyArray<{ name?: unknown; digest?: unknown }>;
    };
    const tag = typeof meta.tag_name === "string" ? segment(meta.tag_name.trim()) : "";
    if (!tag) throw new Error("Missing release tag");
    const current = await pointer(NodePath.join(this.root, toolId), "current");
    if (current === tag) return { toolId, updated: false, version: tag };
    const assetName = source.asset(tag, arch);
    if (!assetName) throw new Error("Unsupported architecture");
    const assetMeta = (meta.assets ?? []).find((entry) => entry.name === assetName);
    if (!assetMeta) throw new Error("Missing release asset");
    const rawDigest = typeof assetMeta.digest === "string" ? assetMeta.digest.trim() : "";
    const expectedSha256 =
      source.useReleaseDigest || rawDigest.startsWith("sha256:")
        ? rawDigest || undefined
        : undefined;
    if (source.useReleaseDigest && !expectedSha256) throw new Error("Missing checksum");
    await this.install({
      toolId,
      version: tag,
      releaseUrl: `https://github.com/${source.repo}/releases/download/${tag}`,
      asset: assetName,
      ...(source.checksumAsset ? { checksumAsset: source.checksumAsset } : {}),
      ...(source.archiveMember ? { archiveMember: source.archiveMember } : {}),
      ...(expectedSha256 ? { expectedSha256 } : {}),
    });
    return { toolId, updated: true, version: tag };
  }

  async updateAll(arch: string) {
    const results = await Promise.allSettled(
      MANAGED_TOOLS.map((toolId) => this.checkAndUpdate(toolId, arch)),
    );
    return results.map((result, index) => {
      const toolId = MANAGED_TOOLS[index]!;
      return result.status === "fulfilled"
        ? {
            ok: true as const,
            toolId: result.value.toolId,
            updated: result.value.updated,
            version: result.value.version,
          }
        : {
            toolId,
            ok: false as const,
            error: result.reason instanceof Error ? result.reason.message : "update failed",
          };
    });
  }

  rollback(tool: ManagedTool) {
    return this.update(tool, async (dir) => {
      const version = await pointer(dir, "previous");
      if (!version) throw new Error("No rollback available");
      const target = NodePath.join(dir, version);
      const expected = await NodeFSP.readFile(NodePath.join(target, "sha256"), "utf8");
      const executable = NodePath.join(target, tool);
      if (digest(await NodeFSP.readFile(executable)) !== expected)
        throw new Error("Checksum mismatch");
      await verifyToolBinary(tool, executable);
      return version;
    });
  }
}

export { createBgutilPotSession, runBgutilPot, type BgutilPotResult } from "./BgutilPot.ts";
