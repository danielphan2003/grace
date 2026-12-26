import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

const Natural = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
export const YoutubeMusicTrack = Schema.Struct({
  videoId: Schema.optionalKey(Schema.NonEmptyString),
  title: Schema.NonEmptyString,
  artists: Schema.Array(Schema.NonEmptyString),
  album: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Natural),
  addedAtMs: Schema.optionalKey(Natural),
  orderIndex: Natural,
});
export interface YoutubeMusicTrack extends Schema.Schema.Type<typeof YoutubeMusicTrack> {}

export const YoutubeMusicPlayEvent = Schema.Struct({
  videoId: Schema.optionalKey(Schema.NonEmptyString),
  title: Schema.NonEmptyString,
  artists: Schema.Array(Schema.NonEmptyString),
  playedAtMs: Natural,
});
export interface YoutubeMusicPlayEvent extends Schema.Schema.Type<typeof YoutubeMusicPlayEvent> {}

export const YoutubeMusicTakeoutFile = Schema.Struct({
  filename: Schema.NonEmptyString,
  content: Schema.String,
});
export interface YoutubeMusicTakeoutFile extends Schema.Schema.Type<
  typeof YoutubeMusicTakeoutFile
> {}

export const YoutubeMusicExport = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  source: Schema.Literals(["ytmusic-snippet", "ytmusic-takeout"]),
  exportedAt: Schema.NonEmptyString,
  likedTracks: Schema.Array(YoutubeMusicTrack),
  playlists: Schema.Array(
    Schema.Struct({
      externalId: Schema.optionalKey(Schema.NonEmptyString),
      name: Schema.NonEmptyString,
      description: Schema.optionalKey(Schema.String),
      createdAtMs: Schema.optionalKey(Natural),
      orderIndex: Natural,
      tracks: Schema.Array(YoutubeMusicTrack),
    }),
  ),
  playHistory: Schema.optionalKey(Schema.Array(YoutubeMusicPlayEvent)),
});
export interface YoutubeMusicExport extends Schema.Schema.Type<typeof YoutubeMusicExport> {}

export const YoutubeMusicTakeoutBundle = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  source: Schema.Literal("ytmusic-takeout-bundle"),
  exportedAt: Schema.NonEmptyString,
  files: Schema.Array(YoutubeMusicTakeoutFile),
  playHistory: Schema.optionalKey(Schema.Array(YoutubeMusicPlayEvent)),
  snippetExport: Schema.optionalKey(YoutubeMusicExport),
});
export interface YoutubeMusicTakeoutBundle extends Schema.Schema.Type<
  typeof YoutubeMusicTakeoutBundle
> {}

export const YoutubeMusicInput = Schema.Union([
  YoutubeMusicExport,
  YoutubeMusicTakeoutBundle,
  Schema.NonEmptyArray(YoutubeMusicTakeoutFile),
]);
export type YoutubeMusicInput = typeof YoutubeMusicInput.Type;

export const YoutubeMusicCommit = Schema.Struct({
  payload: YoutubeMusicInput,
  importLiked: Schema.Boolean,
  importHistory: Schema.optionalKey(Schema.Boolean),
  selectedPlaylists: Schema.Array(Schema.NonEmptyString),
  playlistCollisionMode: Schema.Literals(["merge", "create_new", "replace"]),
  queueMissingForAcquisition: Schema.optionalKey(Schema.Boolean),
});
export interface YoutubeMusicCommit extends Schema.Schema.Type<typeof YoutubeMusicCommit> {}

const Counts = Schema.Struct({
  matched: Natural,
  unmatched: Natural,
  importableMissing: Schema.optionalKey(Natural),
});
export const YoutubeMusicReport = Schema.Struct({
  likedTracks: Counts,
  playlists: Schema.Array(
    Schema.Struct({
      ...Counts.fields,
      id: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
      collision: Schema.Boolean,
    }),
  ),
  playHistory: Schema.optionalKey(
    Schema.Struct({
      matched: Natural,
      unmatched: Natural,
      inserted: Natural,
      earliestAtMs: Schema.optionalKey(Natural),
      latestAtMs: Schema.optionalKey(Natural),
    }),
  ),
  unmatchedTracks: Schema.Array(YoutubeMusicTrack),
  acquisitionCandidates: Schema.optionalKey(Schema.Array(YoutubeMusicTrack)),
  acquisitionAvailable: Schema.optionalKey(Schema.Boolean),
  createdTracks: Schema.optionalKey(Natural),
});
export interface YoutubeMusicReport extends Schema.Schema.Type<typeof YoutubeMusicReport> {}
function invalidYoutubeMusic(value: unknown): never {
  throw new Schema.SchemaError(new SchemaIssue.InvalidValue(undefined, value));
}

function expectRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalidYoutubeMusic(value);
  }
  return value as Record<string, unknown>;
}

function expectString(value: unknown): string {
  if (typeof value !== "string") invalidYoutubeMusic(value);
  return value;
}

function expectNonEmptyString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) invalidYoutubeMusic(value);
  return value;
}

function expectBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") invalidYoutubeMusic(value);
  return value;
}

function expectNatural(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalidYoutubeMusic(value);
  }
  return value;
}

function expectLiteral1(value: unknown): 1 {
  if (value !== 1) invalidYoutubeMusic(value);
  return 1;
}

function requiredKey(record: Record<string, unknown>, key: string): unknown {
  if (!(key in record)) invalidYoutubeMusic(record);
  return record[key];
}

function expectArray<T>(value: unknown, sanitize: (item: unknown) => T): Array<T> {
  if (!Array.isArray(value)) invalidYoutubeMusic(value);
  const length = value.length;
  const out = new Array<T>(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = sanitize(value[i]);
  }
  return out;
}

function expectNonEmptyArray<T>(value: unknown, sanitize: (item: unknown) => T): [T, ...Array<T>] {
  if (!Array.isArray(value) || value.length === 0) invalidYoutubeMusic(value);
  return expectArray(value, sanitize) as [T, ...Array<T>];
}

function sanitizeYoutubeMusicTrack(value: unknown): YoutubeMusicTrack {
  const record = expectRecord(value);
  const out: Record<string, unknown> = {};
  if ("videoId" in record) out.videoId = expectNonEmptyString(record.videoId);
  out.title = expectNonEmptyString(requiredKey(record, "title"));
  out.artists = expectArray(requiredKey(record, "artists"), expectNonEmptyString);
  if ("album" in record) out.album = expectString(record.album);
  if ("durationMs" in record) out.durationMs = expectNatural(record.durationMs);
  if ("addedAtMs" in record) out.addedAtMs = expectNatural(record.addedAtMs);
  out.orderIndex = expectNatural(requiredKey(record, "orderIndex"));
  return out as unknown as YoutubeMusicTrack;
}

function sanitizeYoutubeMusicPlayEvent(value: unknown): YoutubeMusicPlayEvent {
  const record = expectRecord(value);
  const out: Record<string, unknown> = {};
  if ("videoId" in record) out.videoId = expectNonEmptyString(record.videoId);
  out.title = expectNonEmptyString(requiredKey(record, "title"));
  out.artists = expectArray(requiredKey(record, "artists"), expectNonEmptyString);
  out.playedAtMs = expectNatural(requiredKey(record, "playedAtMs"));
  return out as unknown as YoutubeMusicPlayEvent;
}

function sanitizeYoutubeMusicTakeoutFile(value: unknown): YoutubeMusicTakeoutFile {
  const record = expectRecord(value);
  const out: Record<string, unknown> = {};
  out.filename = expectNonEmptyString(requiredKey(record, "filename"));
  out.content = expectString(requiredKey(record, "content"));
  return out as unknown as YoutubeMusicTakeoutFile;
}

function sanitizeYoutubeMusicPlaylist(value: unknown): YoutubeMusicExport["playlists"][number] {
  const record = expectRecord(value);
  const out: Record<string, unknown> = {};
  if ("externalId" in record) out.externalId = expectNonEmptyString(record.externalId);
  out.name = expectNonEmptyString(requiredKey(record, "name"));
  if ("description" in record) out.description = expectString(record.description);
  if ("createdAtMs" in record) out.createdAtMs = expectNatural(record.createdAtMs);
  out.orderIndex = expectNatural(requiredKey(record, "orderIndex"));
  out.tracks = expectArray(requiredKey(record, "tracks"), sanitizeYoutubeMusicTrack);
  return out as unknown as YoutubeMusicExport["playlists"][number];
}

