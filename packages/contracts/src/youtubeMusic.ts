import * as Schema from "effect/Schema";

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
export const parseYoutubeMusicExport = Schema.decodeUnknownSync(YoutubeMusicExport);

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
    return base.includes("library songs") || base.includes("songs");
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
