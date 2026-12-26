import * as Schema from "effect/Schema";

export const ALIGNMENT_WORKER_PROTOCOL_VERSION = 1 as const;

const SyncedLyricLineSchema = Schema.Struct({
  startMs: Schema.Number,
  endMs: Schema.Number,
  text: Schema.String,
});

const AlignedLyricWordSchema = Schema.Struct({
  text: Schema.String,
  startMs: Schema.Number,
  endMs: Schema.Number,
  confidence: Schema.optional(Schema.Number),
});

const AlignedLyricLineSchema = Schema.Struct({
  startMs: Schema.Number,
  endMs: Schema.Number,
  text: Schema.String,
  words: Schema.Array(AlignedLyricWordSchema),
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
  windowPadBeforeMs: Schema.optional(Schema.Number),
  windowPadAfterMs: Schema.optional(Schema.Number),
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
  WorkerUnloadRequestSchema,
  WorkerShutdownRequestSchema,
]);

export type WorkerRequest = typeof WorkerRequestSchema.Type;
export type WorkerAlignTrackRequest = typeof WorkerAlignTrackRequestSchema.Type;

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
  alignerBackend: Schema.String,
  separatorBackend: Schema.optional(Schema.String),
  usedVocals: Schema.Boolean,
  alignedLineCount: Schema.Number,
  totalLineCount: Schema.Number,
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
  WorkerAckResponseSchema,
  WorkerErrorResponseSchema,
]);

export type WorkerResponse = typeof WorkerResponseSchema.Type;
export type WorkerAlignedResponse = typeof WorkerAlignedResponseSchema.Type;
