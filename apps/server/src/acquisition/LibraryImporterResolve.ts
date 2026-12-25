// @effect-diagnostics nodeBuiltinImport:off -- Bounded filesystem resolver for completed Soulseek downloads under the read-only incoming mount.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { isFlacMagicBytes } from "./FlacCoverEmbed.ts";

export const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  ".flac",
  ".m4a",
  ".opus",
  ".ogg",
  ".mp3",
  ".wav",
]);

export const parseRelativeAudioPath = (
  raw: string,
  allowedExtensions: ReadonlySet<string>,
): { readonly normalized: string; readonly ext: string; readonly parts: Array<string> } | null => {
  const normalized = raw.replaceAll("\\", "/");
  if (
    normalized.length === 0 ||
    normalized.length > 4096 ||
    normalized.startsWith("/") ||
    normalized.includes("\0")
  ) {
    return null;
  }
  const ext = NodePath.extname(normalized).toLowerCase();
  if (!allowedExtensions.has(ext)) return null;
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return { normalized, ext, parts };
};

const MIN_AUDIO_BYTES = 4096;
const MAX_AUDIO_BYTES = 1024 * 1024 * 1024;
const MAX_WALK_DEPTH = 6;
const MAX_WALK_ENTRIES = 2000;

export const isSafePeerUsername = (peer: string): boolean =>
  peer.length > 0 &&
  peer.length <= 160 &&
  peer !== "." &&
  peer !== ".." &&
  !/[\\/:\0\p{Cc}]/u.test(peer) &&
  !peer.includes("..");

