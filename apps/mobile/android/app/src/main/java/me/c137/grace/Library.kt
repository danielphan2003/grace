package me.c137.grace

import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import androidx.compose.runtime.*
import coil3.ImageLoader
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import java.io.File
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.*
import org.json.*

internal fun JSONObject.song(): Song {
    fun number(name: String) = optDouble(name).takeIf { it.isFinite() }
    val quality = listOfNotNull(getString("codec").uppercase(),
        number("bitDepth")?.let { "${it.toInt()} bit" },
        number("sampleRateHz")?.let { "${it / 1000} kHz" },
        number("bitrateKbps")?.let { "${it.toInt()} kbps" }).joinToString("  ·  ")
    return Song(getString("id"), getString("title"), getString("artist"), getString("album"),
        optString("coverHash"), getLong("durationMs"), getLong("sizeBytes"), quality,
        number("replayGainTrackDb"), number("replayGainAlbumDb"),
        number("replayGainTrackPeak"), number("replayGainAlbumPeak"),
        optInt("discNumber"), optInt("trackNumber"), getLong("updatedAtMs"))
}

class Library(val app: Grace, val api: Api, val user: String) {
    val account = digest(api.server + "\n" + user)
    val prefs = app.getSharedPreferences(account, 0)
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val db = app.openOrCreateDatabase("$account.db", 0, null).apply {
        enableWriteAheadLogging()
        execSQL("CREATE TABLE IF NOT EXISTS tracks(id TEXT PRIMARY KEY, data TEXT)")
        execSQL("CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY, data TEXT)")
    }
    val images = ImageLoader.Builder(app).components {
        add(OkHttpNetworkFetcherFactory(callFactory = { api.client }))
    }.build()
    private val folder = File(app.filesDir, account).apply { mkdirs() }
    fun file(id: String) = File(folder, digest(id))
    fun stream(id: String) = "${api.server}/api/tracks/${Uri.encode(id)}/stream"
    fun cover(song: Song) = "${api.server}/api/covers/${Uri.encode(song.cover)}"
    private fun readSongs() = db.rawQuery("SELECT data FROM tracks ORDER BY id", null).use { rows ->
        buildList { while (rows.moveToNext()) add(JSONObject(rows.getString(0)).song()) }
            .sortedBy { fold(it.title) }
    }

    var songs by mutableStateOf(readSongs())
    var index by mutableStateOf(songs.associateBy { it.id })
    var favorites by mutableStateOf(prefs.getStringSet("stars", emptySet())!!.toSet())
    var history by mutableStateOf(JSONArray(prefs.getString("recent", "[]")).strings())
    var queue by mutableStateOf(prefs.getString("queue", null)?.let(::JSONObject))
    var status by mutableStateOf("")
    var syncing by mutableStateOf(false)
    var pins by mutableStateOf(prefs.getStringSet("pins", emptySet())!!.filter {
        file(it).isFile && file(it).length() == index[it]?.bytes
    }.toSet())
    val transfers = mutableStateMapOf<String, String>()
    private val writer = Mutex()
    private var socket: WebSocket? = null
    private var visible = false
    private var refreshAgain = false
    private val io = Dispatchers.IO.limitedParallelism(1)

    init {
        folder.listFiles()?.filter { it.name.endsWith(".part") }?.forEach { it.delete() }
        prefs.getStringSet("retry", emptySet())!!.forEach { transfers[it] = "Interrupted" }
        savePins()
    }

    private fun savePins() {
        prefs.edit().putStringSet("pins", pins).putStringSet("retry", transfers.keys.toSet()).apply()
    }

    fun pin(song: Song) {
        val id = song.id
        if (id in pins) {
            if (file(id).delete() || !file(id).exists()) pins -= id
            savePins()
            return
        }
        if (transfers[id] == "Saving…") return
        transfers[id] = "Saving…"
        savePins()
        scope.launch {
            val success = withContext(Dispatchers.IO) {
                val target = file(id)
                val temp = File(folder, target.name + ".part")
                try {
                    if (folder.usableSpace < song.bytes) return@withContext "Storage full"
                    api.client.newCall(Request.Builder().url(stream(id)).build()).execute().use { res ->
                        check(res.code == 200)
                        temp.outputStream().use { out ->
                            val count = res.body!!.byteStream().copyTo(out)
                            check(count == song.bytes && count > 0)
                            out.fd.sync()
                        }
                    }
                    ensureActive()
                    check(temp.renameTo(target))
                    null
                } catch (e: Exception) {
                    if (folder.usableSpace < song.bytes) "Storage full" else "Failed"
                } finally { temp.delete() }
            }
            if (success == null) {
                pins += id
                transfers.remove(id)
                launch(Dispatchers.IO) { runCatching { lyrics(song) } }
            } else transfers[id] = success
            savePins()
        }
    }

    fun lyrics(song: Song): List<Verse> {
        val cache = File(folder, digest(song.id) + ".lyrics")
        val doc = if (song.id in pins && cache.isFile) JSONObject(cache.readText()) else runCatching {
            api.call("tracks/${Uri.encode(song.id)}/lyrics").also {
                cache.writeText(it.toString())
            }
        }.getOrElse { JSONObject(cache.readText()) }
        return doc.getJSONArray("lines").objects().map { line ->
            val words = line.getJSONArray("words").objects().map {
                Word(it.getLong("startMs"), it.getLong("endMs"), it.getString("text"), it.optString("romanization"))
            }
            Verse(line.getLong("startMs"), line.getString("text"),
                line.optString("romanization").ifBlank { words.joinToString("") { it.roman } },
                line.optString("translation"), words)
        }
    }

