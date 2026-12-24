// @effect-diagnostics globalTimers:off nodeBuiltinImport:off -- Small loopback-only importer with a bounded request body and filesystem scope.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { improvesQuality, inspectAudio } from "../scanner/AudioQuality.ts";
import { retagAudioFile, type TrackTagPatch } from "./AudioTagger.ts";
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

const resolveLibraryAudio = async (
  musicDir: string,
  relativePath: string,
): Promise<string | null> => {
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
  if (!SUPPORTED_EXTENSIONS.has(ext) && ext !== ".aac" && ext !== ".alac") return null;
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  const musicRoot = await NodeFSP.realpath(musicDir);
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

const safeName = (value: string): string => {
  const cleaned = value
    .normalize("NFKC")
    .replace(/\p{Cc}|\/|[\\:*?"<>|]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\.+|\.+$/gu, "")
    .trim()
    .slice(0, 100);
  return cleaned || "Unknown";
};

const parseOptionalString = (value: unknown, maxLen = 400): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined;
};

const parseOptionalPositiveInt = (value: unknown, max = 100_000): number | undefined => {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
    return undefined;
  }
  return value;
};

const applyReplayGain = async (filePath: string, rsgainPath: string): Promise<boolean> => {
  if (!rsgainPath) return false;
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(
      rsgainPath,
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

export interface LibraryImporterOptions {
  readonly incomingDir: string;
  readonly musicDir: string;
  readonly rsgainPath: string;
}

const sameDuration = (a: number, b: number) =>
  Math.abs(a - b) <= Math.min(8_000, Math.max(250, a * 0.05));

export const upgradeLibraryAudio = async (
  roots: { readonly musicDir: string; readonly incomingDir: string },
  relativePath: string,
  peer: string,
  filename: string,
) => {
  const destination = await resolveLibraryAudio(roots.musicDir, relativePath);
  if (
    !destination ||
    destination !== NodePath.join(await NodeFSP.realpath(roots.musicDir), relativePath)
  ) {
    return { status: "skipped", reason: "Library audio file was not found" } as const;
  }
  const source = await resolveIncomingAudioSource(roots.incomingDir, peer, filename);
  if (!source) return { status: "rejected", reason: "Missing or invalid download" } as const;
  const before = await NodeFSP.stat(destination);
  const temporary = NodePath.join(
    NodePath.dirname(destination),
    `.upgrade-${NodeCrypto.randomUUID()}.part`,
  );
  try {
    await NodeFSP.copyFile(source.path, temporary, NodeFSP.constants.COPYFILE_EXCL);
    const candidate = await inspectAudio(temporary);
    if (candidate === null) return { status: "rejected", reason: "Unverified audio" } as const;
    const existing = await inspectAudio(destination);
    if (existing === null)
      return { status: "skipped", reason: "Unverified library audio" } as const;
    if (!sameDuration(existing.durationMs, candidate.durationMs)) {
      return { status: "rejected", reason: "Audio duration mismatch" } as const;
    }
    if (!improvesQuality(existing, candidate)) {
      return {
        status: "rejected",
        reason: "Equal or lower audio quality",
        quality: existing,
      } as const;
    }
    const handle = await NodeFSP.open(temporary, "r");
    try {
      await handle.chmod(before.mode & 0o777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const current = await NodeFSP.lstat(destination);
    if (current.ino !== before.ino || current.ctimeMs !== before.ctimeMs) {
      return { status: "skipped", reason: "Library audio changed during verification" } as const;
    }
    await NodeFSP.rename(temporary, destination);
    return { status: "upgraded", quality: candidate } as const;
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
};

const isFlacMagic = async (filePath: string): Promise<boolean> => {
  let handle: NodeFSP.FileHandle | null = null;
  try {
    handle = await NodeFSP.open(filePath, "r");
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    return (
      bytesRead >= 4 &&
      header[0] === 0x66 &&
      header[1] === 0x4c &&
      header[2] === 0x61 &&
      header[3] === 0x43
    );
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
};

export const createLibraryImporterServer = (
  options: LibraryImporterOptions = config,
): NodeHttp.Server =>
  NodeHttp.createServer(async (req, res) => {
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
        const audioPath = await resolveLibraryAudio(options.musicDir, body.relativePath);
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
          relativePath: NodePath.relative(options.musicDir, written),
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
        const audioPath = await resolveLibraryAudio(options.musicDir, body.relativePath);
        if (audioPath === null) {
          reply(res, 404, { error: "library audio file was not found" });
          return;
        }
        const isFlac =
          (await isFlacMagic(audioPath)) || NodePath.extname(audioPath).toLowerCase() === ".flac";
        if (!isFlac) {
          reply(res, 200, {
            status: "unsupported_format",
            relativePath: NodePath.relative(options.musicDir, audioPath),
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
          relativePath: NodePath.relative(options.musicDir, audioPath),
        });
      } catch {
        if (!res.headersSent) reply(res, 500, { error: "could not embed cover art" });
        else res.destroy();
      }
      return;
    }
    if (req.method === "POST" && req.url === "/retag") {
      try {
        const body = (await readBody(req, MAX_COVER_BODY_BYTES)) as {
          relativePath?: unknown;
          title?: unknown;
          artist?: unknown;
          album?: unknown;
          albumArtist?: unknown;
          year?: unknown;
          trackNumber?: unknown;
          discNumber?: unknown;
          clearCompilation?: unknown;
          cover?: unknown;
        };
        if (typeof body.relativePath !== "string" || body.relativePath.trim().length === 0) {
          reply(res, 400, { error: "invalid retag request" });
          return;
        }
        const audioPath = await resolveLibraryAudio(options.musicDir, body.relativePath);
        if (audioPath === null) {
          reply(res, 404, { error: "library audio file was not found" });
          return;
        }

        let cover: TrackTagPatch["cover"];
        if (body.cover !== undefined && body.cover !== null) {
          if (typeof body.cover !== "object") {
            reply(res, 400, { error: "invalid cover payload" });
            return;
          }
          const c = body.cover as { mimeType?: unknown; dataBase64?: unknown };
          if (
            typeof c.mimeType !== "string" ||
            typeof c.dataBase64 !== "string" ||
            c.mimeType.trim().length === 0 ||
            c.dataBase64.trim().length === 0
          ) {
            reply(res, 400, { error: "invalid cover payload" });
            return;
          }
          const data = Buffer.from(c.dataBase64, "base64");
          if (data.byteLength === 0 || data.byteLength > MAX_COVER_IMAGE_BYTES) {
            reply(res, 400, { error: "invalid cover payload size" });
            return;
          }
          cover = { mimeType: c.mimeType, data };
        }

        const title = parseOptionalString(body.title);
        const artist = parseOptionalString(body.artist);
        const album = parseOptionalString(body.album);
        const albumArtist = parseOptionalString(body.albumArtist);
        const year =
          typeof body.year === "number" &&
          Number.isInteger(body.year) &&
          body.year >= 1900 &&
          body.year <= 2100
            ? body.year
            : undefined;
        const trackNumber = parseOptionalPositiveInt(body.trackNumber, 999);
        const discNumber = parseOptionalPositiveInt(body.discNumber, 99);
        const clearCompilation = body.clearCompilation === true;

        if (
          title === undefined &&
          artist === undefined &&
          album === undefined &&
          albumArtist === undefined &&
          year === undefined &&
          trackNumber === undefined &&
          discNumber === undefined &&
          !clearCompilation &&
          cover === undefined
        ) {
          reply(res, 400, { error: "empty retag request" });
          return;
        }

        const result = await retagAudioFile(audioPath, {
          ...(title !== undefined ? { title } : {}),
          ...(artist !== undefined ? { artist } : {}),
          ...(album !== undefined ? { album } : {}),
          ...(albumArtist !== undefined ? { albumArtist } : {}),
          ...(year !== undefined ? { year } : {}),
          ...(trackNumber !== undefined ? { trackNumber } : {}),
          ...(discNumber !== undefined ? { discNumber } : {}),
          ...(clearCompilation ? { clearCompilation: true } : {}),
          ...(cover !== undefined ? { cover } : {}),
        });

        if (result.status === "invalid") {
          reply(res, 400, { error: "invalid audio file or cover image", format: result.format });
          return;
        }
        reply(res, 200, {
          status: result.status,
          format: result.format,
          relativePath: NodePath.relative(options.musicDir, audioPath),
        });
      } catch {
        if (!res.headersSent) reply(res, 500, { error: "could not retag audio file" });
        else res.destroy();
      }
      return;
    }
    // Keep replacement separate from /import, which also accepts forwarded client requests.
    if (req.method === "POST" && req.url === "/upgrade") {
      try {
        const body = (await readBody(req)) as {
          peerUsername?: unknown;
          filename?: unknown;
          relativePath?: unknown;
        };
        if (
          typeof body.peerUsername !== "string" ||
          typeof body.filename !== "string" ||
          typeof body.relativePath !== "string"
        ) {
          reply(res, 400, { error: "invalid upgrade request" });
          return;
        }
        const result = await upgradeLibraryAudio(
          options,
          body.relativePath,
          body.peerUsername,
          body.filename,
        );
        reply(res, result.status === "upgraded" ? 201 : 422, {
          ...result,
          relativePath: body.relativePath,
        });
      } catch {
        reply(res, 500, { error: "could not upgrade audio" });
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
        verifyAudio?: unknown;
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
      const source = await resolveIncomingAudioSource(
        options.incomingDir,
        body.peerUsername,
        body.filename,
      );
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
      const destinationDir = NodePath.join(options.musicDir, "Grace Inbox", artist);
      await NodeFSP.mkdir(destinationDir, { recursive: true, mode: 0o755 });
      const destination = NodePath.join(destinationDir, `${title} [${identity}]${source.ext}`);
      const temporary = NodePath.join(
        destinationDir,
        `.${identity}-${NodeCrypto.randomUUID()}${source.ext}`,
      );
      try {
        await NodeFSP.copyFile(source.path, temporary, NodeFSP.constants.COPYFILE_EXCL);
        if (body.verifyAudio === true && (await inspectAudio(temporary)) === null) {
          await NodeFSP.rm(temporary, { force: true });
          reply(res, 422, { status: "rejected", reason: "Unverified audio" });
          return;
        }
        const replayGainApplied = await applyReplayGain(temporary, options.rsgainPath);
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
          relativePath: NodePath.relative(options.musicDir, destination),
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
            relativePath: NodePath.relative(options.musicDir, destination),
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
  const importer = createLibraryImporterServer(config);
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
