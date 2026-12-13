package com.margelo.nitro.gracestore

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import androidx.annotation.Keep
import com.facebook.proguard.annotations.DoNotStrip
import com.margelo.nitro.NitroModules
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.Normalizer
import java.util.Locale

@DoNotStrip
@Keep
class HybridGraceStore : HybridGraceStoreSpec() {
  private val lock = Any()
  private var db: SQLiteDatabase? = null
  private var ftsEnabled = false

  companion object {
    private const val META_QUEUE_STATE_JSON = "queue_state_json"
    private val DIACRITICS_REGEX = Regex("\\p{M}+")
    private val WHITESPACE_REGEX = Regex("\\s+")
    private val NON_ALNUM_REGEX = Regex("[^\\p{L}\\p{N}]+")
  }

  private fun requireDb(): SQLiteDatabase {
    return db ?: throw IllegalStateException("GraceStore database is not open. Call open() first.")
  }

  private fun resolvePath(dbPath: String): File {
    val file = File(dbPath)
    if (file.isAbsolute) return file
    val ctx = NitroModules.applicationContext ?: GraceStoreAppContext.applicationContext
    val base = ctx?.filesDir ?: File(".")
    return File(base, dbPath)
  }

  private fun runPragma(database: SQLiteDatabase, sql: String) {
    database.rawQuery(sql, null).use { cursor ->
      cursor.moveToFirst()
    }
  }

  private fun tableExists(database: SQLiteDatabase, table: String): Boolean {
    database.rawQuery(
      "SELECT 1 FROM sqlite_master WHERE name = ? LIMIT 1",
      arrayOf(table),
    ).use { cursor ->
      return cursor.moveToFirst()
    }
  }

  private fun hasColumn(database: SQLiteDatabase, table: String, column: String): Boolean {
    database.rawQuery("PRAGMA table_info($table)", null).use { cursor ->
      val nameIdx = cursor.getColumnIndex("name")
      while (cursor.moveToNext()) {
        if (nameIdx >= 0 && cursor.getString(nameIdx) == column) {
          return true
        }
      }
    }
    return false
  }

  private fun foldSingleText(raw: String): String {
    if (raw.isEmpty()) return ""
    val apostropheNormalized = raw
      .replace('\u2018', '\'')
      .replace('\u2019', '\'')
      .replace('\u02BC', '\'')
      .replace('\u2032', '\'')
      .replace('\u201B', '\'')
      .replace('`', '\'')
    val decomposed = Normalizer.normalize(apostropheNormalized, Normalizer.Form.NFD)
    val stripped = DIACRITICS_REGEX.replace(decomposed, "")
    return stripped
      .lowercase(Locale.ROOT)
      .replace("đ", "d")
      .replace("ł", "l")
      .replace("ø", "o")
      .replace("ı", "i")
      .replace("ß", "ss")
      .replace("æ", "ae")
      .replace("œ", "oe")
  }

  private fun buildTrackSearchText(title: String, artist: String, album: String): String {
    val combined = foldSingleText("$title $artist $album")
      .replace(WHITESPACE_REGEX, " ")
      .trim()
    if (!combined.contains('\'')) return combined
    val noApostrophes = combined.replace("'", "")
    return "$combined $noApostrophes"
  }

