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

const digest = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const run = NodeUtil.promisify(NodeChildProcess.execFile);

export class ToolManager {
  private readonly root: string;
  private readonly request: typeof fetch;
  private readonly active = new Set<Tool>();

  constructor(dataDir: string, request = fetch) {
    this.root = NodePath.resolve(dataDir, "tools");
    this.request = request;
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
      if (base.protocol !== "https:") throw new Error("Release must use HTTPS");
      if (!base.pathname.endsWith("/")) base.pathname += "/";
      const get = async (file: string) => {
        const response = await this.request(new URL(file, base), {
          signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok) throw new Error("Release unavailable");
        return response;
      };
      segment(asset);
      const sums = await (await get("SHA2-256SUMS")).text();
      const line = sums
        .split(/\r?\n/u)
        .map((row) => /^([a-f\d]{64})\s+\*?(.+)$/iu.exec(row))
        .find((match) => match?.[2] === asset);
      if (!line) throw new Error("Missing checksum");
      const bytes = new Uint8Array(await (await get(asset)).arrayBuffer());
      const hash = digest(bytes);
      if (hash !== line[1]!.toLowerCase()) throw new Error("Checksum mismatch");
      const stage = await NodeFSP.mkdtemp(NodePath.join(dir, ".stage-"));
      try {
        const executable = NodePath.join(stage, toolId);
        await NodeFSP.writeFile(executable, bytes, { mode: 0o700 });
        await NodeFSP.writeFile(NodePath.join(stage, "sha256"), hash);
        await run(executable, ["--version"], { timeout: 10_000, maxBuffer: 64 * 1024, env: {} });
        await NodeFSP.rename(stage, target);
      } finally {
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
