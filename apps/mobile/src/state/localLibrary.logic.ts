// @effect-diagnostics globalDate:off -- preserves the legacy parser fallback timestamp for cached records missing updatedAtMs.
import type { AudioCodec } from "@grace/contracts";

export interface ScannedLocalTrackRecord {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly trackNumber?: number;
  readonly durationMs: number;
  readonly codec: AudioCodec;
  readonly sizeBytes: number;
  readonly audioUri: string;
  readonly coverUri?: string;
  readonly updatedAtMs: number;
}

export interface UnchangedLocalScanToken {
  readonly unchanged: true;
  readonly revision: string;
  readonly count: number;
}

export type LocalScanRefreshPlan =
  | { readonly kind: "unchanged"; readonly revision: string; readonly count: number }
  | { readonly kind: "retry-full" }
  | { readonly kind: "full"; readonly rawJson: string };

const VALID_CODECS = new Set<string>(["flac", "opus", "aac", "mp3", "alac", "wav"]);
const MAX_UNCHANGED_LOCAL_SCAN_TOKEN_CHARS = 4_096;
const MAX_LOCAL_SCAN_REVISION_CHARS = 128;
const MAX_LOCAL_SCAN_REVISION_RAW_CHARS = MAX_LOCAL_SCAN_REVISION_CHARS * 2;

export function parseLocalScanRevision(rawRevision: string | null | undefined): string | null {
  if (typeof rawRevision !== "string") return null;
  if (rawRevision.length > MAX_LOCAL_SCAN_REVISION_RAW_CHARS) return null;
  const revision = rawRevision.trim();
  if (revision.length === 0 || revision.length > MAX_LOCAL_SCAN_REVISION_CHARS) return null;
  return revision;
}

export function resolveLocalScanForceFull(
  requested: boolean,
  bypassFlag: string | null | undefined,
): boolean {
  return requested || bypassFlag?.trim() === "1";
}

function recordEquals(a: ScannedLocalTrackRecord, b: ScannedLocalTrackRecord): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.album === b.album &&
    a.trackNumber === b.trackNumber &&
    a.durationMs === b.durationMs &&
    a.codec === b.codec &&
    a.sizeBytes === b.sizeBytes &&
    a.audioUri === b.audioUri &&
    a.coverUri === b.coverUri &&
    a.updatedAtMs === b.updatedAtMs
  );
}

export function recordsEqual(
  previous: ReadonlyArray<ScannedLocalTrackRecord>,
  next: ReadonlyArray<ScannedLocalTrackRecord>,
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i += 1) {
    if (!recordEquals(previous[i]!, next[i]!)) return false;
  }
  return true;
}

export function shouldSkipLocalTrackRefresh(
  lastApplied: ReadonlyArray<ScannedLocalTrackRecord> | null,
  next: ReadonlyArray<ScannedLocalTrackRecord>,
): boolean {
  return lastApplied !== null && recordsEqual(lastApplied, next);
}

export function parseScannedLocalTracksJson(
  rawJson: string,
): ReadonlyArray<ScannedLocalTrackRecord> {
  if (!rawJson) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  let items: ReadonlyArray<unknown>;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === "object") {
    const records = (parsed as Record<string, unknown>).records;
    if (!Array.isArray(records)) return [];
    items = records;
  } else {
    return [];
  }
  const out: ScannedLocalTrackRecord[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    const artist = typeof obj.artist === "string" ? obj.artist.trim() : "Unknown artist";
    const album = typeof obj.album === "string" ? obj.album.trim() : "Singles";
    const audioUri = typeof obj.audioUri === "string" ? obj.audioUri.trim() : "";
    if (!id || !title || !audioUri) continue;
    const rawCodec = typeof obj.codec === "string" ? obj.codec.toLowerCase() : "mp3";
    const codec: AudioCodec = VALID_CODECS.has(rawCodec) ? (rawCodec as AudioCodec) : "mp3";
    const trackNumber =
      typeof obj.trackNumber === "number" &&
      Number.isInteger(obj.trackNumber) &&
      obj.trackNumber > 0
        ? obj.trackNumber
        : undefined;
    const durationMs =
      typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs) && obj.durationMs >= 0
        ? Math.round(obj.durationMs)
        : 0;
    const sizeBytes =
      typeof obj.sizeBytes === "number" && Number.isFinite(obj.sizeBytes) && obj.sizeBytes >= 0
        ? Math.round(obj.sizeBytes)
        : 0;
    const updatedAtMs =
      typeof obj.updatedAtMs === "number" && Number.isFinite(obj.updatedAtMs)
        ? Math.round(obj.updatedAtMs)
        : Date.now();
    const coverUri =
      typeof obj.coverUri === "string" && obj.coverUri.trim().length > 0
        ? obj.coverUri.trim()
        : undefined;
    out.push({
      id,
      title,
      artist: artist || "Unknown artist",
      album: album || "Singles",
      ...(trackNumber !== undefined ? { trackNumber } : {}),
      durationMs,
      codec,
      sizeBytes,
      audioUri,
      ...(coverUri ? { coverUri } : {}),
      updatedAtMs,
    });
  }
  return out;
}

export function parseUnchangedLocalScanToken(rawJson: string): UnchangedLocalScanToken | null {
  if (rawJson.length === 0 || rawJson.length > MAX_UNCHANGED_LOCAL_SCAN_TOKEN_CHARS) return null;
  if (rawJson.charCodeAt(0) !== 0x7b) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.unchanged !== true) return null;
  const revision = parseLocalScanRevision(typeof obj.revision === "string" ? obj.revision : null);
  const count = obj.count;
  if (revision === null || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    return null;
  }
  return { unchanged: true, revision, count };
}

export function parseLocalScanFullRevision(rawJson: string): string | null {
  if (rawJson.length === 0 || rawJson.charCodeAt(0) !== 0x7b) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.records)) return null;
  return parseLocalScanRevision(typeof obj.revision === "string" ? obj.revision : null);
}

function looksLikeUnchangedLocalScanToken(rawJson: string): boolean {
  const limit = Math.min(rawJson.length, 32);
  let index = 0;
  while (index < limit) {
    const code = rawJson.charCodeAt(index);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break;
    index += 1;
  }
  return rawJson.startsWith('{"unchanged":true', index);
}

export function planLocalScanRefresh(
  rawJson: string,
  appliedRecords: ReadonlyArray<ScannedLocalTrackRecord> | null,
  appliedRevision: string | null,
): LocalScanRefreshPlan {
  const token = parseUnchangedLocalScanToken(rawJson);
  if (token === null) {
    return looksLikeUnchangedLocalScanToken(rawJson)
      ? { kind: "retry-full" }
      : { kind: "full", rawJson };
  }
  const revision = parseLocalScanRevision(appliedRevision);
  if (
    appliedRecords === null ||
    appliedRecords.length !== token.count ||
    revision === null ||
    revision !== token.revision
  ) {
    return { kind: "retry-full" };
  }
  return { kind: "unchanged", revision: token.revision, count: token.count };
}
