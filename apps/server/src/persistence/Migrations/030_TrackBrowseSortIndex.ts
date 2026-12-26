import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_tracks_artist_album_disc_track_title
    ON tracks (artist, album, disc_number, track_number, title)
  `;
});