  private fun backfillSearchIndex(database: SQLiteDatabase, rebuildFts: Boolean) {
    database.beginTransaction()
    try {
      if (rebuildFts && ftsEnabled) {
        database.delete("tracks_fts", null, null)
      }
      val querySql = if (rebuildFts) {
        "SELECT id, title, artist, album, search_text FROM tracks"
      } else {
        "SELECT id, title, artist, album, search_text FROM tracks WHERE search_text = ''"
      }
      database.rawQuery(querySql, null).use { cursor ->
        while (cursor.moveToNext()) {
          val id = cursor.getString(0)
          val title = cursor.getString(1)
          val artist = cursor.getString(2)
          val album = cursor.getString(3)
          val existingSearch = cursor.getString(4)
          val computed = existingSearch.ifEmpty { buildTrackSearchText(title, artist, album) }

          if (existingSearch.isEmpty() && computed.isNotEmpty()) {
            val updateValues = ContentValues().apply {
              put("search_text", computed)
            }
            database.update("tracks", updateValues, "id = ?", arrayOf(id))
          }

          if (ftsEnabled) {
            if (!rebuildFts) {
              database.delete("tracks_fts", "track_id = ?", arrayOf(id))
            }
            val ftsValues = ContentValues().apply {
              put("track_id", id)
              put("title", title)
              put("artist", artist)
              put("album", album)
              put("search_text", computed)
            }
            database.insert("tracks_fts", null, ftsValues)
          }
        }
      }
      database.setTransactionSuccessful()
    } finally {
      database.endTransaction()
    }
  }

  override fun open(dbPath: String) {
    synchronized(lock) {
      db?.close()
      val target = resolvePath(dbPath)
      target.parentFile?.mkdirs()
      val opened = SQLiteDatabase.openOrCreateDatabase(target, null)
      opened.enableWriteAheadLogging()
      opened.setForeignKeyConstraintsEnabled(true)
      runPragma(opened, "PRAGMA busy_timeout = 5000")
      runPragma(opened, "PRAGMA synchronous = NORMAL")
      runPragma(opened, "PRAGMA temp_store = MEMORY")

      opened.execSQL(
        """
        CREATE TABLE IF NOT EXISTS tracks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT NOT NULL,
          track_json TEXT NOT NULL,
          search_text TEXT NOT NULL DEFAULT ''
        )
        """.trimIndent(),
      )
      val addedSearchTextColumn = if (!hasColumn(opened, "tracks", "search_text")) {
        opened.execSQL("ALTER TABLE tracks ADD COLUMN search_text TEXT NOT NULL DEFAULT ''")
        true
      } else {
        false
      }
      opened.execSQL(
        "CREATE INDEX IF NOT EXISTS idx_tracks_sort ON tracks (artist, album, title)",
      )
      opened.execSQL(
        """
        CREATE TABLE IF NOT EXISTS lyrics_cache (
          track_id TEXT PRIMARY KEY,
          lyrics_json TEXT NOT NULL
        )
        """.trimIndent(),
      )
      opened.execSQL(
        """
        CREATE TABLE IF NOT EXISTS sync_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
        """.trimIndent(),
      )
      opened.execSQL(
        """
        CREATE TABLE IF NOT EXISTS favorites (
          track_id TEXT PRIMARY KEY
        )
        """.trimIndent(),
      )
      opened.execSQL(
        """
        CREATE TABLE IF NOT EXISTS pending_favorite_ops (
          track_id TEXT PRIMARY KEY,
          is_favorite INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        )
        """.trimIndent(),
      )
      opened.execSQL(
        """
        CREATE TABLE IF NOT EXISTS pinned_tracks (
          track_id TEXT PRIMARY KEY,
          pinned_at_ms INTEGER NOT NULL
        )
        """.trimIndent(),
      )
      opened.execSQL(
        """
        CREATE TABLE IF NOT EXISTS recent_searches (
          query TEXT PRIMARY KEY,
          searched_at_ms INTEGER NOT NULL
        )
        """.trimIndent(),
      )

      var rebuildFts = false
      ftsEnabled = runCatching {
        if (tableExists(opened, "tracks_fts") && !hasColumn(opened, "tracks_fts", "search_text")) {
          opened.execSQL("DROP TABLE IF EXISTS tracks_fts")
          rebuildFts = true
        }
        opened.execSQL(
          """
          CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts4(
            track_id,
            title,
            artist,
            album,
            search_text,
            notindexed=track_id,
            tokenize=unicode61
          )
          """.trimIndent(),
        )
        true
      }.getOrElse { false }

      if (addedSearchTextColumn || rebuildFts) {
        backfillSearchIndex(opened, rebuildFts = rebuildFts)
      }

      db = opened
    }
  }

