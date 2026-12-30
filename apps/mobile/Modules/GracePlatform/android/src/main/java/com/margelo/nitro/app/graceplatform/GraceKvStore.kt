package com.margelo.nitro.app.graceplatform

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.io.File
import java.security.MessageDigest

/**
 * Process-wide SQLite KV store (WAL mode) replacing SharedPreferences and legacy `kv_blobs` `.val` files.
 *
 * Keys in [BYPASS_PREFS_KEYS] (notably `grace.playback.checkpoint.v1`, which
 * `GracePlaybackService` writes directly to `grace_nitro_kv` SharedPreferences)
 * stay routed straight to SharedPreferences so native background checkpoints remain
 * immediately visible without cross-component coupling.
 */
internal class GraceKvStore private constructor(
  private val appContext: Context,
) : SQLiteOpenHelper(appContext, DB_NAME, null, DB_VERSION) {

  private val migrationLock = Any()
  @Volatile private var migrated = false
  @Volatile private var hasLegacyBlobs: Boolean = checkHasLegacyBlobs(appContext)

  private fun prefs() =
    appContext.getSharedPreferences(LEGACY_PREFS_NAME, Context.MODE_PRIVATE)

  override fun onConfigure(db: SQLiteDatabase) {
    super.onConfigure(db)
    db.enableWriteAheadLogging()
    db.execSQL("PRAGMA synchronous=NORMAL")
  }

  override fun onCreate(db: SQLiteDatabase) {
    db.execSQL(
      "CREATE TABLE IF NOT EXISTS $TABLE_KV (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)",
    )
    db.execSQL(
      "CREATE TABLE IF NOT EXISTS $TABLE_META (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)",
    )
  }

  override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
    onCreate(db)
  }

  private fun ensureMigrated(db: SQLiteDatabase) {
    if (migrated) return
    synchronized(migrationLock) {
      if (migrated) return
      val alreadyDone = db.rawQuery(
        "SELECT value FROM $TABLE_META WHERE key = ?",
        arrayOf(META_MIGRATED_KEY),
      ).use { cursor -> cursor.moveToFirst() }
      if (alreadyDone) {
        migrated = true
        return
      }
      val legacyPrefs = prefs()
      val entries = legacyPrefs.all
      db.beginTransaction()
      try {
        for ((key, rawValue) in entries) {
          if (key in BYPASS_PREFS_KEYS || key in PREFS_ONLY_KEYS) continue
          if (rawValue is String) {
            val values = ContentValues(2).apply {
              put("key", key)
              put("value", rawValue)
            }
            db.insertWithOnConflict(TABLE_KV, null, values, SQLiteDatabase.CONFLICT_IGNORE)
          }
        }
        val meta = ContentValues(2).apply {
          put("key", META_MIGRATED_KEY)
          put("value", "1")
        }
        db.insertWithOnConflict(TABLE_META, null, meta, SQLiteDatabase.CONFLICT_REPLACE)
        db.setTransactionSuccessful()
      } finally {
        db.endTransaction()
      }
      migrated = true
    }
  }

  private fun queryValue(db: SQLiteDatabase, key: String): String? =
    db.rawQuery("SELECT value FROM $TABLE_KV WHERE key = ?", arrayOf(key)).use { cursor ->
      if (cursor.moveToFirst()) cursor.getString(0) else null
    }

  private fun upsertValue(db: SQLiteDatabase, key: String, value: String) {
    val values = ContentValues(2).apply {
      put("key", key)
      put("value", value)
    }
    db.insertWithOnConflict(TABLE_KV, null, values, SQLiteDatabase.CONFLICT_REPLACE)
  }

  private fun deleteLegacyBlobIfPresent(key: String) {
    if (!hasLegacyBlobs) return
    val blobFile = legacyBlobFile(appContext, key)
    if (blobFile.isFile) {
      runCatching { blobFile.delete() }
      if (!checkHasLegacyBlobs(appContext)) {
        hasLegacyBlobs = false
      }
    }
  }

  fun get(key: String): String? {
    if (key in BYPASS_PREFS_KEYS) {
      return prefs().getString(key, null)
    }
    val db = writableDatabase
    ensureMigrated(db)
    queryValue(db, key)?.let { return it }
    if (hasLegacyBlobs) {
      val blobFile = legacyBlobFile(appContext, key)
      if (blobFile.isFile) {
        val migratedValue = runCatching { blobFile.readText(Charsets.UTF_8) }.getOrNull()
        if (migratedValue != null) {
          val values = ContentValues(2).apply {
            put("key", key)
            put("value", migratedValue)
          }
          db.insertWithOnConflict(TABLE_KV, null, values, SQLiteDatabase.CONFLICT_IGNORE)
          runCatching { blobFile.delete() }
          if (!checkHasLegacyBlobs(appContext)) {
            hasLegacyBlobs = false
          }
          return queryValue(db, key) ?: migratedValue
        }
      }
    }
    return null
  }

  fun contains(key: String): Boolean {
    if (key in BYPASS_PREFS_KEYS) {
      return prefs().contains(key)
    }
    val db = writableDatabase
    ensureMigrated(db)
    val inDb = db.rawQuery("SELECT 1 FROM $TABLE_KV WHERE key = ? LIMIT 1", arrayOf(key)).use {
      it.moveToFirst()
    }
    if (inDb) return true
    return hasLegacyBlobs && legacyBlobFile(appContext, key).isFile
  }

  fun set(key: String, value: String) {
    if (key in BYPASS_PREFS_KEYS) {
      prefs().edit().putString(key, value).apply()
      return
    }
    val db = writableDatabase
    ensureMigrated(db)
    upsertValue(db, key, value)
    deleteLegacyBlobIfPresent(key)
  }

  fun remove(key: String) {
    if (key in BYPASS_PREFS_KEYS) {
      val p = prefs()
      if (p.contains(key)) p.edit().remove(key).apply()
      return
    }
    val db = writableDatabase
    ensureMigrated(db)
    db.delete(TABLE_KV, "key = ?", arrayOf(key))
    deleteLegacyBlobIfPresent(key)
  }

  companion object {
    const val LEGACY_PREFS_NAME = "grace_nitro_kv"
    const val KEY_PLAYBACK_CHECKPOINT = "grace.playback.checkpoint.v1"
    private const val DB_NAME = "grace_kv.db"
    private const val DB_VERSION = 1
    private const val TABLE_KV = "kv"
    private const val TABLE_META = "meta"
    private const val META_MIGRATED_KEY = "sqlite_migrated_v1"

    private val BYPASS_PREFS_KEYS = setOf(
      KEY_PLAYBACK_CHECKPOINT,
    )
    private val PREFS_ONLY_KEYS = setOf(
      "__grace_legacy_compose_migrated_v1",
      "__grace_legacy_compose_offline_migrated_v1",
      "__grace_local_audio_folders_v1",
    )

    @Volatile private var instance: GraceKvStore? = null

    fun getInstance(context: Context): GraceKvStore {
      instance?.let { return it }
      synchronized(this) {
        instance?.let { return it }
        return GraceKvStore(context.applicationContext).also { instance = it }
      }
    }

    fun get(context: Context, key: String): String? = getInstance(context).get(key)

    fun contains(context: Context, key: String): Boolean = getInstance(context).contains(key)

    fun set(context: Context, key: String, value: String) = getInstance(context).set(key, value)

    fun remove(context: Context, key: String) = getInstance(context).remove(key)

    private fun checkHasLegacyBlobs(ctx: Context): Boolean {
      val dir = File(ctx.filesDir, "kv_blobs")
      return dir.isDirectory && !dir.list().isNullOrEmpty()
    }

    internal fun legacyBlobFile(ctx: Context, key: String): File =
      File(File(ctx.filesDir, "kv_blobs"), "${sha256PrefixHex(key)}.val")

    private fun sha256PrefixHex(key: String): String {
      val digest = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))
      val hex = "0123456789abcdef"
      val out = CharArray(32)
      for (i in 0 until 16) {
        val b = digest[i].toInt() and 0xff
        out[i * 2] = hex[b ushr 4]
        out[i * 2 + 1] = hex[b and 0x0f]
      }
      return String(out)
    }
  }
}
