import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Compact superseded TrackUpserted / TrackRemoved rows so each track keeps only its latest cursor.
  yield* sql`
    DELETE FROM sync_events
    WHERE event_tag IN ('TrackUpserted', 'TrackRemoved')
      AND cursor NOT IN (
        SELECT MAX(cursor)
        FROM sync_events
        WHERE event_tag IN ('TrackUpserted', 'TrackRemoved')
        GROUP BY entity_id
      )
  `;

  // Keep only the latest QueueChanged, QueueStateChanged, and FavoritesChanged snapshot per user.
  yield* sql`
    DELETE FROM sync_events
    WHERE event_tag IN ('QueueChanged', 'QueueStateChanged', 'FavoritesChanged')
      AND cursor NOT IN (
        SELECT MAX(cursor)
        FROM sync_events
        WHERE event_tag IN ('QueueChanged', 'QueueStateChanged', 'FavoritesChanged')
        GROUP BY COALESCE(user_id, ''), event_tag
      )
  `;

  // Keep only the latest HistoryChanged row per (user, track).
  yield* sql`
    DELETE FROM sync_events
    WHERE event_tag = 'HistoryChanged'
      AND cursor NOT IN (
        SELECT MAX(cursor)
        FROM sync_events
        WHERE event_tag = 'HistoryChanged'
        GROUP BY COALESCE(user_id, ''), entity_id
      )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_sync_events_user_tag_entity
    ON sync_events (user_id, event_tag, entity_id)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_sync_events_tag_cursor
    ON sync_events (event_tag, cursor)
  `;
});