  override fun upsertTracksJson(tracksJson: String): Double {
    synchronized(lock) {
      val database = requireDb()
      val array = JSONArray(tracksJson)
      var count = 0
      database.beginTransaction()
      try {
        for (i in 0 until array.length()) {
          val obj = array.getJSONObject(i)
          val id = obj.getString("id")
          val title = obj.optString("title", "")
          val artist = obj.optString("artist", "")
          val album = obj.optString("album", "")
          val raw = obj.toString()
          val searchText = buildTrackSearchText(title, artist, album)

          val values = ContentValues().apply {
            put("id", id)
            put("title", title)
            put("artist", artist)
            put("album", album)
            put("track_json", raw)
            put("search_text", searchText)
          }
          database.insertWithOnConflict("tracks", null, values, SQLiteDatabase.CONFLICT_REPLACE)

          if (ftsEnabled) {
            database.delete("tracks_fts", "track_id = ?", arrayOf(id))
            val ftsValues = ContentValues().apply {
              put("track_id", id)
              put("title", title)
              put("artist", artist)
              put("album", album)
              put("search_text", searchText)
            }
            database.insert("tracks_fts", null, ftsValues)
          }
          count += 1
        }
        database.setTransactionSuccessful()
      } finally {
        database.endTransaction()
      }
      return count.toDouble()
    }
  }

  override fun removeTrackIds(trackIds: Array<String>): Double {
    synchronized(lock) {
      val database = requireDb()
      var removed = 0
      database.beginTransaction()
      try {
        for (id in trackIds) {
          if (ftsEnabled) {
            database.delete("tracks_fts", "track_id = ?", arrayOf(id))
          }
          database.delete("lyrics_cache", "track_id = ?", arrayOf(id))
          removed += database.delete("tracks", "id = ?", arrayOf(id))
        }
        database.setTransactionSuccessful()
      } finally {
        database.endTransaction()
      }
      return removed.toDouble()
    }
  }

  private fun toFoldedTokens(raw: String): List<String> {
    val folded = foldSingleText(raw)
    return folded
      .replace("'", "")
      .split(NON_ALNUM_REGEX)
      .map { it.trim() }
      .filter { it.isNotEmpty() }
  }

  private fun toFtsQuery(raw: String): String {
    val tokens = toFoldedTokens(raw)
    if (tokens.isEmpty()) return ""
    // SQLite FTS4 requires unquoted prefix tokens (token*) rather than FTS5's "token"*.
    return tokens.joinToString(" ") { "$it*" }
  }

  override fun searchTracksJson(query: String, limit: Double): String {
    synchronized(lock) {
      val database = requireDb()
      val clamped = if (query.isBlank()) limit.toInt().coerceAtLeast(1) else limit.toInt().coerceIn(1, 200)
      val tokens = toFoldedTokens(query)
      val ftsQuery = toFtsQuery(query)
      val results = JSONArray()

      if (tokens.isEmpty()) {
        database.rawQuery(
          "SELECT track_json FROM tracks ORDER BY artist ASC, album ASC, title ASC LIMIT ?",
          arrayOf(clamped.toString()),
        ).use { c ->
          while (c.moveToNext()) {
            results.put(JSONObject(c.getString(0)))
          }
        }
        return results.toString()
      }

      if (ftsEnabled && ftsQuery.isNotEmpty()) {
        runCatching {
          database.rawQuery(
            """
            SELECT t.track_json
            FROM tracks_fts f
            JOIN tracks t ON t.id = f.track_id
            WHERE tracks_fts MATCH ?
            ORDER BY t.title ASC
            LIMIT ?
            """.trimIndent(),
            arrayOf(ftsQuery, clamped.toString()),
          ).use { c ->
            while (c.moveToNext()) {
              results.put(JSONObject(c.getString(0)))
            }
          }
        }
        if (results.length() > 0) {
          return results.toString()
        }
      }

      // Token-AND folded substring fallback guarantees accent-insensitive matches even when
      // a token appears mid-word or FTS4 is unavailable on the device SQLite build.
      val whereClause = tokens.joinToString(" AND ") { "search_text LIKE ?" }
      val args = (tokens.map { "%$it%" } + clamped.toString()).toTypedArray()
      database.rawQuery(
        """
        SELECT track_json FROM tracks
        WHERE $whereClause
        ORDER BY artist ASC, album ASC, title ASC
        LIMIT ?
        """.trimIndent(),
        args,
      ).use { c ->
        while (c.moveToNext()) {
          results.put(JSONObject(c.getString(0)))
        }
      }
      return results.toString()
    }
  }

