// @effect-diagnostics globalTimers:off nodeBuiltinImport:off -- Small loopback-only importer with a bounded request body and filesystem scope.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

const SUPPORTED_EXTENSIONS = new Set([".flac", ".m4a", ".opus", ".ogg", ".mp3", ".wav"]);

const config = {
  host: process.env.GRACE_IMPORT_HOST ?? "127.0.0.1",
  port: Number.parseInt(process.env.GRACE_IMPORT_PORT ?? "5032", 10),
  incomingDir: process.env.GRACE_IMPORT_INCOMING_DIR ?? "/incoming",
  musicDir: process.env.GRACE_IMPORT_MUSIC_DIR ?? "/music",
  rsgainPath: process.env.GRACE_RSGAIN_PATH ?? "rsgain",
};

const reply = (res: NodeHttp.ServerResponse, status: number, payload: unknown): void => {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(payload));
};

const readBody = async (req: NodeHttp.IncomingMessage): Promise<unknown> => {
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;
  for await (const part of req) {
    const chunk = part as Uint8Array;
    bytes += chunk.byteLength;
    if (bytes > 16 * 1024) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

const safeName = (value: string): string =>
  value
    .normalize("NFKC")
    .replace(/\p{Cc}|\/|[\\:*?"<>|]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 100) || "Unknown";

const matchesAudioMagic = (ext: string, magic: Buffer, bytesRead: number): boolean => {
  if (bytesRead < 4) return false;
  switch (ext) {
    case ".flac":
      return magic.subarray(0, 4).toString("ascii") === "fLaC";
    case ".m4a":
      return bytesRead >= 8 && magic.subarray(4, 8).toString("ascii") === "ftyp";
    case ".opus":
    case ".ogg":
      return magic.subarray(0, 4).toString("ascii") === "OggS";
    case ".wav":
      return (
        bytesRead >= 12 &&
        magic.subarray(0, 4).toString("ascii") === "RIFF" &&
        magic.subarray(8, 12).toString("ascii") === "WAVE"
      );
    case ".mp3":
      return (
        magic.subarray(0, 3).toString("ascii") === "ID3" ||
        (magic[0] === 0xff && ((magic[1] ?? 0) & 0xe0) === 0xe0)
      );
    default:
      return false;
  }
};

const resolveSource = async (
  peer: string,
  filename: string,
): Promise<{ readonly path: string; readonly ext: string } | null> => {
  if (!/^[A-Za-z0-9._-]{1,160}$/u.test(peer)) return null;
  const normalized = filename.replaceAll("\\", "/");
  if (
    normalized.length === 0 ||
    normalized.length > 4096 ||
    normalized.startsWith("/") ||
    normalized.includes("\0")
  ) {
    return null;
  }
  const ext = NodePath.extname(normalized).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) return null;
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  const incomingRoot = await NodeFSP.realpath(config.incomingDir);
  const source = await NodeFSP.realpath(NodePath.join(incomingRoot, peer, ...parts)).catch(
    () => null,
  );
  if (source === null || !source.startsWith(incomingRoot + NodePath.sep)) return null;
  const stat = await NodeFSP.stat(source);
  if (!stat.isFile() || stat.size < 4096 || stat.size > 1024 * 1024 * 1024) return null;
  const file = await NodeFSP.open(source, "r");
  try {
    const magic = Buffer.alloc(12);
    const read = await file.read(magic, 0, magic.length, 0);
    if (!matchesAudioMagic(ext, magic, read.bytesRead)) return null;
  } finally {
    await file.close();
  }
  return { path: source, ext };
};

const applyReplayGain = async (filePath: string): Promise<boolean> => {
  if (!config.rsgainPath) return false;
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(
      config.rsgainPath,
      ["custom", "-q", "-a", "-s", "i", "-c", "p", "-t", "-I", "4", filePath],
      {
        stdio: "ignore",
        env: { PATH: process.env.PATH ?? "" },
      },
    );
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(false);
    }, 20_000);
    child.once("error", () => {
      clearTimeout(timeout);
      resolve(false);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve(code === 0);
    });
  });
};

const importer = NodeHttp.createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/import") {
    reply(res, 404, { error: "not found" });
    return;
  }
  try {
    const body = (await readBody(req)) as {
      peerUsername?: unknown;
      filename?: unknown;
      title?: unknown;
      artist?: unknown;
    };
    if (
      typeof body.peerUsername !== "string" ||
      typeof body.filename !== "string" ||
      typeof body.title !== "string" ||
      typeof body.artist !== "string"
    ) {
      reply(res, 400, { error: "invalid import request" });
      return;
    }
    const source = await resolveSource(body.peerUsername, body.filename);
    if (source === null) {
      reply(res, 404, { error: "completed audio file was not found" });
      return;
    }

    const artist = safeName(body.artist);
    const title = safeName(body.title);
    const identity = NodeCrypto.createHash("sha256")
      .update(body.peerUsername)
      .update("\0")
      .update(body.filename)
      .digest("hex")
      .slice(0, 10);
    const destinationDir = NodePath.join(config.musicDir, "Grace Inbox", artist);
    await NodeFSP.mkdir(destinationDir, { recursive: true, mode: 0o755 });
    const destination = NodePath.join(destinationDir, `${title} [${identity}]${source.ext}`);
    const temporary = NodePath.join(
      destinationDir,
      `.${identity}-${NodeCrypto.randomUUID()}${source.ext}`,
    );
    try {
      await NodeFSP.copyFile(source.path, temporary, NodeFSP.constants.COPYFILE_EXCL);
      const replayGainApplied = await applyReplayGain(temporary);
      const handle = await NodeFSP.open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await NodeFSP.link(temporary, destination);
      await NodeFSP.unlink(temporary);
      reply(res, 201, {
        status: "imported",
        title,
        artist,
        replayGainApplied,
        relativePath: NodePath.relative(config.musicDir, destination),
      });
    } catch (error) {
      await NodeFSP.rm(temporary, { force: true });
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "EEXIST"
      ) {
        reply(res, 200, {
          status: "already_imported",
          title,
          artist,
          replayGainApplied: true,
          relativePath: NodePath.relative(config.musicDir, destination),
        });
        return;
      }
      throw error;
    }
  } catch {
    if (!res.headersSent) reply(res, 500, { error: "could not import audio" });
    else res.destroy();
  }
});

importer.listen(config.port, config.host);
const shutdown = (): void => {
  importer.close();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
