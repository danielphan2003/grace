import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Append-only per-user playback outcome telemetry for on-device and cross-device
  // skip intelligence ML (song zone, audio flow, temporal context, volume dynamics,
  // manual vs auto recurrence, skip source, platform, and queue inactivity).
  yield* sql`
    CREATE TABLE IF NOT EXISTS playback_telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      track_id TEXT,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      started_at_ms INTEGER NOT NULL,
      ended_at_ms INTEGER NOT NULL,
      tz_offset_min INTEGER NOT NULL DEFAULT 0,
      played_ms INTEGER NOT NULL DEFAULT 0,
      ended_position_ms INTEGER NOT NULL DEFAULT 0,
      completion_ratio REAL NOT NULL DEFAULT 0,
      song_zone TEXT NOT NULL DEFAULT 'opening',
      audio_flow TEXT NOT NULL DEFAULT 'unknown',
      outcome TEXT NOT NULL DEFAULT 'completed',
      skip_source TEXT NOT NULL DEFAULT 'none',
      play_trigger TEXT NOT NULL DEFAULT 'unknown',
      platform TEXT NOT NULL DEFAULT 'web',
      queue_length INTEGER NOT NULL DEFAULT 0,
      queue_index INTEGER NOT NULL DEFAULT -1,
      session_skip_streak INTEGER NOT NULL DEFAULT 0,
      session_track_index INTEGER NOT NULL DEFAULT 0,
      inactivity_gap_ms INTEGER NOT NULL DEFAULT 0,
      volume_start REAL,
      volume_end REAL,
      volume_delta REAL,
      volume_fluctuation REAL,
      volume_delta_opening REAL,
      volume_delta_climax REAL,
      volume_artifact_count INTEGER NOT NULL DEFAULT 0,
      audio_muse_affinity REAL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE (user_id, event_id)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_playback_telemetry_user_ended
    ON playback_telemetry (user_id, ended_at_ms DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_playback_telemetry_user_track
    ON playback_telemetry (user_id, track_id, ended_at_ms DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_playback_telemetry_user_platform
    ON playback_telemetry (user_id, platform, ended_at_ms DESC)
  `;
});