  override fun saveLyricsJson(trackId: String, lyricsJson: String) {
    synchronized(lock) {
      val database = requireDb()
      val values = ContentValues().apply {
        put("track_id", trackId)
        put("lyrics_json", lyricsJson)
      }
      database.insertWithOnConflict("lyrics_cache", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }
  }

  override fun getLyricsJson(trackId: String): String? {
    synchronized(lock) {
      val database = requireDb()
      val cursor = database.rawQuery(
        "SELECT lyrics_json FROM lyrics_cache WHERE track_id = ? LIMIT 1",
        arrayOf(trackId),
      )
      cursor.use { c ->
        return if (c.moveToFirst()) c.getString(0) else null
      }
    }
  }

  override fun getSyncCursor(): Double {
    synchronized(lock) {
      val database = requireDb()
      val cursor = database.rawQuery(
        "SELECT value FROM sync_meta WHERE key = 'sync_cursor' LIMIT 1",
        null,
      )
      cursor.use { c ->
        return if (c.moveToFirst()) c.getString(0).toDoubleOrNull() ?: 0.0 else 0.0
      }
    }
  }

  override fun setSyncCursor(cursor: Double) {
    synchronized(lock) {
      val database = requireDb()
      val values = ContentValues().apply {
        put("key", "sync_cursor")
        put("value", cursor.toLong().toString())
      }
      database.insertWithOnConflict("sync_meta", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }
  }

  override fun getMeta(key: String): String? {
    synchronized(lock) {
      val database = requireDb()
      val cursor = database.rawQuery(
        "SELECT value FROM sync_meta WHERE key = ? LIMIT 1",
        arrayOf(key),
      )
      cursor.use { c ->
        return if (c.moveToFirst()) c.getString(0) else null
      }
    }
  }

  override fun setMeta(key: String, value: String) {
    synchronized(lock) {
      val database = requireDb()
      val values = ContentValues().apply {
        put("key", key)
        put("value", value)
      }
      database.insertWithOnConflict("sync_meta", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }
  }

  override fun getTrackCount(): Double {
    synchronized(lock) {
      val database = requireDb()
      val cursor = database.rawQuery("SELECT COUNT(*) FROM tracks", null)
      cursor.use { c ->
        return if (c.moveToFirst()) c.getLong(0).toDouble() else 0.0
      }
    }
  }

  override fun getFavoriteIds(): Array<String> {
    synchronized(lock) {
      val database = requireDb()
      val ids = ArrayList<String>()
      database.rawQuery("SELECT track_id FROM favorites ORDER BY track_id ASC", null).use { c ->
        while (c.moveToNext()) {
          ids.add(c.getString(0))
        }
      }
      return ids.toTypedArray()
    }
  }

  override fun setFavoriteIds(ids: Array<String>) {
    synchronized(lock) {
      val database = requireDb()
      database.beginTransaction()
      try {
        database.delete("favorites", null, null)
        for (id in ids) {
          val values = ContentValues().apply {
            put("track_id", id)
          }
          database.insertWithOnConflict("favorites", null, values, SQLiteDatabase.CONFLICT_IGNORE)
        }
        database.setTransactionSuccessful()
      } finally {
        database.endTransaction()
      }
    }
  }

  override fun enqueueFavoriteOp(trackId: String, isFavorite: Boolean) {
    synchronized(lock) {
      val database = requireDb()
      val values = ContentValues().apply {
        put("track_id", trackId)
        put("is_favorite", if (isFavorite) 1 else 0)
        put("updated_at_ms", System.currentTimeMillis())
      }
      database.insertWithOnConflict(
        "pending_favorite_ops",
        null,
        values,
        SQLiteDatabase.CONFLICT_REPLACE,
      )
    }
  }

  override fun getPendingFavoriteOpsJson(): String {
    synchronized(lock) {
      val database = requireDb()
      val array = JSONArray()
      database.rawQuery(
        "SELECT track_id, is_favorite, updated_at_ms FROM pending_favorite_ops ORDER BY updated_at_ms ASC",
        null,
      ).use { c ->
        while (c.moveToNext()) {
          val obj = JSONObject()
          obj.put("trackId", c.getString(0))
          obj.put("isFavorite", c.getInt(1) != 0)
          obj.put("updatedAtMs", c.getLong(2))
          array.put(obj)
        }
      }
      return array.toString()
    }
  }

  override fun clearPendingFavoriteOps() {
    synchronized(lock) {
      val database = requireDb()
      database.delete("pending_favorite_ops", null, null)
    }
  }

  override fun getPinnedTrackIds(): Array<String> {
    synchronized(lock) {
      val database = requireDb()
      val ids = ArrayList<String>()
      database.rawQuery(
        "SELECT track_id FROM pinned_tracks ORDER BY pinned_at_ms DESC",
        null,
      ).use { c ->
        while (c.moveToNext()) {
          ids.add(c.getString(0))
        }
      }
      return ids.toTypedArray()
    }
  }

  override fun setTrackPinned(trackId: String, pinned: Boolean) {
    synchronized(lock) {
      val database = requireDb()
      if (pinned) {
        val values = ContentValues().apply {
          put("track_id", trackId)
          put("pinned_at_ms", System.currentTimeMillis())
        }
        database.insertWithOnConflict("pinned_tracks", null, values, SQLiteDatabase.CONFLICT_REPLACE)
      } else {
        database.delete("pinned_tracks", "track_id = ?", arrayOf(trackId))
      }
    }
  }

  override fun saveQueueStateJson(json: String) {
    setMeta(META_QUEUE_STATE_JSON, json)
  }

  override fun getQueueStateJson(): String? {
    return getMeta(META_QUEUE_STATE_JSON)
  }

  override fun recordRecentSearch(query: String) {
    val trimmed = query.trim()
    if (trimmed.isEmpty()) return
    synchronized(lock) {
      val database = requireDb()
      val values = ContentValues().apply {
        put("query", trimmed)
        put("searched_at_ms", System.currentTimeMillis())
      }
      database.insertWithOnConflict("recent_searches", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }
  }

  override fun getRecentSearches(limit: Double): Array<String> {
    synchronized(lock) {
      val database = requireDb()
      val clamped = limit.toInt().coerceIn(1, 100)
      val results = ArrayList<String>()
      database.rawQuery(
        "SELECT query FROM recent_searches ORDER BY searched_at_ms DESC LIMIT ?",
        arrayOf(clamped.toString()),
      ).use { c ->
        while (c.moveToNext()) {
          results.add(c.getString(0))
        }
      }
      return results.toTypedArray()
    }
  }

  override fun clearRecentSearches() {
    synchronized(lock) {
      val database = requireDb()
      database.delete("recent_searches", null, null)
    }
  }

  override fun close() {
    synchronized(lock) {
      db?.close()
      db = null
    }
  }
}
