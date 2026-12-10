package com.margelo.nitro.gracestore

import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import androidx.annotation.Keep
import com.facebook.proguard.annotations.DoNotStrip
import com.margelo.nitro.NitroModules
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

@DoNotStrip
@Keep
class HybridGraceStore : HybridGraceStoreSpec() {
  private val lock = Any()
  private var db: SQLiteDatabase? = null
  private var ftsEnabled = false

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
          track_json TEXT NOT NULL
        )
        """.trimIndent(),
      )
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

      ftsEnabled = runCatching {
        opened.execSQL(
          """
          CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
            track_id UNINDEXED,
            title,
            artist,
            album,
            tokenize = 'unicode61 remove_diacritics 2'
          )
          """.trimIndent(),
        )
        true
      }.getOrElse { false }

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

          val values = ContentValues().apply {
            put("id", id)
            put("title", title)
            put("artist", artist)
            put("album", album)
            put("track_json", raw)
          }
          database.insertWithOnConflict("tracks", null, values, SQLiteDatabase.CONFLICT_REPLACE)

          if (ftsEnabled) {
            database.delete("tracks_fts", "track_id = ?", arrayOf(id))
            val ftsValues = ContentValues().apply {
              put("track_id", id)
              put("title", title)
              put("artist", artist)
              put("album", album)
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

  private fun toFtsQuery(raw: String): String {
    val tokens = raw.trim()
      .split(Regex("\\s+"))
      .map { it.replace("\"", "").trim() }
      .filter { it.isNotEmpty() }
    if (tokens.isEmpty()) return ""
    return tokens.joinToString(" AND ") { "\"$it\"*" }
  }

  override fun searchTracksJson(query: String, limit: Double): String {
    synchronized(lock) {
      val database = requireDb()
      val clamped = limit.toInt().coerceIn(1, 200)
      val ftsQuery = toFtsQuery(query)
      val results = JSONArray()

      val cursor = if (ftsQuery.isEmpty()) {
        database.rawQuery(
          "SELECT track_json FROM tracks ORDER BY artist ASC, album ASC, title ASC LIMIT ?",
          arrayOf(clamped.toString()),
        )
      } else if (ftsEnabled) {
        database.rawQuery(
          """
          SELECT t.track_json
          FROM tracks_fts f
          JOIN tracks t ON t.id = f.track_id
          WHERE tracks_fts MATCH ?
          ORDER BY bm25(tracks_fts) ASC, t.title ASC
          LIMIT ?
          """.trimIndent(),
          arrayOf(ftsQuery, clamped.toString()),
        )
      } else {
        val like = "%${query.trim()}%"
        database.rawQuery(
          """
          SELECT track_json FROM tracks
          WHERE title LIKE ? OR artist LIKE ? OR album LIKE ?
          ORDER BY artist ASC, album ASC, title ASC
          LIMIT ?
          """.trimIndent(),
          arrayOf(like, like, like, clamped.toString()),
        )
      }

      cursor.use { c ->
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

  override fun close() {
    synchronized(lock) {
      db?.close()
      db = null
    }
  }
}