const sanitizeSlskSegment = (segment: string): string =>
  segment.replace(/[\\:*?"<>|]/gu, "_").trim();

const matchesAudioMagic = (ext: string, magic: Buffer, bytesRead: number): boolean => {
  if (bytesRead < 4) return false;
  switch (ext) {
    case ".flac":
      return isFlacMagicBytes(magic, 0);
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

interface ValidatedAudioFile {
  readonly path: string;
  readonly ext: string;
  readonly mtimeMs: number;
}

const validateAudioFile = async (
  candidatePath: string,
  peerRoot: string,
  ext: string,
): Promise<ValidatedAudioFile | null> => {
  const source = await NodeFSP.realpath(candidatePath).catch(() => null);
  if (source === null || !source.startsWith(peerRoot + NodePath.sep)) return null;
  const stat = await NodeFSP.stat(source).catch(() => null);
  if (
    stat === null ||
    !stat.isFile() ||
    stat.size < MIN_AUDIO_BYTES ||
    stat.size > MAX_AUDIO_BYTES
  ) {
    return null;
  }
  const file = await NodeFSP.open(source, "r").catch(() => null);
  if (file === null) return null;
  try {
    const magic = Buffer.alloc(12);
    const read = await file.read(magic, 0, magic.length, 0);
    if (!matchesAudioMagic(ext, magic, read.bytesRead)) return null;
  } finally {
    await file.close();
  }
  return { path: source, ext, mtimeMs: stat.mtimeMs };
};

const scoreBasenameMatch = (
  entryName: string,
  baseLower: string,
  sanitizedBaseLower: string,
  stemLower: string,
  sanitizedStemLower: string,
  ext: string,
): number => {
  const lower = entryName.toLowerCase();
  if (lower === baseLower) return 100;
  if (lower === sanitizedBaseLower) return 80;
  if (!lower.endsWith(ext)) return 0;
  const entryStem = lower.slice(0, -ext.length);
  for (const prefix of [stemLower, sanitizedStemLower]) {
    if (prefix.length === 0) continue;
    if (entryStem.startsWith(`${prefix}_`)) {
      const suffix = entryStem.slice(prefix.length + 1);
      if (/^\d{4,24}$/u.test(suffix)) {
        return 50;
      }
    }
  }
  return 0;
};

export const resolveIncomingAudioSource = async (
  incomingDir: string,
  peer: string,
  filename: string,
): Promise<{ readonly path: string; readonly ext: string } | null> => {
  if (!isSafePeerUsername(peer)) return null;
  const parsed = parseRelativeAudioPath(filename, SUPPORTED_AUDIO_EXTENSIONS);
  if (parsed === null) return null;
  const { ext, parts } = parsed;

  const incomingRoot = await NodeFSP.realpath(incomingDir).catch(() => null);
  if (incomingRoot === null) return null;
  const peerRoot = await NodeFSP.realpath(NodePath.join(incomingRoot, peer)).catch(() => null);
  if (peerRoot === null || !peerRoot.startsWith(incomingRoot + NodePath.sep)) return null;

  const baseName = parts.at(-1)!;
  const stem = baseName.slice(0, -ext.length);
  const remoteParent = parts.length >= 2 ? parts.at(-2) : undefined;

  // Fast paths: exact remote relative path first, then slskR's completed_path_template layouts
  // ({uploader}/{remote_parent}/{remote_filename}, including stem subdirectory nesting).
  const directCandidates: Array<string> = [NodePath.join(peerRoot, ...parts)];
  if (remoteParent !== undefined) {
    directCandidates.push(
      NodePath.join(peerRoot, remoteParent, stem, baseName),
      NodePath.join(peerRoot, remoteParent, baseName),
    );
    const sanitizedParent = sanitizeSlskSegment(remoteParent);
    const sanitizedStem = sanitizeSlskSegment(stem);
    const sanitizedBase = sanitizeSlskSegment(baseName);
    if (sanitizedParent !== remoteParent || sanitizedStem !== stem || sanitizedBase !== baseName) {
      directCandidates.push(
        NodePath.join(peerRoot, sanitizedParent, sanitizedStem, sanitizedBase),
        NodePath.join(peerRoot, sanitizedParent, sanitizedBase),
      );
    }
  }
  directCandidates.push(NodePath.join(peerRoot, stem, baseName), NodePath.join(peerRoot, baseName));

  const seenDirect = new Set<string>();
  for (const candidate of directCandidates) {
    if (seenDirect.has(candidate)) continue;
    seenDirect.add(candidate);
    const valid = await validateAudioFile(candidate, peerRoot, ext);
    if (valid !== null) {
      return { path: valid.path, ext: valid.ext };
    }
  }

  // Fallback: bounded walk strictly within peerRoot for case-insensitive matches, sanitized names,
  // or slskR collision-suffixed duplicates (e.g. "<stem>_<ticks>.flac").
  const baseLower = baseName.toLowerCase();
  const sanitizedBaseLower = sanitizeSlskSegment(baseName).toLowerCase();
  const stemLower = stem.toLowerCase();
  const sanitizedStemLower = sanitizeSlskSegment(stem).toLowerCase();
  const parentLower = remoteParent?.toLowerCase();
  const sanitizedParentLower =
    remoteParent === undefined ? undefined : sanitizeSlskSegment(remoteParent).toLowerCase();

  let visitedEntries = 0;
  const matches: Array<{ readonly file: ValidatedAudioFile; readonly score: number }> = [];

  const walk = async (dir: string, depth: number, parentMatched: boolean): Promise<void> => {
    if (depth > MAX_WALK_DEPTH || visitedEntries >= MAX_WALK_ENTRIES) return;
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (visitedEntries >= MAX_WALK_ENTRIES) return;
      visitedEntries += 1;
      if (entry.isSymbolicLink()) continue;
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        const dirLower = entry.name.toLowerCase();
        const nextParentMatched =
          parentMatched ||
          (parentLower !== undefined &&
            (dirLower === parentLower || dirLower === sanitizedParentLower));
        await walk(fullPath, depth + 1, nextParentMatched);
      } else if (entry.isFile()) {
        const nameScore = scoreBasenameMatch(
          entry.name,
          baseLower,
          sanitizedBaseLower,
          stemLower,
          sanitizedStemLower,
          ext,
        );
        if (nameScore === 0) continue;
        const valid = await validateAudioFile(fullPath, peerRoot, ext);
        if (valid !== null) {
          matches.push({ file: valid, score: nameScore + (parentMatched ? 40 : 0) });
        }
      }
    }
  };

  await walk(peerRoot, 0, false);
  if (matches.length === 0) return null;
  matches.sort((a, b) => b.score - a.score || b.file.mtimeMs - a.file.mtimeMs);
  const best = matches[0]!.file;
  return { path: best.path, ext: best.ext };
};
