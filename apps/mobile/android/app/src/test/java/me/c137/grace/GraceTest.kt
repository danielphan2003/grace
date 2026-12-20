package me.c137.grace

import android.app.AlarmManager
import android.content.Context
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.NetworkInfo
import android.net.Uri
import android.os.Looper
import android.os.SystemClock
import com.sun.net.httpserver.HttpServer
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetSocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.GZIPOutputStream
import androidx.activity.ComponentActivity
import androidx.compose.ui.unit.dp
import androidx.activity.compose.setContent
import androidx.media3.common.C
import androidx.media3.common.FlagSet
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.datasource.DataSpec
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.rememberNavController
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import okhttp3.Request
import okhttp3.WebSocket
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetworkCapabilities
import org.robolectric.shadows.ShadowNetworkInfo

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Grace::class)
class GraceTest {
    private lateinit var server: HttpServer
    private lateinit var baseUrl: String
    private lateinit var app: Grace

    @Before
    fun setUp() {
        app = RuntimeEnvironment.getApplication() as Grace
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.start()
        baseUrl = "http://127.0.0.1:${server.address.port}"
    }

    @After
    fun tearDown() {
        server.stop(0)
    }

    private fun testSong(id: String, bytes: Long = 5L, updated: Long = 1000L, hasLyrics: Boolean = false) = Song(
        id = id,
        title = "Title $id",
        artist = "Artist",
        album = "Album",
        cover = "cov-$id",
        duration = 180_000L,
        bytes = bytes,
        quality = "FLAC",
        trackGain = null,
        albumGain = null,
        trackPeak = null,
        albumPeak = null,
        disc = 1,
        number = 1,
        updated = updated,
        hasLyrics = hasLyrics
    )

    private fun awaitSession(
        service: Playback,
        controller: androidx.media3.session.MediaSession.ControllerInfo
    ): androidx.media3.session.MediaSession {
        val deadline = System.currentTimeMillis() + 5_000L
        var session = service.onGetSession(controller)
        while (session == null && System.currentTimeMillis() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            session = service.onGetSession(controller)
            if (session == null) Thread.sleep(10)
        }
        shadowOf(Looper.getMainLooper()).idle()
        return requireNotNull(session) { "Timed out waiting for MediaSession" }
    }

    private fun testLibrary(user: String = "u-${System.nanoTime()}"): Library {
        val cacheDir = File(app.cacheDir, "http-test-${System.nanoTime()}")
        return Library(app, Api(baseUrl, "tok", cacheDir), user)
    }

    private fun awaitSync(lib: Library) {
        val deadline = System.currentTimeMillis() + 5_000L
        while (lib.syncing && System.currentTimeMillis() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            if (lib.syncing) Thread.sleep(10)
        }
        shadowOf(Looper.getMainLooper()).idle()
        assertFalse("Timed out waiting for sync", lib.syncing)
    }

    @Suppress("DEPRECATION")
    private fun setUnmeteredNetwork(unmetered: Boolean) {
        val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val type = if (unmetered) ConnectivityManager.TYPE_WIFI else ConnectivityManager.TYPE_MOBILE
        shadowOf(cm).setActiveNetworkInfo(
            ShadowNetworkInfo.newInstance(
                NetworkInfo.DetailedState.CONNECTED,
                type,
                0,
                true,
                NetworkInfo.State.CONNECTED
            )
        )
        val network = requireNotNull(cm.activeNetwork)
        val caps = ShadowNetworkCapabilities.newInstance()
        shadowOf(caps).addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        if (unmetered) {
            shadowOf(caps).addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        }
        shadowOf(cm).setNetworkCapabilities(network, caps)
        shadowOf(cm).setDefaultNetworkActive(true)
    }

