package com.margelo.nitro.graceaudio

import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.Keep
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.CacheWriter
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.facebook.proguard.annotations.DoNotStrip
import com.margelo.nitro.NitroModules
import com.margelo.nitro.core.Promise
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

@DoNotStrip
@Keep
@OptIn(UnstableApi::class)
class HybridGraceAudio : HybridGraceAudioSpec() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val prefetchExecutor = Executors.newSingleThreadExecutor()
  private val listeners = CopyOnWriteArrayList<(AudioPlaybackSnapshot) -> Unit>()

  @Volatile private var queueItems: List<AudioQueueItem> = emptyList()
  @Volatile private var replayGainMode: ReplayGainMode = ReplayGainMode.TRACK
  @Volatile private var replayGainPreampDb: Double = 0.0
  @Volatile private var maxCacheBytes: Long = 512L * 1024L * 1024L
  @Volatile private var lookaheadCount: Int = 2
  @Volatile private var streamQuality: AudioStreamQuality = AudioStreamQuality.LOSSLESS

  // Lock-free playback clock anchor so synchronous JSI getPlaybackClockMs() runs at 120 fps without main-thread hops.
  private val clockAnchorPositionMs = AtomicLong(0L)
  private val clockAnchorElapsedMs = AtomicLong(0L)
  private val clockRunning = AtomicBoolean(false)

  @Volatile private var currentSnapshot = AudioPlaybackSnapshot(
    state = AudioPlaybackState.IDLE,
    currentIndex = -1.0,
    positionMs = 0.0,
    durationMs = 0.0,
    bufferedMs = 0.0,
    cacheUsedBytes = 0.0,
    errorMessage = null,
  )

  private var simpleCache: SimpleCache? = null
  private var httpDataSourceFactory: DefaultHttpDataSource.Factory? = null
  private var cacheDataSourceFactory: CacheDataSource.Factory? = null
  private var exoPlayer: ExoPlayer? = null
  private var mediaSession: MediaSession? = null
  @Volatile private var authHeader: String = ""
  @Volatile private var notificationFavorite: Boolean = false

  companion object {
    private const val ACTION_TOGGLE_FAVORITE = "me.c137.grace.ACTION_TOGGLE_FAVORITE"
    private const val ACTION_CYCLE_REPEAT = "me.c137.grace.ACTION_CYCLE_REPEAT"
  }

  private fun buildNotificationButtons(player: ExoPlayer): List<CommandButton> {
    val favoriteButton = CommandButton.Builder(
      if (notificationFavorite) CommandButton.ICON_HEART_FILLED else CommandButton.ICON_HEART_UNFILLED,
    )
      .setDisplayName(if (notificationFavorite) "Remove favorite" else "Favorite")
      .setSessionCommand(SessionCommand(ACTION_TOGGLE_FAVORITE, Bundle.EMPTY))
      .build()

    val repeatIcon = when (player.repeatMode) {
      Player.REPEAT_MODE_ONE -> CommandButton.ICON_REPEAT_ONE
      Player.REPEAT_MODE_ALL -> CommandButton.ICON_REPEAT_ALL
      else -> CommandButton.ICON_REPEAT_OFF
    }
    val repeatButton = CommandButton.Builder(repeatIcon)
      .setDisplayName("Repeat")
      .setSessionCommand(SessionCommand(ACTION_CYCLE_REPEAT, Bundle.EMPTY))
      .build()

    // Matches Symfonium's Android 13+ media notification slots: Prev, Scrubber, Next, Favorite, Repeat.
    return listOf(favoriteButton, repeatButton)
  }

  private fun ensureMediaSessionOnMain(player: ExoPlayer): MediaSession {
    mediaSession?.let { return it }
    val ctx = requireContext()
    val callback = object : MediaSession.Callback {
      override fun onConnect(
        session: MediaSession,
        controller: MediaSession.ControllerInfo,
      ): MediaSession.ConnectionResult {
        val sessionCommands = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon()
          .add(SessionCommand(ACTION_TOGGLE_FAVORITE, Bundle.EMPTY))
          .add(SessionCommand(ACTION_CYCLE_REPEAT, Bundle.EMPTY))
          .build()
        return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
          .setAvailableSessionCommands(sessionCommands)
          .setCustomLayout(buildNotificationButtons(player))
          .build()
      }

      override fun onCustomCommand(
        session: MediaSession,
        controller: MediaSession.ControllerInfo,
        customCommand: SessionCommand,
        args: Bundle,
      ): ListenableFuture<SessionResult> {
        when (customCommand.customAction) {
          ACTION_TOGGLE_FAVORITE -> {
            notificationFavorite = !notificationFavorite
            session.setCustomLayout(buildNotificationButtons(player))
          }
          ACTION_CYCLE_REPEAT -> {
            player.repeatMode = when (player.repeatMode) {
              Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
              Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
              else -> Player.REPEAT_MODE_OFF
            }
            session.setCustomLayout(buildNotificationButtons(player))
          }
        }
        return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
      }
    }
    val session = MediaSession.Builder(ctx, player)
      .setId("grace-media-session")
      .setCallback(callback)
      .build()
    session.setCustomLayout(buildNotificationButtons(player))
    mediaSession = session
    return session
  }

  private fun requireContext() =
    NitroModules.applicationContext
      ?: GraceAudioAppContext.applicationContext
      ?: throw IllegalStateException("Android application context is not initialized.")

  private fun ensureCacheFactory(): CacheDataSource.Factory {
    cacheDataSourceFactory?.let { return it }
    val ctx = requireContext()
    val cacheDir = File(ctx.cacheDir, "grace-media-cache")
    if (!cacheDir.exists()) cacheDir.mkdirs()
    val dbProvider = StandaloneDatabaseProvider(ctx)
    val evictor = LeastRecentlyUsedCacheEvictor(maxCacheBytes)
    val cache = SimpleCache(cacheDir, evictor, dbProvider)
    simpleCache = cache

    val httpFactory = DefaultHttpDataSource.Factory()
      .setUserAgent("GraceAndroid/0.1.0")
      .setAllowCrossProtocolRedirects(true)
      .setConnectTimeoutMs(10_000)
      .setReadTimeoutMs(15_000)
    if (authHeader.isNotBlank()) {
      httpFactory.setDefaultRequestProperties(mapOf("Authorization" to authHeader))
    }
    httpDataSourceFactory = httpFactory

    val factory = CacheDataSource.Factory()
      .setCache(cache)
      .setUpstreamDataSourceFactory(httpFactory)
      .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
    cacheDataSourceFactory = factory
    return factory
  }

  private fun ensurePlayerOnMain(): ExoPlayer {
    exoPlayer?.let { return it }
    val ctx = requireContext()
    val cacheFactory = ensureCacheFactory()
    val mediaSourceFactory = DefaultMediaSourceFactory(ctx).setDataSourceFactory(cacheFactory)
    val audioAttributes = AudioAttributes.Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
      .build()

    val player = ExoPlayer.Builder(ctx)
      .setMediaSourceFactory(mediaSourceFactory)
      .setAudioAttributes(audioAttributes, true)
      .setHandleAudioBecomingNoisy(true)
      .build()

    player.addListener(object : Player.Listener {
      override fun onPlaybackStateChanged(playbackState: Int) {
        syncFromPlayer(player, null)
      }

      override fun onIsPlayingChanged(isPlaying: Boolean) {
        syncFromPlayer(player, null)
      }

      override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
        applyReplayGainOnMain(player)
        syncFromPlayer(player, null)
        scheduleLookaheadPrefetch(player.currentMediaItemIndex)
      }

      override fun onPositionDiscontinuity(
        oldPosition: Player.PositionInfo,
        newPosition: Player.PositionInfo,
        reason: Int,
      ) {
        syncFromPlayer(player, null)
      }

      override fun onPlayerError(error: PlaybackException) {
        syncFromPlayer(player, error.message ?: "Playback error")
      }
    })

    exoPlayer = player
    ensureMediaSessionOnMain(player)
    return player
  }

  private fun applyReplayGainOnMain(player: ExoPlayer) {
    val idx = player.currentMediaItemIndex
    val item = queueItems.getOrNull(idx)
    val gainDb = when (replayGainMode) {
      ReplayGainMode.OFF -> 0.0
      ReplayGainMode.ALBUM -> (item?.replayGainAlbumDb ?: item?.replayGainTrackDb ?: 0.0) + replayGainPreampDb
      ReplayGainMode.TRACK -> (item?.replayGainTrackDb ?: item?.replayGainAlbumDb ?: 0.0) + replayGainPreampDb
    }
    val linear = 10.0.pow(gainDb / 20.0)
    player.volume = min(1.0, max(0.0, linear)).toFloat()
  }

  private fun mapState(player: ExoPlayer, errorMessage: String?): AudioPlaybackState {
    if (errorMessage != null) return AudioPlaybackState.ERROR
    return when (player.playbackState) {
      Player.STATE_IDLE -> AudioPlaybackState.IDLE
      Player.STATE_BUFFERING -> AudioPlaybackState.BUFFERING
      Player.STATE_ENDED -> AudioPlaybackState.ENDED
      Player.STATE_READY -> if (player.isPlaying) AudioPlaybackState.PLAYING else AudioPlaybackState.PAUSED
      else -> AudioPlaybackState.IDLE
    }
  }

  private fun syncFromPlayer(player: ExoPlayer, errorMessage: String?) {
    val posMs = max(0L, player.currentPosition)
    val durationMs = if (player.duration != C.TIME_UNSET) max(0L, player.duration) else {
      queueItems.getOrNull(player.currentMediaItemIndex)?.durationMs?.toLong() ?: 0L
    }
    val bufferedMs = max(0L, player.bufferedPosition)
    val cacheBytes = simpleCache?.cacheSpace ?: 0L

    clockAnchorPositionMs.set(posMs)
    clockAnchorElapsedMs.set(SystemClock.elapsedRealtime())
    clockRunning.set(player.isPlaying)

    val snapshot = AudioPlaybackSnapshot(
      state = mapState(player, errorMessage),
      currentIndex = player.currentMediaItemIndex.toDouble(),
      positionMs = posMs.toDouble(),
      durationMs = durationMs.toDouble(),
      bufferedMs = bufferedMs.toDouble(),
      cacheUsedBytes = cacheBytes.toDouble(),
      errorMessage = errorMessage,
    )
    currentSnapshot = snapshot
    for (listener in listeners) {
      listener(snapshot)
    }
  }

  private fun scheduleLookaheadPrefetch(currentIndex: Int) {
    val items = queueItems
    if (currentIndex < 0 || items.isEmpty() || lookaheadCount <= 0) return
    val endIdx = min(items.size, currentIndex + 1 + lookaheadCount)
    if (currentIndex + 1 >= endIdx) return
    val upcoming = items.subList(currentIndex + 1, endIdx)
    prefetchExecutor.execute {
      val factory = runCatching { ensureCacheFactory() }.getOrNull() ?: return@execute
      val dataSource = factory.createDataSource()
      for (item in upcoming) {
        runCatching {
          val dataSpec = DataSpec.Builder()
            .setUri(Uri.parse(item.streamUrl))
            .setKey(item.trackId)
            .build()
          CacheWriter(dataSource, dataSpec, null, null).cache()
        }
      }
      mainHandler.post {
        exoPlayer?.let { syncFromPlayer(it, null) }
      }
    }
  }

  override fun loadQueue(items: Array<AudioQueueItem>, startIndex: Double): Promise<Unit> {
    val promise = Promise<Unit>()
    val itemList = items.toList()
    val targetIndex = max(0, min(itemList.size - 1, startIndex.toInt()))
    mainHandler.post {
      try {
        queueItems = itemList
        val player = ensurePlayerOnMain()
        val mediaItems = itemList.map { item ->
          val metaBuilder = MediaMetadata.Builder()
            .setTitle(item.title)
            .setArtist(item.artist)
            .setAlbumTitle(item.album)
          if (!item.artworkUrl.isNullOrEmpty()) {
            metaBuilder.setArtworkUri(Uri.parse(item.artworkUrl))
          }
          MediaItem.Builder()
            .setMediaId(item.trackId)
            .setUri(item.streamUrl)
            .setCustomCacheKey(item.trackId)
            .setMediaMetadata(metaBuilder.build())
            .build()
        }
        player.setMediaItems(mediaItems, targetIndex, 0L)
        player.prepare()
        applyReplayGainOnMain(player)
        syncFromPlayer(player, null)
        scheduleLookaheadPrefetch(targetIndex)
        promise.resolve(Unit)
      } catch (t: Throwable) {
        promise.reject(t)
      }
    }
    return promise
  }

  override fun play() {
    mainHandler.post {
      val player = ensurePlayerOnMain()
      player.playWhenReady = true
      player.play()
      syncFromPlayer(player, null)
    }
  }

  override fun pause() {
    mainHandler.post {
      exoPlayer?.let { player ->
        player.pause()
        syncFromPlayer(player, null)
      }
    }
  }

  override fun seekTo(positionMs: Double) {
    val target = max(0L, positionMs.toLong())
    mainHandler.post {
      exoPlayer?.let { player ->
        player.seekTo(target)
        syncFromPlayer(player, null)
      }
    }
  }

  override fun skipToIndex(index: Double) {
    val target = index.toInt()
    mainHandler.post {
      exoPlayer?.let { player ->
        if (target in 0 until player.mediaItemCount) {
          player.seekTo(target, 0L)
          applyReplayGainOnMain(player)
          syncFromPlayer(player, null)
          scheduleLookaheadPrefetch(target)
        }
      }
    }
  }

  override fun setReplayGain(mode: ReplayGainMode, preampDb: Double) {
    replayGainMode = mode
    replayGainPreampDb = preampDb
    mainHandler.post {
      exoPlayer?.let { applyReplayGainOnMain(it) }
    }
  }

  override fun setAuthHeader(headerValue: String) {
    val trimmed = headerValue.trim()
    authHeader = trimmed
    httpDataSourceFactory?.setDefaultRequestProperties(
      if (trimmed.isNotEmpty()) mapOf("Authorization" to trimmed) else emptyMap(),
    )
  }

  override fun configurePrefetch(
    maxCacheBytes: Double,
    lookaheadCount: Double,
    quality: AudioStreamQuality,
  ) {
    this.maxCacheBytes = max(16L * 1024L * 1024L, maxCacheBytes.toLong())
    this.lookaheadCount = max(0, min(5, lookaheadCount.toInt()))
    this.streamQuality = quality
  }

  override fun prefetchTracks(items: Array<AudioQueueItem>): Promise<Unit> {
    val promise = Promise<Unit>()
    val list = items.toList()
    prefetchExecutor.execute {
      try {
        val factory = ensureCacheFactory()
        val dataSource = factory.createDataSource()
        for (item in list) {
          val dataSpec = DataSpec.Builder()
            .setUri(Uri.parse(item.streamUrl))
            .setKey(item.trackId)
            .build()
          CacheWriter(dataSource, dataSpec, null, null).cache()
        }
        mainHandler.post {
          exoPlayer?.let { syncFromPlayer(it, null) }
        }
        promise.resolve(Unit)
      } catch (t: Throwable) {
        promise.reject(t)
      }
    }
    return promise
  }

  override fun getPlaybackClockMs(): Double {
    val base = clockAnchorPositionMs.get()
    if (!clockRunning.get()) return base.toDouble()
    val delta = max(0L, SystemClock.elapsedRealtime() - clockAnchorElapsedMs.get())
    val duration = currentSnapshot.durationMs.toLong()
    val computed = if (duration > 0L) min(duration, base + delta) else base + delta
    return computed.toDouble()
  }

  override fun getSnapshot(): AudioPlaybackSnapshot = currentSnapshot

  override fun onStateChange(listener: (snapshot: AudioPlaybackSnapshot) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }
}