function sanitizeYoutubeMusicExport(value: unknown): YoutubeMusicExport {
  const record = expectRecord(value);
  const schemaVersion = expectLiteral1(requiredKey(record, "schemaVersion"));
  const source = requiredKey(record, "source");
  if (source !== "ytmusic-snippet" && source !== "ytmusic-takeout") invalidYoutubeMusic(source);
  const out: Record<string, unknown> = {};
  out.schemaVersion = schemaVersion;
  out.source = source;
  out.exportedAt = expectNonEmptyString(requiredKey(record, "exportedAt"));
  out.likedTracks = expectArray(requiredKey(record, "likedTracks"), sanitizeYoutubeMusicTrack);
  out.playlists = expectArray(requiredKey(record, "playlists"), sanitizeYoutubeMusicPlaylist);
  if ("playHistory" in record) {
    out.playHistory = expectArray(record.playHistory, sanitizeYoutubeMusicPlayEvent);
  }
  return out as unknown as YoutubeMusicExport;
}

function sanitizeYoutubeMusicTakeoutBundle(value: unknown): YoutubeMusicTakeoutBundle {
  const record = expectRecord(value);
  const schemaVersion = expectLiteral1(requiredKey(record, "schemaVersion"));
  const source = requiredKey(record, "source");
  if (source !== "ytmusic-takeout-bundle") invalidYoutubeMusic(source);
  const out: Record<string, unknown> = {};
  out.schemaVersion = schemaVersion;
  out.source = source;
  out.exportedAt = expectNonEmptyString(requiredKey(record, "exportedAt"));
  out.files = expectArray(requiredKey(record, "files"), sanitizeYoutubeMusicTakeoutFile);
  if ("playHistory" in record) {
    out.playHistory = expectArray(record.playHistory, sanitizeYoutubeMusicPlayEvent);
  }
  if ("snippetExport" in record) {
    out.snippetExport = sanitizeYoutubeMusicExport(record.snippetExport);
  }
  return out as unknown as YoutubeMusicTakeoutBundle;
}

function sanitizeYoutubeMusicInput(value: unknown): YoutubeMusicInput {
  if (Array.isArray(value)) {
    return expectNonEmptyArray(value, sanitizeYoutubeMusicTakeoutFile);
  }
  if (typeof value === "object" && value !== null) {
    const source = (value as Record<string, unknown>).source;
    if (source === "ytmusic-snippet" || source === "ytmusic-takeout") {
      return sanitizeYoutubeMusicExport(value);
    }
    if (source === "ytmusic-takeout-bundle") {
      return sanitizeYoutubeMusicTakeoutBundle(value);
    }
  }
  invalidYoutubeMusic(value);
}

function sanitizeYoutubeMusicCommit(value: unknown): YoutubeMusicCommit {
  const record = expectRecord(value);
  const out: Record<string, unknown> = {};
  out.payload = sanitizeYoutubeMusicInput(requiredKey(record, "payload"));
  out.importLiked = expectBoolean(requiredKey(record, "importLiked"));
  if ("importHistory" in record) out.importHistory = expectBoolean(record.importHistory);
  out.selectedPlaylists = expectArray(
    requiredKey(record, "selectedPlaylists"),
    expectNonEmptyString,
  );
  const collisionMode = requiredKey(record, "playlistCollisionMode");
  if (collisionMode !== "merge" && collisionMode !== "create_new" && collisionMode !== "replace") {
    invalidYoutubeMusic(collisionMode);
  }
  out.playlistCollisionMode = collisionMode;
  if ("queueMissingForAcquisition" in record) {
    out.queueMissingForAcquisition = expectBoolean(record.queueMissingForAcquisition);
  }
  return out as unknown as YoutubeMusicCommit;
}

export const parseYoutubeMusicExport = (value: unknown): YoutubeMusicExport =>
  sanitizeYoutubeMusicExport(value);

