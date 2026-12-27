// @effect-diagnostics preferSchemaOverJson:off tryCatchInEffectGen:off preferEffectFn:off -- One-time migration rewrites legacy JSON columns and merges duplicate catalogue rows.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface TrackRow {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly artists_json: string | null;
  readonly album: string;
  readonly duration_ms: number;
  readonly file_path: string;
  readonly cover_hash: string | null;
  readonly has_lyrics: number;
  readonly lyrics_format: string | null;
  readonly metadata_verified_at: number | null;
  readonly metadata_source: string | null;
  readonly size_bytes: number;
  readonly codec: string;
  readonly audio_updated_at_ms: number | null;
}

interface TrackCluster {
  readonly target: TrackRow;
  readonly members: Array<TrackRow>;
}

const VERSION_TOKEN_SETS: ReadonlyArray<ReadonlyArray<string>> = [
  ["remix", "rmx", "mix"],
  ["remaster", "remastered", "remastering"],
  ["live"],
  ["acoustic"],
  ["instrumental", "inst"],
  ["karaoke"],
  ["cover"],
  ["sped", "speed", "nightcore"],
  ["slowed", "reverb"],
  ["demo"],
  ["piano", "orchestral"],
  ["edit"],
  ["extended"],
  ["version", "ver"],
  ["remake"],
  ["dub"],
  ["mono", "stereo"],
  ["radio"],
];

const normalizeText = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const versionSignature = (row: TrackRow): string => {
  const tokens = new Set(`${normalizeText(row.title)} ${normalizeText(row.album)}`.split(/\s+/u));
  const markers: Array<string> = [];
  for (const set of VERSION_TOKEN_SETS) {
    if (set.some((token) => tokens.has(token))) markers.push(set[0]!);
  }
  return markers.sort().join(",");
};

const primaryArtist = (row: TrackRow): string => {
  try {
    const parsed: unknown = JSON.parse(row.artists_json ?? "[]");
    if (Array.isArray(parsed)) {
      const first = parsed.find(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      );
      if (first !== undefined) return normalizeText(first);
    }
  } catch {
    // Fall back to the display artist.
  }
  return normalizeText(row.artist.split(/[,;&]/u)[0] ?? row.artist);
};

const scoreTrack = (row: TrackRow): number => {
  let score = 0;
  const local = !row.file_path.startsWith("youtube://");
  if (local) score += 1000;
  if (local && !row.file_path.startsWith("Grace Inbox/")) score += 50;
  if (["flac", "alac", "wav", "aiff"].includes(row.codec.toLowerCase())) score += 100;
  if (row.audio_updated_at_ms !== null) score += 10;
  if (row.cover_hash !== null) score += 20;
  if (row.has_lyrics === 1) score += 10;
  if (row.metadata_verified_at !== null) score += 5;
  if (row.duration_ms > 0) score += 15;
  return score;
};

const durationCompatible = (a: TrackRow, b: TrackRow): boolean =>
  a.duration_ms <= 0 || b.duration_ms <= 0 || Math.abs(a.duration_ms - b.duration_ms) <= 6_000;

