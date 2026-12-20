@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
package me.c137.grace

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.*
import androidx.compose.runtime.*
import androidx.core.content.ContextCompat
import androidx.media3.common.*
import androidx.media3.common.util.BitmapLoader
import androidx.media3.common.util.Util
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.*
import androidx.media3.datasource.cache.*
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.CacheBitmapLoader
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionError
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.CacheControl
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject

internal fun isPinFresh(pin: File, track: Song?): Boolean =
    track != null && pin.isFile && pin.length() == track.bytes

internal fun nextInsertIndex(current: Int, size: Int): Int =
    (current + 1).coerceIn(0, size)

internal fun resolveMovedRecorded(recorded: Int, newCurrent: Int): Int =
    if (recorded == -1) -1 else newCurrent

internal data class SleepRestore(val mode: Int, val remainingMs: Long)

internal fun resolveRestoredSleep(mode: Int, deadlineMs: Long, nowMs: Long): SleepRestore = when {
    mode == -1 -> SleepRestore(-1, 0L)
    mode > 0 && deadlineMs > nowMs && deadlineMs - nowMs <= mode * 60_000L + 5_000L ->
        SleepRestore(mode, deadlineMs - nowMs)
    else -> SleepRestore(0, 0L)
}

internal enum class PlaybackErrorKind { Transient, Auth, Unavailable }

internal val PLAYBACK_RETRY_DELAYS_MS = longArrayOf(500L, 1_500L, 3_000L, 5_000L, 8_000L)

internal fun classifyPlaybackError(error: PlaybackException): PlaybackErrorKind {
    if (error.errorCode == PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS) {
        val httpCode = (error.cause as? HttpDataSource.InvalidResponseCodeException)?.responseCode
        return when (httpCode) {
            401, 403 -> PlaybackErrorKind.Auth
            404, 410 -> PlaybackErrorKind.Unavailable
            else -> PlaybackErrorKind.Transient
        }
    }
    return PlaybackErrorKind.Transient
}

internal fun playbackRetryDelayMs(kind: PlaybackErrorKind, attempt: Int): Long? =
    if (kind == PlaybackErrorKind.Transient && attempt in PLAYBACK_RETRY_DELAYS_MS.indices) {
        PLAYBACK_RETRY_DELAYS_MS[attempt]
    } else null

class Playback : MediaSessionService(), Player.Listener {
    inner class Local : Binder() { val service get() = this@Playback }
    private val binder = Local()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var session: MediaSession? = null
    private val favoriteCommand = SessionCommand("me.c137.grace.TOGGLE_FAVORITE", Bundle.EMPTY)
    private var favoriteJob: Job? = null
    private var prewarmJob: Job? = null
    private var retryJob: Job? = null
    private var retryAttempt = 0
    private var retryResumeIndex = -1
    private var retryResumePosMs = 0L
    private var retryNetworkCallback: ConnectivityManager.NetworkCallback? = null
    private var cache: SimpleCache? = null
    private var cacheFactory: CacheDataSource.Factory? = null
    private val attachMutex = Mutex()
    private lateinit var lib: Library
    lateinit var player: ExoPlayer
    var queue by mutableStateOf(emptyList<Song>())
    var current by mutableIntStateOf(-1)
    val song get() = queue.getOrNull(current)
    var playing by mutableStateOf(false)
    var resolvedDurationMs by mutableLongStateOf(0L)
    var seekEpoch by mutableIntStateOf(0)
    var problem by mutableStateOf("")
    var reconnecting by mutableStateOf(false)
    var speed by mutableFloatStateOf(1f)
    var gain by mutableStateOf("Track")
    var sleep by mutableIntStateOf(0)
    var lyricsOffsetMs by mutableIntStateOf(0)
    fun shiftLyricsOffset(deltaMs: Int) {
        lyricsOffsetMs = (lyricsOffsetMs + deltaMs).coerceIn(-3000, 3000)
    }
    fun activeGainDb(): Double? = when (gain) {
        "Track" -> song?.trackGain
        "Album" -> song?.albumGain ?: song?.trackGain
        else -> null
    }
    internal var clearedExplicitly by mutableStateOf(false)
    private var originalOrder by mutableStateOf<List<String>?>(null)
    val shuffled get() = originalOrder != null

    fun shufflePlay(songs: List<Song>) {
        if (songs.isEmpty()) return
        load(songs.shuffled(), 0)
        originalOrder = songs.map { it.id }
    }

    fun loadRadio(seed: Song, similar: List<Song>) {
        if (similar.isEmpty()) return
        originalOrder = null
        if (ready && current in queue.indices && queue[current].id == seed.id && playing) {
            val start = current + 1
            loadingQueue = true
            try {
                player.replaceMediaItems(start, queue.size, similar.map(::item))
                queue = queue.take(start) + similar
            } finally {
                loadingQueue = false
            }
            checkpoint()
            prewarmNeighbors(current, warmAudio = playing)
            return
        }
        load(listOf(seed) + similar, 0)
    }

    // Edit only the unplayed tail, preserving the active MediaItem, play intent and position.
    // Media3 shuffle mode would make Up next and the synchronized queue disagree.
    fun toggleShuffle() {
        if (!ready || current !in queue.indices) return
        val start = current + 1
        val tail = queue.drop(start)
        val order = originalOrder
        val next = if (order == null) {
            originalOrder = tail.map { it.id }
            val random = tail.shuffled()
            if (tail.size > 1 && random == tail) tail.drop(1) + tail.first() else random
        } else {
            originalOrder = null
            val rank = order.withIndex().associate { it.value to it.index }
            tail.sortedBy { rank[it.id] ?: Int.MAX_VALUE }
        }
        if (next == tail) return
        loadingQueue = true
        try {
            player.replaceMediaItems(start, queue.size, next.map(::item))
            queue = queue.take(start) + next
        } finally {
            loadingQueue = false
        }
        checkpoint()
        prewarmNeighbors(current, warmAudio = playing)
    }

    fun clearQueue() {
        cancelAutoRetry()
        originalOrder = null
        queue = emptyList()
        current = -1
        playing = false
        problem = ""
        resolvedDurationMs = 0L
        clearedExplicitly = true
        prewarmJob?.cancel()
        prewarmJob = null
        publishJob?.cancel()
        publishJob = null
        if (ready) {
            player.pause()
            player.stop()
            player.clearMediaItems()
        }
        if (::lib.isInitialized) {
            val empty = json("trackIds" to JSONArray(), "currentIndex" to -1, "positionMs" to 0L, "isPlaying" to false)
            lib.saveQueue(empty, false)
            publishQueue(empty)
        }
    }
    private data class QueuePublishSignature(
        val trackIds: List<String>,
        val currentIndex: Int,
        val isPlaying: Boolean
    )
    private var timer: Job? = null
    private var publishJob: Job? = null
    private var lastPublishedQueue: QueuePublishSignature? = null
    private var lastPublishedQueuePosMs = 0L
    internal var recorded = -1
    private var ready by mutableStateOf(false)
    private var reconcilingCatalog = false
    private var applyingRemoteQueue = false
    private var loadingQueue = false
    private var lastTransitionMediaId: String? = null
    private var lastTransitionReason: Int = Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT
    private var offloadedPlayback = false
    private var sleepingForOffload = false
    internal var wakeMode by mutableIntStateOf(C.WAKE_MODE_NONE)