export const parseYoutubeMusicInput = (value: unknown): YoutubeMusicInput =>
  sanitizeYoutubeMusicInput(value);

export const parseYoutubeMusicCommit = (value: unknown): YoutubeMusicCommit =>
  sanitizeYoutubeMusicCommit(value);

const normalizeTakeoutPath = (rawPath: string) => rawPath.normalize("NFC").replaceAll("\\", "/");

const isKidsProfilePath = (normalizedPath: string) => /(?:^|\/)kids\//iu.test(normalizedPath);

export function isYoutubeMusicTakeoutWatchHistoryPath(rawPath: string): boolean {
  const path = normalizeTakeoutPath(rawPath);
  if (isKidsProfilePath(path) || !/\.json$/iu.test(path)) return false;
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return (
    base === "watch-history.json" ||
    base === "watch history.json" ||
    base === "nhật ký xem.json" ||
    base === "nhat ky xem.json"
  );
}

export function isYoutubeMusicTakeoutCsvPath(rawPath: string): boolean {
  const path = normalizeTakeoutPath(rawPath);
  if (isKidsProfilePath(path) || !/\.csv$/iu.test(path)) return false;
  const lower = path.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  if (
    base === "music library songs.csv" ||
    base === "music-library-songs.csv" ||
    base === "songs.csv"
  ) {
    return true;
  }
  if (/(?:^|\/)(?:playlists|danh sách phát)\/[^/]+\.csv$/iu.test(lower)) {
    return true;
  }
  if (/(?:^|\/)music \(library and uploads\)\/[^/]+\.csv$/iu.test(lower)) {
    return base.includes("songs");
  }
  return false;
}

function extractVideoIdFromUrl(url: string): string | undefined {
  const match = /[?&]v=([^&#]+)/u.exec(url);
  if (match?.[1]) return match[1].trim() || undefined;
  const shortMatch = /youtu\.be\/([^?&#/]+)/u.exec(url);
  return shortMatch?.[1]?.trim() || undefined;
}

function cleanWatchHistoryTitle(raw: string): string {
  return raw.replace(/^(?:watched|listened to|đã xem|đã nghe)\s+/iu, "").trim();
}

function cleanChannelArtist(raw: string): string {
  return raw.replace(/\s*[-–]\s*(?:topic|chủ đề)$/iu, "").trim();
}

export function parseYoutubeWatchHistoryJson(rawText: string): Array<YoutubeMusicPlayEvent> {
  const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/u, ""));
  if (!Array.isArray(parsed)) {
    throw new Error("Expected a JSON array in watch history");
  }
  const events: Array<YoutubeMusicPlayEvent> = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const header = typeof record.header === "string" ? record.header.trim() : "";
    const titleUrl = typeof record.titleUrl === "string" ? record.titleUrl.trim() : "";
    const isYtMusic =
      /^youtube\s+(?:music|âm nhạc)$/iu.test(header) ||
      /^https?:\/\/music\.youtube\.com\//iu.test(titleUrl);
    if (!isYtMusic) continue;

    const rawTime = typeof record.time === "string" ? record.time.trim() : "";
    const playedAtMs = Date.parse(rawTime);
    if (!Number.isFinite(playedAtMs) || playedAtMs <= 0) continue;

    const videoId = titleUrl ? extractVideoIdFromUrl(titleUrl) : undefined;
    const rawTitle = typeof record.title === "string" ? cleanWatchHistoryTitle(record.title) : "";
    const title = rawTitle || videoId || "";
    if (!title) continue;

    const artists: Array<string> = [];
    if (Array.isArray(record.subtitles)) {
      for (const sub of record.subtitles) {
        if (!sub || typeof sub !== "object" || Array.isArray(sub)) continue;
        const rawName = (sub as Record<string, unknown>).name;
        if (typeof rawName !== "string") continue;
        const cleaned = cleanChannelArtist(rawName);
        if (cleaned && !artists.includes(cleaned)) artists.push(cleaned);
      }
    }

    events.push({
      ...(videoId ? { videoId } : {}),
      title,
      artists,
      playedAtMs: Math.trunc(playedAtMs),
    });
  }
  return events;
}