    private fun replaceFavorites(ids: Set<String>) {
        favorites = ids
        prefs.edit().putStringSet("stars", ids).apply()
    }

    fun star(id: String) {
        val add = id !in favorites
        replaceFavorites(if (add) favorites + id else favorites - id)
        submit("Favorite", json("_tag" to "SetFavorite", "trackId" to id, "favorite" to add))
    }

    fun record(id: String, position: Long) {
        history = (listOf(id) + (history - id)).take(50)
        prefs.edit().putString("recent", JSONArray(history).toString()).apply()
        submit("History", json("_tag" to "RecordPlay", "input" to json("trackId" to id,
            "positionMs" to position, "playedAtMs" to System.currentTimeMillis())))
    }

    fun saveQueue(input: JSONObject, publish: Boolean) {
        queue = input
        prefs.edit().putString("queue", input.toString()).apply()
        if (publish) submit("Queue", json("_tag" to "ReplaceQueue", "input" to input))
    }

    private fun submit(kind: String, value: JSONObject) {
        val id = UUID.randomUUID().toString()
        val data = json("version" to 1, "mutationId" to id, "userId" to user,
            "issuedAtMs" to System.currentTimeMillis(), "mutation" to json("_tag" to kind, "mutation" to value))
        scope.launch(io) {
            writer.withLock {
                db.execSQL("INSERT INTO pending VALUES(?,?)", arrayOf(id, data.toString()))
                runCatching { flush() }
            }
        }
    }

    private fun flush() {
        db.rawQuery("SELECT id,data FROM pending ORDER BY rowid", null).use {
            while (it.moveToNext()) {
                val id = it.getString(0)
                api.mutate(JSONObject(it.getString(1)))
                db.delete("pending", "id=?", arrayOf(id))
            }
        }
    }

    private fun syncTracks(): Boolean {
        var changed = false
        var cursor = prefs.getLong("cursor", 0)
        val full = cursor == 0L
        do {
            val path = if (full) "sync" else "sync/events"
            val page = api.call("$path?cursor=$cursor&limit=200")
            db.beginTransaction()
            try {
                fun put(track: JSONObject) {
                    changed = true
                    db.execSQL("INSERT OR REPLACE INTO tracks VALUES(?,?)",
                        arrayOf(track.getString("id"), track.toString()))
                }
                fun remove(id: String) { changed = true; db.delete("tracks", "id=?", arrayOf(id)) }
                if (full) {
                    page.getJSONArray("upsertedTracks").objects().forEach(::put)
                    page.getJSONArray("removedTrackIds").strings().forEach(::remove)
                } else page.getJSONArray("events").objects().forEach {
                    when (it.getString("_tag")) {
                        "TrackUpserted" -> put(it.getJSONObject("track"))
                        "TrackRemoved" -> remove(it.getString("trackId"))
                    }
                }
                db.setTransactionSuccessful()
            } finally { db.endTransaction() }
            val next = page.getLong("cursor")
            check(next > cursor || !page.getBoolean("hasMore"))
            cursor = next
            prefs.edit().putLong("cursor", cursor).apply()
        } while (page.getBoolean("hasMore"))
        return changed
    }

    fun refresh() {
        if (syncing) { refreshAgain = true; return }
        syncing = true
        scope.launch {
            runCatching {
                val tracks = withContext(io) { if (syncTracks()) readSongs() else null }
                if (tracks != null) {
                    index = tracks.associateBy { it.id }
                    songs = tracks
                }
                val initial = queue
                val stars = favorites
                val recent = history
                withContext(io) {
                    writer.withLock { flush() }
                    val remote = api.call("queue")
                    val ids = api.call("favorites").getJSONArray("trackIds").strings().toSet()
                    val plays = api.call("history?limit=50").getJSONArray("entries").objects().map { it.getString("trackId") }
                    withContext(Dispatchers.Main) {
                        if (initial == null && queue == null && remote.getJSONArray("trackIds").length() > 0)
                            saveQueue(remote, false)
                        if (favorites === stars) replaceFavorites(ids)
                        if (history === recent) {
                            history = plays
                            prefs.edit().putString("recent", JSONArray(plays).toString()).apply()
                        }
                    }
                }
                status = ""
                if (visible && socket == null) listen()
            }.onFailure { status = "Offline · Tap to retry" }
            syncing = false
            if (refreshAgain && visible) { refreshAgain = false; refresh() }
        }
    }

    private suspend fun listen() {
        val ticket = withContext(Dispatchers.IO) { api.call("auth/ws-ticket", JSONObject()).getString("ticket") }
        if (!visible) return
        socket = api.client.newWebSocket(api.request("ws?ticket=${Uri.encode(ticket)}").build(), object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                val tag = runCatching { JSONObject(text).optString("_tag") }.getOrNull()
                scope.launch {
                    if (socket === webSocket && tag in listOf("LibraryUpdated", "FavoritesUpdated", "HistoryUpdated")) refresh()
                }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                scope.launch { if (socket === webSocket) socket = null }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                scope.launch { if (socket === webSocket) socket = null }
            }
        })
    }

    fun start() { visible = true; refresh() }
    fun stop() { visible = false; socket?.cancel(); socket = null }
    fun close() {
        stop()
        scope.cancel()
        images.shutdown()
        app.scope.launch(Dispatchers.IO) {
            scope.coroutineContext.job.join()
            db.close()
        }
    }
}
