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
});
export interface YoutubeMusicExport extends Schema.Schema.Type<typeof YoutubeMusicExport> {}

export const YoutubeMusicInput = Schema.Union([
  YoutubeMusicExport,
  Schema.NonEmptyArray(Schema.Struct({ filename: Schema.NonEmptyString, content: Schema.String })),
]);
export type YoutubeMusicInput = typeof YoutubeMusicInput.Type;

export const YoutubeMusicCommit = Schema.Struct({
  payload: YoutubeMusicInput,
  importLiked: Schema.Boolean,
  selectedPlaylists: Schema.Array(Schema.NonEmptyString),
  playlistCollisionMode: Schema.Literals(["merge", "create_new", "replace"]),
  queueMissingForAcquisition: Schema.optionalKey(Schema.Boolean),
});
export interface YoutubeMusicCommit extends Schema.Schema.Type<typeof YoutubeMusicCommit> {}

const Counts = Schema.Struct({ matched: Natural, unmatched: Natural });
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
  unmatchedTracks: Schema.Array(YoutubeMusicTrack),
  acquisitionCandidates: Schema.optionalKey(Schema.Array(YoutubeMusicTrack)),
});
export interface YoutubeMusicReport extends Schema.Schema.Type<typeof YoutubeMusicReport> {}
export const parseYoutubeMusicExport = Schema.decodeUnknownSync(YoutubeMusicExport);
