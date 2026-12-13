@file:androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
package me.c137.grace

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.*
import androidx.compose.runtime.*
import androidx.media3.common.*
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.*
import androidx.media3.datasource.cache.*
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import java.io.File
import kotlinx.coroutines.*
import org.json.JSONArray

class Playback : MediaSessionService(), Player.Listener {
    inner class Local : Binder() { val service get() = this@Playback }
    private val binder = Local()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var session: MediaSession? = null
    private lateinit var cache: SimpleCache
    private lateinit var lib: Library
    lateinit var player: ExoPlayer
    var queue by mutableStateOf(emptyList<Song>())
    var current by mutableIntStateOf(-1)
    val song get() = queue.getOrNull(current)
    var playing by mutableStateOf(false)
    var seekEpoch by mutableIntStateOf(0)
    var problem by mutableStateOf("")
    var speed by mutableFloatStateOf(1f)
    var gain by mutableStateOf("Track")
    var sleep by mutableIntStateOf(0)
    private var timer: Job? = null
    private var recorded = -1
    private var ready by mutableStateOf(false)

    override fun onBind(intent: Intent?) = if (intent?.action == "me.c137.grace.LOCAL") binder else super.onBind(intent)
    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo) = session

    fun attach(library: Library) {
        if (session != null && lib === library) return
        releasePlayer()
        lib = library
        cache = SimpleCache(File(cacheDir, "streams"), LeastRecentlyUsedCacheEvictor(128L shl 20),
            StandaloneDatabaseProvider(this))
        val streaming = CacheDataSource.Factory().setCache(cache)
            .setUpstreamDataSourceFactory(OkHttpDataSource.Factory(lib.api.client))
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
        val source = ResolvingDataSource.Factory(DefaultDataSource.Factory(this, streaming)) { spec ->
            val id = spec.uri.pathSegments.getOrNull(spec.uri.pathSegments.size - 2)
            val pin = id?.let(library::file)
            if (pin != null && id in library.pins && pin.isFile)
                spec.withUri(Uri.fromFile(pin)) else spec
        }
        player = ExoPlayer.Builder(this).setMediaSourceFactory(DefaultMediaSourceFactory(source))
            .setWakeMode(C.WAKE_MODE_LOCAL).setHandleAudioBecomingNoisy(true)
            .setAudioAttributes(AudioAttributes.DEFAULT, true).build()
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .setAudioOffloadPreferences(TrackSelectionParameters.AudioOffloadPreferences.Builder()
                .setAudioOffloadMode(TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED)
                .build()).build()
        player.addListener(this)
        session = MediaSession.Builder(this, player).setSessionActivity(PendingIntent.getActivity(this, 0,
            Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)).build()
        addSession(requireNotNull(session))
        changeSpeed(lib.prefs.getFloat("speed", 1f))
        changeGain(lib.prefs.getString("gain", "Track")!!)
        ready = true
    }

    fun restore() {
        if (!ready || queue.isNotEmpty() || lib.songs.isEmpty() || lib.syncing && lib.queue == null) return
        val saved = lib.queue
        val ids = saved?.getJSONArray("trackIds")?.strings().orEmpty()
        val found = ids.mapNotNull(lib.index::get)
        val list = found.ifEmpty { lib.songs }
        val at = saved?.optInt("currentIndex") ?: 0
        val index = ids.take(at.coerceAtLeast(0)).count { it in lib.index }.coerceIn(list.indices)
        load(list, index, if (list[index].id == ids.getOrNull(at)) saved?.optLong("positionMs") ?: 0 else 0, false)
    }

    private fun item(s: Song) = MediaItem.Builder().setMediaId(s.id).setUri(lib.stream(s.id))
        .setCustomCacheKey("${lib.account}/${s.id}/${s.updated}")
        .setMediaMetadata(MediaMetadata.Builder().setTitle(s.title).setArtist(s.artist)
            .setAlbumTitle(s.album).build()).build()

    fun load(list: List<Song>, index: Int, position: Long = 0, play: Boolean = true) {
        if (index !in list.indices) return
        problem = ""
        recorded = -1
        queue = list
        current = index
        player.setMediaItems(list.map(::item), index, position)
        if (play) { player.prepare(); player.play() }
        checkpoint(play)
    }

    fun toggle() {
        if (playing) player.pause() else {
            problem = ""
            if (player.playbackState == Player.STATE_ENDED) player.seekToDefaultPosition()
            player.prepare()
            player.play()
        }
    }

    fun go(index: Int) {
        if (index !in queue.indices) return
        player.seekToDefaultPosition(index)
        player.prepare()
        player.play()
    }

    fun move(from: Int, to: Int) {
        if (from !in queue.indices || to !in queue.indices || from == to) return
        queue = queue.moved(from, to)
        player.moveMediaItem(from, to)
        current = player.currentMediaItemIndex
        recorded = current
        checkpoint()
    }

    fun remove(index: Int) {
        if (index !in queue.indices || index == current) return
        queue = queue.toMutableList().apply { removeAt(index) }
        player.removeMediaItem(index)
        current = player.currentMediaItemIndex
        checkpoint()
    }

    fun next(s: Song) {
        val at = current + 1
        queue = queue.toMutableList().apply { add(at, s) }
        player.addMediaItem(at, item(s))
        checkpoint()
    }

    fun checkpoint(publish: Boolean = true) {
        if (queue.isEmpty() || !ready || current !in queue.indices) return
        lib.saveQueue(json("trackIds" to JSONArray(queue.map { it.id }), "currentIndex" to current,
            "positionMs" to player.currentPosition.coerceAtLeast(0), "isPlaying" to player.isPlaying), publish)
    }

    override fun onEvents(player: Player, events: Player.Events) {
        if (queue.isEmpty() || !ready) return
        if (events.contains(Player.EVENT_POSITION_DISCONTINUITY)) seekEpoch++
        current = player.currentMediaItemIndex
        playing = player.playWhenReady && player.playbackState != Player.STATE_ENDED && player.playerError == null
        if (events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION)) {
            this.player.volume = song?.volume(gain) ?: 1f
            recorded = -1
        }
        if (player.isPlaying && recorded != current) {
            recorded = current
            song?.let { lib.record(it.id, player.currentPosition.coerceAtLeast(0)) }
        }
        if (events.containsAny(Player.EVENT_PLAY_WHEN_READY_CHANGED, Player.EVENT_POSITION_DISCONTINUITY,
                Player.EVENT_IS_PLAYING_CHANGED)) checkpoint(player.playbackState != Player.STATE_IDLE)
    }

    override fun onPlayerError(error: PlaybackException) { problem = "Playback interrupted · Tap play to retry" }

    fun changeGain(value: String) {
        gain = value
        player.volume = song?.volume(value) ?: 1f
        lib.prefs.edit().putString("gain", value).apply()
    }

    fun changeSpeed(value: Float) {
        speed = value
        player.setPlaybackSpeed(value)
        lib.prefs.edit().putFloat("speed", value).apply()
    }

    fun sleepAfter(minutes: Int) {
        timer?.cancel()
        sleep = minutes
        if (minutes > 0) timer = scope.launch {
            delay(minutes * 60000L)
            player.pause()
            sleep = 0
        }
    }

    fun clearCache() {
        val active = cache
        scope.launch(Dispatchers.IO) {
            runCatching { active.keys.forEach(active::removeResource) }
                .onFailure { withContext(Dispatchers.Main) { problem = "Couldn’t clear the cache" } }
        }
    }

    fun releasePlayer() {
        if (session == null) return
        sleepAfter(0)
        checkpoint(false)
        ready = false
        session?.let(::removeSession)
        session?.release()
        session = null
        player.release()
        cache.release()
        queue = emptyList()
        current = -1
        playing = false
    }

    override fun onDestroy() {
        scope.cancel()
        releasePlayer()
        super.onDestroy()
    }
}
