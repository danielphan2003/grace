// @effect-diagnostics globalTimers:off nodeBuiltinImport:off -- Small loopback-only importer with a bounded request body and filesystem scope.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { embedFlacCoverInFile, MAX_COVER_IMAGE_BYTES } from "./FlacCoverEmbed.ts";
import {
  resolveIncomingAudioSource,
  SUPPORTED_AUDIO_EXTENSIONS,
} from "./LibraryImporterResolve.ts";

const SUPPORTED_EXTENSIONS = SUPPORTED_AUDIO_EXTENSIONS;
const SIDECAR_EXTENSIONS = new Set([".ttml", ".elrc", ".lrc", ".txt"]);
const SIDECAR_TIER: Readonly<Record<string, number>> = {
  ".ttml": 4,
  ".elrc": 3,
  ".lrc": 2,
  ".txt": 1,
};
const MAX_SIDECAR_BYTES = 2 * 1024 * 1024;
const MAX_COVER_BODY_BYTES = 12 * 1024 * 1024;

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

const readBody = async (req: NodeHttp.IncomingMessage, maxBytes = 16 * 1024): Promise<unknown> => {
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;
  for await (const part of req) {
    const chunk = part as Uint8Array;
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

const resolveLibraryAudio = async (relativePath: string): Promise<string | null> => {
  const normalized = relativePath.replaceAll("\\", "/");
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
  const musicRoot = await NodeFSP.realpath(config.musicDir);
  const resolved = await NodeFSP.realpath(NodePath.join(musicRoot, ...parts)).catch(() => null);
  if (resolved === null || !resolved.startsWith(musicRoot + NodePath.sep)) return null;
  const stat = await NodeFSP.stat(resolved).catch(() => null);
  if (stat === null || !stat.isFile()) return null;
  return resolved;
};

const writeSidecarFile = async (
  audioPath: string,
  extension: string,
  content: string,
): Promise<string | null> => {
  if (!SIDECAR_EXTENSIONS.has(extension)) return null;
  const newTier = SIDECAR_TIER[extension] ?? 0;
  const dir = NodePath.dirname(audioPath);
  const stem = audioPath.slice(0, -NodePath.extname(audioPath).length);
  // Never downgrade an existing higher-tier sidecar already on disk.
  for (const existingExt of SIDECAR_EXTENSIONS) {
    const existingTier = SIDECAR_TIER[existingExt] ?? 0;
    if (existingTier > newTier) {
      const exists = await NodeFSP.stat(`${stem}${existingExt}`).catch(() => null);
      if (exists?.isFile()) return null;
    }
  }
  const destination = `${stem}${extension}`;
  const temporary = NodePath.join(dir, `.lyrics-${NodeCrypto.randomUUID()}${extension}`);
  try {
    const handle = await NodeFSP.open(temporary, "wx", 0o644);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.chmod(temporary, 0o644).catch(() => {});
    await NodeFSP.rename(temporary, destination);
    // Clean up strictly lower-tier sidecars beside this track so the scanner sees the upgrade.
    for (const oldExt of SIDECAR_EXTENSIONS) {
      if ((SIDECAR_TIER[oldExt] ?? 0) < newTier) {
        await NodeFSP.rm(`${stem}${oldExt}`, { force: true }).catch(() => {});
      }
    }
    return destination;
  } catch (error) {
    await NodeFSP.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
};

const safeName = (value: string): string =>
  value
    .normalize("NFKC")
    .replace(/\p{Cc}|\/|[\\:*?"<>|]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 100) || "Unknown";

const resolveSource = (
  peer: string,
  filename: string,
): Promise<{ readonly path: string; readonly ext: string } | null> =>
  resolveIncomingAudioSource(config.incomingDir, peer, filename);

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
  if (req.method === "POST" && req.url === "/sidecar") {
    try {
      const body = (await readBody(req, MAX_SIDECAR_BYTES)) as {
        relativePath?: unknown;
        extension?: unknown;
        content?: unknown;
      };
      if (
        typeof body.relativePath !== "string" ||
        typeof body.extension !== "string" ||
        typeof body.content !== "string" ||
        !SIDECAR_EXTENSIONS.has(body.extension) ||
        body.content.trim().length === 0
      ) {
        reply(res, 400, { error: "invalid sidecar request" });
        return;
      }
      const audioPath = await resolveLibraryAudio(body.relativePath);
      if (audioPath === null) {
        reply(res, 404, { error: "library audio file was not found" });
        return;
      }
      const written = await writeSidecarFile(audioPath, body.extension, body.content);
      if (written === null) {
        reply(res, 200, { status: "skipped_higher_tier" });
        return;
      }
      reply(res, 201, {
        status: "written",
        relativePath: NodePath.relative(config.musicDir, written),
      });
    } catch {
      if (!res.headersSent) reply(res, 500, { error: "could not write lyrics sidecar" });
      else res.destroy();
    }
    return;
  }
  if (req.method === "POST" && req.url === "/cover") {
    try {
      const body = (await readBody(req, MAX_COVER_BODY_BYTES)) as {
        relativePath?: unknown;
        mimeType?: unknown;
        dataBase64?: unknown;
      };
      if (
        typeof body.relativePath !== "string" ||
        typeof body.mimeType !== "string" ||
        typeof body.dataBase64 !== "string" ||
        body.mimeType.trim().length === 0 ||
        body.dataBase64.trim().length === 0
      ) {
        reply(res, 400, { error: "invalid cover request" });
        return;
      }
      const audioPath = await resolveLibraryAudio(body.relativePath);
      if (audioPath === null) {
        reply(res, 404, { error: "library audio file was not found" });
        return;
      }
      if (NodePath.extname(audioPath).toLowerCase() !== ".flac") {
        reply(res, 200, {
          status: "unsupported_format",
          relativePath: NodePath.relative(config.musicDir, audioPath),
        });
        return;
      }
      const data = Buffer.from(body.dataBase64, "base64");
      if (data.byteLength === 0 || data.byteLength > MAX_COVER_IMAGE_BYTES) {
        reply(res, 400, { error: "invalid cover payload size" });
        return;
      }
      const status = await embedFlacCoverInFile(audioPath, {
        mimeType: body.mimeType,
        data,
      });
      if (status === "invalid") {
        reply(res, 400, { error: "invalid flac or cover image" });
        return;
      }
      reply(res, status === "embedded" ? 201 : 200, {
        status,
        relativePath: NodePath.relative(config.musicDir, audioPath),
      });
    } catch {
      if (!res.headersSent) reply(res, 500, { error: "could not embed cover art" });
      else res.destroy();
    }
    return;
  }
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

export function startLibraryImporter(): void {
  importer.listen(config.port, config.host);
  const shutdown = (): void => {
    importer.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (import.meta.main) {
  startLibraryImporter();
}