    private val sleepReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == ACTION_SLEEP_EXPIRED) checkSleepDeadline()
        }
    }

    override fun onCreate() {
        super.onCreate()
        setMediaNotificationProvider(DefaultMediaNotificationProvider(this).apply {
            setSmallIcon(R.drawable.ic_notification)
        })
        ContextCompat.registerReceiver(this, sleepReceiver, IntentFilter(ACTION_SLEEP_EXPIRED), ContextCompat.RECEIVER_NOT_EXPORTED)
        val app = application as? Grace ?: return
        if (app.library != null) {
            scope.launch { attachIfReady() }
        } else if (app.prefs.getString("session", null) != null) {
            scope.launch {
                val lib = app.ensureSessionDeferred().await()
                if (lib != null && app.library == null) {
                    app.library = lib
                    if (app.foreground) lib.start()
                }
                if (lib != null) app.busy = false
                attachIfReady()
            }
        }
    }

    override fun onBind(intent: Intent?) = if (intent?.action == "me.c137.grace.LOCAL") binder else super.onBind(intent)

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? {
        if (session == null) {
            val app = application as? Grace
            if (app != null) {
                scope.launch {
                    if (app.library == null && app.prefs.getString("session", null) != null) {
                        val lib = app.ensureSessionDeferred().await()
                        if (lib != null && app.library == null) {
                            app.library = lib
                            if (app.foreground) lib.start()
                        }
                        if (lib != null) app.busy = false
                    }
                    attachIfReady()
                }
            }
        }
        return session
    }

    private suspend fun attachIfReady() {
        if (session != null) return
        val app = application as? Grace ?: return
        val library = app.library ?: return
        attach(library)
        restore()
    }

    private fun applyWakeMode(mode: Int) {
        wakeMode = mode
        if (ready || ::player.isInitialized) {
            player.setWakeMode(mode)
        }
    }

    internal fun remainingSleepMs(nowMs: Long = SystemClock.elapsedRealtime()): Long {
        if (sleep <= 0 || !::lib.isInitialized) return 0L
        val deadline = lib.prefs.getLong("sleep_deadline", 0L)
        return (deadline - nowMs).coerceAtLeast(0L)
    }

    private fun syncWakeMode() {
        val allowNone = sleepingForOffload && (sleep <= 0 || remainingSleepMs() > OFFLOAD_WAKE_WINDOW_MS)
        val next = if (allowNone) C.WAKE_MODE_NONE else C.WAKE_MODE_LOCAL
        applyWakeMode(next)
    }

    internal fun handleOffloadedPlaybackChanged(isOffloadedPlayback: Boolean) {
        offloadedPlayback = isOffloadedPlayback
        if (!isOffloadedPlayback) {
            sleepingForOffload = false
        }
        syncWakeMode()
    }

    internal fun handleSleepingForOffloadChanged(isSleepingForOffload: Boolean) {
        sleepingForOffload = isSleepingForOffload
        syncWakeMode()
    }

    private fun copyFromCache(song: Song, dest: File): Boolean {
        val activeCache = cache ?: return false
        if (!ready || song.bytes <= 0L) return false
        val key = lib.losslessCacheKey(song)
        if (!activeCache.isCached(key, 0L, song.bytes)) return false
        return runCatching {
            val ds = CacheDataSource.Factory()
                .setCache(activeCache)
                .setUpstreamDataSourceFactory(null)
                .createDataSource()
            val spec = DataSpec.Builder()
                .setUri(Uri.parse(lib.stream(song.id, metered = false)))
                .setKey(key)
                .build()
            val opened = ds.open(spec)
            try {
                dest.outputStream().use { out ->
                    val buf = ByteArray(16 * 1024)
                    var total = 0L
                    while (true) {
                        val n = ds.read(buf, 0, buf.size)
                        if (n == C.RESULT_END_OF_INPUT || n <= 0) break
                        out.write(buf, 0, n)
                        total += n
                    }
                    out.fd.sync()
                    total == song.bytes && (opened == C.LENGTH_UNSET.toLong() || total == opened)
                }
            } finally {
                ds.close()
            }
        }.getOrDefault(false)
    }

    private fun handleRemoteQueue(remote: JSONObject) {
        if (!ready) return
        if (publishJob?.isActive == true) return
        val ids = remote.optJSONArray("trackIds")?.strings().orEmpty()
        val found = ids.mapNotNull(lib.index::get)
        val currentIds = queue.map { it.id }
        val targetIndex = remote.optInt("currentIndex", 0)
        val mappedIndex = if (found.isEmpty()) -1 else ids.take(targetIndex.coerceAtLeast(0)).count { it in lib.index }.coerceIn(found.indices)
        if (ids.isEmpty() && queue.isNotEmpty() && !(playing || player.isPlaying)) {
            originalOrder = null
            queue = emptyList()
            current = -1
            playing = false
            resolvedDurationMs = 0L
            recorded = -1
            clearedExplicitly = true
            lastPublishedQueue = QueuePublishSignature(emptyList(), -1, false)
            lastPublishedQueuePosMs = 0L
            applyingRemoteQueue = true
            try {
                player.pause()
                player.stop()
                player.clearMediaItems()
            } finally {
                applyingRemoteQueue = false
            }
            return
        }
        if (found.isEmpty()) return
        val pos = if (mappedIndex >= 0 && found[mappedIndex].id == ids.getOrNull(targetIndex)) {
            remote.optLong("positionMs", 0L).coerceAtLeast(0L)
        } else 0L
        if (found.map { it.id } == currentIds && mappedIndex == current) {
            if (!playing && !player.isPlaying && kotlin.math.abs(player.currentPosition.coerceAtLeast(0L) - pos) >= 1_000L) {
                applyingRemoteQueue = true
                try {
                    publishJob?.cancel()
                    publishJob = null
                    player.pause()
                    player.seekTo(pos)
                    seekEpoch++
                    lastPublishedQueue = QueuePublishSignature(
                        trackIds = currentIds,
                        currentIndex = mappedIndex,
                        isPlaying = false
                    )
                    lastPublishedQueuePosMs = player.currentPosition.coerceAtLeast(0L)
                    checkpoint(false)
                } finally {
                    applyingRemoteQueue = false
                }
            }
            return
        }
        if ((playing || player.isPlaying) && queue.isNotEmpty()) return
        applyingRemoteQueue = true
        try {
            load(found, mappedIndex, pos, play = false)
            lastPublishedQueue = QueuePublishSignature(
                trackIds = found.map { it.id },
                currentIndex = mappedIndex,
                isPlaying = false
            )
            lastPublishedQueuePosMs = player.currentPosition.coerceAtLeast(0L)
        } finally {
            applyingRemoteQueue = false
        }
    }

    internal fun reconcileQueueWithCatalog() {
        if (!ready || !::lib.isInitialized || queue.isEmpty()) return
        val oldQueue = queue
        val catalog = lib.index
        val nextQueue = mutableListOf<Song>()
        val oldToNew = IntArray(oldQueue.size) { -1 }
        val staleKeys = mutableListOf<String>()
        var anyChanged = false

        for (i in oldQueue.indices) {
            val oldSong = oldQueue[i]
            val fresh = catalog[oldSong.id]
            if (fresh == null) {
                anyChanged = true
                staleKeys += lib.losslessCacheKey(oldSong)
                staleKeys += lib.opusCacheKey(oldSong)
            } else {
                if (fresh != oldSong) anyChanged = true
                if (fresh.audioRevision() != oldSong.audioRevision()) {
                    staleKeys += lib.losslessCacheKey(oldSong)
                    staleKeys += lib.opusCacheKey(oldSong)
                }
                oldToNew[i] = nextQueue.size
                nextQueue += fresh
            }
        }

        if (!anyChanged) return

        if (staleKeys.isNotEmpty()) {
            val activeCache = cache
            if (activeCache != null) {
                val keysToEvict = staleKeys.distinct()
                scope.launch(Dispatchers.IO) {
                    keysToEvict.forEach { key -> runCatching { activeCache.removeResource(key) } }
                }
            }
        }

        val oldCurrent = current
        val wasPlaying = playing || player.isPlaying
        val oldPos = player.currentPosition.coerceAtLeast(0L)

        if (nextQueue.isEmpty()) {
            originalOrder = null
            queue = emptyList()
            current = -1
            playing = false
            recorded = -1
            resolvedDurationMs = 0L
            clearedExplicitly = true
            publishJob?.cancel()
            publishJob = null
            lastPublishedQueue = null
            lastPublishedQueuePosMs = 0L
            reconcilingCatalog = true
            try {
                player.pause()
                player.stop()
                player.clearMediaItems()
            } finally {
                reconcilingCatalog = false
            }
            val empty = json("trackIds" to JSONArray(), "currentIndex" to -1, "positionMs" to 0L, "isPlaying" to false)
            lib.saveQueue(empty, false)
            return
        }

        val oldCurrentSong = oldQueue.getOrNull(oldCurrent)
        val currentMapped = if (oldCurrent in oldQueue.indices) oldToNew[oldCurrent] else -1
        val currentSurvived = currentMapped != -1
        val newCurrent = if (currentSurvived) {
            currentMapped
        } else if (oldCurrent <= 0) {
            0
        } else {
            (0 until oldCurrent.coerceAtMost(oldQueue.size))
                .count { oldToNew[it] != -1 }
                .coerceIn(nextQueue.indices)
        }
        val currentAudioChanged = currentSurvived && oldCurrentSong != null &&
            nextQueue[newCurrent].audioRevision() != oldCurrentSong.audioRevision()

        val mappedRecorded = if (recorded in oldQueue.indices) oldToNew[recorded] else -1

        queue = nextQueue
        current = newCurrent

        reconcilingCatalog = true
        try {
            if (!currentSurvived || currentAudioChanged) {
                val targetPos = if (currentSurvived) oldPos else 0L
                if (!currentSurvived) resolvedDurationMs = 0L
                if (!wasPlaying) {
                    playing = false
                    player.pause()
                    player.stop()
                }
                player.setMediaItems(nextQueue.map(::item), newCurrent, targetPos)
                if (wasPlaying) {
                    player.prepare()
                    player.play()
                }
            } else {
                for (oldIdx in oldQueue.indices.reversed()) {
                    if (oldToNew[oldIdx] == -1) {
                        player.removeMediaItem(oldIdx)
                    }
                }
                for (oldIdx in oldQueue.indices) {
                    val newIdx = oldToNew[oldIdx]
                    if (newIdx != -1 && nextQueue[newIdx] != oldQueue[oldIdx]) {
                        val replacement = item(nextQueue[newIdx])
                        if (nextQueue[newIdx].audioRevision() != oldQueue[oldIdx].audioRevision()) {
                            player.removeMediaItem(newIdx)
                            player.addMediaItem(newIdx, replacement)
                        } else {
                            player.replaceMediaItem(newIdx, replacement)
                        }
                    }
                }
                if (player.currentMediaItemIndex in nextQueue.indices) {
                    current = player.currentMediaItemIndex
                }
            }
        } finally {
            reconcilingCatalog = false
        }

        recorded = mappedRecorded
        lastTransitionMediaId = nextQueue.getOrNull(current)?.id
        player.volume = song?.volume(gain) ?: 1f
        checkpoint(publish = false)
    }

    internal fun resolveStreamSpec(spec: DataSpec): DataSpec {
        if (spec.uri.scheme == "file") return spec
        val id = if (spec.uri.scheme == "grace" && spec.uri.host == "track") {
            spec.uri.lastPathSegment
        } else {
            spec.uri.pathSegments.getOrNull(spec.uri.pathSegments.size - 2)
        } ?: return spec
        if (id.startsWith("od_")) {
            val videoId = lib.onDemandVideos[id]
            if (videoId != null) {
                return spec.buildUpon()
                    .setUri(Uri.parse(lib.youtubeStreamUrl(videoId)))
                    .setKey("${lib.account}/ondemand/$videoId")
                    .build()
            }
        }
        val track = lib.index[id]
        val pin = lib.file(id)
        if (pin.exists()) {
            if (lib.isPinValid(id, track, pin)) {
                return spec.buildUpon().setUri(Uri.fromFile(pin)).setKey(null).build()
            }
            lib.invalidatePin(id)
        } else if (id in lib.pins) {
            lib.invalidatePin(id)
        }
        val activeCache = cache
        if (track != null && activeCache != null && track.bytes > 0L &&
            activeCache.isCached(lib.losslessCacheKey(track), 0L, track.bytes)
        ) {
            return spec.buildUpon()
                .setUri(Uri.parse(lib.stream(id, metered = false)))
                .setKey(lib.losslessCacheKey(track))
                .build()
        }
        val metered = lib.app.isNetworkMetered() && !lib.cellularLossless
        val cacheKey = if (track != null) {
            if (metered) lib.opusCacheKey(track) else lib.losslessCacheKey(track)
        } else {
            spec.key
        }
        return spec.buildUpon()
            .setUri(Uri.parse(lib.stream(id, metered = metered)))
            .setKey(cacheKey)
            .build()
    }

    private fun updateHeart(session: MediaSession, id: String?) {
        val buttons = if (id == null) emptyList() else {
            val starred = id in lib.favorites
            val icon = if (starred) CommandButton.ICON_HEART_FILLED else CommandButton.ICON_HEART_UNFILLED
            if (session.mediaButtonPreferences.firstOrNull()?.icon == icon) return
            listOf(CommandButton.Builder(icon)
                .setCustomIconResId(if (starred) R.drawable.ic_favorite_filled else R.drawable.ic_favorite_border)
                .setDisplayName(if (starred) "Remove from favorites" else "Add to favorites")
                .setSessionCommand(favoriteCommand)
                .setSlots(CommandButton.SLOT_FORWARD_SECONDARY, CommandButton.SLOT_OVERFLOW)
                .build())
        }
        session.setCustomLayout(buttons)
        session.setMediaButtonPreferences(buttons)
    }

    private val mediaCallback = object : MediaSession.Callback {
        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
            if (!controller.isTrusted && !session.isMediaNotificationController(controller)) {
                return super.onConnect(session, controller)
            }
            val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon()
                .add(favoriteCommand).build()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(commands).build()
        }

        override fun onCustomCommand(
            session: MediaSession, controller: MediaSession.ControllerInfo, customCommand: SessionCommand, args: Bundle
        ): ListenableFuture<SessionResult> {
            if (customCommand != favoriteCommand) return super.onCustomCommand(session, controller, customCommand, args)
            val active = song
            if (session !== this@Playback.session || active == null || active.id != player.currentMediaItem?.mediaId) {
                return Futures.immediateFuture(SessionResult(SessionError.ERROR_INVALID_STATE))
            }
            lib.star(active.id)
            updateHeart(session, active.id)
            return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }
    }

    internal fun createBitmapLoader(
        library: Library,
        decode: (ByteArray) -> Bitmap? = { BitmapFactory.decodeByteArray(it, 0, it.size) }
    ): BitmapLoader = CacheBitmapLoader(object : BitmapLoader {
        override fun supportsMimeType(mimeType: String): Boolean =
            Util.isBitmapFactorySupportedMimeType(mimeType)

        override fun decodeBitmap(data: ByteArray): ListenableFuture<Bitmap> {
            val future = SettableFuture.create<Bitmap>()
            scope.launch(Dispatchers.IO) {
                try {
                    val bitmap = decode(data)
                        ?: throw IllegalArgumentException("Could not decode image data")
                    future.set(bitmap)
                } catch (e: CancellationException) {
                    future.cancel(false)
                    throw e
                } catch (t: Throwable) {
                    future.setException(t)
                }
            }
            return future
        }

        override fun loadBitmap(uri: Uri): ListenableFuture<Bitmap> {
            val future = SettableFuture.create<Bitmap>()
            scope.launch(Dispatchers.IO) {
                try {
                    if (uri.scheme == "grace-generated") {
                        val id = requireNotNull(uri.lastPathSegment)
                        val track = library.index[id] ?: queue.first { it.id == id }
                        future.set(renderGeneratedCoverBitmap(track, 512))
                        return@launch
                    }
                    val bytes = if (uri.scheme == "file") {
                        val path = requireNotNull(uri.path) { "Missing file path for $uri" }
                        File(path).readBytes()
                    } else {
                        val req = Request.Builder().url(uri.toString()).build()
                        library.api.client.newCall(req).execute().use { res ->
                            if (!res.isSuccessful) throw HttpFailure(res.code)
                            res.body?.bytes() ?: throw IOException("Empty bitmap response")
                        }
                    }
                    var bitmap = decode(bytes)
                    if (bitmap == null && uri.scheme != "file") {
                        // Devices without an AV1 codec cannot decode AVIF; retry requesting WebP or JPEG.
                        val fallbackReq = Request.Builder()
                            .url(uri.toString())
                            .header("Accept", "image/webp, image/jpeg;q=0.9, image/png;q=0.8")
                            .build()
                        val fallbackBytes = library.api.client.newCall(fallbackReq).execute().use { res ->
                            if (!res.isSuccessful) throw HttpFailure(res.code)
                            res.body?.bytes() ?: throw IOException("Empty bitmap response")
                        }
                        bitmap = decode(fallbackBytes)
                    }
                    val decoded = bitmap ?: throw IllegalArgumentException("Could not decode bitmap from $uri")
                    future.set(decoded)
                } catch (e: CancellationException) {
                    future.cancel(false)
                    throw e
                } catch (t: Throwable) {
                    future.setException(t)
                }
            }
            return future
        }
    })

    internal fun hasPendingPublishForTest(): Boolean = publishJob?.isActive == true

    internal fun streamCacheForTest(): SimpleCache? = cache

    suspend fun attach(library: Library) {
        attachMutex.withLock {
            if (session != null && ::lib.isInitialized && lib === library) return
            releasePlayer()
            val openedCache = withContext(Dispatchers.IO) {
                val cacheDirFile = File(cacheDir, "streams")
                cacheReleaseJobs[cacheDirFile]?.join()
                SimpleCache(
                    cacheDirFile,
                    LeastRecentlyUsedCacheEvictor(128L shl 20),
                    StandaloneDatabaseProvider(this@Playback)
                )
            }
            if (!scope.isActive) {
                withContext(NonCancellable + Dispatchers.IO) {
                    runCatching { openedCache.release() }
                }
                return
            }
            lib = library
            cache = openedCache
            val streaming = CacheDataSource.Factory().setCache(openedCache)
                .setUpstreamDataSourceFactory(
                    OkHttpDataSource.Factory(lib.api.client)
                        .setCacheControl(CacheControl.Builder().noStore().build())
                )
                .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
            cacheFactory = streaming
            val source = ResolvingDataSource.Factory(DefaultDataSource.Factory(this, streaming)) { spec ->
                resolveStreamSpec(spec)
            }
            val attrs = AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build()
            val loadControl = DefaultLoadControl.Builder()
                .setBufferDurationsMs(30_000, 90_000, 250, 500)
                .setBackBuffer(15_000, true)
                .build()
            player = ExoPlayer.Builder(this)
                .setMediaSourceFactory(DefaultMediaSourceFactory(source))
                .setLoadControl(loadControl)
                .setHandleAudioBecomingNoisy(true)
                .setAudioAttributes(attrs, true)
                .experimentalSetDynamicSchedulingEnabled(true)
                .build()
            offloadedPlayback = false
            sleepingForOffload = false
            syncWakeMode()
            player.addAudioOffloadListener(object : ExoPlayer.AudioOffloadListener {
                override fun onOffloadedPlayback(isOffloadedPlayback: Boolean) {
                    handleOffloadedPlaybackChanged(isOffloadedPlayback)
                }

                override fun onSleepingForOffloadChanged(isSleepingForOffload: Boolean) {
                    handleSleepingForOffloadChanged(isSleepingForOffload)
                }
            })
            player.addListener(this)
            session = MediaSession.Builder(this, player)
                .setCallback(mediaCallback)
                .setSessionActivity(
                    PendingIntent.getActivity(
                        this,
                        0,
                        Intent(this, MainActivity::class.java),
                        PendingIntent.FLAG_IMMUTABLE
                    )
                )
                .setBitmapLoader(createBitmapLoader(library))
                .build()
            val activeSession = requireNotNull(session)
            addSession(activeSession)
            favoriteJob = scope.launch {
                snapshotFlow { song?.let { it.id in library.favorites } }.collect {
                    updateHeart(activeSession, song?.id)
                }
            }
            lib.onRemoteQueue = { remote -> handleRemoteQueue(remote) }
            lib.onCatalogUpdated = { reconcileQueueWithCatalog() }
            lib.copyCachedLossless = { song, dest -> copyFromCache(song, dest) }
            lib.isPlayingProvider = { playing }
            changeSpeed(lib.prefs.getFloat("speed", 1f))
            changeGain(lib.prefs.getString("gain", "Track")!!)
            ready = true
            restoreSleepTimer()
        }
    }

    internal fun shouldOffload(): Boolean = speed == 1f

    private fun updateOffload() {
        val offload = shouldOffload()
        val mode = if (offload) {
            TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED
        } else {
            TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_DISABLED
        }
        val prefs = player.trackSelectionParameters.audioOffloadPreferences
        if (prefs.audioOffloadMode != mode || (offload && !prefs.isGaplessSupportRequired)) {
            player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                .setAudioOffloadPreferences(
                    TrackSelectionParameters.AudioOffloadPreferences.Builder()
                        .setAudioOffloadMode(mode)
                        .setIsGaplessSupportRequired(offload)
                        .build()
                ).build()
        }
        if (!offload) {
            offloadedPlayback = false
            sleepingForOffload = false
            syncWakeMode()
        } else if (!offloadedPlayback) {
            sleepingForOffload = false
            syncWakeMode()
        }
    }

    fun restore() {
        if (!ready || queue.isNotEmpty() || clearedExplicitly || lib.songs.isEmpty() || (lib.syncing && lib.queue == null)) return
        val saved = lib.queue
        if (saved == null) {
            load(lib.songs, 0, 0L, false)
            return
        }
        val ids = saved.optJSONArray("trackIds")?.strings().orEmpty()
        if (ids.isEmpty()) {
            queue = emptyList()
            current = -1
            playing = false
            return
        }
        val found = ids.mapNotNull(lib.index::get)
        if (found.isEmpty()) {
            queue = emptyList()
            current = -1
            playing = false
            return
        }
        val at = saved.optInt("currentIndex", 0)
        val index = if (at < 0) 0 else ids.take(at).count { it in lib.index }.coerceIn(found.indices)
        val sameSelected = at in ids.indices && found[index].id == ids[at]
        val rawPos = if (sameSelected) saved.optLong("positionMs", 0L).coerceAtLeast(0L) else 0L
        val dur = found[index].duration
        val pos = if (dur > 0L && rawPos >= (dur - 500L).coerceAtLeast(1L)) 0L else rawPos
        load(found, index, pos, false)
    }

    internal fun mediaItemFor(s: Song) = item(s)

    private fun item(s: Song): MediaItem {
        val uri = Uri.Builder()
            .scheme("grace")
            .authority("track")
            .appendPath(s.id)
            .build()
        val metadata = MediaMetadata.Builder()
            .setTitle(s.title)
            .setArtist(s.artist)
            .setAlbumTitle(s.album)
        val coverUri = lib.cover(s, 512)
        metadata.setArtworkUri(if (coverUri.isBlank()) {
            uri.buildUpon().scheme("grace-generated").appendQueryParameter("v", s.updated.toString()).build()
        } else Uri.parse(coverUri))
        return MediaItem.Builder()
            .setMediaId(s.id)
            .setUri(uri)
            .setMediaMetadata(metadata.build())
            .build()
    }

    fun load(list: List<Song>, index: Int, position: Long = 0, play: Boolean = true) {
        if (index !in list.indices) return
        cancelAutoRetry()
        originalOrder = null
        clearedExplicitly = false
        problem = ""
        recorded = -1
        lastTransitionMediaId = list[index].id
        resolvedDurationMs = 0L
        queue = list
        current = index
        seekEpoch++
        loadingQueue = true
        try {
            if (!play) {
                playing = false
                player.pause()
                player.stop()
            }
            player.setMediaItems(list.map(::item), index, position)
            player.volume = song?.volume(gain) ?: 1f
            updateOffload()
            if (play) {
                playing = true
                player.prepare()
                player.play()
            }
        } finally {
            loadingQueue = false
        }
        checkpoint(play, immediate = play, positionChanged = play)
        prewarmNeighbors(index, warmAudio = play)
    }

    private fun queueSongAtOffset(activeIndex: Int, offset: Int): Song? {
        if (queue.isEmpty()) return null
        val target = activeIndex + offset
        return when {
            target in queue.indices -> queue[target]
            player.repeatMode == Player.REPEAT_MODE_ALL && queue.size > 1 -> queue[target.mod(queue.size)]
            else -> null
        }
    }

    private fun prewarmNeighbors(activeIndex: Int, warmAudio: Boolean) {
        if (!ready || !::lib.isInitialized || activeIndex !in queue.indices) return
        val currentSong = queue[activeIndex]
        val next1 = queueSongAtOffset(activeIndex, 1)
        val next2 = queueSongAtOffset(activeIndex, 2)
        val next3 = queueSongAtOffset(activeIndex, 3)
        val prev1 = queueSongAtOffset(activeIndex, -1)
        lib.prefetchCovers(listOfNotNull(currentSong, next1, next2, next3, prev1))
        prewarmJob?.cancel()
        prewarmJob = null
        if (!warmAudio || next1 == null || next1.id == currentSong.id) return
        val activeCache = cache ?: return
        val factory = cacheFactory ?: return
        prewarmJob = scope.launch(Dispatchers.IO) {
            delay(120L)
            val metered = lib.app.isNetworkMetered() && !lib.cellularLossless
            val upcoming = listOfNotNull(next1, next2).distinctBy { it.id }.filter { it.id != currentSong.id }
            for (candidate in upcoming) {
                if (candidate.id in lib.pins && lib.file(candidate.id).isFile) continue
                if (metered) {
                    lib.api.prewarm(candidate.id, lib.cellularProfile.format, lib.cellularProfile.bitrateKbps)
                } else {
                    lib.api.prewarm(candidate.id)
                }
            }
            if (metered || (next1.id in lib.pins && lib.file(next1.id).isFile)) return@launch
            val cacheKey = lib.losslessCacheKey(next1)
            val prewarmBytes = 256L * 1024L
            val targetBytes = if (next1.bytes > 0L) minOf(next1.bytes, prewarmBytes) else prewarmBytes
            if (activeCache.isCached(cacheKey, 0L, targetBytes)) return@launch
            val spec = DataSpec.Builder()
                .setUri(Uri.parse(lib.stream(next1.id, metered = false)))
                .setKey(cacheKey)
                .setPosition(0L)
                .setLength(targetBytes)
                .build()
            val writer = CacheWriter(factory.createDataSourceForDownloading(), spec, null, null)
            val job = coroutineContext.job
            val cancelHandle = job.invokeOnCompletion { writer.cancel() }
            try {
                runCatching { writer.cache() }
            } finally {
                cancelHandle.dispose()
            }
        }
    }

    fun seek(positionMs: Long) {
        if (!ready) return
        val clamped = positionMs.coerceAtLeast(0L)
        player.seekTo(clamped)
        seekEpoch++
    }

    fun toggle() {
        val recovering = problem.isNotEmpty() || reconnecting
        cancelAutoRetry()
        if (playing) {
            problem = ""
            player.pause()
        } else {
            if (sleep > 0) {
                val deadline = lib.prefs.getLong("sleep_deadline", 0L)
                if (deadline in 1..SystemClock.elapsedRealtime()) sleepAfter(0)
            }
            problem = ""
            if (recovering && ::lib.isInitialized) lib.retryArt()
            val trackDuration = song?.duration?.takeIf { it > 0L }
                ?: player.duration.takeIf { it > 0L }
                ?: 0L
            if (player.playbackState == Player.STATE_ENDED ||
                (trackDuration > 0L && player.currentPosition >= (trackDuration - 500L).coerceAtLeast(1L))
            ) {
                player.seekToDefaultPosition()
            }
            player.prepare()
            player.play()
            prewarmNeighbors(current, warmAudio = true)
        }
    }

    fun go(index: Int) {
        if (index !in queue.indices) return
        cancelAutoRetry()
        problem = ""
        current = index
        playing = true
        resolvedDurationMs = 0L
        recorded = -1
        lastTransitionMediaId = queue[index].id
        seekEpoch++
        loadingQueue = true
        try {
            player.seekToDefaultPosition(index)
            player.volume = song?.volume(gain) ?: 1f
            updateOffload()
            player.prepare()
            player.play()
        } finally {
            loadingQueue = false
        }
        checkpoint(true, immediate = true, positionChanged = true)
        prewarmNeighbors(index, warmAudio = true)
    }

    fun move(from: Int, to: Int) {
        if (from !in queue.indices || to !in queue.indices || from == to) return
        queue = queue.moved(from, to)
        player.moveMediaItem(from, to)
        current = player.currentMediaItemIndex
        recorded = resolveMovedRecorded(recorded, current)
        checkpoint()
        prewarmNeighbors(current, warmAudio = playing)
    }

    fun remove(index: Int) {
        if (index !in queue.indices || index == current) return
        queue = queue.toMutableList().apply { removeAt(index) }
        player.removeMediaItem(index)
        current = player.currentMediaItemIndex
        if (recorded != -1 && index < recorded) {
            recorded -= 1
        }
        checkpoint()
        prewarmNeighbors(current, warmAudio = playing)
    }

    fun next(s: Song) {
        val wasEmpty = queue.isEmpty()
        clearedExplicitly = false
        val at = nextInsertIndex(current, queue.size)
        queue = queue.toMutableList().apply { add(at, s) }
        player.addMediaItem(at, item(s))
        if (wasEmpty) {
            current = 0
            recorded = -1
            problem = ""
            player.volume = s.volume(gain)
            updateOffload()
        }
        checkpoint()
        prewarmNeighbors(current, warmAudio = playing)
    }

    private fun queueSnapshot(): JSONObject = json(
        "trackIds" to JSONArray(queue.map { it.id }),
        "currentIndex" to current,
        "positionMs" to player.currentPosition.coerceAtLeast(0),
        "isPlaying" to (playing || player.isPlaying)
    )

    private fun shouldPublishQueue(snapshot: JSONObject, positionChanged: Boolean): Boolean {
        val sig = QueuePublishSignature(
            trackIds = snapshot.optJSONArray("trackIds")?.strings().orEmpty(),
            currentIndex = snapshot.optInt("currentIndex", -1),
            isPlaying = snapshot.optBoolean("isPlaying", false)
        )
        val pos = snapshot.optLong("positionMs", 0L)
        return sig != lastPublishedQueue ||
            (positionChanged && kotlin.math.abs(pos - lastPublishedQueuePosMs) >= 1_000L)
    }

    private fun publishQueue(snapshot: JSONObject, positionChanged: Boolean = false) {
        if (!shouldPublishQueue(snapshot, positionChanged)) return
        val sig = QueuePublishSignature(
            trackIds = snapshot.optJSONArray("trackIds")?.strings().orEmpty(),
            currentIndex = snapshot.optInt("currentIndex", -1),
            isPlaying = snapshot.optBoolean("isPlaying", false)
        )
        val pos = snapshot.optLong("positionMs", 0L)
        lastPublishedQueue = sig
        lastPublishedQueuePosMs = pos
        lib.saveQueue(snapshot, true)
    }

    private var onDemandLoadJob: Job? = null

    fun playOnDemand(item: CatalogTrack) {
        val virtual = item.toVirtualSong()
        val trackId = virtual.id
        onDemandLoadJob?.cancel()
        problem = ""
        lib.setOnDemandState(
            trackId,
            OnDemandTrackState(
                catalog = item,
                youtubeVideoId = lib.onDemand[trackId]?.youtubeVideoId,
                youtubeCandidates = lib.onDemand[trackId]?.youtubeCandidates.orEmpty(),
                streamCodec = lib.onDemand[trackId]?.streamCodec ?: "OPUS",
                upgradeStatus = "searching",
                upgradeCodec = lib.onDemand[trackId]?.upgradeCodec,
                upgradedTrack = lib.onDemand[trackId]?.upgradedTrack,
                upgradeError = null
            )
        )
        lib.prefetchOnDemandLyrics(virtual)
        lib.startOnDemandUpgrade(trackId, item)
        onDemandLoadJob = scope.launch {
            val existingVideoId = lib.onDemandVideos[trackId]
            val existingCandidates = lib.onDemand[trackId]?.youtubeCandidates.orEmpty()
            if (existingVideoId != null && existingCandidates.isNotEmpty()) {
                load(listOf(virtual), 0, 0L, true)
                return@launch
            }
            val matched = runCatching {
                lib.api.matchYoutube(item.artist, item.title, item.durationMs)
            }.getOrNull()
            val best = matched?.first ?: matched?.second?.firstOrNull()
            if (best == null) {
                problem = "No YouTube audio found"
                return@launch
            }
            val duration = if (virtual.duration > 0L) virtual.duration else best.durationMs
            val resolvedSong = virtual.copy(duration = duration)
            lib.updateOnDemandState(trackId) {
                it.copy(youtubeVideoId = best.id, youtubeCandidates = matched?.second.orEmpty())
            }
            load(listOf(resolvedSong), 0, 0L, true)
        }
    }

    fun selectOnDemandYoutubeMatch(trackId: String, videoId: String) {
        if (lib.onDemand[trackId]?.youtubeVideoId == videoId) return
        lib.updateOnDemandState(trackId) { it.copy(youtubeVideoId = videoId) }
        val idx = queue.indexOfFirst { it.id == trackId }
        if (idx !in queue.indices) return
        val wasCurrent = idx == current
        val pos = if (wasCurrent) player.currentPosition.coerceAtLeast(0L) else 0L
        val wasPlaying = playing || player.isPlaying
        load(queue, current.coerceIn(queue.indices), pos, wasPlaying)
    }

    fun switchOnDemandToLibrary(trackId: String) {
        val readyTrack = lib.onDemand[trackId]?.upgradedTrack ?: return
        val idx = queue.indexOfFirst { it.id == trackId }
        if (idx !in queue.indices) {
            load(listOf(readyTrack), 0, 0L, true)
            return
        }
        val pos = if (idx == current) player.currentPosition.coerceAtLeast(0L) else 0L
        val wasPlaying = playing || player.isPlaying
        val updated = queue.toMutableList().apply { this[idx] = readyTrack }
        load(updated, current.coerceIn(updated.indices), pos, wasPlaying)
    }

    fun checkpoint(publish: Boolean = true) = checkpoint(publish, immediate = false)

    private fun checkpoint(publish: Boolean, immediate: Boolean, positionChanged: Boolean = false) {
        if (queue.isEmpty() || !ready || current !in queue.indices) return
        if (queue.any(Song::isOnDemand)) return
        val snapshot = queueSnapshot()
        lib.saveQueue(snapshot, false)
        if (!publish) return
        if (!shouldPublishQueue(snapshot, positionChanged)) {
            if (positionChanged) {
                publishJob?.cancel()
                publishJob = null
            }
            return
        }
        publishJob?.cancel()
        if (immediate) {
            publishJob = null
            publishQueue(snapshot, positionChanged)
        } else {
            publishJob = scope.launch {
                delay(1500L)
                publishJob = null
                publishQueue(snapshot, positionChanged)
            }
        }
    }

    override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
        if (!ready) return
        val newId = mediaItem?.mediaId
        session?.let { updateHeart(it, newId) }
        val shouldResetRecorded = reason != Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED ||
            newId != lastTransitionMediaId
        lastTransitionReason = reason
        if (shouldResetRecorded && !reconcilingCatalog) {
            recorded = -1
        }
        lastTransitionMediaId = newId
        if (sleep == -1 && reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
            expireSleepTimer()
        } else {
            checkSleepDeadline()
        }
    }

    override fun onPlaybackStateChanged(playbackState: Int) {
        if (!ready || queue.isEmpty()) return
        resolvedDurationMs = player.duration.takeIf { it > 0L } ?: 0L
    }

    override fun onEvents(player: Player, events: Player.Events) {
        if (!ready) return
        if (sleep > 0 && events.contains(Player.EVENT_IS_PLAYING_CHANGED)) {
            if (player.isPlaying) {
                val deadline = lib.prefs.getLong("sleep_deadline", 0L)
                val now = SystemClock.elapsedRealtime()
                if (deadline in 1..now) {
                    expireSleepTimer()
                } else if (deadline > now && timer == null) {
                    armSleepTimer(deadline)
                }
            } else {
                pauseSleepTimer()
            }
        }
        if (queue.isEmpty()) {
            resolvedDurationMs = 0L
            return
        }
        if (reconcilingCatalog || applyingRemoteQueue || loadingQueue) return
        if (events.contains(Player.EVENT_POSITION_DISCONTINUITY)) seekEpoch++
        current = player.currentMediaItemIndex
        playing = player.playWhenReady && player.playbackState != Player.STATE_IDLE && player.playbackState != Player.STATE_ENDED && player.playerError == null
        if ((player.isPlaying || player.playbackState == Player.STATE_READY) && player.playerError == null) {
            val recovered = retryAttempt > 0 || reconnecting || retryNetworkCallback != null || retryJob != null || problem.isNotEmpty()
            if (recovered) {
                cancelAutoRetry()
                problem = ""
                if (::lib.isInitialized) {
                    lib.retryArt()
                    song?.let { lib.prefetchCovers(listOf(it)) }
                }
            }
        }
        if (events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION)) {
            resolvedDurationMs = 0L
            this.player.volume = song?.volume(gain) ?: 1f
            updateOffload()
            prewarmNeighbors(current, warmAudio = playing)
            if (lastTransitionReason != Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED) {
                recorded = -1
            }
        }
        resolvedDurationMs = player.duration.takeIf { it > 0L } ?: 0L
        if (sleep == -1 && player.playbackState == Player.STATE_ENDED) {
            expireSleepTimer()
        } else if (player.isPlaying) {
            checkSleepDeadline()
        }
        if (player.isPlaying && recorded != current) {
            recorded = current
            song?.let { lib.record(it.id, player.currentPosition.coerceAtLeast(0)) }
        }
        if (events.containsAny(Player.EVENT_MEDIA_ITEM_TRANSITION, Player.EVENT_PLAY_WHEN_READY_CHANGED)) {
            checkpoint(player.playbackState != Player.STATE_IDLE, immediate = true)
        } else if (events.contains(Player.EVENT_POSITION_DISCONTINUITY)) {
            checkpoint(player.playbackState != Player.STATE_IDLE, immediate = false, positionChanged = true)
        } else if (events.contains(Player.EVENT_IS_PLAYING_CHANGED)) {
            checkpoint(player.playbackState != Player.STATE_IDLE, immediate = false)
        }
    }

    private fun hasInternetConnection(): Boolean {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return true
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private fun unregisterRetryNetworkCallback() {
        val cb = retryNetworkCallback ?: return
        retryNetworkCallback = null
        runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
    }

    private fun cancelAutoRetry() {
        retryJob?.cancel()
        retryJob = null
        retryAttempt = 0
        retryResumeIndex = -1
        retryResumePosMs = 0L
        reconnecting = false
        unregisterRetryNetworkCallback()
    }

    private fun waitForNetworkAndRetry(resumeIndex: Int, resumePosMs: Long) {
        if (retryNetworkCallback != null) return
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val self = this
                scope.launch {
                    if (retryNetworkCallback !== self) return@launch
                    unregisterRetryNetworkCallback()
                    retryAttempt = 0
                    retryJob?.cancel()
                    retryJob = null
                    reconnecting = true
                    problem = "Reconnecting…"
                    if (::lib.isInitialized) lib.retryArt()
                    executeAutoRetry(resumeIndex, resumePosMs)
                }
            }
        }
        retryNetworkCallback = cb
        runCatching { cm.registerDefaultNetworkCallback(cb) }.onFailure {
            retryNetworkCallback = null
        }
    }

    private fun executeAutoRetry(resumeIndex: Int, resumePosMs: Long) {
        if (!ready || queue.isEmpty() || resumeIndex !in queue.indices) {
            cancelAutoRetry()
            return
        }
        if (resumeIndex == current && resumePosMs > 0L) {
            player.seekTo(resumeIndex, resumePosMs)
        }
        player.prepare()
        player.play()
    }

    override fun onPlayerError(error: PlaybackException) {
        retryJob?.cancel()
        retryJob = null
        val kind = classifyPlaybackError(error)
        if (kind == PlaybackErrorKind.Auth) {
            cancelAutoRetry()
            problem = "Session expired"
            return
        }
        if (kind == PlaybackErrorKind.Unavailable) {
            cancelAutoRetry()
            problem = "Track unavailable"
            return
        }
        if (!ready || queue.isEmpty() || current !in queue.indices) {
            cancelAutoRetry()
            return
        }
        val resumeIndex = current
        val resumePosMs = player.currentPosition.coerceAtLeast(0L).let { pos ->
            if (pos > 0L) pos else retryResumePosMs
        }
        retryResumeIndex = resumeIndex
        retryResumePosMs = resumePosMs

        val activeSong = queue.getOrNull(resumeIndex)
        val pinnedLocally = activeSong != null && activeSong.id in lib.pins && lib.file(activeSong.id).isFile
        if (!pinnedLocally && !hasInternetConnection()) {
            reconnecting = true
            problem = "Waiting for connection…"
            waitForNetworkAndRetry(resumeIndex, resumePosMs)
            return
        }

        val delayMs = playbackRetryDelayMs(kind, retryAttempt)
        if (delayMs != null) {
            val attempt = retryAttempt++
            reconnecting = true
            // Attempt 0 (500 ms) recovers silently so brief Wi-Fi/5G handoffs feel seamless.
            problem = if (attempt == 0) "" else "Reconnecting…"
            retryJob = scope.launch {
                delay(delayMs)
                retryJob = null
                executeAutoRetry(resumeIndex, resumePosMs)
            }
        } else {
            reconnecting = false
            problem = "Connection lost"
            waitForNetworkAndRetry(resumeIndex, resumePosMs)
        }
    }

    fun changeGain(value: String) {
        gain = value
        player.volume = song?.volume(value) ?: 1f
        updateOffload()
        lib.prefs.edit().putString("gain", value).apply()
    }

    fun changeSpeed(value: Float) {
        speed = value
        player.setPlaybackSpeed(value)
        updateOffload()
        lib.prefs.edit().putFloat("speed", value).apply()
    }

    private fun sleepAlarmIntent(): PendingIntent = PendingIntent.getBroadcast(
        this,
        0,
        Intent(ACTION_SLEEP_EXPIRED).setPackage(packageName),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    private fun scheduleSleepAlarm(deadlineMs: Long) {
        val am = getSystemService(AlarmManager::class.java) ?: return
        val pi = sleepAlarmIntent()
        val canExact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am.canScheduleExactAlarms()
        if (canExact) {
            runCatching {
                am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, deadlineMs, pi)
                return
            }
        }
        am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, deadlineMs, pi)
    }

    private fun cancelSleepAlarm() {
        runCatching { getSystemService(AlarmManager::class.java)?.cancel(sleepAlarmIntent()) }
    }

    private fun pauseSleepTimer() {
        timer?.cancel()
        timer = null
        cancelSleepAlarm()
    }

    private fun armSleepTimer(deadline: Long) {
        val remaining = (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0L)
        if (remaining == 0L) {
            expireSleepTimer()
            return
        }
        scheduleSleepAlarm(deadline)
        syncWakeMode()
        timer?.cancel()
        timer = scope.launch {
            if (remaining > OFFLOAD_WAKE_WINDOW_MS) {
                delay(remaining - OFFLOAD_WAKE_WINDOW_MS)
                syncWakeMode()
                val tail = (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0L)
                if (tail > 0L) delay(tail)
            } else {
                delay(remaining)
            }
            expireSleepTimer()
        }
    }

    private fun restoreSleepTimer() {
        val mode = lib.prefs.getInt("sleep_mode", 0)
        val deadline = lib.prefs.getLong("sleep_deadline", 0L)
        val resolved = resolveRestoredSleep(mode, deadline, SystemClock.elapsedRealtime())
        when {
            resolved.mode == -1 -> sleep = -1
            resolved.mode > 0 && resolved.remainingMs > 0 -> {
                sleep = resolved.mode
                if (player.isPlaying) {
                    armSleepTimer(deadline)
                }
            }
            else -> {
                sleep = 0
                if (mode != 0 || deadline != 0L) {
                    lib.prefs.edit().remove("sleep_mode").remove("sleep_deadline").apply()
                }
            }
        }
        syncWakeMode()
    }

    private fun checkSleepDeadline() {
        if (!ready || sleep <= 0) return
        val deadline = lib.prefs.getLong("sleep_deadline", 0L)
        if (deadline in 1..SystemClock.elapsedRealtime()) {
            expireSleepTimer()
        } else {
            syncWakeMode()
        }
    }

    private fun expireSleepTimer() {
        if (ready) player.pause()
        sleepAfter(0)
    }

    fun sleepAfter(minutes: Int) {
        pauseSleepTimer()
        sleep = minutes
        if (!ready) return
        when {
            minutes == -1 -> {
                lib.prefs.edit().putInt("sleep_mode", -1).remove("sleep_deadline").apply()
            }
            minutes > 0 -> {
                val delayMs = minutes * 60_000L
                val deadline = SystemClock.elapsedRealtime() + delayMs
                lib.prefs.edit().putInt("sleep_mode", minutes).putLong("sleep_deadline", deadline).apply()
                if (player.isPlaying) {
                    armSleepTimer(deadline)
                }
            }
            else -> {
                sleep = 0
                lib.prefs.edit().remove("sleep_mode").remove("sleep_deadline").apply()
            }
        }
        syncWakeMode()
    }

    fun clearCache() {
        val active = cache ?: return
        val library = lib
        scope.launch(Dispatchers.IO) {
            runCatching {
                active.keys.forEach(active::removeResource)
                library.clearLyricsCache()
                library.api.client.cache?.evictAll()
                library.images.diskCache?.clear()
                library.images.memoryCache?.clear()
            }.onFailure { withContext(Dispatchers.Main) { problem = "Couldn’t clear the cache" } }
        }
    }

    fun releasePlayer() {
        if (session == null) return
        cancelAutoRetry()
        favoriteJob?.cancel()
        favoriteJob = null
        prewarmJob?.cancel()
        prewarmJob = null
        cacheFactory = null
        pauseSleepTimer()
        publishJob?.cancel()
        publishJob = null
        checkpoint(false)
        ready = false
        offloadedPlayback = false
        sleepingForOffload = false
        lastPublishedQueue = null
        lastPublishedQueuePosMs = 0L
        lastTransitionMediaId = null
        wakeMode = C.WAKE_MODE_NONE
        if (::lib.isInitialized) {
            lib.copyCachedLossless = null
            lib.onRemoteQueue = null
            lib.onCatalogUpdated = null
            lib.isPlayingProvider = null
        }
        session?.let(::removeSession)
        session?.release()
        session = null
        player.release()
        val oldCache = cache
        cache = null
        if (oldCache != null) {
            val cacheDirFile = File(cacheDir, "streams")
            val releaseScope = (application as? Grace)?.scope ?: CoroutineScope(SupervisorJob() + Dispatchers.IO)
            val prevJob = cacheReleaseJobs[cacheDirFile]
            val job = releaseScope.launch(Dispatchers.IO, start = CoroutineStart.LAZY) {
                prevJob?.join()
                runCatching { oldCache.release() }
            }
            cacheReleaseJobs[cacheDirFile] = job
            job.invokeOnCompletion { cacheReleaseJobs.remove(cacheDirFile, job) }
            job.start()
        }
        queue = emptyList()
        current = -1
        playing = false
        resolvedDurationMs = 0L
        clearedExplicitly = false
    }

    override fun onDestroy() {
        runCatching { unregisterReceiver(sleepReceiver) }
        scope.cancel()
        releasePlayer()
        super.onDestroy()
    }

    companion object {
        private const val ACTION_SLEEP_EXPIRED = "me.c137.grace.SLEEP_EXPIRED"
        private const val OFFLOAD_WAKE_WINDOW_MS = 120_000L
        private val cacheReleaseJobs = ConcurrentHashMap<File, Job>()
    }
}
