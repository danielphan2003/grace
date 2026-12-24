// @effect-diagnostics nodeBuiltinImport:off -- Managed tools run in the acquisition daemon.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const tools = ["yt-dlp", "slskr"] as const;
type Tool = (typeof tools)[number];
interface Release {
  toolId: Tool;
  version: string;
  releaseUrl: string;
  asset: string;
}

function segment(name: string) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/u.test(name) ||
    name === "current" ||
    name === "previous"
  )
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
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const MAX_CHECKSUMS_BYTES = 1024 * 1024;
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

export class ToolManager {
  private readonly root: string;
  private readonly request: typeof fetch;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly active = new Set<Tool>();

  constructor(dataDir: string, request = fetch, allowedHosts?: ReadonlyArray<string>) {
    this.root = NodePath.resolve(dataDir, "tools");
    this.request = request;
    this.allowedHosts =
      allowedHosts !== undefined
        ? new Set(allowedHosts.map((h) => h.toLowerCase()))
        : DEFAULT_ALLOWED_RELEASE_HOSTS;
  }

  private assertAllowedUrl(url: URL) {
    if (url.protocol !== "https:" || url.port !== "") {
      throw new Error("Release must use HTTPS");
    }
    if (!this.allowedHosts.has(url.hostname.toLowerCase())) {
      throw new Error("Disallowed release host");
    }
  }

  private async fetchReleaseBytes(initialUrl: URL, maxBytes: number): Promise<Uint8Array> {
    let current = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      this.assertAllowedUrl(current);
      const response = await this.request(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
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
    throw new Error("Too many release redirects");
  }

  status() {
    return Promise.all(
      tools.map(async (toolId) => {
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

  private async update(tool: Tool, prepare: (dir: string) => Promise<string>) {
    if (!tools.includes(tool) || this.active.has(tool)) throw new Error("Invalid or busy tool");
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
      const sumsBytes = await this.fetchReleaseBytes(
        new URL("SHA2-256SUMS", base),
        MAX_CHECKSUMS_BYTES,
      );
      const sums = new TextDecoder().decode(sumsBytes);
      const line = sums
        .split(/\r?\n/u)
        .map((row) => /^([a-f\d]{64})\s+\*?(.+)$/iu.exec(row))
        .find((match) => match?.[2] === asset);
      if (!line) throw new Error("Missing checksum");
      const bytes = await this.fetchReleaseBytes(new URL(asset, base), MAX_TOOL_BYTES);
      const hash = digest(bytes);
      if (hash !== line[1]!.toLowerCase()) throw new Error("Checksum mismatch");
      const stage = await NodeFSP.mkdtemp(NodePath.join(dir, ".stage-"));
      let backup: string | null = null;
      try {
        const executable = NodePath.join(stage, toolId);
        await NodeFSP.writeFile(executable, bytes, { mode: 0o700 });
        await NodeFSP.writeFile(NodePath.join(stage, "sha256"), hash);
        await run(executable, ["--version"], { timeout: 10_000, maxBuffer: 64 * 1024, env: {} });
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

  rollback(tool: Tool) {
    return this.update(tool, async (dir) => {
      const version = await pointer(dir, "previous");
      if (!version) throw new Error("No rollback available");
      const target = NodePath.join(dir, version);
      const expected = await NodeFSP.readFile(NodePath.join(target, "sha256"), "utf8");
      const executable = NodePath.join(target, tool);
      if (digest(await NodeFSP.readFile(executable)) !== expected)
        throw new Error("Checksum mismatch");
      await run(executable, ["--version"], { timeout: 10_000, maxBuffer: 64 * 1024, env: {} });
      return version;
    });
  }
}