    @Test
    fun fourXxPoisonPillEvictsBadRowsWhileFiveXxAndAuthStayQueued() = runBlocking {
        val statuses = ArrayDeque<Int>()
        var defaultStatus = 503
        server.createContext("/api/mutations") { ex ->
            val body = ex.requestBody.readBytes().decodeToString()
            val id = JSONObject(body).getString("mutationId")
            val code = statuses.removeFirstOrNull() ?: defaultStatus
            val resp = if (code == 200) json("mutationId" to id, "applied" to true).toString() else "{}"
            val bytes = resp.toByteArray()
            ex.sendResponseHeaders(code, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        val lib = testLibrary()
        try {
            // Queue all 8 mutations while server is returning 503.
            listOf("a", "b", "c", "d", "e", "f", "g", "h").forEach { id ->
                lib.enqueueAndFlush("Favorite", json("_tag" to "SetFavorite", "trackId" to id, "favorite" to true))
            }
            assertEquals(8, lib.pendingMutations().size)

            // Batch flush: a..e return permanent 4xx (evicted), f returns 200 (deleted),
            // g returns 503 (halts flush and stays queued along with h).
            statuses.addAll(listOf(404, 400, 409, 410, 422, 200, 503))
            val err503 = runCatching { lib.flushNow() }.exceptionOrNull()
            assertTrue(err503 is HttpFailure && err503.status == 503)

            val remainingAfter503 = lib.pendingMutations()
            assertEquals(2, remainingAfter503.size)
            assertEquals(
                listOf("g", "h"),
                remainingAfter503.map { it.second.getJSONObject("mutation").getJSONObject("mutation").getString("trackId") }
            )

            // 401 and 403 must also remain queued without eviction.
            statuses.addLast(401)
            val err401 = runCatching { lib.flushNow() }.exceptionOrNull()
            assertTrue(err401 is HttpFailure && err401.status == 401)
            assertEquals(2, lib.pendingMutations().size)

            statuses.addLast(403)
            val err403 = runCatching { lib.flushNow() }.exceptionOrNull()
            assertTrue(err403 is HttpFailure && err403.status == 403)
            assertEquals(2, lib.pendingMutations().size)

            // Once server recovers, remaining mutations flush cleanly.
            defaultStatus = 200
            lib.flushNow()
            assertTrue(lib.pendingMutations().isEmpty())
        } finally {
            lib.close()
        }
    }

    @Test
    fun replaceQueueCoalescesPriorPendingQueueMutations() = runBlocking {
        val failNext = AtomicInteger(1)
        val received = mutableListOf<JSONObject>()
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            if (failNext.get() > 0) {
                ex.sendResponseHeaders(503, 2)
                ex.responseBody.use { it.write("{}".toByteArray()) }
            } else {
                received += env
                val resp = json("mutationId" to env.getString("mutationId"), "applied" to true).toString().toByteArray()
                ex.sendResponseHeaders(200, resp.size.toLong())
                ex.responseBody.use { it.write(resp) }
            }
        }
        val lib = testLibrary()
        try {
            lib.enqueueAndFlush("Favorite", json("_tag" to "SetFavorite", "trackId" to "s1", "favorite" to true))
            lib.enqueueAndFlush("Queue", json("_tag" to "ReplaceQueue", "input" to json("trackIds" to JSONArray(listOf("s1")))))
            lib.enqueueAndFlush("History", json("_tag" to "RecordPlay", "input" to json("trackId" to "s1", "positionMs" to 0)))
            lib.enqueueAndFlush("Queue", json("_tag" to "ReplaceQueue", "input" to json("trackIds" to JSONArray(listOf("s1", "s2")))))
            lib.enqueueAndFlush("Queue", json("_tag" to "ReplaceQueue", "input" to json("trackIds" to JSONArray(listOf("s2", "s3")))))

            val pending = lib.pendingMutations()
            assertEquals(3, pending.size)
            val tags = pending.map { it.second.getJSONObject("mutation").getJSONObject("mutation").getString("_tag") }
            assertEquals(listOf("SetFavorite", "RecordPlay", "ReplaceQueue"), tags)
            val latestIds = pending.last().second.getJSONObject("mutation").getJSONObject("mutation")
                .getJSONObject("input").getJSONArray("trackIds").strings()
            assertEquals(listOf("s2", "s3"), latestIds)

            failNext.set(0)
            lib.flushNow()
            assertTrue(lib.pendingMutations().isEmpty())
            assertEquals(3, received.size)
        } finally {
            lib.close()
        }
    }

    @Test
    fun stalePinInvalidationOnTrackUpdateRemovalAndLengthMismatch() {
        var syncStep = 0
        server.createContext("/api/sync") { ex ->
            val track = json(
                "id" to "t1", "title" to "Song 1", "artist" to "A", "album" to "Alb",
                "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                "codec" to "flac", "updatedAtMs" to 1000L
            )
            val body = json(
                "upsertedTracks" to JSONArray(listOf(track)),
                "removedTrackIds" to JSONArray(),
                "cursor" to 1L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/sync/events") { ex ->
            syncStep++
            val events = when (syncStep) {
                1 -> listOf(
                    json(
                        "_tag" to "TrackUpserted",
                        "track" to json(
                            "id" to "t1", "title" to "Song 1", "artist" to "A", "album" to "Alb",
                            "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                            "codec" to "flac", "updatedAtMs" to 2000L
                        )
                    )
                )
                else -> listOf(json("_tag" to "TrackRemoved", "trackId" to "t1"))
            }
            val body = json(
                "events" to JSONArray(events),
                "cursor" to (1L + syncStep),
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib = testLibrary()
        try {
            lib.syncTracksNow()
            val pinFile = lib.file("t1")
            pinFile.writeBytes("12345".toByteArray())
            assertTrue(isPinFresh(pinFile, testSong("t1", bytes = 5L, updated = 1000L)))
            assertFalse(isPinFresh(pinFile, testSong("t1", bytes = 6L, updated = 1000L)))

            // Re-ripped track with identical byte count but bumped updatedAtMs must invalidate pin.
            val updateResult = lib.syncTracksNow()
            assertTrue("t1" in updateResult.invalidatedPins)
            assertFalse(pinFile.exists())

            // TrackRemoved cleans pin, pinned lyrics, and cached lyrics.
            pinFile.writeBytes("12345".toByteArray())
            lib.pinnedLyricsFile("t1").writeText("{}")
            lib.cachedLyricsFile("t1").writeText("{}")
            val removeResult = lib.syncTracksNow()
            assertTrue("t1" in removeResult.removedIds)
            assertFalse(pinFile.exists())
            assertFalse(lib.pinnedLyricsFile("t1").exists())
            assertFalse(lib.cachedLyricsFile("t1").exists())
        } finally {
            lib.close()
        }
    }

    @Test
    fun unpinnedLyricsLiveInCacheDirAndClearLyricsCacheCleansThem() {
        val doc = json(
            "lines" to JSONArray(
                listOf(
                    json(
                        "startMs" to 100L,
                        "text" to "Hello",
                        "words" to JSONArray()
                    )
                )
            )
        ).toString().toByteArray()
        server.createContext("/api/tracks/") { ex ->
            ex.sendResponseHeaders(200, doc.size.toLong())
            ex.responseBody.use { it.write(doc) }
        }
        val lib = testLibrary()
        try {
            val s1 = testSong("p1", hasLyrics = true)
            val s2 = testSong("u2", hasLyrics = true)
            lib.pins = setOf("p1")
            lib.lyrics(s1)
            lib.lyrics(s2)

            assertTrue(lib.pinnedLyricsFile("p1").isFile)
            assertFalse(lib.cachedLyricsFile("p1").exists())
            assertTrue(lib.cachedLyricsFile("u2").isFile)
            assertFalse(lib.pinnedLyricsFile("u2").exists())

            lib.clearLyricsCache()
            assertFalse(lib.cachedLyricsFile("u2").exists())
            assertTrue(lib.pinnedLyricsFile("p1").isFile)
        } finally {
            lib.close()
        }
    }

    @Test
    fun lyricsParsingPreservesVoiceAndDefaultsUnknownToLead() {
        val doc = json(
            "lines" to JSONArray(
                listOf(
                    json("startMs" to 0L, "text" to "A", "voice" to "lead", "words" to JSONArray()),
                    json("startMs" to 100L, "text" to "B", "voice" to "duet", "words" to JSONArray()),
                    json("startMs" to 200L, "text" to "C", "voice" to "background", "words" to JSONArray()),
                    json("startMs" to 300L, "text" to "D", "words" to JSONArray()),
                    json("startMs" to 400L, "text" to "E", "voice" to JSONObject.NULL, "words" to JSONArray())
                )
            )
        )
        val verses = parseLyrics(doc)
        assertEquals(listOf("lead", "duet", "background", "lead", "lead"), verses.map { it.voice })
    }

    @Test
    fun transparentGzipAndConditionalEtagCaching() {
        val coverHits = AtomicInteger(0)
        val sawIfNoneMatch = mutableListOf<String?>()
        server.createContext("/api/health") { ex ->
            val accept = ex.requestHeaders.getFirst("Accept-Encoding") ?: ""
            assertTrue(accept.contains("gzip"))
            val raw = json("status" to "ok").toString().toByteArray()
            val gzipped = ByteArrayOutputStream().apply {
                GZIPOutputStream(this).use { it.write(raw) }
            }.toByteArray()
            ex.responseHeaders.add("Content-Encoding", "gzip")
            ex.sendResponseHeaders(200, gzipped.size.toLong())
            ex.responseBody.use { it.write(gzipped) }
        }
        server.createContext("/api/covers/h1") { ex ->
            coverHits.incrementAndGet()
            sawIfNoneMatch += ex.requestHeaders.getFirst("If-None-Match")
            if (ex.requestHeaders.getFirst("If-None-Match") == "\"v1\"") {
                ex.responseHeaders.add("ETag", "\"v1\"")
                ex.responseHeaders.add("Cache-Control", "private, max-age=0")
                ex.sendResponseHeaders(304, -1)
            } else {
                val data = "img-bytes".toByteArray()
                ex.responseHeaders.add("ETag", "\"v1\"")
                ex.responseHeaders.add("Cache-Control", "private, max-age=0")
                ex.sendResponseHeaders(200, data.size.toLong())
                ex.responseBody.use { it.write(data) }
            }
        }
        val cacheDir = File(app.cacheDir, "http-etag-${System.nanoTime()}")
        val api = Api(baseUrl, "tok", cacheDir)
        assertEquals("ok", api.call("health").getString("status"))

        val req = api.request("covers/h1").build()
        val first = api.client.newCall(req).execute().use { it.body!!.string() }
        val second = api.client.newCall(req).execute().use { it.body!!.string() }
        assertEquals("img-bytes", first)
        assertEquals("img-bytes", second)
        assertEquals(2, coverHits.get())
        assertEquals(listOf(null, "\"v1\""), sawIfNoneMatch)
    }

    @Test
    fun reconnectBackoffCapsAtSixtySecondsAndStopCancels() {
        assertEquals(
            listOf(1000L, 2000L, 4000L, 8000L, 16000L, 32000L, 60000L, 60000L),
            (0..7).map(::reconnectDelayMs)
        )
        val lib = testLibrary()
        try {
            lib.visible = true
            lib.stop()
            assertFalse(lib.visible)
        } finally {
            lib.close()
        }
    }

    @Test
    fun meteredNetworkStillRunsLightweightAutomaticDeltaSync() {
        val syncCalls = AtomicInteger(0)
        server.createContext("/api/sync") { ex ->
            syncCalls.incrementAndGet()
            val body = json(
                "upsertedTracks" to JSONArray(
                    listOf(
                        json(
                            "id" to "t1", "title" to "Song", "artist" to "A", "album" to "B",
                            "coverHash" to "cov1", "durationMs" to 1000L, "sizeBytes" to 5L,
                            "codec" to "flac", "updatedAtMs" to 1000L
                        )
                    )
                ),
                "removedTrackIds" to JSONArray(),
                "cursor" to 1L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/favorites") { ex ->
            val body = json("trackIds" to JSONArray()).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/history") { ex ->
            val body = json("entries" to JSONArray()).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/queue") { ex ->
            val body = json("trackIds" to JSONArray(), "currentIndex" to -1, "positionMs" to 0L, "isPlaying" to false, "revision" to 0L).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val network = requireNotNull(cm.activeNetwork)
        val caps = ShadowNetworkCapabilities.newInstance()
        shadowOf(caps).addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        shadowOf(cm).setNetworkCapabilities(network, caps)
        assertTrue(app.isNetworkMetered())

        val lib = testLibrary()
        try {
            lib.songs = listOf(testSong("t1"))
            lib.refresh(automatic = true)
            awaitSync(lib)
            assertTrue("Expected lightweight delta sync on metered cellular", syncCalls.get() >= 1)
            assertEquals("cov1", lib.index["t1"]?.cover)
        } finally {
            lib.close()
        }
    }

    @Test
    fun startupSweepRemovesOrphanedFilesAndUnpinnedLyricsInFilesDir() {
        val lib = testLibrary()
        val user = lib.user
        val stalePart = File(lib.file("x").parentFile, "stale.part").apply {
            writeText("stale")
            setLastModified(System.currentTimeMillis() - 25L * 3600_000L)
        }
        val stalePartEtag = File(lib.file("x").parentFile, "stale.part.etag").apply {
            writeText("\"old\"")
            setLastModified(System.currentTimeMillis() - 25L * 3600_000L)
        }
        val recentPart = File(lib.file("y").parentFile, "recent.part").apply { writeText("partial") }
        val recentPartEtag = File(lib.file("y").parentFile, "recent.part.etag").apply { writeText("\"fresh\"") }
        val legacyUnpinnedLyrics = lib.pinnedLyricsFile("unpinned").apply { writeText("{}") }
        val validPinnedAudio = lib.file("pinned").apply { writeBytes("12345".toByteArray()) }
        lib.prefs.edit().putStringSet("pins", setOf("pinned")).apply()
        // Populate tracks DB with "pinned" so validateInitialPins accepts it.
        server.createContext("/api/sync") { ex ->
            val body = json(
                "upsertedTracks" to JSONArray(
                    listOf(
                        json(
                            "id" to "pinned", "title" to "Pinned", "artist" to "A", "album" to "B",
                            "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                            "codec" to "flac", "updatedAtMs" to 1000L
                        )
                    )
                ),
                "removedTrackIds" to JSONArray(),
                "cursor" to 1L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        lib.syncTracksNow()
        validPinnedAudio.writeBytes("12345".toByteArray())
        lib.close()

        val reopened = testLibrary(user)
        try {
            assertFalse(stalePart.exists())
            assertFalse(stalePartEtag.exists())
            assertTrue("Recent .part must survive restart", recentPart.exists())
            assertTrue("Recent .part.etag must survive restart", recentPartEtag.exists())
            assertFalse(legacyUnpinnedLyrics.exists())
            assertTrue(validPinnedAudio.exists())
            assertTrue("pinned" in reopened.pins)
        } finally {
            reopened.close()
        }
    }

    @Test
    fun playbackSelfAttachesAndConfiguresOffloadAndAudioAttributes() {
        val lib = testLibrary()
        val s1 = testSong("s1")
        val sGain = testSong("s2").copy(trackGain = -6.0, trackPeak = 1.0)
        lib.songs = listOf(s1, sGain)
        lib.index = lib.songs.associateBy { it.id }
        app.library = lib

        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            val controller = androidx.media3.session.MediaSession.ControllerInfo.createTestOnlyControllerInfo(
                "me.c137.grace", 1, 1, 1, 0, true, android.os.Bundle.EMPTY, false
            )
            val session = awaitSession(service, controller)
            assertNotNull(session)
            assertEquals(listOf(s1, sGain), service.queue)
            assertEquals(androidx.media3.common.C.USAGE_MEDIA, service.player.audioAttributes.usage)
            assertEquals(androidx.media3.common.C.AUDIO_CONTENT_TYPE_MUSIC, service.player.audioAttributes.contentType)
            assertEquals(
                androidx.media3.common.TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED,
                service.player.trackSelectionParameters.audioOffloadPreferences.audioOffloadMode
            )

            // Non-unity speed disables offload so DSP/software path runs cleanly.
            service.changeSpeed(1.25f)
            assertEquals(
                androidx.media3.common.TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_DISABLED,
                service.player.trackSelectionParameters.audioOffloadPreferences.audioOffloadMode
            )
            service.changeSpeed(1.0f)
            assertEquals(
                androidx.media3.common.TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED,
                service.player.trackSelectionParameters.audioOffloadPreferences.audioOffloadMode
            )

            // Non-unity ReplayGain MUST still allow hardware offload at 1x speed.
            service.go(1)
            service.onEvents(service.player, androidx.media3.common.Player.Events(androidx.media3.common.FlagSet.Builder().add(androidx.media3.common.Player.EVENT_MEDIA_ITEM_TRANSITION).build()))
            assertTrue(service.shouldOffload())
            assertEquals(
                TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED,
                service.player.trackSelectionParameters.audioOffloadPreferences.audioOffloadMode
            )
            assertTrue(service.player.trackSelectionParameters.audioOffloadPreferences.isGaplessSupportRequired)
            assertEquals(C.WAKE_MODE_LOCAL, service.wakeMode)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            app.library = null
            lib.close()
        }
    }

    @Test
    fun playbackQueueMoveNextAndSleepTimerMath() {
        assertEquals(-1, resolveMovedRecorded(-1, 2))
        assertEquals(2, resolveMovedRecorded(1, 2))

        assertEquals(0, nextInsertIndex(-1, 0))
        assertEquals(1, nextInsertIndex(0, 3))
        assertEquals(3, nextInsertIndex(5, 3))

        assertEquals(SleepRestore(-1, 0L), resolveRestoredSleep(-1, 0L, 1000L))
        assertEquals(SleepRestore(15, 600_000L), resolveRestoredSleep(15, 601_000L, 1000L))
        assertEquals(SleepRestore(0, 0L), resolveRestoredSleep(15, 500L, 1000L))
        assertEquals(SleepRestore(0, 0L), resolveRestoredSleep(15, 200 * 60_000L, 1000L))

        val service = Robolectric.buildService(Playback::class.java).create().get()
        val lib = testLibrary()
        try {
            runBlocking { service.attach(lib) }
            val s1 = testSong("s1")
            val s2 = testSong("s2")
            val s3 = testSong("s3")

            // next() on empty queue initializes current = 0.
            service.next(s1)
            assertEquals(listOf(s1), service.queue)
            assertEquals(0, service.current)

            // move() when paused (recorded == -1) must keep recorded == -1.
            service.load(listOf(s1, s2, s3), index = 1, play = false)
            assertEquals(-1, service.recorded)
            service.move(1, 0)
            assertEquals(-1, service.recorded)
            assertEquals(listOf(s2, s1, s3), service.queue)

            // sleepAfter(-1) persists End of song mode, sleepAfter(15) persists deadline.
            service.sleepAfter(-1)
            assertEquals(-1, service.sleep)
            assertEquals(-1, lib.prefs.getInt("sleep_mode", 0))

            val before = SystemClock.elapsedRealtime()
            service.sleepAfter(15)
            assertEquals(15, service.sleep)
            assertEquals(15, lib.prefs.getInt("sleep_mode", 0))
            assertTrue(lib.prefs.getLong("sleep_deadline", 0L) >= before + 15 * 60_000L)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun songQualityFormattingOmitsRedundantBitrateAndTrailingZeros() {
        val flac48 = json(
            "id" to "1", "title" to "A", "artist" to "B", "album" to "C",
            "durationMs" to 1000L, "sizeBytes" to 100L, "codec" to "flac",
            "bitDepth" to 24, "sampleRateHz" to 48000, "bitrateKbps" to 1536, "updatedAtMs" to 1L
        ).song()
        assertEquals("FLAC · 24 bit · 48 kHz", flac48.quality)

        val flac441 = json(
            "id" to "2", "title" to "A", "artist" to "B", "album" to "C",
            "durationMs" to 1000L, "sizeBytes" to 100L, "codec" to "flac",
            "bitDepth" to 16, "sampleRateHz" to 44100, "bitrateKbps" to 900, "updatedAtMs" to 1L
        ).song()
        assertEquals("FLAC · 16 bit · 44.1 kHz", flac441.quality)

        val opus = json(
            "id" to "3", "title" to "A", "artist" to "B", "album" to "C",
            "durationMs" to 1000L, "sizeBytes" to 100L, "codec" to "opus",
            "sampleRateHz" to 48000, "bitrateKbps" to 160, "updatedAtMs" to 1L
        ).song()
        assertEquals("OPUS · 48 kHz · 160 kbps", opus.quality)
    }

    @Test
    fun wsMessagesApplyDirectlyWithZeroHttpRequestsWhenCursorMatches() {
        val httpHits = AtomicInteger(0)
        listOf("/api/sync", "/api/sync/events", "/api/queue", "/api/favorites", "/api/history").forEach { path ->
            server.createContext(path) { ex ->
                httpHits.incrementAndGet()
                val body = "{}".toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
        }
        val lib = testLibrary()
        val s1 = testSong("t1")
        val s2 = testSong("t2")
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }
        lib.prefs.edit().putLong("cursor", 10L).apply()

        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            runBlocking { service.attach(lib) }
            lib.handleWsMessage(
                json(
                    "_tag" to "Hello",
                    "syncCursor" to 10L,
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("t1", "t2")),
                        "currentIndex" to 1,
                        "positionMs" to 5000L,
                        "isPlaying" to false
                    )
                ).toString()
            )
            assertEquals(listOf("t1", "t2"), lib.queue?.getJSONArray("trackIds")?.strings())
            assertEquals(listOf(s1, s2), service.queue)
            assertEquals(1, service.current)

            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("t2")),
                        "currentIndex" to 0,
                        "positionMs" to 1200L,
                        "isPlaying" to false
                    )
                ).toString()
            )
            assertEquals(listOf("t2"), lib.queue?.getJSONArray("trackIds")?.strings())
            assertEquals(listOf(s2), service.queue)

            lib.handleWsMessage(
                json(
                    "_tag" to "FavoritesUpdated",
                    "trackIds" to JSONArray(listOf("t1", "t2"))
                ).toString()
            )
            assertEquals(setOf("t1", "t2"), lib.favorites)

            lib.handleWsMessage(
                json(
                    "_tag" to "HistoryUpdated",
                    "entry" to json("trackId" to "t2", "lastPlayedAtMs" to 100L, "lastPositionMs" to 0L, "playCount" to 1)
                ).toString()
            )
            assertEquals("t2", lib.history.firstOrNull())
            assertEquals(0, httpHits.get())
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun syncEventsAppliesFavoritesQueueHistoryWithoutExtraHttpFetches() {
        val extraHits = AtomicInteger(0)
        listOf("/api/queue", "/api/favorites", "/api/history").forEach { path ->
            server.createContext(path) { ex ->
                extraHits.incrementAndGet()
                val body = "{}".toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
        }
        server.createContext("/api/sync/events") { ex ->
            val track = json(
                "id" to "t2", "title" to "Two", "artist" to "A", "album" to "B",
                "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                "codec" to "flac", "updatedAtMs" to 1000L
            )
            val body = json(
                "fromCursor" to 5L,
                "cursor" to 8L,
                "serverMaxCursor" to 8L,
                "hasMore" to false,
                "events" to JSONArray(
                    listOf(
                        json("_tag" to "TrackUpserted", "cursor" to 6L, "track" to track),
                        json("_tag" to "FavoritesChanged", "cursor" to 7L, "userId" to "u1", "trackIds" to JSONArray(listOf("t2"))),
                        json("_tag" to "HistoryChanged", "cursor" to 8L, "userId" to "u1", "entry" to json("trackId" to "t2", "lastPlayedAtMs" to 10L, "lastPositionMs" to 0L, "playCount" to 1)),
                        json("_tag" to "QueueChanged", "cursor" to 8L, "queue" to json("trackIds" to JSONArray(listOf("t2")), "currentIndex" to 0, "positionMs" to 0L, "isPlaying" to false))
                    )
                )
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib = testLibrary()
        try {
            lib.prefs.edit().putLong("cursor", 5L).apply()
            lib.refresh(automatic = true)
            awaitSync(lib)
            assertEquals(listOf("t2"), lib.songs.map { it.id })
            assertEquals(setOf("t2"), lib.favorites)
            assertEquals(listOf("t2"), lib.history)
            assertEquals(listOf("t2"), lib.queue?.getJSONArray("trackIds")?.strings())
            assertEquals(0, extraHits.get())
        } finally {
            lib.close()
        }
    }

    @Test
    fun pinDownloadUsesNoStoreAndResumesPartWithRange206() = runBlocking {
        val seenRanges = mutableListOf<String?>()
        val payload = "0123456789".toByteArray()
        server.createContext("/api/tracks/t1/stream") { ex ->
            val range = ex.requestHeaders.getFirst("Range")
            seenRanges += range
            if (range == "bytes=4-") {
                val tail = payload.copyOfRange(4, payload.size)
                ex.responseHeaders.add("ETag", "\"v1\"")
                ex.responseHeaders.add("Content-Range", "bytes 4-9/10")
                ex.sendResponseHeaders(206, tail.size.toLong())
                ex.responseBody.use { it.write(tail) }
            } else {
                ex.responseHeaders.add("ETag", "\"v1\"")
                ex.sendResponseHeaders(200, payload.size.toLong())
                ex.responseBody.use { it.write(payload) }
            }
        }
        val lib = testLibrary()
        try {
            val song = testSong("t1", bytes = 10L)
            val target = lib.file("t1")
            val part = File(target.parentFile, target.name + ".part")
            val etagFile = File(target.parentFile, part.name + ".etag")
            val revFile = File(target.parentFile, part.name + ".rev")
            part.writeBytes("0123".toByteArray())
            etagFile.writeText("\"v1\"")
            revFile.writeText(song.audioRevision())

            val err = lib.performPinDownload(song)
            assertNull(err)
            assertEquals(listOf("bytes=4-"), seenRanges)
            assertTrue(target.isFile)
            assertFalse(part.exists())
            assertFalse(etagFile.exists())
            assertFalse(revFile.exists())
            assertArrayEquals(payload, target.readBytes())
            assertEquals(0, lib.api.client.cache?.writeSuccessCount() ?: 0)
        } finally {
            lib.close()
        }
    }

    @Test
    fun adaptiveCellularOpusStreamUrlAndPlaybackMediaItem() {
        setUnmeteredNetwork(false)

        val lib = testLibrary()
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            val unpinned = testSong("u1", bytes = 5L)
            val cachedLossless = testSong("c1", bytes = 5L)
            val pinned = testSong("p1", bytes = 5L)
            lib.file("p1").writeBytes("12345".toByteArray())
            lib.pins = setOf("p1")
            lib.songs = listOf(unpinned, cachedLossless, pinned)
            lib.index = lib.songs.associateBy { it.id }
            runBlocking { service.attach(lib) }

            // Populate SimpleCache with lossless bytes for c1.
            val cache = requireNotNull(service.streamCacheForTest())
            val losslessKey = lib.losslessCacheKey(cachedLossless)
            val span = cache.startReadWrite(losslessKey, 0L, 5L)
            val cachedFile = cache.startFile(losslessKey, 0L, 5L)
            cachedFile.writeBytes("12345".toByteArray())
            cache.commitFile(cachedFile, 5L)
            cache.releaseHoleSpan(span)
            assertTrue(cache.isCached(losslessKey, 0L, 5L))

            // MediaItems carry canonical logical URIs + cover artwork URIs, not baked metered flags.
            val unpinnedItem = service.mediaItemFor(unpinned)
            assertEquals("grace://track/u1", unpinnedItem.localConfiguration?.uri.toString())
            assertEquals("$baseUrl/api/covers/cov-u1?w=512", unpinnedItem.mediaMetadata.artworkUri.toString())

            val pinnedItem = service.mediaItemFor(pinned)
            assertEquals("grace://track/p1", pinnedItem.localConfiguration?.uri.toString())

            // Dynamic resolver priority: pinned -> cached lossless -> battery-efficient cellular codec on metered -> lossless on Wi-Fi.
            val pinnedSpec = service.resolveStreamSpec(DataSpec.Builder().setUri(pinnedItem.localConfiguration!!.uri).build())
            assertTrue(pinnedSpec.uri.toString().startsWith("file://"))

            val cachedSpec = service.resolveStreamSpec(
                DataSpec.Builder().setUri(service.mediaItemFor(cachedLossless).localConfiguration!!.uri).build()
            )
            assertEquals("$baseUrl/api/tracks/c1/stream", cachedSpec.uri.toString())
            assertEquals(losslessKey, cachedSpec.key)

            val meteredOpusSpec = service.resolveStreamSpec(DataSpec.Builder().setUri(unpinnedItem.localConfiguration!!.uri).build())
            assertEquals(
                "$baseUrl/api/tracks/u1/stream?format=${lib.cellularProfile.format}&bitrate=${lib.cellularProfile.bitrateKbps}",
                meteredOpusSpec.uri.toString()
            )
            assertEquals(lib.opusCacheKey(unpinned), meteredOpusSpec.key)

            lib.setCellularLossless(true)
            val meteredLosslessSpec = service.resolveStreamSpec(DataSpec.Builder().setUri(unpinnedItem.localConfiguration!!.uri).build())
            assertEquals("$baseUrl/api/tracks/u1/stream", meteredLosslessSpec.uri.toString())
            assertEquals(lib.losslessCacheKey(unpinned), meteredLosslessSpec.key)

            setUnmeteredNetwork(true)
            lib.setCellularLossless(false)
            val wifiLosslessSpec = service.resolveStreamSpec(DataSpec.Builder().setUri(unpinnedItem.localConfiguration!!.uri).build())
            assertEquals("$baseUrl/api/tracks/u1/stream", wifiLosslessSpec.uri.toString())
            assertEquals(lib.losslessCacheKey(unpinned), wifiLosslessSpec.key)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun conditionalLyricsEtagAndCoverAcceptHeader() {
        setUnmeteredNetwork(true)
        val seenIfNoneMatch = mutableListOf<String?>()
        val seenAccept = mutableListOf<String?>()
        val doc = json("lines" to JSONArray(listOf(json("startMs" to 0L, "text" to "Hi", "words" to JSONArray())))).toString().toByteArray()
        server.createContext("/api/tracks/t1/lyrics") { ex ->
            val inm = ex.requestHeaders.getFirst("If-None-Match")
            seenIfNoneMatch += inm
            if (inm == "\"ly-v1\"") {
                ex.responseHeaders.add("ETag", "\"ly-v1\"")
                ex.sendResponseHeaders(304, -1)
            } else {
                ex.responseHeaders.add("ETag", "\"ly-v1\"")
                ex.sendResponseHeaders(200, doc.size.toLong())
                ex.responseBody.use { it.write(doc) }
            }
        }
        server.createContext("/api/covers/cov1") { ex ->
            seenAccept += ex.requestHeaders.getFirst("Accept")
            val bytes = "webp".toByteArray()
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }

        val lib = testLibrary()
        try {
            val s = testSong("t1", hasLyrics = true).copy(cover = "cov1")
            assertEquals(1, lib.lyrics(s).size)
            assertEquals(1, lib.lyrics(s).size)
            assertEquals(listOf(null, "\"ly-v1\""), seenIfNoneMatch)

            setUnmeteredNetwork(false)
            assertEquals(1, lib.lyrics(s).size)
            assertEquals(2, seenIfNoneMatch.size)

            assertEquals("", lib.cover(s.copy(cover = "")))
            assertEquals("$baseUrl/api/covers/cov1?w=256", lib.cover(s, 256))
            lib.api.client.newCall(Request.Builder().url(lib.cover(s, 256)).build()).execute().close()
            assertEquals("image/avif, image/webp;q=0.9, image/jpeg;q=0.8, */*;q=0.7", seenAccept.single())
            assertEquals("image/webp, image/jpeg;q=0.9, */*;q=0.8", coverAcceptHeader(29))
        } finally {
            lib.close()
        }
    }

    @Test
    fun jitteredReconnectDelayRespectsTwentyPercentBounds() {
        assertEquals(800L, jitteredReconnectDelayMs(0, -0.2))
        assertEquals(1200L, jitteredReconnectDelayMs(0, 0.2))
        assertEquals(60_000L, jitteredReconnectDelayMs(6, 0.0))
    }

    @Test
    fun pinDownloadPreservesPartOnTransientFailureAndDeletesOnFourXx() = runBlocking {
        var status = 503
        server.createContext("/api/tracks/t1/stream") { ex ->
            val body = "err".toByteArray()
            ex.sendResponseHeaders(status, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib = testLibrary()
        try {
            val song = testSong("t1", bytes = 10L)
            val target = lib.file("t1")
            val part = File(target.parentFile, target.name + ".part")
            val etagFile = File(target.parentFile, part.name + ".etag")
            val revFile = File(target.parentFile, part.name + ".rev")
            part.writeBytes("0123".toByteArray())
            etagFile.writeText("\"v1\"")
            revFile.writeText(song.audioRevision())

            status = 503
            assertEquals("Failed", lib.performPinDownload(song))
            assertTrue("Transient 503 must preserve .part", part.isFile)
            assertTrue("Transient 503 must preserve .part.etag", etagFile.isFile)
            assertTrue("Transient 503 must preserve .part.rev", revFile.isFile)

            status = 404
            assertEquals("Failed", lib.performPinDownload(song))
            assertFalse("Permanent 4xx must delete .part", part.exists())
            assertFalse("Permanent 4xx must delete .part.etag", etagFile.exists())
            assertFalse("Permanent 4xx must delete .part.rev", revFile.exists())
        } finally {
            lib.close()
        }
    }

    @Test
    fun helloWithNewerCursorSyncsDeltaWithoutExtraFetches() {
        val syncEventHits = AtomicInteger(0)
        val extraHits = AtomicInteger(0)
        listOf("/api/queue", "/api/favorites", "/api/history").forEach { path ->
            server.createContext(path) { ex ->
                extraHits.incrementAndGet()
                val body = "{}".toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
        }
        server.createContext("/api/sync/events") { ex ->
            syncEventHits.incrementAndGet()
            val body = json(
                "fromCursor" to 10L,
                "cursor" to 12L,
                "serverMaxCursor" to 12L,
                "hasMore" to false,
                "events" to JSONArray()
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib = testLibrary()
        try {
            lib.prefs.edit().putLong("cursor", 10L).apply()
            lib.handleWsMessage(
                json(
                    "_tag" to "Hello",
                    "syncCursor" to 12L,
                    "queue" to json("trackIds" to JSONArray(), "currentIndex" to -1, "positionMs" to 0L, "isPlaying" to false)
                ).toString()
            )
            awaitSync(lib)
            assertEquals(1, syncEventHits.get())
            assertEquals(12L, lib.prefs.getLong("cursor", 0L))
            assertEquals(0, extraHits.get())
        } finally {
            lib.close()
        }
    }

    @Test
    fun pausedSleepTimerDoesNotArmAlarmUntilPlaying() {
        val am = app.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val service = Robolectric.buildService(Playback::class.java).create().get()
        val lib = testLibrary()
        try {
            runBlocking { service.attach(lib) }
            service.sleepAfter(15)
            assertEquals(15, service.sleep)
            assertTrue("Paused player must not arm ELAPSED_REALTIME_WAKEUP alarm", shadowOf(am).scheduledAlarms.isEmpty())
            assertTrue(lib.prefs.getLong("sleep_deadline", 0L) > SystemClock.elapsedRealtime())
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun sleepingForOffloadRespectsArmedSleepTimer() {
        val service = Robolectric.buildService(Playback::class.java).create().get()
        val lib = testLibrary()
        try {
            runBlocking { service.attach(lib) }
            assertEquals(C.WAKE_MODE_LOCAL, service.wakeMode)

            // Without a countdown sleep timer, offload sleep drops wake mode to WAKE_MODE_NONE.
            service.handleOffloadedPlaybackChanged(true)
            assertEquals(C.WAKE_MODE_LOCAL, service.wakeMode)
            service.handleSleepingForOffloadChanged(true)
            assertEquals(C.WAKE_MODE_NONE, service.wakeMode)

            // Waking from offload sleep or ending offload restores WAKE_MODE_LOCAL.
            service.handleSleepingForOffloadChanged(false)
            assertEquals(C.WAKE_MODE_LOCAL, service.wakeMode)
            service.handleSleepingForOffloadChanged(true)
            assertEquals(C.WAKE_MODE_NONE, service.wakeMode)
            service.handleOffloadedPlaybackChanged(false)
            assertEquals(C.WAKE_MODE_LOCAL, service.wakeMode)

            // With a long countdown sleep timer (> 2 min remaining), offload sleep drops to WAKE_MODE_NONE.
            service.handleOffloadedPlaybackChanged(true)
            service.sleepAfter(15)
            service.handleSleepingForOffloadChanged(true)
            assertEquals(C.WAKE_MODE_NONE, service.wakeMode)

            // In the final 2-minute window (<= 120s remaining), wake mode holds WAKE_MODE_LOCAL.
            service.sleepAfter(1)
            assertEquals(C.WAKE_MODE_LOCAL, service.wakeMode)

            lib.prefs.edit().putLong("sleep_deadline", SystemClock.elapsedRealtime() + 90_000L).apply()
            service.handleSleepingForOffloadChanged(true)
            assertEquals(C.WAKE_MODE_LOCAL, service.wakeMode)

            // Canceling the sleep timer drops back to WAKE_MODE_NONE while sleeping for offload.
            service.sleepAfter(0)
            assertEquals(C.WAKE_MODE_NONE, service.wakeMode)

            // End-of-song mode (-1) does not need a countdown timer wake lock.
            service.sleepAfter(-1)
            assertEquals(C.WAKE_MODE_NONE, service.wakeMode)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun networkLostCancelsReconnectAndBlocksReconnectWhileOffline() {
        setUnmeteredNetwork(true)
        val lib = testLibrary()
        try {
            lib.visible = true
            assertTrue(lib.networkAvailable)
            lib.scheduleReconnectForTest()
            assertTrue(lib.hasActiveReconnectJob())

            val deadSocket = object : WebSocket {
                var canceled = false
                override fun request(): Request = Request.Builder().url(baseUrl).build()
                override fun queueSize(): Long = 0L
                override fun send(text: String): Boolean = false
                override fun send(bytes: okio.ByteString): Boolean = false
                override fun close(code: Int, reason: String?): Boolean = false
                override fun cancel() { canceled = true }
            }
            lib.setTestSocket(deadSocket)

            val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val active = requireNotNull(cm.activeNetwork)
            lib.networkCallback?.onLost(active)
            shadowOf(Looper.getMainLooper()).idle()

            assertFalse(lib.networkAvailable)
            assertFalse(lib.hasActiveReconnectJob())
            assertTrue(deadSocket.canceled)

            // Subsequent scheduleReconnect calls while offline must be no-ops.
            lib.scheduleReconnectForTest()
            assertFalse(lib.hasActiveReconnectJob())
        } finally {
            lib.close()
        }
    }

    @Test
    fun duplicateQueuePublishIsDeduplicatedToSingleMutation() = runBlocking {
        val queueMutations = AtomicInteger(0)
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            val tag = env.getJSONObject("mutation").getJSONObject("mutation").optString("_tag")
            if (tag == "ReplaceQueue") queueMutations.incrementAndGet()
            val resp = json("mutationId" to env.getString("mutationId"), "applied" to true).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }
        val lib = testLibrary()
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            val s1 = testSong("s1")
            val s2 = testSong("s2")
            lib.songs = listOf(s1, s2)
            lib.index = lib.songs.associateBy { it.id }
            service.attach(lib)

            service.load(listOf(s1, s2), index = 0, play = true)
            // Simulate ExoPlayer immediately emitting transition + playWhenReady + isPlaying events.
            service.onEvents(
                service.player,
                Player.Events(
                    FlagSet.Builder()
                        .add(Player.EVENT_MEDIA_ITEM_TRANSITION)
                        .add(Player.EVENT_PLAY_WHEN_READY_CHANGED)
                        .build()
                )
            )
            service.onEvents(
                service.player,
                Player.Events(FlagSet.Builder().add(Player.EVENT_IS_PLAYING_CHANGED).build())
            )
            shadowOf(Looper.getMainLooper()).idle()
            delay(1650L)
            shadowOf(Looper.getMainLooper()).idle()
            lib.flushNow()

            assertEquals(1, queueMutations.get())
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun partResumeSendsIfRangeWithStoredEtagAndRestartsCleanlyOn200() = runBlocking {
        val seenRanges = mutableListOf<String?>()
        val seenIfRanges = mutableListOf<String?>()
        val oldPayload = "0123456789".toByteArray()
        val newPayload = "ABCDEFGHIJ".toByteArray()
        var currentVersion = 1

        server.createContext("/api/tracks/t1/stream") { ex ->
            val range = ex.requestHeaders.getFirst("Range")
            val ifRange = ex.requestHeaders.getFirst("If-Range")
            seenRanges += range
            seenIfRanges += ifRange
            if (currentVersion == 1) {
                ex.responseHeaders.add("ETag", "\"v1\"")
                // Simulate interrupted download: advertise full length 10 but write only 4 bytes.
                ex.sendResponseHeaders(200, oldPayload.size.toLong())
                ex.responseBody.use { it.write(oldPayload, 0, 4) }
            } else if (ifRange == "\"v1\"") {
                // Server track changed to same-size v2: If-Range mismatches -> full 200 replacement.
                ex.responseHeaders.add("ETag", "\"v2\"")
                ex.sendResponseHeaders(200, newPayload.size.toLong())
                ex.responseBody.use { it.write(newPayload) }
            } else {
                ex.responseHeaders.add("ETag", "\"v2\"")
                ex.sendResponseHeaders(200, newPayload.size.toLong())
                ex.responseBody.use { it.write(newPayload) }
            }
        }

        val lib = testLibrary()
        try {
            val song = testSong("t1", bytes = 10L)
            val target = lib.file("t1")
            val part = File(target.parentFile, target.name + ".part")
            val etagFile = File(target.parentFile, part.name + ".etag")

            // First attempt fails mid-stream after writing 4 bytes and recording ETag "v1".
            assertEquals("Failed", lib.performPinDownload(song))
            assertTrue(part.isFile)
            assertEquals(4L, part.length())
            assertEquals("\"v1\"", etagFile.readText())

            // Server replaces file with v2 (identical 10-byte length). Resume sends If-Range: "v1".
            currentVersion = 2
            assertNull(lib.performPinDownload(song))
            assertEquals(listOf(null, "bytes=4-"), seenRanges)
            assertEquals(listOf(null, "\"v1\""), seenIfRanges)
            assertTrue(target.isFile)
            assertFalse(part.exists())
            assertFalse(etagFile.exists())
            assertArrayEquals(newPayload, target.readBytes())
        } finally {
            lib.close()
        }
    }

    @Test
    fun pinDownloadAllowsZeroByteOnDemandTrackWithUnknownLength() = runBlocking {
        val payload = "YT_AUDIO_STREAM_BYTES".toByteArray()
        server.createContext("/api/tracks/od_yt1/stream") { ex ->
            ex.sendResponseHeaders(200, 0L)
            ex.responseBody.use { it.write(payload) }
        }
        val lib = testLibrary()
        try {
            val song = testSong("od_yt1", bytes = 0L)
            assertNull(lib.performPinDownload(song))
            val target = lib.file("od_yt1")
            assertTrue(target.isFile)
            assertArrayEquals(payload, target.readBytes())
        } finally {
            lib.close()
        }
    }

    @Test
    fun missingHasLyricsSkipsNetworkAnd404ReturnsEmptyWhile5xxThrows() {
        val hits = AtomicInteger(0)
        var status = 404
        server.createContext("/api/tracks/") { ex ->
            hits.incrementAndGet()
            val body = "{}".toByteArray()
            ex.sendResponseHeaders(status, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib = testLibrary()
        try {
            val noLyrics = testSong("no1", hasLyrics = false)
            assertTrue(lib.lyrics(noLyrics).isEmpty())
            assertEquals(0, hits.get())

            // When hasLyrics is true and server returns 404, return emptyList() without throwing.
            val staleFlag = testSong("stale1", hasLyrics = true)
            assertTrue(lib.lyrics(staleFlag).isEmpty())
            assertEquals(1, hits.get())

            // Transient 5xx still throws so UI can offer Retry.
            status = 503
            val err = runCatching { lib.lyrics(staleFlag) }.exceptionOrNull()
            assertTrue(err is HttpFailure && err.status == 503)
            assertEquals(2, hits.get())
        } finally {
            lib.close()
        }
    }

    @Test
    fun syncTracksAdvancesCursorToServerMaxCursorAndBitmapLoaderSendsBearerAuth() {
        val seenAuth = mutableListOf<String?>()
        server.createContext("/api/sync/events") { ex ->
            val body = json(
                "fromCursor" to 5L,
                "cursor" to 6L,
                "serverMaxCursor" to 42L,
                "hasMore" to false,
                "events" to JSONArray()
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val bmp = Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888)
        val pngBytes = ByteArrayOutputStream().apply {
            bmp.compress(Bitmap.CompressFormat.PNG, 100, this)
        }.toByteArray()
        bmp.recycle()
        server.createContext("/api/covers/cov-auth") { ex ->
            seenAuth += ex.requestHeaders.getFirst("Authorization")
            ex.sendResponseHeaders(200, pngBytes.size.toLong())
            ex.responseBody.use { it.write(pngBytes) }
        }

        val lib = testLibrary()
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            lib.prefs.edit().putLong("cursor", 5L).apply()
            lib.syncTracksNow()
            assertEquals(42L, lib.prefs.getLong("cursor", 0L))

            runBlocking { service.attach(lib) }
            val loader = service.createBitmapLoader(lib)
            val loaded = loader.loadBitmap(Uri.parse("$baseUrl/api/covers/cov-auth?w=512"))
                .get(5, TimeUnit.SECONDS)
            assertNotNull(loaded)
            assertEquals(4, loaded.width)
            assertEquals(listOf("Bearer tok"), seenAuth)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun onGetSessionWithoutLibraryReturnsNullWithoutBlockingMainThread() {
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            val controller = androidx.media3.session.MediaSession.ControllerInfo.createTestOnlyControllerInfo(
                "me.c137.grace", 1, 1, 1, 0, true, android.os.Bundle.EMPTY, false
            )
            assertNull(service.onGetSession(controller))
        } finally {
            service.releasePlayer()
            service.onDestroy()
        }
    }

    @Test
    fun clearQueuePersistsExplicitEmptyAndRestoreDoesNotRepopulateLibrary() {
        val lib = testLibrary("clear-queue-user")
        val s1 = testSong("s1")
        val s2 = testSong("s2")
        val s3 = testSong("s3")
        lib.songs = listOf(s1, s2, s3)
        lib.index = lib.songs.associateBy { it.id }

        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            runBlocking { service.attach(lib) }
            // First run (lib.queue == null) populates queue from lib.songs.
            assertNull(lib.queue)
            service.restore()
            assertEquals(listOf(s1, s2, s3), service.queue)
            assertEquals(0, service.current)

            // Clear queue: empties state, sets clearedExplicitly, persists empty queue JSON.
            service.clearQueue()
            assertTrue(service.queue.isEmpty())
            assertEquals(-1, service.current)
            assertFalse(service.playing)
            assertTrue(service.clearedExplicitly)
            val savedQueue = requireNotNull(lib.queue)
            assertEquals(0, savedQueue.getJSONArray("trackIds").length())
            assertEquals(-1, savedQueue.getInt("currentIndex"))
            val prefsQueue = JSONObject(requireNotNull(lib.prefs.getString("queue", null)))
            assertEquals(0, prefsQueue.getJSONArray("trackIds").length())
            assertEquals(-1, prefsQueue.getInt("currentIndex"))

            // Subsequent restore() in the same session stays empty.
            service.restore()
            assertTrue(service.queue.isEmpty())
            assertEquals(-1, service.current)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }

        // Across app restart (new Library + new Playback reading persisted prefs), queue stays empty.
        val restartedLib = testLibrary("clear-queue-user")
        restartedLib.songs = listOf(s1, s2, s3)
        restartedLib.index = restartedLib.songs.associateBy { it.id }
        val restartedService = Robolectric.buildService(Playback::class.java).create().get()
        try {
            runBlocking { restartedService.attach(restartedLib) }
            restartedService.restore()
            assertTrue(restartedService.queue.isEmpty())
            assertEquals(-1, restartedService.current)
        } finally {
            restartedService.releasePlayer()
            restartedService.onDestroy()
            restartedLib.close()
        }
    }

    @Test
    fun restoreRemapsCurrentIndexWhenMissingTracksFilteredAndResetsPositionIfSelectedMissing() {
        val b = testSong("B")
        val c = testSong("C")
        val a = testSong("A")

        // [missing, B, C] at currentIndex 1 -> restores [B, C] at index 0 with preserved position.
        val lib1 = testLibrary()
        lib1.songs = listOf(b, c)
        lib1.index = lib1.songs.associateBy { it.id }
        lib1.queue = json(
            "trackIds" to JSONArray(listOf("missing", "B", "C")),
            "currentIndex" to 1,
            "positionMs" to 42_000L,
            "isPlaying" to false
        )
        val service1 = Robolectric.buildService(Playback::class.java).create().get()
        try {
            runBlocking { service1.attach(lib1) }
            service1.restore()
            assertEquals(listOf(b, c), service1.queue)
            assertEquals(0, service1.current)
            assertEquals(b, service1.song)
            assertEquals(42_000L, service1.player.currentPosition)
        } finally {
            service1.releasePlayer()
            service1.onDestroy()
            lib1.close()
        }

        // [A, missing, C] at currentIndex 1 -> selected track disappeared, restores C at index 1 with positionMs = 0.
        val lib2 = testLibrary()
        lib2.songs = listOf(a, c)
        lib2.index = lib2.songs.associateBy { it.id }
        lib2.queue = json(
            "trackIds" to JSONArray(listOf("A", "missing", "C")),
            "currentIndex" to 1,
            "positionMs" to 42_000L,
            "isPlaying" to false
        )
        val service2 = Robolectric.buildService(Playback::class.java).create().get()
        try {
            runBlocking { service2.attach(lib2) }
            service2.restore()
            assertEquals(listOf(a, c), service2.queue)
            assertEquals(1, service2.current)
            assertEquals(c, service2.song)
            assertEquals(0L, service2.player.currentPosition)
        } finally {
            service2.releasePlayer()
            service2.onDestroy()
            lib2.close()
        }
    }

    @Test
    fun navOpenDeduplicatesBackstackEntriesAcrossRepeatedVisits() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        lateinit var nav: NavHostController
        activity.setContent {
            val host = rememberNavController()
            nav = host
            NavHost(host, startDestination = "Library") {
                graceDestinations { _, _ -> }
            }
        }
        shadowOf(Looper.getMainLooper()).idle()

        fun routesOnStack(): List<String?> =
            nav.currentBackStack.value.mapNotNull { it.destination.route }

        assertEquals(listOf("Library"), routesOnStack())
        nav.open("Search")
        shadowOf(Looper.getMainLooper()).idle()
        nav.open("Search")
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(listOf("Library", "Search"), routesOnStack())

        // Parameterized routes with distinct IDs do not collide; same route pops back cleanly.
        nav.open("Album/s1")
        shadowOf(Looper.getMainLooper()).idle()
        nav.open("Artist/s1")
        shadowOf(Looper.getMainLooper()).idle()
        nav.open("Album/s2")
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(listOf("Library", "Search", "Album/{id}", "Artist/{id}", "Album/{id}"), routesOnStack())
        assertEquals("s2", nav.currentBackStackEntry?.arguments?.getString("id"))

        nav.open("Album/s1")
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(listOf("Library", "Search", "Album/{id}"), routesOnStack())
        assertEquals("s1", nav.currentBackStackEntry?.arguments?.getString("id"))

        nav.open("Search")
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(listOf("Library", "Search"), routesOnStack())
    }

    @Test
    fun libraryPreferencesAreScopedAndChronologicalWithStableTies() {
        val prefs = app.getSharedPreferences("library-test", 0)
        val selection = LibraryPreferences(prefs)
        assertEquals(LibraryFilter.Favorites, selection.filter)
        assertEquals(LibrarySort.Newest, selection.sort)
        val songs = listOf(testSong("c", updated = 7), testSong("b", updated = 23), testSong("a", updated = 23))
        assertEquals(listOf("a", "b", "c"), songs.ordered(selection.sort).map(Song::id))
        assertEquals(listOf("c", "a", "b"), songs.ordered(LibrarySort.Oldest).map(Song::id))
        assertEquals("a", songs.ordered(LibrarySort.Title).first().id)
        assertEquals("a", songs.ordered(LibrarySort.Artist).first().id)
        selection.select(LibraryFilter.Offline)
        selection.sortBy(LibrarySort.Artist)
        val restored = LibraryPreferences(prefs)
        assertEquals(LibraryFilter.Offline, restored.filter)
        assertEquals(LibrarySort.Artist, restored.sort)
        assertEquals(LibraryFilter.Favorites, LibraryPreferences(app.getSharedPreferences("other-user", 0)).filter)
        assertEquals("3 songs · 9 min", songSummary(songs))
    }

    @Test
    fun composingTelexAndJapanesePreserveCommittedSearchAndSingleBottomInset() {
        val songs = listOf(testSong("a").copy(title = "Mùa hạ"), testSong("b").copy(title = "夜の窓"))
        for ((input, result) in listOf("Mùa" to "a", "夜の" to "b")) {
            val composing = androidx.compose.ui.text.input.TextFieldValue(input,
                composition = androidx.compose.ui.text.TextRange(0, input.length))
            assertEquals("previous", committedQuery("previous", composing))
            val committed = committedQuery("previous", composing.copy(composition = null))
            assertEquals(result, songs.matching(committed).single().id)
        }
        assertEquals("a", songs.matching("mua ha").single().id)
        assertEquals(94.dp, resultsInset(94.dp, 0.dp))
        assertEquals(264.dp, resultsInset(94.dp, 264.dp))
    }

    @Test
    fun devicePairingUsesAuthenticatedSingleUseCodeAndKeepsDeepLinkForApproval() {
        val link = "grace://pair?server=${Uri.encode(baseUrl)}&code=fixture"
        server.createContext("/api/auth/pair") { request ->
            val valid = request.requestMethod == "POST" && request.requestHeaders.getFirst("Authorization") == "Bearer tok"
            val bytes = json("code" to "fixture", "pairUri" to link, "expiresAtMs" to 999999L).toString().toByteArray()
            request.sendResponseHeaders(if (valid) 200 else 401, bytes.size.toLong())
            request.responseBody.use { it.write(bytes) }
        }
        val issued = runBlocking { Api(baseUrl, "tok").pairDevice() }
        assertEquals("fixture", issued.code)
        assertEquals(link, issued.uri)
        assertEquals(512, pairingQr(issued.uri).width)
        app.handle(Uri.parse(link))
        assertEquals(link, app.pairing.toString())
        assertNull(app.library)
        app.pairing = null
    }

    @Test
    fun shuffleOnlyReplacesTailAndPreservesPausedPlayerAndQueueEdits() {
        val service = Robolectric.buildService(Playback::class.java).create().get()
        val lib = testLibrary()
        val streams = AtomicInteger()
        server.createContext("/api/tracks") { request ->
            streams.incrementAndGet()
            request.sendResponseHeaders(404, -1)
            request.close()
        }
        try {
            runBlocking { service.attach(lib) }
            val songs = listOf("a", "b", "c", "d").map { testSong(it) }
            service.load(songs, 1, 12000L, play = false)
            service.toggleShuffle()
            assertTrue(service.shuffled)
            assertEquals(listOf("a", "b", "d", "c"), service.queue.map(Song::id))
            assertEquals(service.queue.map(Song::id), service.queue.indices.map { service.player.getMediaItemAt(it).mediaId })
            assertEquals(1, service.current)
            assertEquals(12000L, service.player.currentPosition)
            service.remove(2)
            service.toggleShuffle()
            assertFalse(service.shuffled)
            assertEquals(listOf("a", "b", "c"), service.queue.map(Song::id))
            assertFalse(service.player.playWhenReady)
            assertEquals(Player.STATE_IDLE, service.player.playbackState)
            assertEquals(0, streams.get())
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun guardedListenFailureDoesNotThrowAndDeduplicatesConnectJob() {
        setUnmeteredNetwork(true)
        val ticketHits = AtomicInteger(0)
        val releaseTicket = java.util.concurrent.CountDownLatch(1)
        server.createContext("/api/auth/ws-ticket") { ex ->
            ticketHits.incrementAndGet()
            releaseTicket.await(2, TimeUnit.SECONDS)
            val body = "{}".toByteArray()
            ex.sendResponseHeaders(503, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib = testLibrary()
        try {
            lib.visible = true
            assertTrue(lib.networkAvailable)

            // Concurrent startListening() calls deduplicate to a single connectJob and one HTTP call.
            lib.startListening()
            lib.startListening()
            assertTrue(lib.hasActiveConnectJob())
            releaseTicket.countDown()

            val deadline = System.currentTimeMillis() + 5_000L
            while ((lib.hasActiveConnectJob() || !lib.hasActiveReconnectJob()) && System.currentTimeMillis() < deadline) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1, ticketHits.get())
            assertFalse(lib.hasActiveConnectJob())
            assertTrue("Failed ws-ticket must schedule reconnect instead of throwing uncaught", lib.hasActiveReconnectJob())
        } finally {
            lib.close()
        }
    }

    @Test
    fun multiPageSyncPageTwoFailurePreservesPageOneTracksEventsAndCursor() {
        setUnmeteredNetwork(true)
        var failPageTwo = true
        server.createContext("/api/sync/events") { ex ->
            val query = ex.requestURI.query ?: ""
            if (query.contains("cursor=5")) {
                val track1 = json(
                    "id" to "t1", "title" to "Alpha", "artist" to "A", "album" to "Alb",
                    "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                    "codec" to "flac", "updatedAtMs" to 1000L
                )
                val body = json(
                    "fromCursor" to 5L,
                    "cursor" to 10L,
                    "serverMaxCursor" to 12L,
                    "hasMore" to true,
                    "events" to JSONArray(
                        listOf(
                            json("_tag" to "TrackUpserted", "cursor" to 6L, "track" to track1),
                            json("_tag" to "FavoritesChanged", "cursor" to 7L, "userId" to "u1", "trackIds" to JSONArray(listOf("t1"))),
                            json("_tag" to "HistoryChanged", "cursor" to 8L, "userId" to "u1", "entry" to json("trackId" to "t1", "lastPlayedAtMs" to 10L, "lastPositionMs" to 0L, "playCount" to 1)),
                            json("_tag" to "QueueChanged", "cursor" to 9L, "queue" to json("trackIds" to JSONArray(listOf("t1")), "currentIndex" to 0, "positionMs" to 0L, "isPlaying" to false))
                        )
                    )
                ).toString().toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            } else if (failPageTwo) {
                val body = "{}".toByteArray()
                ex.sendResponseHeaders(503, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            } else {
                val track2 = json(
                    "id" to "t2", "title" to "Beta", "artist" to "A", "album" to "Alb",
                    "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                    "codec" to "flac", "updatedAtMs" to 1000L
                )
                val body = json(
                    "fromCursor" to 10L,
                    "cursor" to 12L,
                    "serverMaxCursor" to 12L,
                    "hasMore" to false,
                    "events" to JSONArray(listOf(json("_tag" to "TrackUpserted", "cursor" to 12L, "track" to track2)))
                ).toString().toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
        }

        val lib = testLibrary()
        try {
            lib.prefs.edit().putLong("cursor", 5L).apply()
            lib.refresh(automatic = true)
            awaitSync(lib)

            assertTrue(lib.status.contains("Offline"))
            assertEquals(10L, lib.readCursor())
            assertEquals(10L, lib.prefs.getLong("cursor", 0L))
            assertEquals(listOf("t1"), lib.songs.map { it.id })
            assertEquals(setOf("t1"), lib.favorites)
            assertEquals(listOf("t1"), lib.history)
            assertEquals(listOf("t1"), lib.queue?.getJSONArray("trackIds")?.strings())

            failPageTwo = false
            lib.refresh(automatic = true)
            awaitSync(lib)
            assertEquals(12L, lib.readCursor())
            assertEquals(listOf("t1", "t2"), lib.songs.map { it.id })
        } finally {
            lib.close()
        }
    }

    @Test
    fun offlineEnqueueSkipsNetworkFlushAndDrainsOnNetworkAvailable() = runBlocking {
        setUnmeteredNetwork(true)
        val mutationHits = AtomicInteger(0)
        server.createContext("/api/mutations") { ex ->
            mutationHits.incrementAndGet()
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            val resp = json("mutationId" to env.getString("mutationId"), "applied" to true).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }
        val lib = testLibrary()
        try {
            val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val active = requireNotNull(cm.activeNetwork)
            lib.networkCallback?.onLost(active)
            shadowOf(Looper.getMainLooper()).idle()
            assertFalse(lib.networkAvailable)

            lib.enqueueAndFlush(
                "Queue",
                json("_tag" to "ReplaceQueue", "input" to json("trackIds" to JSONArray(listOf("t1"))))
            )
            assertEquals(0, mutationHits.get())
            assertTrue(lib.hasPendingQueueMutation())
            assertEquals(1, lib.pendingMutations().size)

            lib.networkCallback?.onAvailable(active)
            val deadline = System.currentTimeMillis() + 5_000L
            while ((mutationHits.get() == 0 || lib.hasPendingQueueMutation()) && System.currentTimeMillis() < deadline) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1, mutationHits.get())
            assertFalse(lib.hasPendingQueueMutation())
            assertTrue(lib.pendingMutations().isEmpty())
        } finally {
            lib.close()
        }
    }

    @Test
    fun sidecarMetadataEditPreservesAudioPinWhileAudioUpdateInvalidates() {
        var syncStep = 0
        server.createContext("/api/sync") { ex ->
            val track = json(
                "id" to "t1", "title" to "Song 1", "artist" to "A", "album" to "Alb",
                "coverHash" to "cov1", "durationMs" to 1000L, "sizeBytes" to 5L,
                "codec" to "flac", "updatedAtMs" to 1000L, "audioUpdatedAtMs" to 1000L, "hasLyrics" to true
            )
            val body = json(
                "upsertedTracks" to JSONArray(listOf(track)),
                "removedTrackIds" to JSONArray(),
                "cursor" to 1L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/sync/events") { ex ->
            syncStep++
            val track = when (syncStep) {
                1 -> json(
                    "id" to "t1", "title" to "Song 1 (Edited)", "artist" to "A", "album" to "Alb",
                    "coverHash" to "cov1", "durationMs" to 1000L, "sizeBytes" to 5L,
                    "codec" to "flac", "updatedAtMs" to 2000L, "audioUpdatedAtMs" to 1000L, "hasLyrics" to true
                )
                else -> json(
                    "id" to "t1", "title" to "Song 1 (Edited)", "artist" to "A", "album" to "Alb",
                    "coverHash" to "cov1", "durationMs" to 1000L, "sizeBytes" to 5L,
                    "codec" to "flac", "updatedAtMs" to 3000L, "audioUpdatedAtMs" to 3000L, "hasLyrics" to true
                )
            }
            val body = json(
                "events" to JSONArray(listOf(json("_tag" to "TrackUpserted", "track" to track))),
                "cursor" to (1L + syncStep),
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib = testLibrary()
        try {
            lib.syncTracksNow()
            val pinFile = lib.file("t1")
            val pinnedLyrics = lib.pinnedLyricsFile("t1")
            pinFile.writeBytes("12345".toByteArray())
            pinnedLyrics.writeText("{\"lines\":[]}")
            lib.pins = setOf("t1")

            // Sidecar/metadata edit bumps updatedAtMs but keeps audioUpdatedAtMs unchanged:
            // audio pin must stay intact while lyrics sidecar is invalidated for refresh.
            val sidecarRes = lib.syncTracksNow()
            assertFalse("t1" in sidecarRes.invalidatedPins)
            assertTrue("t1" in lib.pins)
            assertTrue(pinFile.isFile)
            assertFalse(pinnedLyrics.exists())

            // Re-ripped audio bumps audioUpdatedAtMs: audio pin must be invalidated and deleted.
            val audioRes = lib.syncTracksNow()
            assertTrue("t1" in audioRes.invalidatedPins)
            assertFalse("t1" in lib.pins)
            assertFalse(pinFile.exists())
        } finally {
            lib.close()
        }
    }

    @Test
    fun partResumeRejectsUnvalidatedCompleteOrWeakPartAndMismatchedContentRange() = runBlocking {
        val seenRanges = mutableListOf<String?>()
        val payload = "0123456789".toByteArray()
        var returnBadContentRange = false

        server.createContext("/api/tracks/t1/stream") { ex ->
            val range = ex.requestHeaders.getFirst("Range")
            seenRanges += range
            if (range != null && returnBadContentRange) {
                val tail = payload.copyOfRange(4, payload.size)
                ex.responseHeaders.add("ETag", "\"v1\"")
                ex.responseHeaders.add("Content-Range", "bytes 0-9/10")
                ex.sendResponseHeaders(206, tail.size.toLong())
                ex.responseBody.use { it.write(tail) }
            } else {
                ex.responseHeaders.add("ETag", "\"v1\"")
                ex.sendResponseHeaders(200, payload.size.toLong())
                ex.responseBody.use { it.write(payload) }
            }
        }

        val lib = testLibrary()
        try {
            val song = testSong("t1", bytes = 10L, updated = 1000L)
            val target = lib.file("t1")
            val part = File(target.parentFile, target.name + ".part")
            val etagFile = File(target.parentFile, part.name + ".etag")
            val revFile = File(target.parentFile, part.name + ".rev")

            // 1. Complete-length .part without .rev/.etag must NEVER be promoted; downloads fresh from byte 0.
            part.writeBytes("XXXXXXXXXX".toByteArray())
            assertNull(lib.performPinDownload(song))
            assertEquals(listOf(null), seenRanges)
            assertArrayEquals(payload, target.readBytes())
            target.delete()

            // 2. Partial .part with mismatched .rev restarts from byte 0 without Range.
            part.writeBytes("0123".toByteArray())
            etagFile.writeText("\"v1\"")
            revFile.writeText("999")
            assertNull(lib.performPinDownload(song))
            assertEquals(listOf(null, null), seenRanges)
            target.delete()

            // 3. Partial .part with weak ETag restarts from byte 0 without Range.
            part.writeBytes("0123".toByteArray())
            etagFile.writeText("W/\"v1\"")
            revFile.writeText(song.audioRevision())
            assertNull(lib.performPinDownload(song))
            assertEquals(listOf(null, null, null), seenRanges)
            target.delete()

            // 4. Valid .part + strong ETag + matching rev rejects bad 206 Content-Range, cleans .part*, and restarts cleanly from byte 0.
            part.writeBytes("0123".toByteArray())
            etagFile.writeText("\"v1\"")
            revFile.writeText(song.audioRevision())
            returnBadContentRange = true
            assertNull(lib.performPinDownload(song))
            assertEquals(listOf(null, null, null, "bytes=4-", null), seenRanges)
            assertArrayEquals(payload, target.readBytes())
            assertFalse(part.exists())
            assertFalse(etagFile.exists())
            assertFalse(revFile.exists())
        } finally {
            lib.close()
        }
    }

    @Test
    fun removeBeforeCurrentAdjustsRecordedToPreventDuplicateScrobble() {
        val service = Robolectric.buildService(Playback::class.java).create().get()
        val lib = testLibrary()
        try {
            runBlocking { service.attach(lib) }
            val s1 = testSong("s1")
            val s2 = testSong("s2")
            val s3 = testSong("s3")
            service.load(listOf(s1, s2, s3), index = 1, play = false)
            service.recorded = 1

            // Removing index 0 shifts current from 1 -> 0; recorded must shift to 0 too.
            service.remove(0)
            assertEquals(listOf(s2, s3), service.queue)
            assertEquals(0, service.current)
            assertEquals(0, service.recorded)

            // Removing an item after current keeps recorded unchanged.
            service.remove(1)
            assertEquals(listOf(s2), service.queue)
            assertEquals(0, service.current)
            assertEquals(0, service.recorded)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun droppedCoversUnlinksCoverFilesOfRemovedTracksAndUpdatesCoverCache() {
        server.createContext("/api/sync") { ex ->
            val t1 = json(
                "id" to "t1", "title" to "One", "artist" to "A", "album" to "Alb1",
                "coverHash" to "cov1", "durationMs" to 1000L, "sizeBytes" to 5L,
                "codec" to "flac", "updatedAtMs" to 1000L
            )
            val t2 = json(
                "id" to "t2", "title" to "Two", "artist" to "A", "album" to "Alb2",
                "coverHash" to "cov2", "durationMs" to 1000L, "sizeBytes" to 5L,
                "codec" to "flac", "updatedAtMs" to 1000L
            )
            val body = json(
                "upsertedTracks" to JSONArray(listOf(t1, t2)),
                "removedTrackIds" to JSONArray(),
                "cursor" to 1L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/sync/events") { ex ->
            val body = json(
                "events" to JSONArray(listOf(json("_tag" to "TrackRemoved", "trackId" to "t1"))),
                "cursor" to 2L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }

        val lib = testLibrary()
        try {
            lib.syncTracksNow()
            val s1 = requireNotNull(lib.index["t1"])
            val s2 = requireNotNull(lib.index["t2"])
            lib.file("t1").writeBytes("12345".toByteArray())
            lib.file("t2").writeBytes("12345".toByteArray())
            lib.pinnedCoverFile("cov1").writeBytes("img1".toByteArray())
            lib.pinnedCoverFile("cov2").writeBytes("img2".toByteArray())
            lib.pins = setOf("t1", "t2")
            lib.pinnedCovers = setOf("cov1", "cov2")

            assertTrue(lib.cover(s1).startsWith("file://"))
            assertTrue(lib.cover(s2).startsWith("file://"))

            lib.syncTracksNow()
            assertFalse("Removed track's cover file must be unlinked", lib.pinnedCoverFile("cov1").exists())
            assertFalse("cov1" in lib.pinnedCovers)
            assertTrue(lib.cover(s1).startsWith("http"))
            assertTrue("Remaining pinned track's cover file must stay", lib.pinnedCoverFile("cov2").isFile)
            assertTrue("cov2" in lib.pinnedCovers)
            assertTrue(lib.cover(s2).startsWith("file://"))
        } finally {
            lib.close()
        }
    }

    @Test
    fun stopClosesSocketImmediatelyWhenPausedAndDefersWhenPlaying() = runBlocking {
        val lib = testLibrary()
        try {
            fun makeSocket() = object : WebSocket {
                var canceled = false
                override fun request(): Request = Request.Builder().url(baseUrl).build()
                override fun queueSize(): Long = 0L
                override fun send(text: String): Boolean = false
                override fun send(bytes: okio.ByteString): Boolean = false
                override fun close(code: Int, reason: String?): Boolean = false
                override fun cancel() { canceled = true }
            }

            val pausedWs = makeSocket()
            lib.visible = true
            lib.setTestSocket(pausedWs)
            lib.stop(isPlaying = false)
            assertTrue("Paused backgrounding must close WS immediately", pausedWs.canceled)

            val playingWs = makeSocket()
            lib.visible = true
            lib.setTestSocket(playingWs)
            lib.stop(isPlaying = true)
            assertFalse("Playing backgrounding must keep WS during 5s grace window", playingWs.canceled)
        } finally {
            lib.close()
        }
    }

    @Test
    fun resolvedDurationMsResetsOnLoadTransitionAndClearQueue() {
        val service = Robolectric.buildService(Playback::class.java).create().get()
        val lib = testLibrary()
        try {
            runBlocking { service.attach(lib) }
            assertEquals(0L, service.resolvedDurationMs)

            service.resolvedDurationMs = 123_456L
            service.load(listOf(testSong("s1"), testSong("s2")), index = 0, play = false)
            assertEquals(0L, service.resolvedDurationMs)

            service.resolvedDurationMs = 200_000L
            service.onEvents(
                service.player,
                Player.Events(FlagSet.Builder().add(Player.EVENT_MEDIA_ITEM_TRANSITION).build())
            )
            assertEquals(0L, service.resolvedDurationMs)

            service.resolvedDurationMs = 200_000L
            service.clearQueue()
            assertEquals(0L, service.resolvedDurationMs)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun strongEtagAndPartialContentRangeValidationAndCleanByteZeroRestart() = runBlocking {
        assertFalse(isStrongEtag(null))
        assertFalse(isStrongEtag(""))
        assertFalse(isStrongEtag("   "))
        assertFalse(isStrongEtag("abc"))
        assertFalse(isStrongEtag("W/\"abc\""))
        assertFalse(isStrongEtag("w/\"abc\""))
        assertFalse(isStrongEtag("\"a\"b\""))
        assertFalse(isStrongEtag("\"abc\\"))
        assertTrue(isStrongEtag("\"abc123\""))
        assertTrue(isStrongEtag("\"\""))
        assertTrue(isStrongEtag("\"a\\\"b\""))

        assertEquals(ContentRange(4L, 9L, 10L), parseContentRange("bytes 4-9/10"))
        assertNull(parseContentRange("bytes 4-9/*"))
        assertNull(parseContentRange("bytes 9-4/10"))
        assertNull(parseContentRange("bytes 0-10/10"))
        assertNull(parseContentRange("items 4-9/10"))
        assertTrue(isValidPartialContentRange("bytes 4-9/10", 4L, 10L, "6"))
        assertFalse(isValidPartialContentRange("bytes 4-9/10", 5L, 10L, "6"))
        assertFalse(isValidPartialContentRange("bytes 4-9/11", 4L, 10L, "6"))
        assertFalse(isValidPartialContentRange("bytes 4-9/10", 4L, 10L, "5"))

        val seenRanges = mutableListOf<String?>()
        val payload = "0123456789".toByteArray()
        var mode = "missing-etag"
        var retryStatus = 200

        server.createContext("/api/tracks/t1/stream") { ex ->
            val range = ex.requestHeaders.getFirst("Range")
            seenRanges += range
            if (range != null) {
                val tail = payload.copyOfRange(4, payload.size)
                when (mode) {
                    "missing-etag" -> {
                        ex.responseHeaders.add("Content-Range", "bytes 4-9/10")
                        ex.sendResponseHeaders(206, tail.size.toLong())
                        ex.responseBody.use { it.write(tail) }
                    }
                    "mismatch-etag" -> {
                        ex.responseHeaders.add("ETag", "\"v2\"")
                        ex.responseHeaders.add("Content-Range", "bytes 4-9/10")
                        ex.sendResponseHeaders(206, tail.size.toLong())
                        ex.responseBody.use { it.write(tail) }
                    }
                    else -> {
                        ex.responseHeaders.add("ETag", "\"v1\"")
                        ex.responseHeaders.add("Content-Range", "bytes 4-8/10")
                        ex.sendResponseHeaders(206, tail.size.toLong())
                        ex.responseBody.use { it.write(tail) }
                    }
                }
            } else if (retryStatus != 200) {
                val err = "err".toByteArray()
                ex.sendResponseHeaders(retryStatus, err.size.toLong())
                ex.responseBody.use { it.write(err) }
            } else {
                ex.responseHeaders.add("ETag", "\"v1\"")
                ex.sendResponseHeaders(200, payload.size.toLong())
                ex.responseBody.use { it.write(payload) }
            }
        }

        val lib = testLibrary()
        try {
            val song = testSong("t1", bytes = 10L, updated = 1000L)
            val target = lib.file("t1")
            val part = File(target.parentFile, target.name + ".part")
            val etagFile = File(target.parentFile, part.name + ".etag")
            val revFile = File(target.parentFile, part.name + ".rev")

            fun setupPart() {
                target.delete()
                part.writeBytes("0123".toByteArray())
                etagFile.writeText("\"v1\"")
                revFile.writeText(song.audioRevision())
            }

            // 206 missing ETag restarts from byte 0 cleanly
            setupPart()
            mode = "missing-etag"
            assertNull(lib.performPinDownload(song))
            assertEquals(listOf("bytes=4-", null), seenRanges)
            assertArrayEquals(payload, target.readBytes())
            assertFalse(part.exists())

            // 206 mismatched ETag restarts from byte 0 cleanly
            setupPart()
            mode = "mismatch-etag"
            assertNull(lib.performPinDownload(song))
            assertEquals(listOf("bytes=4-", null, "bytes=4-", null), seenRanges)
            assertArrayEquals(payload, target.readBytes())
            assertFalse(part.exists())

            // 206 with mismatched Content-Length vs range where byte-0 retry fails deletes .part*
            setupPart()
            mode = "bad-length"
            retryStatus = 500
            assertEquals("Failed", lib.performPinDownload(song))
            assertEquals(listOf("bytes=4-", null, "bytes=4-", null, "bytes=4-", null), seenRanges)
            assertFalse(part.exists())
            assertFalse(etagFile.exists())
            assertFalse(revFile.exists())
        } finally {
            lib.close()
        }
    }

    @Test
    fun parseLyricsPlainForcesStartZeroAndEmptyWords() {
        val plainDoc = json(
            "format" to "plain",
            "lines" to JSONArray(
                listOf(
                    json(
                        "startMs" to 1234L,
                        "text" to "First line",
                        "romanization" to "ro",
                        "translation" to "tr",
                        "voice" to "duet",
                        "words" to JSONArray(
                            listOf(json("startMs" to 1234L, "endMs" to 1500L, "text" to "First"))
                        )
                    )
                )
            )
        )
        val plainVerses = parseLyrics(plainDoc)
        assertEquals(1, plainVerses.size)
        assertEquals(0L, plainVerses[0].start)
        assertTrue(plainVerses[0].words.isEmpty())
        assertEquals("First line", plainVerses[0].text)
        assertEquals("ro", plainVerses[0].roman)
        assertEquals("tr", plainVerses[0].translation)
        assertEquals("duet", plainVerses[0].voice)

        val syncedDoc = json(
            "format" to "synced",
            "lines" to JSONArray(
                listOf(
                    json(
                        "startMs" to 1234L,
                        "text" to "Synced line",
                        "words" to JSONArray(
                            listOf(json("startMs" to 1234L, "endMs" to 1500L, "text" to "Synced"))
                        )
                    )
                )
            )
        )
        val syncedVerses = parseLyrics(syncedDoc)
        assertEquals(1234L, syncedVerses[0].start)
        assertEquals(1, syncedVerses[0].words.size)
    }

    @Test
    fun compositeAudioRevisionInvalidatesKeysWhenSizeChangesAndMigratesLegacyPinVersions() {
        val s100 = testSong("t1", bytes = 100L, updated = 1000L)
        val s101 = testSong("t1", bytes = 101L, updated = 1000L)
        assertEquals("1000:100", s100.audioRevision())
        assertEquals("1000:101", s101.audioRevision())
        assertNotEquals(s100.audioRevision(), s101.audioRevision())

        server.createContext("/api/sync") { ex ->
            val track = json(
                "id" to "t1", "title" to "Song 1", "artist" to "A", "album" to "Alb",
                "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                "codec" to "flac", "updatedAtMs" to 1000L, "audioUpdatedAtMs" to 1000L
            )
            val body = json(
                "upsertedTracks" to JSONArray(listOf(track)),
                "removedTrackIds" to JSONArray(),
                "cursor" to 1L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib1 = testLibrary("u-rev")
        val libAccount = lib1.account
        try {
            lib1.syncTracksNow()
            val song5 = requireNotNull(lib1.index["t1"])
            assertNotEquals(lib1.losslessCacheKey(song5), lib1.losslessCacheKey(song5.copy(bytes = 6L)))
            assertNotEquals(lib1.opusCacheKey(song5), lib1.opusCacheKey(song5.copy(bytes = 6L)))

            val pinFile = lib1.file("t1")
            pinFile.writeBytes("12345".toByteArray())
            assertTrue(matchesAudioRevision("1000", song5, pinFile))
            assertFalse(matchesAudioRevision("1000", song5.copy(bytes = 6L), pinFile))

            lib1.prefs.edit()
                .putStringSet("pins", setOf("t1"))
                .putString("pinVersions", json("t1" to "1000").toString())
                .apply()
        } finally {
            lib1.close()
        }

        // Re-open Library to verify legacy digit-only pinVersions validates and upgrades to composite revision.
        val lib2 = testLibrary("u-rev")
        try {
            assertEquals(libAccount, lib2.account)
            assertTrue("t1" in lib2.pins)
            val upgraded = JSONObject(lib2.prefs.getString("pinVersions", "{}")!!).optString("t1")
            assertEquals("1000:5", upgraded)
            assertTrue(lib2.isPinValid("t1", lib2.index["t1"], lib2.file("t1")))
            assertFalse(lib2.isPinValid("t1", lib2.index["t1"]?.copy(bytes = 6L), lib2.file("t1")))
        } finally {
            lib2.close()
        }
    }

    @Test
    fun compactUpdatePlaybackStateCoalescingAndConflictReconciliation() = runBlocking {
        setUnmeteredNetwork(true)
        var failMutations = true
        val received = mutableListOf<JSONObject>()
        var rejectNextWithQueue = false

        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            if (failMutations) {
                ex.sendResponseHeaders(503, 2)
                ex.responseBody.use { it.write("{}".toByteArray()) }
            } else {
                received += env
                val resp = if (rejectNextWithQueue) {
                    rejectNextWithQueue = false
                    json(
                        "mutationId" to env.getString("mutationId"),
                        "applied" to false,
                        "cursor" to 20L,
                        "queue" to json(
                            "trackIds" to JSONArray(listOf("s1", "s2")),
                            "currentIndex" to 1,
                            "positionMs" to 4200L,
                            "isPlaying" to true,
                            "revision" to 9L,
                            "membershipRevision" to 7L
                        )
                    )
                } else {
                    json("mutationId" to env.getString("mutationId"), "applied" to true, "cursor" to 15L)
                }.toString().toByteArray()
                ex.sendResponseHeaders(200, resp.size.toLong())
                ex.responseBody.use { it.write(resp) }
            }
        }

        val lib = testLibrary()
        try {
            val remote = json(
                "trackIds" to JSONArray(listOf("s1", "s2")),
                "currentIndex" to 0,
                "positionMs" to 0L,
                "isPlaying" to false,
                "revision" to 12L,
                "membershipRevision" to 5L
            )
            lib.handleWsMessage(json("_tag" to "QueueUpdated", "queue" to remote).toString())
            assertEquals(listOf("s1", "s2"), lib.syncedMembershipIds)
            assertEquals(5L, lib.syncedMembershipRevision)

            // Fallback to revision when membershipRevision is absent
            assertEquals(12L, json("revision" to 12L).queueMembershipRevision())

            // State-only update with matching membership emits compact UpdatePlaybackState without trackIds
            val stateUpdate1 = json(
                "trackIds" to JSONArray(listOf("s1", "s2")),
                "currentIndex" to 1,
                "positionMs" to 2500L,
                "isPlaying" to true
            )
            val stateUpdate2 = json(
                "trackIds" to JSONArray(listOf("s1", "s2")),
                "currentIndex" to 1,
                "positionMs" to 5000L,
                "isPlaying" to false
            )
            lib.saveQueue(stateUpdate1, true)
            delay(60)
            lib.saveQueue(stateUpdate2, true)
            delay(80)

            var pending = lib.pendingMutations()
            assertEquals(1, pending.size)
            val stateMut = pending.single().second.getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("UpdatePlaybackState", stateMut.getString("_tag"))
            val stateInput = stateMut.getJSONObject("input")
            assertEquals(5L, stateInput.getLong("baseRevision"))
            assertEquals(5000L, stateInput.getLong("positionMs"))
            assertFalse(stateInput.has("trackIds"))

            // Flush with applied=false reconciles queue & syncedMembershipRevision
            failMutations = false
            rejectNextWithQueue = true
            lib.flushNow()
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1, received.size)
            assertTrue(lib.pendingMutations().isEmpty())
            assertEquals(7L, lib.syncedMembershipRevision)
            assertEquals(listOf("s1", "s2"), lib.queue?.getJSONArray("trackIds")?.strings())
            assertEquals(1, lib.queue?.getInt("currentIndex"))

            // Pending ReplaceQueue absorbs subsequent UpdatePlaybackState into its input
            failMutations = true
            lib.enqueueAndFlush(
                "Queue",
                json(
                    "_tag" to "ReplaceQueue",
                    "input" to json(
                        "trackIds" to JSONArray(listOf("s1", "s3")),
                        "currentIndex" to 0,
                        "positionMs" to 100L,
                        "isPlaying" to false
                    )
                )
            )
            assertTrue(lib.hasPendingReplaceQueue())
            lib.enqueueAndFlush(
                "Queue",
                json(
                    "_tag" to "UpdatePlaybackState",
                    "input" to json(
                        "baseRevision" to 7L,
                        "currentIndex" to 1,
                        "positionMs" to 9000L,
                        "isPlaying" to true
                    )
                )
            )
            pending = lib.pendingMutations()
            assertEquals(1, pending.size)
            val foldedMut = pending.single().second.getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("ReplaceQueue", foldedMut.getString("_tag"))
            val foldedInput = foldedMut.getJSONObject("input")
            assertEquals(listOf("s1", "s3"), foldedInput.getJSONArray("trackIds").strings())
            assertEquals(1, foldedInput.getInt("currentIndex"))
            assertEquals(9000L, foldedInput.getLong("positionMs"))
            assertTrue(foldedInput.getBoolean("isPlaying"))
        } finally {
            lib.close()
        }
    }

    @Test
    fun reconcileQueueWithCatalogUpdatesMetadataDropsRemovedAndEvictsStaleCache() = runBlocking {
        var step = 0
        server.createContext("/api/sync") { ex ->
            val tracks = listOf(
                json(
                    "id" to "s1", "title" to "Old One", "artist" to "A", "album" to "Alb",
                    "coverHash" to "c1", "durationMs" to 1000L, "sizeBytes" to 5L,
                    "codec" to "flac", "updatedAtMs" to 1000L, "audioUpdatedAtMs" to 1000L
                ),
                json(
                    "id" to "s2", "title" to "Two", "artist" to "A", "album" to "Alb",
                    "coverHash" to "c2", "durationMs" to 1000L, "sizeBytes" to 5L,
                    "codec" to "flac", "updatedAtMs" to 1000L, "audioUpdatedAtMs" to 1000L
                ),
                json(
                    "id" to "s3", "title" to "Three", "artist" to "A", "album" to "Alb",
                    "coverHash" to "c3", "durationMs" to 1000L, "sizeBytes" to 5L,
                    "codec" to "flac", "updatedAtMs" to 1000L, "audioUpdatedAtMs" to 1000L
                )
            )
            val body = json(
                "upsertedTracks" to JSONArray(tracks),
                "removedTrackIds" to JSONArray(),
                "cursor" to 1L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/sync/events") { ex ->
            step++
            val events = if (step == 1) {
                listOf(
                    json(
                        "_tag" to "TrackUpserted",
                        "cursor" to 2L,
                        "track" to json(
                            "id" to "s1", "title" to "New One", "artist" to "A", "album" to "Alb",
                            "coverHash" to "c1-new", "durationMs" to 1000L, "sizeBytes" to 5L,
                            "codec" to "flac", "updatedAtMs" to 2000L, "audioUpdatedAtMs" to 1000L
                        )
                    ),
                    json("_tag" to "TrackRemoved", "cursor" to 3L, "trackId" to "s2"),
                    json(
                        "_tag" to "TrackUpserted",
                        "cursor" to 4L,
                        "track" to json(
                            "id" to "s3", "title" to "Three", "artist" to "A", "album" to "Alb",
                            "coverHash" to "c3", "durationMs" to 1000L, "sizeBytes" to 8L,
                            "codec" to "flac", "updatedAtMs" to 2000L, "audioUpdatedAtMs" to 1000L
                        )
                    )
                )
            } else {
                listOf(json("_tag" to "TrackRemoved", "cursor" to 5L, "trackId" to "s1"))
            }
            val body = json(
                "events" to JSONArray(events),
                "cursor" to if (step == 1) 4L else 5L,
                "hasMore" to false
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }

        val lib = testLibrary()
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            lib.syncTracksNow()
            service.attach(lib)
            val s1 = requireNotNull(lib.index["s1"])
            val s2 = requireNotNull(lib.index["s2"])
            val s3 = requireNotNull(lib.index["s3"])

            val cache = requireNotNull(service.streamCacheForTest())
            listOf(s2, s3).forEach { target ->
                val key = lib.losslessCacheKey(target)
                val span = cache.startReadWrite(key, 0L, 5L)
                val f = cache.startFile(key, 0L, 5L)
                f.writeBytes("12345".toByteArray())
                cache.commitFile(f, 5L)
                cache.releaseHoleSpan(span)
                assertTrue(cache.isCached(key, 0L, 5L))
            }

            // Duplicate s1 slots; current is index 2 (second s1), recorded is index 3 (s3)
            service.load(listOf(s1, s2, s1, s3), index = 2, position = 1234L, play = false)
            shadowOf(Looper.getMainLooper()).idle()
            service.recorded = 3

            lib.syncTracksNow()
            shadowOf(Looper.getMainLooper()).idle()
            delay(80)

            assertEquals(listOf("s1", "s1", "s3"), service.queue.map { it.id })
            assertEquals("New One", service.queue[0].title)
            assertEquals("New One", service.queue[1].title)
            assertEquals(1, service.current)
            assertEquals(2, service.recorded)
            assertEquals("New One", service.player.getMediaItemAt(1).mediaMetadata.title.toString())
            assertFalse(cache.isCached(lib.losslessCacheKey(s2), 0L, 5L))
            assertFalse(cache.isCached(lib.losslessCacheKey(s3), 0L, 5L))

            // Deleting current track (s1) leaves surviving s3, remaps current -> 0, and drops deleted recorded -> -1
            service.recorded = 1
            lib.syncTracksNow()
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(listOf("s3"), service.queue.map { it.id })
            assertEquals(0, service.current)
            assertEquals(-1, service.recorded)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun meteredManualRefreshDoesNotOpenWebSocketAndColdBootstrapReplaysMidBootstrapEvents() = runBlocking {
        // Part 1: Manual refresh on metered cellular with existing songs must NOT open WebSocket
        setUnmeteredNetwork(false)
        val wsTicketHits = AtomicInteger(0)
        server.createContext("/api/auth/ws-ticket") { ex ->
            wsTicketHits.incrementAndGet()
            val body = json("ticket" to "tkt").toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/sync/events") { ex ->
            val query = ex.requestURI.query ?: ""
            val body = if (query.contains("cursor=10")) {
                json(
                    "fromCursor" to 10L,
                    "cursor" to 12L,
                    "serverMaxCursor" to 12L,
                    "hasMore" to false,
                    "events" to JSONArray(
                        listOf(
                            json(
                                "_tag" to "FavoritesChanged",
                                "cursor" to 11L,
                                "userId" to "u1",
                                "trackIds" to JSONArray(listOf("t1"))
                            ),
                            json(
                                "_tag" to "TrackUpserted",
                                "cursor" to 12L,
                                "track" to json(
                                    "id" to "t3", "title" to "Gamma", "artist" to "A", "album" to "Alb",
                                    "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                                    "codec" to "flac", "updatedAtMs" to 2000L
                                )
                            )
                        )
                    )
                )
            } else {
                json("fromCursor" to 1L, "cursor" to 2L, "serverMaxCursor" to 2L, "hasMore" to false, "events" to JSONArray())
            }.toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/queue") { ex ->
            val body = json(
                "trackIds" to JSONArray(listOf("t1")),
                "currentIndex" to 0,
                "positionMs" to 0L,
                "isPlaying" to false,
                "revision" to 1L,
                "membershipRevision" to 1L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val observedBootstrapCursors = mutableListOf<Long>()
        lateinit var bootstrapLib: Library
        server.createContext("/api/favorites") { ex ->
            observedBootstrapCursors += bootstrapLib.readCursor()
            val body = json("trackIds" to JSONArray()).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/history") { ex ->
            val body = json("entries" to JSONArray()).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }

        bootstrapLib = testLibrary("u-metered2")
        try {
            val preTrack = json(
                "id" to "t1", "title" to "Alpha", "artist" to "A", "album" to "Alb",
                "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                "codec" to "flac", "updatedAtMs" to 1000L
            )
            server.createContext("/api/sync") { ex ->
                val query = ex.requestURI.query ?: ""
                val body = if (query.contains("cursor=0")) {
                    json(
                        "fromCursor" to 0L,
                        "cursor" to 5L,
                        "serverMaxCursor" to 10L,
                        "hasMore" to true,
                        "upsertedTracks" to JSONArray(listOf(preTrack)),
                        "removedTrackIds" to JSONArray()
                    )
                } else {
                    observedBootstrapCursors += bootstrapLib.readCursor()
                    json(
                        "fromCursor" to 5L,
                        "cursor" to 10L,
                        "serverMaxCursor" to 12L,
                        "hasMore" to false,
                        "upsertedTracks" to JSONArray(
                            listOf(
                                json(
                                    "id" to "t2", "title" to "Beta", "artist" to "A", "album" to "Alb",
                                    "coverHash" to "", "durationMs" to 1000L, "sizeBytes" to 5L,
                                    "codec" to "flac", "updatedAtMs" to 1000L
                                )
                            )
                        ),
                        "removedTrackIds" to JSONArray()
                    )
                }.toString().toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }

            // Cold-start bootstrap: page 1 sets boundary=10, cursor stays 0 during page 2 & snapshots, then commits 10 and replays events > 10!
            bootstrapLib.refresh(automatic = false)
            awaitSync(bootstrapLib)
            assertTrue(observedBootstrapCursors.isNotEmpty())
            assertTrue(observedBootstrapCursors.all { it == 0L })
            assertEquals(12L, bootstrapLib.readCursor())
            assertEquals(listOf("t1", "t2", "t3"), bootstrapLib.songs.map { it.id })
            assertEquals(setOf("t1"), bootstrapLib.favorites)

            // Now with songs non-empty on metered cellular, reactive sync opens live WebSocket too.
            bootstrapLib.visible = true
            bootstrapLib.networkAvailable = true
            wsTicketHits.set(0)
            bootstrapLib.refresh()
            awaitSync(bootstrapLib)
            val deadline = System.currentTimeMillis() + 3_000L
            while (wsTicketHits.get() == 0 && System.currentTimeMillis() < deadline) {
                shadowOf(Looper.getMainLooper()).idle()
                delay(20L)
            }
            assertTrue("Expected live reactive WS to connect on metered cellular", wsTicketHits.get() >= 1)
        } finally {
            bootstrapLib.close()
        }
    }

    @Test
    fun replaceQueueReceiptActivatesCompactUpdatePlaybackStateWithoutWebSocket() = runBlocking {
        setUnmeteredNetwork(false)
        val received = mutableListOf<JSONObject>()
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            synchronized(received) { received += env }
            val resp = json(
                "mutationId" to env.getString("mutationId"),
                "applied" to true,
                "cursor" to 10L,
                "queueMembershipRevision" to 7L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }
        val lib = testLibrary()
        try {
            assertTrue(lib.networkAvailable)
            val initial = json(
                "trackIds" to JSONArray(listOf("s1", "s2")),
                "currentIndex" to 0,
                "positionMs" to 0L,
                "isPlaying" to true
            )
            lib.saveQueue(initial, true)

            val deadline1 = System.currentTimeMillis() + 5_000L
            while ((synchronized(received) { received.size } < 1 || lib.hasPendingQueueMutation()) &&
                System.currentTimeMillis() < deadline1
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(1, synchronized(received) { received.size })
            val firstMut = synchronized(received) { received[0] }
                .getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("ReplaceQueue", firstMut.getString("_tag"))
            assertEquals(7L, lib.syncedMembershipRevision)
            assertEquals(listOf("s1", "s2"), lib.syncedMembershipIds)

            val stateUpdate = json(
                "trackIds" to JSONArray(listOf("s1", "s2")),
                "currentIndex" to 1,
                "positionMs" to 4321L,
                "isPlaying" to false
            )
            lib.saveQueue(stateUpdate, true)

            val deadline2 = System.currentTimeMillis() + 5_000L
            while ((synchronized(received) { received.size } < 2 || lib.hasPendingQueueMutation()) &&
                System.currentTimeMillis() < deadline2
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(2, synchronized(received) { received.size })
            val secondMut = synchronized(received) { received[1] }
                .getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("UpdatePlaybackState", secondMut.getString("_tag"))
            val secondInput = secondMut.getJSONObject("input")
            assertFalse(secondInput.has("trackIds"))
            assertEquals(7L, secondInput.getLong("baseRevision"))
            assertEquals(1, secondInput.getInt("currentIndex"))
            assertEquals(4321L, secondInput.getLong("positionMs"))
            assertFalse(secondInput.getBoolean("isPlaying"))
        } finally {
            lib.close()
        }
    }

    @Test
    fun compactQueueStatePatchAppliesInPlaceWhenMembershipMatchesAndFallsBackOnMismatch() {
        val queueFetchHits = AtomicInteger(0)
        var remoteQueueResponse = json(
            "trackIds" to JSONArray(listOf("s2", "s3")),
            "currentIndex" to 0,
            "positionMs" to 1200L,
            "isPlaying" to false,
            "revision" to 12L,
            "membershipRevision" to 6L
        )
        server.createContext("/api/queue") { ex ->
            queueFetchHits.incrementAndGet()
            val body = remoteQueueResponse.toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        var syncStep = 0
        server.createContext("/api/sync/events") { ex ->
            syncStep++
            val events = if (syncStep == 1) {
                listOf(
                    json(
                        "_tag" to "QueueStateChanged",
                        "cursor" to 21L,
                        "state" to json(
                            "userId" to "u1",
                            "currentIndex" to 1,
                            "positionMs" to 7777L,
                            "isPlaying" to true,
                            "revision" to 13L,
                            "membershipRevision" to 6L,
                            "updatedAtMs" to 2000L
                        )
                    )
                )
            } else {
                listOf(
                    json(
                        "_tag" to "QueueStateChanged",
                        "cursor" to 22L,
                        "state" to json(
                            "userId" to "u1",
                            "currentIndex" to 0,
                            "positionMs" to 900L,
                            "isPlaying" to false,
                            "revision" to 14L,
                            "membershipRevision" to 8L,
                            "updatedAtMs" to 3000L
                        )
                    )
                )
            }
            val body = json(
                "fromCursor" to (19L + syncStep),
                "cursor" to (20L + syncStep),
                "serverMaxCursor" to (20L + syncStep),
                "hasMore" to false,
                "events" to JSONArray(events)
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }

        val lib = testLibrary()
        val remoteEvents = mutableListOf<JSONObject>()
        try {
            lib.prefs.edit().putLong("cursor", 20L).apply()
            lib.onRemoteQueue = { remoteEvents += it }

            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1", "s2")),
                        "currentIndex" to 0,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 10L,
                        "membershipRevision" to 5L
                    )
                ).toString()
            )
            assertEquals(1, remoteEvents.size)
            assertEquals(5L, lib.syncedMembershipRevision)

            // Matching membershipRevision over WS updates queue in place with zero GET /api/queue requests.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueStateUpdated",
                    "state" to json(
                        "userId" to "u1",
                        "currentIndex" to 1,
                        "positionMs" to 5500L,
                        "isPlaying" to true,
                        "revision" to 11L,
                        "membershipRevision" to 5L,
                        "updatedAtMs" to 1000L
                    )
                ).toString()
            )
            assertEquals(0, queueFetchHits.get())
            assertEquals(2, remoteEvents.size)
            val patched = requireNotNull(lib.queue)
            assertEquals(listOf("s1", "s2"), patched.getJSONArray("trackIds").strings())
            assertEquals(1, patched.getInt("currentIndex"))
            assertEquals(5500L, patched.getLong("positionMs"))
            assertTrue(patched.getBoolean("isPlaying"))
            assertEquals(11L, patched.getLong("revision"))
            assertEquals(5L, patched.getLong("membershipRevision"))

            // Duplicate or older revision is ignored without fetching or re-notifying.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueStateUpdated",
                    "state" to json(
                        "userId" to "u1",
                        "currentIndex" to 0,
                        "positionMs" to 100L,
                        "isPlaying" to false,
                        "revision" to 11L,
                        "membershipRevision" to 5L,
                        "updatedAtMs" to 1001L
                    )
                ).toString()
            )
            assertEquals(0, queueFetchHits.get())
            assertEquals(2, remoteEvents.size)

            // Mismatched membershipRevision over WS falls back to GET /api/queue.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueStateUpdated",
                    "state" to json(
                        "userId" to "u1",
                        "currentIndex" to 0,
                        "positionMs" to 1200L,
                        "isPlaying" to false,
                        "revision" to 12L,
                        "membershipRevision" to 6L,
                        "updatedAtMs" to 1500L
                    )
                ).toString()
            )
            val deadline = System.currentTimeMillis() + 5_000L
            while ((queueFetchHits.get() < 1 || lib.syncedMembershipRevision != 6L) &&
                System.currentTimeMillis() < deadline
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1, queueFetchHits.get())
            assertEquals(6L, lib.syncedMembershipRevision)
            assertEquals(listOf("s2", "s3"), lib.syncedMembershipIds)
            assertEquals(listOf("s2", "s3"), lib.queue?.getJSONArray("trackIds")?.strings())
            assertEquals(3, remoteEvents.size)

            // QueueStateChanged in /api/sync/events with matching membershipRevision=6 applies in place (no GET /api/queue).
            lib.syncTracksNow()
            assertEquals(1, queueFetchHits.get())
            assertEquals(4, remoteEvents.size)
            val eventPatched = requireNotNull(lib.queue)
            assertEquals(listOf("s2", "s3"), eventPatched.getJSONArray("trackIds").strings())
            assertEquals(1, eventPatched.getInt("currentIndex"))
            assertEquals(7777L, eventPatched.getLong("positionMs"))
            assertTrue(eventPatched.getBoolean("isPlaying"))
            assertEquals(13L, eventPatched.getLong("revision"))

            // QueueStateChanged with mismatched membershipRevision=8 falls back to GET /api/queue.
            remoteQueueResponse = json(
                "trackIds" to JSONArray(listOf("s3")),
                "currentIndex" to 0,
                "positionMs" to 900L,
                "isPlaying" to false,
                "revision" to 14L,
                "membershipRevision" to 8L
            )
            lib.syncTracksNow()
            assertEquals(2, queueFetchHits.get())
            assertEquals(8L, lib.syncedMembershipRevision)
            assertEquals(listOf("s3"), lib.syncedMembershipIds)
            assertEquals(listOf("s3"), lib.queue?.getJSONArray("trackIds")?.strings())
            assertEquals(5, remoteEvents.size)
        } finally {
            lib.close()
        }
    }

    @Test
    fun legacyPatchQueueStateCompactResponseAndUpcomingAudioRevisionReplacement() = runBlocking {
        setUnmeteredNetwork(true)
        server.createContext("/api/mutations") { ex ->
            val err = "{}".toByteArray()
            ex.sendResponseHeaders(404, err.size.toLong())
            ex.responseBody.use { it.write(err) }
        }
        val patchRequests = mutableListOf<JSONObject>()
        server.createContext("/api/queue/state") { ex ->
            val bodyObj = JSONObject(ex.requestBody.readBytes().decodeToString())
            synchronized(patchRequests) { patchRequests += bodyObj }
            val resp = json(
                "userId" to "u1",
                "currentIndex" to bodyObj.getInt("currentIndex"),
                "positionMs" to bodyObj.getLong("positionMs"),
                "isPlaying" to bodyObj.getBoolean("isPlaying"),
                "revision" to 15L,
                "membershipRevision" to 7L,
                "updatedAtMs" to 4000L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val lib = testLibrary()
        try {
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1", "s2")),
                        "currentIndex" to 0,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 10L,
                        "membershipRevision" to 7L
                    )
                ).toString()
            )
            lib.saveQueue(
                json(
                    "trackIds" to JSONArray(listOf("s1", "s2")),
                    "currentIndex" to 1,
                    "positionMs" to 2500L,
                    "isPlaying" to true
                ),
                true
            )
            val deadline = System.currentTimeMillis() + 5_000L
            while ((synchronized(patchRequests) { patchRequests.size } < 1 || lib.hasPendingQueueMutation()) &&
                System.currentTimeMillis() < deadline
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(1, synchronized(patchRequests) { patchRequests.size })
            assertEquals(7L, lib.syncedMembershipRevision)
        } finally {
            lib.close()
        }

        // Verify reconcileQueueWithCatalog replaces upcoming pre-buffered track on audioRevision change
        // without interrupting current playback.
        val lib2 = testLibrary()
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            val s1 = testSong("s1", bytes = 5L, updated = 1000L)
            val s2Old = testSong("s2", bytes = 5L, updated = 1000L)
            val s3Old = testSong("s3", bytes = 5L, updated = 1000L)
            lib2.songs = listOf(s1, s2Old, s3Old)
            lib2.index = lib2.songs.associateBy { it.id }
            service.attach(lib2)
            service.load(listOf(s1, s2Old, s3Old), index = 0, position = 500L, play = false)
            shadowOf(Looper.getMainLooper()).idle()

            val s2ReAudio = s2Old.copy(title = "Title s2 v2", updated = 2000L, audioUpdated = 2000L)
            val s3MetaOnly = s3Old.copy(title = "Title s3 meta", updated = 2000L, audioUpdated = 1000L)
            lib2.songs = listOf(s1, s2ReAudio, s3MetaOnly)
            lib2.index = lib2.songs.associateBy { it.id }
            service.reconcileQueueWithCatalog()
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(0, service.current)
            assertEquals(3, service.player.mediaItemCount)
            assertEquals("s1", service.player.getMediaItemAt(0).mediaId)
            assertEquals("s2", service.player.getMediaItemAt(1).mediaId)
            assertEquals("Title s2 v2", service.player.getMediaItemAt(1).mediaMetadata.title.toString())
            assertEquals("s3", service.player.getMediaItemAt(2).mediaId)
            assertEquals("Title s3 meta", service.player.getMediaItemAt(2).mediaMetadata.title.toString())
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib2.close()
        }
    }

    @Test
    fun queueMembershipAndRevisionSurviveCheckpointAndColdRestartOnMeteredNetwork() = runBlocking {
        setUnmeteredNetwork(false)
        val queueFetchHits = AtomicInteger(0)
        val received = mutableListOf<JSONObject>()
        server.createContext("/api/queue") { ex ->
            queueFetchHits.incrementAndGet()
            val body = "{}".toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            synchronized(received) { received += env }
            val resp = json(
                "mutationId" to env.getString("mutationId"),
                "applied" to true,
                "cursor" to 10L,
                "queueMembershipRevision" to 7L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }
        server.createContext("/api/sync/events") { ex ->
            val body = json(
                "fromCursor" to 10L,
                "cursor" to 11L,
                "serverMaxCursor" to 11L,
                "hasMore" to false,
                "events" to JSONArray(
                    listOf(
                        json(
                            "_tag" to "QueueStateChanged",
                            "cursor" to 11L,
                            "state" to json(
                                "userId" to "u-cold-queue-rev",
                                "currentIndex" to 1,
                                "positionMs" to 15_000L,
                                "isPlaying" to false,
                                "revision" to 12L,
                                "membershipRevision" to 7L,
                                "updatedAtMs" to 2000L
                            )
                        )
                    )
                )
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }

        val user = "u-cold-queue-rev"
        val s1 = testSong("s1")
        val s2 = testSong("s2")

        // Session 1: Playback loads queue (triggers ReplaceQueue), receives receipt, then checkpoint(false) runs.
        val lib1 = testLibrary(user)
        lib1.songs = listOf(s1, s2)
        lib1.index = lib1.songs.associateBy { it.id }
        lib1.prefs.edit().putLong("cursor", 10L).apply()
        val service1 = Robolectric.buildService(Playback::class.java).create().get()
        try {
            service1.attach(lib1)
            service1.load(listOf(s1, s2), index = 0, position = 0L, play = true)

            val deadline1 = System.currentTimeMillis() + 5_000L
            while ((synchronized(received) { received.size } < 1 || lib1.hasPendingQueueMutation()) &&
                System.currentTimeMillis() < deadline1
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(1, synchronized(received) { received.size })
            val firstMut = synchronized(received) { received[0] }
                .getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("ReplaceQueue", firstMut.getString("_tag"))
            val firstInput = firstMut.getJSONObject("input")
            assertFalse(firstInput.has("membershipRevision"))
            assertFalse(firstInput.has("revision"))
            assertEquals(7L, lib1.syncedMembershipRevision)

            // Stop & pause before running revision-less checkpoint(false); membershipRevision must be preserved.
            service1.player.stop()
            service1.player.pause()
            service1.playing = false
            service1.checkpoint(false)
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(7L, lib1.queue?.optLong("membershipRevision", 0L))
            val persisted1 = JSONObject(requireNotNull(lib1.prefs.getString("queue", null)))
            assertEquals(7L, persisted1.optLong("membershipRevision", 0L))
        } finally {
            service1.releasePlayer()
            service1.onDestroy()
            lib1.close()
        }

        // Session 2 (cold restart on same SharedPreferences): syncedMembershipRevision must be restored.
        val lib2 = testLibrary(user)
        lib2.songs = listOf(s1, s2)
        lib2.index = lib2.songs.associateBy { it.id }
        val service2 = Robolectric.buildService(Playback::class.java).create().get()
        try {
            assertEquals(7L, lib2.syncedMembershipRevision)
            assertEquals(listOf("s1", "s2"), lib2.syncedMembershipIds)
            service2.attach(lib2)
            service2.restore()
            shadowOf(Looper.getMainLooper()).idle()

            // Next publish sends compact UpdatePlaybackState (zero trackIds).
            lib2.saveQueue(
                json(
                    "trackIds" to JSONArray(listOf("s1", "s2")),
                    "currentIndex" to 1,
                    "positionMs" to 4321L,
                    "isPlaying" to false
                ),
                true
            )
            val deadline2 = System.currentTimeMillis() + 5_000L
            while ((synchronized(received) { received.size } < 2 || lib2.hasPendingQueueMutation()) &&
                System.currentTimeMillis() < deadline2
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(2, synchronized(received) { received.size })
            val secondMut = synchronized(received) { received[1] }
                .getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("UpdatePlaybackState", secondMut.getString("_tag"))
            val secondInput = secondMut.getJSONObject("input")
            assertFalse(secondInput.has("trackIds"))
            assertEquals(7L, secondInput.getLong("baseRevision"))

            // Incoming QueueStateChanged with matching membershipRevision=7 applies in place with zero GET /api/queue.
            lib2.syncTracksNow()
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(0, queueFetchHits.get())
            assertEquals(1, lib2.queue?.optInt("currentIndex", -1))
            assertEquals(15_000L, lib2.queue?.optLong("positionMs", -1L))
            assertEquals(12L, lib2.queue?.optLong("revision", 0L))
            assertEquals(7L, lib2.queue?.optLong("membershipRevision", 0L))

            // Revision-less checkpoint(false) after QueueStateChanged preserves both membershipRevision=7 and revision=12.
            service2.checkpoint(false)
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(7L, lib2.queue?.optLong("membershipRevision", 0L))
            assertEquals(12L, lib2.queue?.optLong("revision", 0L))
        } finally {
            service2.releasePlayer()
            service2.onDestroy()
            lib2.close()
        }

        // Session 3 (cold restart after checkpoint): both membershipRevision and revision survive.
        val lib3 = testLibrary(user)
        try {
            assertEquals(7L, lib3.syncedMembershipRevision)
            assertEquals(12L, lib3.queue?.optLong("revision", 0L))
        } finally {
            lib3.close()
        }
    }

    private fun silentWavBytes(durationMs: Int = 5_000, sampleRate: Int = 8_000): ByteArray {
        val numSamples = (sampleRate * durationMs) / 1000
        val dataSize = numSamples * 2
        val totalSize = 44 + dataSize
        val out = ByteArray(totalSize)
        fun putAscii(offset: Int, text: String) {
            text.forEachIndexed { i, ch -> out[offset + i] = ch.code.toByte() }
        }
        fun putIntLE(offset: Int, v: Int) {
            out[offset] = (v and 0xff).toByte()
            out[offset + 1] = ((v ushr 8) and 0xff).toByte()
            out[offset + 2] = ((v ushr 16) and 0xff).toByte()
            out[offset + 3] = ((v ushr 24) and 0xff).toByte()
        }
        fun putShortLE(offset: Int, v: Int) {
            out[offset] = (v and 0xff).toByte()
            out[offset + 1] = ((v ushr 8) and 0xff).toByte()
        }
        putAscii(0, "RIFF")
        putIntLE(4, 36 + dataSize)
        putAscii(8, "WAVE")
        putAscii(12, "fmt ")
        putIntLE(16, 16)
        putShortLE(20, 1) // PCM
        putShortLE(22, 1) // mono
        putIntLE(24, sampleRate)
        putIntLE(28, sampleRate * 2)
        putShortLE(32, 2)
        putShortLE(34, 16)
        putAscii(36, "data")
        putIntLE(40, dataSize)
        return out
    }

    @Test
    fun pausedRemoteQueueStateSeekAlignsPlayheadWithoutEchoingMutation() = runBlocking {
        setUnmeteredNetwork(true)
        val mutationHits = AtomicInteger(0)
        server.createContext("/api/mutations") { ex ->
            mutationHits.incrementAndGet()
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            val resp = json("mutationId" to env.getString("mutationId"), "applied" to true).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val wavBytes = silentWavBytes(durationMs = 5_000)
        val lib = testLibrary()
        val s1 = testSong("s1", bytes = wavBytes.size.toLong())
        val s2 = testSong("s2", bytes = wavBytes.size.toLong())
        lib.file("s1").writeBytes(wavBytes)
        lib.file("s2").writeBytes(wavBytes)
        lib.pins = setOf("s1", "s2")
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            service.attach(lib)
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1", "s2")),
                        "currentIndex" to 0,
                        "positionMs" to 1_000L,
                        "isPlaying" to false,
                        "revision" to 10L,
                        "membershipRevision" to 5L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1_000L, service.player.currentPosition)
            assertFalse(service.playing)

            // Prepare paused player to reach STATE_READY (5s duration) when supported, and apply remote seek.
            service.player.prepare()
            val readyDeadline = System.currentTimeMillis() + 3_000L
            while (service.player.playbackState == Player.STATE_BUFFERING && System.currentTimeMillis() < readyDeadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_READY, service.player.playbackState)
            assertEquals(5_000L, service.player.duration)

            // Remote QueueStateUpdated changes only positionMs while paused: playhead seeks cleanly & revisions stay intact.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueStateUpdated",
                    "state" to json(
                        "userId" to "u1",
                        "currentIndex" to 0,
                        "positionMs" to 3_500L,
                        "isPlaying" to false,
                        "revision" to 11L,
                        "membershipRevision" to 5L,
                        "updatedAtMs" to 3000L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            assertFalse(service.hasPendingPublishForTest())
            assertEquals(3_500L, service.player.currentPosition)
            assertEquals(3_500L, lib.queue?.optLong("positionMs", -1L))
            assertEquals(11L, lib.queue?.optLong("revision", 0L))
            assertEquals(5L, lib.queue?.optLong("membershipRevision", 0L))

            // Remote seek past duration (clamped by STATE_READY player or followed by EVENT_POSITION_DISCONTINUITY)
            // must not schedule publishJob or echo UpdatePlaybackState past the 1500ms debounce.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueStateUpdated",
                    "state" to json(
                        "userId" to "u1",
                        "currentIndex" to 0,
                        "positionMs" to 99_000L,
                        "isPlaying" to false,
                        "revision" to 12L,
                        "membershipRevision" to 5L,
                        "updatedAtMs" to 4000L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            assertFalse(service.hasPendingPublishForTest())
            val expectedClampedPos = service.player.currentPosition.coerceAtLeast(0L)
            assertTrue("Expected clamped position near 5000ms, got $expectedClampedPos", expectedClampedPos in 4_000L..5_000L)
            assertEquals(expectedClampedPos, lib.queue?.optLong("positionMs", -1L))
            assertEquals(12L, lib.queue?.optLong("revision", 0L))

            // Even if a listener fires EVENT_POSITION_DISCONTINUITY at the settled position, debounce must not echo.
            service.onEvents(
                service.player,
                Player.Events(FlagSet.Builder().add(Player.EVENT_POSITION_DISCONTINUITY).build())
            )
            shadowOf(Looper.getMainLooper()).idleFor(1_650L, TimeUnit.MILLISECONDS)
            shadowOf(Looper.getMainLooper()).idle()
            lib.flushNow()
            assertEquals(0, mutationHits.get())

            // While buffering (playing == true && !player.isPlaying), incoming remote queue must NOT clobber playback.
            service.playing = true
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s2")),
                        "currentIndex" to 0,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 13L,
                        "membershipRevision" to 6L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(listOf(s1, s2), service.queue)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun activeLocalDebouncedSeekIgnoresIncomingRemoteQueueAndPublishesLocalPosition() = runBlocking {
        setUnmeteredNetwork(true)
        val received = mutableListOf<JSONObject>()
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            synchronized(received) { received += env }
            val resp = json(
                "mutationId" to env.getString("mutationId"),
                "applied" to true,
                "cursor" to 15L,
                "queueRevision" to 11L,
                "queueMembershipRevision" to 5L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val wavBytes = silentWavBytes(durationMs = 20_000)
        val lib = testLibrary()
        val s1 = testSong("s1", bytes = wavBytes.size.toLong())
        val s2 = testSong("s2", bytes = wavBytes.size.toLong())
        lib.file("s1").writeBytes(wavBytes)
        lib.file("s2").writeBytes(wavBytes)
        lib.pins = setOf("s1", "s2")
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            service.attach(lib)
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1", "s2")),
                        "currentIndex" to 0,
                        "positionMs" to 1_000L,
                        "isPlaying" to false,
                        "revision" to 10L,
                        "membershipRevision" to 5L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()

            // Simulate active local seek scheduling the 1500ms debounced publishJob.
            service.player.prepare()
            val readyDeadline = System.currentTimeMillis() + 3_000L
            while (service.player.playbackState == Player.STATE_BUFFERING && System.currentTimeMillis() < readyDeadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            service.player.seekTo(12_000L)
            service.onEvents(
                service.player,
                Player.Events(FlagSet.Builder().add(Player.EVENT_POSITION_DISCONTINUITY).build())
            )
            assertTrue(service.hasPendingPublishForTest())
            assertEquals(12_000L, service.player.currentPosition)

            // Incoming remote queue event during active debounce must not cancel publishJob or yank playhead back.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueStateUpdated",
                    "state" to json(
                        "userId" to "u1",
                        "currentIndex" to 0,
                        "positionMs" to 2_000L,
                        "isPlaying" to false,
                        "revision" to 11L,
                        "membershipRevision" to 5L,
                        "updatedAtMs" to 3000L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue(service.hasPendingPublishForTest())
            assertEquals(12_000L, service.player.currentPosition)

            // After debounce expires, the local seek is published.
            shadowOf(Looper.getMainLooper()).idleFor(1_650L, TimeUnit.MILLISECONDS)
            val mutDeadline = System.currentTimeMillis() + 5_000L
            while ((synchronized(received) { received.size } < 1 || lib.hasPendingQueueMutation()) &&
                System.currentTimeMillis() < mutDeadline
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertFalse(service.hasPendingPublishForTest())
            val muts = synchronized(received) { received.toList() }
            assertEquals(1, muts.size)
            val mut = muts.single().getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("UpdatePlaybackState", mut.getString("_tag"))
            assertEquals(12_000L, mut.getJSONObject("input").getLong("positionMs"))
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun mutationReceiptQueueRevisionBlocksStaleHelloWhileConflictForcesReconcile() = runBlocking {
        setUnmeteredNetwork(true)
        var rejectNextWithConflict = false
        val received = mutableListOf<JSONObject>()
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            synchronized(received) { received += env }
            val resp = if (rejectNextWithConflict) {
                rejectNextWithConflict = false
                json(
                    "mutationId" to env.getString("mutationId"),
                    "applied" to false,
                    "cursor" to 20L,
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1", "s2")),
                        "currentIndex" to 1,
                        "positionMs" to 3_000L,
                        "isPlaying" to false,
                        "revision" to 6L,
                        "membershipRevision" to 7L
                    )
                )
            } else {
                json(
                    "mutationId" to env.getString("mutationId"),
                    "applied" to true,
                    "cursor" to 10L,
                    "queueRevision" to 8L,
                    "queueMembershipRevision" to 7L
                )
            }.toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val user = "u-receipt-queue-rev"
        val s1 = testSong("s1")
        val s2 = testSong("s2")
        val lib = testLibrary(user)
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            service.attach(lib)
            val initial = json(
                "trackIds" to JSONArray(listOf("s1", "s2")),
                "currentIndex" to 0,
                "positionMs" to 20_000L,
                "isPlaying" to false
            )
            lib.saveQueue(initial, true)
            val deadline = System.currentTimeMillis() + 5_000L
            while ((synchronized(received) { received.size } < 1 || lib.hasPendingQueueMutation()) &&
                System.currentTimeMillis() < deadline
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()

            // MutationReceipt with queueRevision=8 (no queue field) advances and persists currentQueueRevision.
            assertEquals(8L, lib.currentQueueRevision)
            assertEquals(7L, lib.syncedMembershipRevision)
            assertEquals(8L, lib.queue?.optLong("revision", 0L))
            assertEquals(8L, JSONObject(requireNotNull(lib.prefs.getString("queue", null))).optLong("revision", 0L))

            // Local paused checkpoint at 45_000L preserves revision=8.
            service.load(listOf(s1, s2), index = 0, position = 45_000L, play = false)
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(45_000L, service.player.currentPosition)
            assertEquals(8L, lib.queue?.optLong("revision", 0L))

            // Subsequent WS Hello at revision=8 (stale position 1_000L) must NOT rewind paused playback.
            lib.handleWsMessage(
                json(
                    "_tag" to "Hello",
                    "syncCursor" to 10L,
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1", "s2")),
                        "currentIndex" to 0,
                        "positionMs" to 1_000L,
                        "isPlaying" to false,
                        "revision" to 8L,
                        "membershipRevision" to 7L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(45_000L, service.player.currentPosition)
            assertEquals(45_000L, lib.queue?.optLong("positionMs", -1L))

            // Cold restart restores currentQueueRevision=8 and still ignores stale Hello at revision=8.
            service.releasePlayer()
            service.onDestroy()
            lib.close()

            val restartedLib = testLibrary(user)
            restartedLib.songs = listOf(s1, s2)
            restartedLib.index = restartedLib.songs.associateBy { it.id }
            val restartedService = Robolectric.buildService(Playback::class.java).create().get()
            try {
                assertEquals(8L, restartedLib.currentQueueRevision)
                restartedService.attach(restartedLib)
                restartedService.restore()
                shadowOf(Looper.getMainLooper()).idle()
                assertEquals(45_000L, restartedService.player.currentPosition)

                restartedLib.handleWsMessage(
                    json(
                        "_tag" to "Hello",
                        "syncCursor" to 10L,
                        "queue" to json(
                            "trackIds" to JSONArray(listOf("s1", "s2")),
                            "currentIndex" to 0,
                            "positionMs" to 1_000L,
                            "isPlaying" to false,
                            "revision" to 8L,
                            "membershipRevision" to 7L
                        )
                    ).toString()
                )
                shadowOf(Looper.getMainLooper()).idle()
                assertEquals(45_000L, restartedService.player.currentPosition)

                // Conflict reconciliation (applied=false) passes force=true and applies even when server revision <= 8.
                rejectNextWithConflict = true
                restartedLib.saveQueue(
                    json(
                        "trackIds" to JSONArray(listOf("s1", "s2")),
                        "currentIndex" to 0,
                        "positionMs" to 46_000L,
                        "isPlaying" to false
                    ),
                    true
                )
                val conflictDeadline = System.currentTimeMillis() + 5_000L
                while ((restartedLib.hasPendingQueueMutation() || restartedLib.currentQueueRevision != 6L) &&
                    System.currentTimeMillis() < conflictDeadline
                ) {
                    shadowOf(Looper.getMainLooper()).idle()
                    Thread.sleep(10)
                }
                shadowOf(Looper.getMainLooper()).idle()
                assertEquals(6L, restartedLib.currentQueueRevision)
                assertEquals(1, restartedService.current)
                assertEquals(3_000L, restartedService.player.currentPosition)
            } finally {
                restartedService.releasePlayer()
                restartedService.onDestroy()
                restartedLib.close()
            }
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun pausedRemoteTrackChangeAndCatalogReconcileStopPlayerWithoutStreaming() = runBlocking {
        setUnmeteredNetwork(true)
        val s2StreamHits = AtomicInteger(0)
        val s3StreamHits = AtomicInteger(0)
        val wavBytes = silentWavBytes(durationMs = 5_000)
        server.createContext("/api/tracks/s2/stream") { ex ->
            s2StreamHits.incrementAndGet()
            ex.sendResponseHeaders(200, wavBytes.size.toLong())
            ex.responseBody.use { it.write(wavBytes) }
        }
        server.createContext("/api/tracks/s3/stream") { ex ->
            s3StreamHits.incrementAndGet()
            ex.sendResponseHeaders(200, wavBytes.size.toLong())
            ex.responseBody.use { it.write(wavBytes) }
        }

        val lib = testLibrary()
        val s1 = testSong("s1", bytes = wavBytes.size.toLong())
        val s2 = testSong("s2", bytes = wavBytes.size.toLong())
        val s3 = testSong("s3", bytes = wavBytes.size.toLong())
        lib.file("s1").writeBytes(wavBytes)
        lib.pins = setOf("s1")
        lib.songs = listOf(s1, s2, s3)
        lib.index = lib.songs.associateBy { it.id }

        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            service.attach(lib)
            service.load(listOf(s1), index = 0, position = 1_000L, play = false)
            service.player.prepare()
            val readyDeadline = System.currentTimeMillis() + 3_000L
            while (service.player.playbackState != Player.STATE_READY && System.currentTimeMillis() < readyDeadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_READY, service.player.playbackState)
            assertFalse(service.playing)

            // Remote track change while paused in STATE_READY must stop to STATE_IDLE without fetching s2.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s2")),
                        "currentIndex" to 0,
                        "positionMs" to 2_500L,
                        "isPlaying" to false,
                        "revision" to 2L,
                        "membershipRevision" to 2L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(50)
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_IDLE, service.player.playbackState)
            assertFalse(service.playing)
            assertEquals(0, service.player.currentMediaItemIndex)
            assertEquals(2_500L, service.player.currentPosition)
            assertEquals(0, s2StreamHits.get())

            // Calling toggle() prepares and streams s2.
            service.toggle()
            val playDeadline = System.currentTimeMillis() + 3_000L
            while (s2StreamHits.get() == 0 && System.currentTimeMillis() < playDeadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            assertTrue("Expected toggle() to start streaming s2", s2StreamHits.get() > 0)

            // Re-prepare pinned s1 + s3 paused in STATE_READY, then drop s1 from catalog so reconcileQueueWithCatalog replaces with s3.
            service.load(listOf(s1, s3), index = 0, position = 500L, play = false)
            service.player.pause()
            service.player.prepare()
            val readyDeadline2 = System.currentTimeMillis() + 3_000L
            while (service.player.playbackState != Player.STATE_READY && System.currentTimeMillis() < readyDeadline2) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_READY, service.player.playbackState)

            lib.songs = listOf(s3)
            lib.index = mapOf(s3.id to s3)
            lib.pins = emptySet()
            s3StreamHits.set(0)
            service.reconcileQueueWithCatalog()
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(50)
            shadowOf(Looper.getMainLooper()).idle()

            assertEquals(Player.STATE_IDLE, service.player.playbackState)
            assertEquals(listOf(s3), service.queue)
            assertEquals(0, s3StreamHits.get())
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun remoteEmptyQueueClearResetsLastPublishedSignatureSoReaddingSameTrackPublishes() = runBlocking {
        setUnmeteredNetwork(true)
        val received = mutableListOf<JSONObject>()
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            synchronized(received) { received += env }
            val resp = json(
                "mutationId" to env.getString("mutationId"),
                "applied" to true,
                "cursor" to 20L,
                "queueRevision" to 4L,
                "queueMembershipRevision" to 4L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val lib = testLibrary()
        val s1 = testSong("s1")
        lib.songs = listOf(s1)
        lib.index = mapOf(s1.id to s1)
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            service.attach(lib)
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1")),
                        "currentIndex" to 0,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 2L,
                        "membershipRevision" to 2L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(listOf(s1), service.queue)

            // Remote clears the paused queue.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(),
                        "currentIndex" to -1,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 3L,
                        "membershipRevision" to 3L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue(service.queue.isEmpty())
            assertEquals(-1, service.current)
            assertEquals(-1, service.recorded)
            assertEquals(0L, service.resolvedDurationMs)

            // Immediately adding the previously paused single track via next(s1) must publish ReplaceQueue.
            service.next(s1)
            shadowOf(Looper.getMainLooper()).idleFor(1_650L, TimeUnit.MILLISECONDS)
            val deadline = System.currentTimeMillis() + 5_000L
            while ((synchronized(received) { received.size } < 1 || lib.hasPendingQueueMutation()) &&
                System.currentTimeMillis() < deadline
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()

            val muts = synchronized(received) { received.toList() }
            assertEquals(1, muts.size)
            val queueMut = muts.single().getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("ReplaceQueue", queueMut.getString("_tag"))
            assertEquals(listOf("s1"), queueMut.getJSONObject("input").getJSONArray("trackIds").strings())
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun persistSyncedQueueRevisionsNeverDowngradesHigherRevision() = runBlocking {
        setUnmeteredNetwork(true)
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            val resp = json(
                "mutationId" to env.getString("mutationId"),
                "applied" to true,
                "cursor" to 10L,
                "queueRevision" to 8L,
                "queueMembershipRevision" to 7L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val lib = testLibrary()
        val s1 = testSong("s1")
        val s2 = testSong("s2")
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }
        try {
            lib.saveQueue(
                json(
                    "trackIds" to JSONArray(listOf("s1", "s2")),
                    "currentIndex" to 0,
                    "positionMs" to 1_000L,
                    "isPlaying" to false
                ),
                publish = true
            )
            val deadline = System.currentTimeMillis() + 5_000L
            while ((lib.hasPendingQueueMutation() || lib.currentQueueRevision != 8L) &&
                System.currentTimeMillis() < deadline
            ) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(8L, lib.currentQueueRevision)
            assertEquals(7L, lib.syncedMembershipRevision)

            // Queue a Main.immediate update captured at revision=8 from IO before a WS revision=9 arrives.
            val epoch = lib.localQueueEpoch
            withContext(Dispatchers.IO) {
                lib.persistSyncedQueueRevisions(epoch)
            }

            // Before the queued Main.immediate coroutine runs, WS advances queue to revision=9.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueStateUpdated",
                    "state" to json(
                        "userId" to "u1",
                        "currentIndex" to 1,
                        "positionMs" to 3_000L,
                        "isPlaying" to false,
                        "revision" to 9L,
                        "membershipRevision" to 7L,
                        "updatedAtMs" to 4000L
                    )
                ).toString()
            )
            assertEquals(9L, lib.currentQueueRevision)
            assertEquals(9L, lib.queue?.optLong("revision", 0L))
            assertEquals(9L, JSONObject(requireNotNull(lib.prefs.getString("queue", null))).optLong("revision", 0L))

            // Drain the delayed Main.immediate coroutine; revision must stay 9 and never downgrade to 8.
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(9L, lib.currentQueueRevision)
            assertEquals(9L, lib.queue?.optLong("revision", 0L))
            assertEquals(9L, JSONObject(requireNotNull(lib.prefs.getString("queue", null))).optLong("revision", 0L))
        } finally {
            lib.close()
        }
    }

    @Test
    fun saveQueueSynchronouslyMarksPendingBeforeIoRunsAndBlocksRemoteWsQueue() = runBlocking {
        setUnmeteredNetwork(true)
        val mutationStarted = CountDownLatch(1)
        val allowMutationFinish = CountDownLatch(1)
        server.createContext("/api/mutations") { ex ->
            val env = JSONObject(ex.requestBody.readBytes().decodeToString())
            mutationStarted.countDown()
            allowMutationFinish.await(5, TimeUnit.SECONDS)
            val resp = json(
                "mutationId" to env.getString("mutationId"),
                "applied" to true,
                "cursor" to 30L,
                "queueRevision" to 10L,
                "queueMembershipRevision" to 10L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val lib = testLibrary()
        val s1 = testSong("s1")
        val s2 = testSong("s2")
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }
        try {
            lib.saveQueue(
                json(
                    "trackIds" to JSONArray(listOf("s1")),
                    "currentIndex" to 0,
                    "positionMs" to 500L,
                    "isPlaying" to false
                ),
                publish = true
            )

            // Synchronously on calling thread before io runs enqueueAndFlush: pending flags must already be true.
            assertTrue(lib.hasPendingQueueMutation())
            assertTrue(lib.hasPendingReplaceQueue())

            // Any WS Hello or QueueUpdated arriving right now must be blocked and not clobber ["s1"].
            lib.handleWsMessage(
                json(
                    "_tag" to "Hello",
                    "syncCursor" to 0L,
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s2")),
                        "currentIndex" to 0,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 99L,
                        "membershipRevision" to 99L
                    )
                ).toString()
            )
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s2")),
                        "currentIndex" to 0,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 100L,
                        "membershipRevision" to 100L
                    )
                ).toString()
            )
            assertEquals(listOf("s1"), lib.queue?.optJSONArray("trackIds")?.strings())

            // Once io has inserted into SQLite and is flushing over HTTP, pending remains true until flush finishes.
            assertTrue(mutationStarted.await(5, TimeUnit.SECONDS))
            assertTrue(lib.hasPendingQueueMutation())
            assertTrue(lib.hasPendingReplaceQueue())

            allowMutationFinish.countDown()
            val deadline = System.currentTimeMillis() + 5_000L
            while (lib.hasPendingQueueMutation() && System.currentTimeMillis() < deadline) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()

            assertFalse(lib.hasPendingQueueMutation())
            assertFalse(lib.hasPendingReplaceQueue())
            assertEquals(listOf("s1"), lib.queue?.optJSONArray("trackIds")?.strings())
            assertEquals(10L, lib.currentQueueRevision)
        } finally {
            allowMutationFinish.countDown()
            lib.close()
        }
    }

    @Test
    fun loadPlayFromPausedStateReadyEmitsSingleReplaceQueueAndPauseBeforeStopClearsPlayWhenReady() = runBlocking {
        setUnmeteredNetwork(true)
        val wavBytes = silentWavBytes(durationMs = 5_000)
        val received = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
        server.createContext("/api/mutations") { ex ->
            val body = ex.requestBody.readBytes().toString(Charsets.UTF_8)
            val env = JSONObject(body)
            received.add(env)
            val rev = received.size.toLong()
            val resp = json(
                "mutationId" to env.getString("mutationId"),
                "applied" to true,
                "cursor" to rev,
                "queueRevision" to rev,
                "queueMembershipRevision" to rev
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val lib = testLibrary()
        val s1 = testSong("s1", bytes = wavBytes.size.toLong())
        val s2 = testSong("s2", bytes = wavBytes.size.toLong())
        lib.file("s1").writeBytes(wavBytes)
        lib.file("s2").writeBytes(wavBytes)
        lib.pins = setOf("s1", "s2")
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }

        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            service.attach(lib)
            service.load(listOf(s1), index = 0, position = 0L, play = false)
            service.player.prepare()
            val readyDeadline = System.currentTimeMillis() + 3_000L
            while (service.player.playbackState != Player.STATE_READY && System.currentTimeMillis() < readyDeadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_READY, service.player.playbackState)
            received.clear()

            // Tapping a new track from paused STATE_READY must emit only one ReplaceQueue (isPlaying = true).
            service.load(listOf(s2), index = 0, position = 0L, play = true)
            val deadline = System.currentTimeMillis() + 3_000L
            while ((received.isEmpty() || lib.hasPendingQueueMutation()) && System.currentTimeMillis() < deadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(50)
            shadowOf(Looper.getMainLooper()).idle()
            val queueMuts = received.filter { it.getJSONObject("mutation").getString("_tag") == "Queue" }
            assertEquals(1, queueMuts.size)
            val mut = queueMuts[0].getJSONObject("mutation").getJSONObject("mutation")
            assertEquals("ReplaceQueue", mut.getString("_tag"))
            assertTrue(mut.getJSONObject("input").getBoolean("isPlaying"))

            // clearQueue while playWhenReady is true must clear playWhenReady and playing in STATE_IDLE.
            service.clearQueue()
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_IDLE, service.player.playbackState)
            assertFalse(service.player.playWhenReady)
            assertFalse(service.playing)
        } finally {
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun flushUnappliedReceiptSkipsStaleReconcileWhenNewerMutationEnqueued() = runBlocking {
        setUnmeteredNetwork(true)
        val firstStarted = CountDownLatch(1)
        val allowFirstFinish = CountDownLatch(1)
        val queueFetches = AtomicInteger(0)
        server.createContext("/api/queue") { ex ->
            queueFetches.incrementAndGet()
            val resp = json(
                "trackIds" to JSONArray(listOf("s1")),
                "currentIndex" to 0,
                "positionMs" to 0L,
                "isPlaying" to false,
                "revision" to 6L,
                "membershipRevision" to 6L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }
        server.createContext("/api/mutations") { ex ->
            val body = ex.requestBody.readBytes().toString(Charsets.UTF_8)
            val env = JSONObject(body)
            val tag = env.getJSONObject("mutation").getJSONObject("mutation").getString("_tag")
            val resp = if (tag == "UpdatePlaybackState") {
                firstStarted.countDown()
                allowFirstFinish.await(5, TimeUnit.SECONDS)
                json(
                    "mutationId" to env.getString("mutationId"),
                    "applied" to false,
                    "cursor" to 6L,
                    "queueRevision" to 6L,
                    "queueMembershipRevision" to 6L
                )
            } else {
                json(
                    "mutationId" to env.getString("mutationId"),
                    "applied" to true,
                    "cursor" to 7L,
                    "queueRevision" to 7L,
                    "queueMembershipRevision" to 7L
                )
            }.toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val lib = testLibrary()
        val s1 = testSong("s1")
        val s2 = testSong("s2")
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }
        try {
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1")),
                        "currentIndex" to 0,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 5L,
                        "membershipRevision" to 5L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            // First publish sends compact UpdatePlaybackState (epoch 1) and stalls in HTTP.
            lib.saveQueue(
                json("trackIds" to JSONArray(listOf("s1")), "currentIndex" to 0, "positionMs" to 1_000L, "isPlaying" to false),
                publish = true
            )
            assertTrue(firstStarted.await(5, TimeUnit.SECONDS))

            // While first is in flight, user replaces queue with ["s2"] (epoch 2).
            lib.saveQueue(
                json("trackIds" to JSONArray(listOf("s2")), "currentIndex" to 0, "positionMs" to 0L, "isPlaying" to true),
                publish = true
            )
            allowFirstFinish.countDown()

            val deadline = System.currentTimeMillis() + 5_000L
            while (lib.hasPendingQueueMutation() && System.currentTimeMillis() < deadline) {
                shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(50)
            shadowOf(Looper.getMainLooper()).idle()

            // Newer ReplaceQueue(["s2"]) at revision 7 must win without stale reconcile or /api/queue fetch.
            assertEquals(listOf("s2"), lib.queue?.optJSONArray("trackIds")?.strings())
            assertEquals(7L, lib.currentQueueRevision)
            assertEquals(0, queueFetches.get())
        } finally {
            allowFirstFinish.countDown()
            lib.close()
        }
    }

    @Test
    fun remoteSeekFromStateEndedStaysPausedAndAdvancesSeekEpochAndGoEmitsSingleMutation() = runBlocking {
        setUnmeteredNetwork(true)
        val wavBytes = silentWavBytes(durationMs = 5_000)
        val received = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
        server.createContext("/api/mutations") { ex ->
            val body = ex.requestBody.readBytes().toString(Charsets.UTF_8)
            val env = JSONObject(body)
            received.add(env)
            val rev = received.size.toLong() + 10L
            val resp = json(
                "mutationId" to env.getString("mutationId"),
                "applied" to true,
                "cursor" to rev,
                "queueRevision" to rev,
                "queueMembershipRevision" to 10L
            ).toString().toByteArray()
            ex.sendResponseHeaders(200, resp.size.toLong())
            ex.responseBody.use { it.write(resp) }
        }

        val lib = testLibrary()
        val s1 = testSong("s1", bytes = wavBytes.size.toLong())
        val s2 = testSong("s2", bytes = wavBytes.size.toLong())
        lib.file("s1").writeBytes(wavBytes)
        lib.file("s2").writeBytes(wavBytes)
        lib.pins = setOf("s1", "s2")
        lib.songs = listOf(s1, s2)
        lib.index = lib.songs.associateBy { it.id }

        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            service.attach(lib)
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueUpdated",
                    "queue" to json(
                        "trackIds" to JSONArray(listOf("s1", "s2")),
                        "currentIndex" to 0,
                        "positionMs" to 0L,
                        "isPlaying" to false,
                        "revision" to 10L,
                        "membershipRevision" to 10L
                    )
                ).toString()
            )
            shadowOf(Looper.getMainLooper()).idle()
            // Prepare paused in STATE_READY at 0ms.
            service.player.prepare()
            val readyDeadline = System.currentTimeMillis() + 3_000L
            while (service.player.playbackState != Player.STATE_READY && System.currentTimeMillis() < readyDeadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(Player.STATE_READY, service.player.playbackState)
            received.clear()

            val epochBefore = service.seekEpoch
            // Remote same-track paused seek to 2500ms must pause, seek, bump seekEpoch, and not echo.
            lib.handleWsMessage(
                json(
                    "_tag" to "QueueStateUpdated",
                    "state" to json(
                        "userId" to "usr_danie",
                        "currentIndex" to 0,
                        "positionMs" to 2_500L,
                        "isPlaying" to false,
                        "revision" to 25L,
                        "membershipRevision" to 10L,
                        "updatedAtMs" to 1_796_880_000_000L
                    )
                ).toString()
            )
            val seekDeadline = System.currentTimeMillis() + 3_000L
            while (service.seekEpoch <= epochBefore && System.currentTimeMillis() < seekDeadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertFalse(service.player.playWhenReady)
            assertFalse(service.playing)
            assertTrue(service.seekEpoch > epochBefore)
            assertEquals(2_500L, service.player.currentPosition)
            assertEquals(0, received.count { it.getJSONObject("mutation").getString("_tag") == "Queue" })

            // go(1) from paused STATE_READY must emit only one Queue mutation (isPlaying = true).
            service.go(1)
            val goDeadline = System.currentTimeMillis() + 3_000L
            while ((received.none { it.getJSONObject("mutation").getString("_tag") == "Queue" } || lib.hasPendingQueueMutation()) && System.currentTimeMillis() < goDeadline) {
                shadowOf(Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                Thread.sleep(10)
            }
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(50)
            shadowOf(Looper.getMainLooper()).idle()
            val queueMuts = received.filter { it.getJSONObject("mutation").getString("_tag") == "Queue" }
            assertEquals(1, queueMuts.size)
            val mut = queueMuts[0].getJSONObject("mutation").getJSONObject("mutation")
            assertTrue(mut.getJSONObject("input").getBoolean("isPlaying"))
            assertEquals(1, mut.getJSONObject("input").getInt("currentIndex"))
        } finally {
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun offlinePolicyDesiredPinsAndRubberBandClampWorkAsExpected() {
        val index = listOf("a", "b", "c", "d").associateWith { testSong(it) }
        val favorites = setOf("a", "c", "missing")
        val history = listOf("d", "b", "c", "missing")
        assertEquals(emptySet<String>(), desiredPolicyPinIds(OfflinePolicy.Custom, index, favorites, history))
        assertEquals(setOf("a", "c"), desiredPolicyPinIds(OfflinePolicy.Favorites, index, favorites, history))
        assertEquals(setOf("d", "b"), desiredPolicyPinIds(OfflinePolicy.Recent, index, favorites, history, recentLimit = 2))
        assertEquals(
            setOf("a", "c", "d", "b"),
            desiredPolicyPinIds(OfflinePolicy.FavoritesAndRecent, index, favorites, history, recentLimit = 2)
        )
        assertEquals(OfflinePolicy.FavoritesAndRecent, OfflinePolicy.fromId("favorites_recent"))
        assertEquals(OfflinePolicy.Custom, OfflinePolicy.fromId("unknown"))

        val clamped = rubberBand(500f, 52f)
        assertTrue("Expected rubberBand to cap travel below maxTravel", clamped in 40f..52f)
        assertTrue("Expected negative rubberBand to preserve sign", rubberBand(-500f, 52f) in -52f..-40f)
        assertEquals(0f, rubberBand(0f, 52f))
    }

    @Test
    fun playbackErrorClassificationAndAutoRetryBackoff() {
        val spec = androidx.media3.datasource.DataSpec(android.net.Uri.parse("https://grace.example/api/tracks/t1/stream"))
        fun httpError(code: Int): androidx.media3.common.PlaybackException {
            val cause = androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException(
                code, "HTTP $code", null, emptyMap(), spec, ByteArray(0)
            )
            return androidx.media3.common.PlaybackException(
                "HTTP $code", cause, androidx.media3.common.PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS
            )
        }
        val netError = androidx.media3.common.PlaybackException(
            "Network drop", null, androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED
        )

        assertEquals(PlaybackErrorKind.Auth, classifyPlaybackError(httpError(401)))
        assertEquals(PlaybackErrorKind.Auth, classifyPlaybackError(httpError(403)))
        assertEquals(PlaybackErrorKind.Unavailable, classifyPlaybackError(httpError(404)))
        assertEquals(PlaybackErrorKind.Unavailable, classifyPlaybackError(httpError(410)))
        assertEquals(PlaybackErrorKind.Transient, classifyPlaybackError(httpError(502)))
        assertEquals(PlaybackErrorKind.Transient, classifyPlaybackError(netError))

        assertEquals(500L, playbackRetryDelayMs(PlaybackErrorKind.Transient, 0))
        assertEquals(1_500L, playbackRetryDelayMs(PlaybackErrorKind.Transient, 1))
        assertEquals(8_000L, playbackRetryDelayMs(PlaybackErrorKind.Transient, PLAYBACK_RETRY_DELAYS_MS.lastIndex))
        assertNull(playbackRetryDelayMs(PlaybackErrorKind.Transient, PLAYBACK_RETRY_DELAYS_MS.size))
        assertNull(playbackRetryDelayMs(PlaybackErrorKind.Auth, 0))
        assertNull(playbackRetryDelayMs(PlaybackErrorKind.Unavailable, 0))

        val barsA = generateWaveformBars("trk_1:240000", 64)
        val barsA2 = generateWaveformBars("trk_1:240000", 64)
        val barsB = generateWaveformBars("trk_2:240000", 64)
        assertEquals(64, barsA.size)
        assertTrue(barsA.contentEquals(barsA2))
        assertFalse(barsA.contentEquals(barsB))
        assertTrue(barsA.all { it in 0.16f..1f })

        val filter = ScrubFilter(initialX = 200f, initialUptimeMs = 0L, holdSlopPx = 9f)
        // Stationary capacitive jitter inside 9px deadband must not move outputX.
        assertEquals(200f, filter.update(204f, 8L), 0.001f)
        assertEquals(200f, filter.update(196f, 16L), 0.001f)
        // Deliberate drag beyond deadband tracks smoothly.
        assertEquals(230f, filter.update(230f, 24L), 0.001f)
        val tracked = filter.update(260f, 32L)
        assertTrue("Expected smooth tracking toward 260f, got $tracked", tracked in 248f..260f)
        // Holding still at destination for >75ms re-engages deadband.
        val settled = filter.update(tracked, 120L)
        assertEquals(settled, filter.update(settled + 4f, 128L), 0.001f)
        assertEquals(settled, filter.update(settled - 4f, 136L), 0.001f)
    }

    @Test
    fun artRequestSupports1024TierAndLegacyPinnedCoverFallback() {
        val lib = testLibrary()
        try {
            assertEquals(128, normalizeCoverWidth(64))
            assertEquals(128, normalizeCoverWidth(128))
            assertEquals(256, normalizeCoverWidth(200))
            assertEquals(512, normalizeCoverWidth(512))
            assertEquals(1024, normalizeCoverWidth(768))
            assertEquals(1024, normalizeCoverWidth(1024))

            val s = testSong("t1").copy(cover = "cov-hi")
            val req = artRequest(lib, s, 1024)
            assertTrue(req.data.toString().endsWith("/api/covers/cov-hi?w=1024"))
            assertEquals("${lib.account}:cov-hi:1024", req.memoryCacheKey)
            assertEquals("${lib.account}:cov-hi:1024", req.diskCacheKey)

            // Legacy 512px .cover file is used only while offline; online requests crisp 1024px from server.
            lib.legacyPinnedCoverFile("cov-hi").writeBytes("old512".toByteArray())
            lib.legacyPinnedCovers = setOf("cov-hi")
            lib.networkAvailable = true
            assertTrue(lib.cover(s, 1024).endsWith("/api/covers/cov-hi?w=1024"))
            lib.networkAvailable = false
            assertTrue(lib.cover(s, 1024).startsWith("file://"))

            // Once upgraded to .cover1024, file URI is preferred even while online.
            lib.pinnedCoverFile("cov-hi").writeBytes("new1024".toByteArray())
            lib.pinnedCovers = setOf("cov-hi")
            lib.networkAvailable = true
            assertTrue(lib.cover(s, 1024).startsWith("file://"))
            assertTrue(lib.cover(s, 1024).endsWith(".cover1024"))
        } finally {
            lib.close()
        }
    }

    @Test
    fun artRequestRetryKeyProducesDistinctCoilRequests() {
        val lib = testLibrary()
        try {
            val s = testSong("t1").copy(cover = "cov123")
            val req0 = artRequest(lib, s, 512, retryKey = 0)
            val req0Again = artRequest(lib, s, 512, retryKey = 0)
            val req1 = artRequest(lib, s, 512, retryKey = 1)
            assertEquals(req0, req0Again)
            assertNotEquals(req0, req1)
            assertEquals(req0.memoryCacheKey, req1.memoryCacheKey)
            assertEquals(req0.diskCacheKey, req1.diskCacheKey)
            val before = lib.artRetryEpoch
            lib.retryArt()
            assertEquals(before + 1, lib.artRetryEpoch)
        } finally {
            lib.close()
        }
    }

    @Test
    fun saveMemoryBeforeLoadingStillFetchesExistingMemories() = runBlocking {
        val stored = mutableListOf(
            json(
                "id" to "mem_existing",
                "userId" to "usr_danie",
                "trackId" to "t1",
                "recognizedTitle" to "Existing Song",
                "recognizedArtist" to "Existing Artist",
                "heardAtMs" to 1_700_000_000_000L,
                "placeLabel" to "Cafe",
                "note" to "Earlier note",
                "source" to "playback"
            )
        )
        server.createContext("/api/memories") { ex ->
            if (ex.requestMethod == "POST") {
                val created = json(
                    "id" to "mem_new",
                    "userId" to "usr_danie",
                    "trackId" to "t2",
                    "recognizedTitle" to "New Song",
                    "recognizedArtist" to "New Artist",
                    "heardAtMs" to 1_700_000_001_000L,
                    "placeLabel" to "Saigon",
                    "note" to "Fresh note",
                    "source" to "playback"
                )
                stored.add(0, created)
                val body = created.toString().toByteArray()
                ex.sendResponseHeaders(201, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            } else {
                val arr = JSONArray().apply { stored.forEach(::put) }
                val body = json("memories" to arr).toString().toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
        }
        val lib = testLibrary("memories-before-load")
        try {
            val saved = lib.saveMemory(
                testSong("t2").copy(title = "New Song", artist = "New Artist"),
                "Saigon",
                "Fresh note"
            )
            assertTrue(saved)
            assertEquals(listOf("mem_new"), lib.memories.map(Memory::id))

            // Opening the Memories tab afterward must still load pre-existing server memories.
            lib.ensureMemoriesLoaded()
            val deadline = System.currentTimeMillis() + 3_000L
            while (lib.memories.size < 2 && System.currentTimeMillis() < deadline) {
                shadowOf(Looper.getMainLooper()).idle()
                delay(20)
            }
            assertEquals(listOf("mem_new", "mem_existing"), lib.memories.map(Memory::id))
        } finally {
            lib.close()
        }
    }

    @Test
    fun bitmapLoaderFallsBackToWebpOrJpegWhenFirstDecodeFails() {
        val seenAccepts = mutableListOf<String?>()
        val bmp = Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888)
        val pngBytes = ByteArrayOutputStream().apply {
            bmp.compress(Bitmap.CompressFormat.PNG, 100, this)
        }.toByteArray()
        bmp.recycle()
        server.createContext("/api/covers/cov-avif-fallback") { ex ->
            val accept = ex.requestHeaders.getFirst("Accept")
            seenAccepts += accept
            val body = if (accept?.contains("image/avif") == true) {
                "not-decodable-avif-bytes".toByteArray()
            } else {
                pngBytes
            }
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        val lib = testLibrary("bitmap-fallback")
        val service = Robolectric.buildService(Playback::class.java).create().get()
        try {
            runBlocking { service.attach(lib) }
            val loader = service.createBitmapLoader(lib) { bytes ->
                if (bytes.contentEquals(pngBytes)) android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size) else null
            }
            val loaded = loader.loadBitmap(Uri.parse("$baseUrl/api/covers/cov-avif-fallback?w=512"))
                .get(5, TimeUnit.SECONDS)
            assertNotNull(loaded)
            assertEquals(4, loaded.width)
            assertEquals(2, seenAccepts.size)
            assertTrue(seenAccepts[0]?.contains("image/avif") == true)
            assertFalse(seenAccepts[1]?.contains("image/avif") == true)
        } finally {
            service.releasePlayer()
            service.onDestroy()
            lib.close()
        }
    }

    @Test
    fun unwrapHueTakesShortestAngularArc() {
        assertEquals(370f, unwrapHue(350f, 10f), 0.001f)
        assertEquals(-10f, unwrapHue(10f, 350f), 0.001f)
        assertEquals(200f, unwrapHue(180f, 200f), 0.001f)
    }

    @Test
    fun songParsesMultiArtistCollaborationsWithoutSplittingCommas() {
        val collab = json(
            "id" to "c1", "title" to "Save Your Tears", "artist" to "The Weeknd;Ariana Grande",
            "album" to "After Hours", "coverHash" to "", "durationMs" to 2000L, "sizeBytes" to 10L,
            "codec" to "flac", "updatedAtMs" to 1000L
        ).song()
        assertEquals("The Weeknd, Ariana Grande", collab.artist)
        assertEquals(listOf("The Weeknd", "Ariana Grande"), collab.artistList)

        val explicit = json(
            "id" to "c2", "title" to "Die for You (Remix)", "artist" to "The Weeknd, Ariana Grande",
            "artists" to JSONArray(listOf("The Weeknd", "Ariana Grande")),
            "album" to "Starboy", "coverHash" to "", "durationMs" to 2000L, "sizeBytes" to 10L,
            "codec" to "flac", "updatedAtMs" to 1000L
        ).song()
        assertEquals(listOf("The Weeknd", "Ariana Grande"), explicit.artistList)

        val comma = json(
            "id" to "c3", "title" to "EARFQUAKE", "artist" to "Tyler, The Creator",
            "album" to "IGOR", "coverHash" to "", "durationMs" to 2000L, "sizeBytes" to 10L,
            "codec" to "flac", "updatedAtMs" to 1000L
        ).song()
        assertEquals("Tyler, The Creator", comma.artist)
        assertEquals(listOf("Tyler, The Creator"), comma.artistList)
    }

    @Test
    fun copyStreamWithProgressCapsStreamingAt99UntilCommit() {
        val lib = testLibrary("progress-cap")
        val payload = ByteArray(1024) { 7 }
        val out = ByteArrayOutputStream()
        val reported = mutableListOf<Int>()
        try {
            java.io.ByteArrayInputStream(payload).use { input ->
                val copied = lib.copyStreamWithProgress(input, out, 0L, payload.size.toLong()) { pct ->
                    reported += pct
                }
                assertEquals(payload.size.toLong(), copied)
            }
            assertEquals(payload.size, out.size())
            assertTrue("Expected progress updates", reported.isNotEmpty())
            assertTrue("Streaming progress must stay below 100% until file commit", reported.all { it in 0..99 })
        } finally {
            lib.close()
        }
    }

    @Test
    fun cancellingOfflinePinCleansUpTransferStateInsteadOfHangingAt100() = runBlocking {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        server.createContext("/api/tracks/t-cancel/stream") { ex ->
            val chunk = ByteArray(1024) { 1 }
            ex.sendResponseHeaders(200, (chunk.size * 2).toLong())
            ex.responseBody.use { body ->
                body.write(chunk)
                body.flush()
                started.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
        }
        val lib = testLibrary("pin-cancel")
        try {
            val song = testSong("t-cancel").copy(bytes = 2048L)
            lib.pin(song)
            val startDeadline = System.currentTimeMillis() + 3_000L
            while (started.count > 0 && System.currentTimeMillis() < startDeadline) {
                shadowOf(Looper.getMainLooper()).idle()
                delay(20)
            }
            assertEquals("Expected stream download to start", 0L, started.count)
            // Unpinning while downloading cancels the transfer and must clear transfers[id] cleanly.
            lib.pin(song)
            release.countDown()
            val deadline = System.currentTimeMillis() + 3_000L
            while (lib.transfers.containsKey(song.id) && System.currentTimeMillis() < deadline) {
                shadowOf(Looper.getMainLooper()).idle()
                delay(20)
            }
            assertFalse("Cancelled pin must not remain stuck in transfers", lib.transfers.containsKey(song.id))
            assertFalse(song.id in lib.pins)
        } finally {
            release.countDown()
            lib.close()
        }
    }
}