const chunked = <T>(items: ReadonlyArray<T>, size: number): Array<ReadonlyArray<T>> => {
  const chunks: Array<ReadonlyArray<T>> = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;

  yield* sql`
    CREATE TABLE IF NOT EXISTS ignored_track_paths (
      path TEXT PRIMARY KEY,
      target_track_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `;

  const rawRows = yield* sql`
    SELECT
      id, title, artist, artists_json, album, duration_ms, file_path, cover_hash,
      has_lyrics, lyrics_format, metadata_verified_at, metadata_source, size_bytes,
      codec, audio_updated_at_ms
    FROM tracks
  `;
  const rows = rawRows as unknown as ReadonlyArray<TrackRow>;
  if (rows.length === 0) return;

  const clusters: Array<TrackCluster> = [];
  const clustersByKey = new Map<string, Array<TrackCluster>>();
  const clusterKeyOf = (row: TrackRow): string =>
    `${normalizeText(row.title)}\u0000${primaryArtist(row)}\u0000${versionSignature(row)}`;
  const assigned = new Set<string>();
  const mergeIdMap = new Map<string, string>();

  // Same physical path is always the same track.
  const byPath = new Map<string, Array<TrackRow>>();
  for (const row of rows) {
    const list = byPath.get(row.file_path);
    if (list === undefined) byPath.set(row.file_path, [row]);
    else list.push(row);
  }
  for (const samePath of byPath.values()) {
    if (samePath.length < 2) continue;
    const sorted = [...samePath].sort(
      (a, b) => scoreTrack(b) - scoreTrack(a) || a.id.localeCompare(b.id),
    );
    const target = sorted[0]!;
    const members = sorted.slice(1);
    assigned.add(target.id);
    for (const member of members) {
      assigned.add(member.id);
      mergeIdMap.set(member.id, target.id);
    }
    const cluster = { target, members };
    clusters.push(cluster);
    const key = clusterKeyOf(target);
    if (key.startsWith("\u0000") || key.includes("\u0000\u0000")) continue;
    const bucket = clustersByKey.get(key);
    if (bucket === undefined) clustersByKey.set(key, [cluster]);
    else bucket.push(cluster);
  }

  // Same normalized title/primary artist and compatible duration/version.
  const remaining = rows
    .filter((row) => !assigned.has(row.id))
    .sort((a, b) => scoreTrack(b) - scoreTrack(a) || a.id.localeCompare(b.id));
  for (const row of remaining) {
    if (assigned.has(row.id)) continue;
    const normalizedTitle = normalizeText(row.title);
    const normalizedArtist = primaryArtist(row);
    if (normalizedTitle.length === 0 || normalizedArtist.length === 0) continue;
    const key = clusterKeyOf(row);
    let matched: TrackCluster | undefined;
    for (const cluster of clustersByKey.get(key) ?? []) {
      if (durationCompatible(cluster.target, row)) {
        matched = cluster;
        break;
      }
    }
    if (matched !== undefined) {
      assigned.add(row.id);
      matched.members.push(row);
      mergeIdMap.set(row.id, matched.target.id);
    } else {
      const cluster = { target: row, members: [] };
      clusters.push(cluster);
      const bucket = clustersByKey.get(key);
      if (bucket === undefined) clustersByKey.set(key, [cluster]);
      else bucket.push(cluster);
    }
  }

  const mergedTargets = new Set<string>();
  const removedIds: Array<string> = [];
  const readCoverMin = Effect.fn("readCoverMin")(function* (hash: string | null) {
    if (hash === null) return 0;
    const meta = (yield* sql.unsafe(`SELECT width, height FROM covers WHERE hash = ?`, [
      hash,
    ])) as unknown as ReadonlyArray<{
      readonly width: number | null;
      readonly height: number | null;
    }>;
    const row = meta[0];
    if (row === undefined || row.width === null || row.height === null) return 0;
    return Math.min(row.width, row.height);
  });

  for (const cluster of clusters) {
    if (cluster.members.length === 0) continue;
    const target = cluster.target;
    let targetCover = target.cover_hash;
    let targetCoverPx = yield* readCoverMin(targetCover);
    let hasLyrics = target.has_lyrics;
    let lyricsFormat = target.lyrics_format;
    let verifiedAt = target.metadata_verified_at;
    let metadataSource = target.metadata_source;

    for (const member of cluster.members) {
      const dupId = member.id;
      // Favorites.
      yield* sql.unsafe(
        `INSERT INTO favorite_tracks (user_id, track_id, created_at_ms)
         SELECT user_id, ?, created_at_ms FROM favorite_tracks WHERE track_id = ?
         ON CONFLICT(user_id, track_id) DO UPDATE SET
           created_at_ms = MIN(favorite_tracks.created_at_ms, excluded.created_at_ms)`,
        [target.id, dupId],
      );
      yield* sql.unsafe(`DELETE FROM favorite_tracks WHERE track_id = ?`, [dupId]);

      // Listening history.
      yield* sql.unsafe(
        `INSERT INTO listening_history (user_id, track_id, last_played_at_ms, last_position_ms, play_count)
         SELECT user_id, ?, last_played_at_ms, last_position_ms, play_count
         FROM listening_history WHERE track_id = ?
         ON CONFLICT(user_id, track_id) DO UPDATE SET
           last_played_at_ms = MAX(listening_history.last_played_at_ms, excluded.last_played_at_ms),
           last_position_ms = CASE
             WHEN excluded.last_played_at_ms >= listening_history.last_played_at_ms
               THEN excluded.last_position_ms
             ELSE listening_history.last_position_ms
           END,
           play_count = listening_history.play_count + excluded.play_count`,
        [target.id, dupId],
      );
      yield* sql.unsafe(`DELETE FROM listening_history WHERE track_id = ?`, [dupId]);

      yield* sql.unsafe(`UPDATE play_events SET track_id = ? WHERE track_id = ?`, [
        target.id,
        dupId,
      ]);
      yield* sql.unsafe(`UPDATE music_memories SET track_id = ? WHERE track_id = ?`, [
        target.id,
        dupId,
      ]);

      // Lyrics.
      yield* sql.unsafe(`UPDATE OR IGNORE lyrics_cache SET track_id = ? WHERE track_id = ?`, [
        target.id,
        dupId,
      ]);
      yield* sql.unsafe(`DELETE FROM lyrics_cache WHERE track_id = ?`, [dupId]);
      if (member.has_lyrics === 1) {
        hasLyrics = 1;
        if (lyricsFormat === null) lyricsFormat = member.lyrics_format;
      }

      // Album track ordering fields.
      yield* sql.unsafe(
        `INSERT OR IGNORE INTO track_artists (track_id, artist, position)
         SELECT ?, artist, position FROM track_artists WHERE track_id = ?`,
        [target.id, dupId],
      );
      yield* sql.unsafe(`DELETE FROM track_artists WHERE track_id = ?`, [dupId]);
      yield* sql.unsafe(`DELETE FROM cover_upgrade_state WHERE track_id = ?`, [dupId]);
      yield* sql.unsafe(`DELETE FROM track_upgrade_state WHERE track_id = ?`, [dupId]);

      // Prefer the sharper cover, and keep verification metadata.
      const memberCoverPx = yield* readCoverMin(member.cover_hash);
      if (member.cover_hash !== null && memberCoverPx > targetCoverPx) {
        targetCover = member.cover_hash;
        targetCoverPx = memberCoverPx;
      }
      if (verifiedAt === null && member.metadata_verified_at !== null) {
        verifiedAt = member.metadata_verified_at;
        metadataSource = member.metadata_source;
      }

      if (!member.file_path.startsWith("youtube://") && member.file_path !== target.file_path) {
        yield* sql.unsafe(
          `INSERT OR IGNORE INTO ignored_track_paths
           (path, target_track_id, created_at_ms) VALUES (?, ?, ?)`,
          [member.file_path, target.id, now],
        );
      }

      yield* sql.unsafe(`DELETE FROM tracks WHERE id = ?`, [dupId]);
      removedIds.push(dupId);
      mergedTargets.add(target.id);
    }

    yield* sql.unsafe(
      `UPDATE tracks SET
         cover_hash = ?,
         has_lyrics = ?,
         lyrics_format = ?,
         metadata_verified_at = ?,
         metadata_source = ?
       WHERE id = ?`,
      [targetCover, hasLyrics, lyricsFormat, verifiedAt, metadataSource, target.id],
    );
  }

  if (mergeIdMap.size === 0) return;

  const mappedId = (id: string): string => {
    let current = id;
    let seen = 0;
    while (mergeIdMap.has(current) && seen < 8) {
      current = mergeIdMap.get(current)!;
      seen += 1;
    }
    return current;
  };

  // Rewrite playback queues and playlist snapshots.
  const queues = (yield* sql.unsafe(
    `SELECT
       user_id, track_ids_json, current_index, position_ms, is_playing, revision,
       updated_at_ms, membership_revision
     FROM playback_queues`,
  )) as unknown as ReadonlyArray<{
    readonly user_id: string;
    readonly track_ids_json: string;
    readonly current_index: number;
    readonly position_ms: number;
    readonly is_playing: number;
    readonly revision: number;
    readonly updated_at_ms: number;
    readonly membership_revision: number;
  }>;
  for (const queue of queues) {
    let ids: Array<string>;
    try {
      const parsed: unknown = JSON.parse(queue.track_ids_json);
      if (!Array.isArray(parsed)) continue;
      ids = parsed.filter((value): value is string => typeof value === "string");
    } catch {
      continue;
    }
    const currentId = ids[queue.current_index];
    const nextIds: Array<string> = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const mapped = mappedId(id);
      if (seen.has(mapped)) continue;
      seen.add(mapped);
      nextIds.push(mapped);
    }
    if (JSON.stringify(nextIds) === JSON.stringify(ids) && nextIds.length === ids.length) continue;
    const nextCurrentId = currentId !== undefined ? mappedId(currentId) : undefined;
    const nextIndex = nextCurrentId !== undefined ? Math.max(0, nextIds.indexOf(nextCurrentId)) : 0;
    const revision = queue.revision + 1;
    const membershipRevision = queue.membership_revision + 1;
    yield* sql.unsafe(
      `UPDATE playback_queues
       SET track_ids_json = ?, current_index = ?, revision = ?, membership_revision = ?,
         updated_at_ms = ?
       WHERE user_id = ?`,
      [JSON.stringify(nextIds), nextIndex, revision, membershipRevision, now, queue.user_id],
    );
    const payload = JSON.stringify({
      userId: queue.user_id,
      trackIds: nextIds,
      currentIndex: nextIndex,
      positionMs: queue.position_ms,
      isPlaying: queue.is_playing === 1,
      revision,
      membershipRevision,
      updatedAtMs: now,
    });
    yield* sql.unsafe(
      `DELETE FROM sync_events
       WHERE user_id = ? AND event_tag IN ('QueueChanged', 'QueueStateChanged')`,
      [queue.user_id],
    );
    yield* sql.unsafe(
      `INSERT INTO sync_events
       (event_tag, entity_id, user_id, payload_json, created_at_ms)
       VALUES ('QueueChanged', ?, ?, ?, ?)`,
      [queue.user_id, queue.user_id, payload, now],
    );
  }

  const rewriteIds = (value: unknown): unknown => {
    if (typeof value === "string") return mergeIdMap.get(value) ?? value;
    if (Array.isArray(value)) return value.map((item) => rewriteIds(item));
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = rewriteIds(item);
      return out;
    }
    return value;
  };

  const playlistRows = (yield* sql.unsafe(
    `SELECT key, value FROM server_meta WHERE key LIKE 'playlists:%'`,
  )) as unknown as ReadonlyArray<{ readonly key: string; readonly value: string }>;
  for (const row of playlistRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      continue;
    }
    const rewritten = rewriteIds(parsed);
    const nextValue = JSON.stringify(rewritten);
    if (nextValue === row.value) continue;
    const userId = row.key.slice("playlists:".length);
    yield* sql.unsafe(`UPDATE server_meta SET value = ? WHERE key = ?`, [nextValue, row.key]);
    yield* sql.unsafe(
      `DELETE FROM sync_events WHERE user_id = ? AND event_tag = 'PlaylistsChanged'`,
      [userId],
    );
    yield* sql.unsafe(
      `INSERT INTO sync_events
       (event_tag, entity_id, user_id, payload_json, created_at_ms)
       VALUES ('PlaylistsChanged', ?, ?, ?, ?)`,
      [userId, userId, nextValue, now],
    );
  }

  // Refresh sync events for merged/removed tracks and favorites.
  for (const chunk of chunked(removedIds, 100)) {
    const values = chunk.map(() => "(?, ?, ?)").join(", ");
    const params: Array<string | number> = [];
    for (const id of chunk) params.push("TrackRemoved", id, now);
    yield* sql.unsafe(
      `INSERT INTO sync_events (event_tag, entity_id, created_at_ms) VALUES ${values}`,
      params,
    );
  }
  for (const chunk of chunked([...mergedTargets], 100)) {
    const values = chunk.map(() => "(?, ?, ?)").join(", ");
    const params: Array<string | number> = [];
    for (const id of chunk) params.push("TrackUpserted", id, now);
    yield* sql.unsafe(
      `INSERT INTO sync_events (event_tag, entity_id, created_at_ms) VALUES ${values}`,
      params,
    );
  }
  const favoriteRows = (yield* sql.unsafe(
    `SELECT user_id, track_id FROM favorite_tracks ORDER BY created_at_ms DESC`,
  )) as unknown as ReadonlyArray<{ readonly user_id: string; readonly track_id: string }>;
  const favoritesByUser = new Map<string, Array<string>>();
  for (const row of favoriteRows) {
    const list = favoritesByUser.get(row.user_id);
    if (list === undefined) favoritesByUser.set(row.user_id, [row.track_id]);
    else list.push(row.track_id);
  }
  for (const [userId, ids] of favoritesByUser) {
    const payload = JSON.stringify(ids);
    yield* sql.unsafe(
      `DELETE FROM sync_events WHERE user_id = ? AND event_tag = 'FavoritesChanged'`,
      [userId],
    );
    yield* sql.unsafe(
      `INSERT INTO sync_events
       (event_tag, entity_id, user_id, payload_json, created_at_ms)
       VALUES ('FavoritesChanged', ?, ?, ?, ?)`,
      [userId, userId, payload, now],
    );
  }

  yield* sql`DELETE FROM album_summary`;
  yield* sql`
    INSERT INTO album_summary (artist, album, track_count, duration_ms, cover_hash)
    SELECT artist, album, COUNT(*) AS track_count, COALESCE(SUM(duration_ms), 0) AS duration_ms,
      MIN(CASE WHEN cover_inherited = 0 THEN cover_hash END) AS cover_hash
    FROM tracks GROUP BY artist, album
  `;
  yield* sql`DELETE FROM artist_summary`;
  yield* sql`
    INSERT INTO artist_summary (artist, album_count, track_count, cover_hash)
    SELECT ta.artist, COUNT(DISTINCT t.album) AS album_count, COUNT(*) AS track_count,
      MIN(t.cover_hash) AS cover_hash
    FROM track_artists ta INNER JOIN tracks t ON t.id = ta.track_id
    GROUP BY ta.artist
  `;
});
