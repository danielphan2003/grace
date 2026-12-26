import * as Schema from "effect/Schema";

export const ALIGNMENT_WORKER_PROTOCOL_VERSION = 1 as const;

export const ALIGNMENT_ENGINE_VERSION = "audiocpp-mms300m-2";

const SyncedLyricLineSchema = Schema.Struct({
  startMs: Schema.Number,
  endMs: Schema.Number,
  text: Schema.String,
});

const ParsedLyricCueSchema = Schema.Struct({
  startMs: Schema.Number,
  offset: Schema.Number,
  text: Schema.String,
});

const ReferenceLyricLineSchema = Schema.Struct({
  startMs: Schema.Number,
  endMs: Schema.Number,
  text: Schema.String,
  cues: Schema.Array(ParsedLyricCueSchema),
});

const AlignedLyricWordSchema = Schema.Struct({
  text: Schema.String,
  startMs: Schema.Number,
  endMs: Schema.Number,
  offset: Schema.optional(Schema.Number),
  endOffset: Schema.optional(Schema.Number),
  confidence: Schema.optional(Schema.Number),
});

const AlignedLyricLineSchema = Schema.Struct({
  startMs: Schema.Number,
  endMs: Schema.Number,
  text: Schema.String,
  words: Schema.Array(AlignedLyricWordSchema),
  fallback: Schema.optional(Schema.Boolean),
  cueEndMs: Schema.optional(Schema.Number),
});

const OffsetSummarySchema = Schema.Struct({
  offsetMs: Schema.Number,
  p10Ms: Schema.Number,
  p90Ms: Schema.Number,
  words: Schema.Number,
});

const AudioClockHeaderSchema = Schema.Struct({
  source: Schema.String,
  shiftMs: Schema.Number,
});

const WorkerHealthRequestSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("health"),
});

const WorkerAlignTrackRequestSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("alignTrack"),
  libraryPath: Schema.String,
  mmsModelPath: Schema.String,
  htdemucsModelPath: Schema.optional(Schema.String),
  audioPath: Schema.String,
  lines: Schema.Array(SyncedLyricLineSchema),
  backend: Schema.String,
  threads: Schema.Number,
  separateVocals: Schema.optional(Schema.Boolean),
  frame: Schema.optional(Schema.Literals(["audio", "lyrics"])),
  audioBiasMs: Schema.optional(Schema.Number),
  laterShiftMs: Schema.optional(Schema.Number),
  syllables: Schema.optional(Schema.Boolean),
  syllableShiftMs: Schema.optional(Schema.Number),
  splitLatinSyllablesForModel: Schema.optional(Schema.Boolean),
  alignmentMode: Schema.optional(Schema.Literals(["windowed", "whole-then-windowed", "whole"])),
  starFrequency: Schema.optional(Schema.Literals(["segment", "edges"])),
  weightType: Schema.optional(Schema.String),
  refineOutliers: Schema.optional(Schema.Boolean),
  outlierThresholdMs: Schema.optional(Schema.Number),
  engineVersion: Schema.optional(Schema.String),
  windowPadBeforeMs: Schema.optional(Schema.Number),
  windowPadAfterMs: Schema.optional(Schema.Number),
});

const WorkerMeasureOffsetRequestSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("measureOffset"),
  libraryPath: Schema.String,
  mmsModelPath: Schema.String,
  htdemucsModelPath: Schema.optional(Schema.String),
  audioPath: Schema.String,
  lines: Schema.Array(ReferenceLyricLineSchema),
  backend: Schema.String,
  threads: Schema.Number,
  separateVocals: Schema.optional(Schema.Boolean),
  weightType: Schema.optional(Schema.String),
  audioBiasMs: Schema.optional(Schema.Number),
});

const WorkerUnloadRequestSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("unload"),
});

const WorkerShutdownRequestSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("shutdown"),
});

export const WorkerRequestSchema = Schema.Union([
  WorkerHealthRequestSchema,
  WorkerAlignTrackRequestSchema,
  WorkerMeasureOffsetRequestSchema,
  WorkerUnloadRequestSchema,
  WorkerShutdownRequestSchema,
]);

export type WorkerRequest = typeof WorkerRequestSchema.Type;
export type WorkerAlignTrackRequest = typeof WorkerAlignTrackRequestSchema.Type;
export type WorkerMeasureOffsetRequest = typeof WorkerMeasureOffsetRequestSchema.Type;

const WorkerHealthResponseSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("health"),
  abiVersion: Schema.optional(Schema.String),
  buildVersion: Schema.optional(Schema.String),
  alignerBackend: Schema.optional(Schema.String),
  separatorBackend: Schema.optional(Schema.String),
});

const WorkerAlignedResponseSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("aligned"),
  elrc: Schema.String,
  lines: Schema.Array(AlignedLyricLineSchema),
  timingSource: Schema.Literal("aligned"),
  engineVersion: Schema.String,
  lyricsKey: Schema.String,
  audioClock: Schema.optional(AudioClockHeaderSchema),
  songOffset: Schema.optional(OffsetSummarySchema),
  lineOffset: Schema.optional(OffsetSummarySchema),
  alignerBackend: Schema.String,
  separatorBackend: Schema.optional(Schema.String),
  usedVocals: Schema.Boolean,
  alignedLineCount: Schema.Number,
  totalLineCount: Schema.Number,
  elapsedMs: Schema.Number,
});

const WorkerOffsetResponseSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("offset"),
  offset: Schema.optional(OffsetSummarySchema),
  alignerBackend: Schema.String,
  separatorBackend: Schema.optional(Schema.String),
  usedVocals: Schema.Boolean,
  elapsedMs: Schema.Number,
});

const WorkerAckResponseSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("ack"),
});

const WorkerErrorResponseSchema = Schema.Struct({
  version: Schema.Literal(ALIGNMENT_WORKER_PROTOCOL_VERSION),
  requestId: Schema.String,
  type: Schema.Literal("error"),
  message: Schema.String,
});

export const WorkerResponseSchema = Schema.Union([
  WorkerHealthResponseSchema,
  WorkerAlignedResponseSchema,
  WorkerOffsetResponseSchema,
  WorkerAckResponseSchema,
  WorkerErrorResponseSchema,
]);

export type WorkerResponse = typeof WorkerResponseSchema.Type;
export type WorkerAlignedResponse = typeof WorkerAlignedResponseSchema.Type;
export type WorkerOffsetResponse = typeof WorkerOffsetResponseSchema.Type;
