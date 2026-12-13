package com.margelo.nitro.graceaudio

import android.app.PendingIntent
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.Keep
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.core.graphics.ColorUtils
import androidx.core.view.WindowCompat
import androidx.palette.graphics.Palette
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceBitmapLoader
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.FileDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.CacheBitmapLoader
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.facebook.proguard.annotations.DoNotStrip
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import com.margelo.nitro.NitroModules
import com.margelo.nitro.core.Promise
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import org.json.JSONObject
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
  private val bitmapExecutor = MoreExecutors.listeningDecorator(Executors.newFixedThreadPool(2))
  private val cacheLock = Any()
  private val listeners = CopyOnWriteArrayList<(AudioPlaybackSnapshot) -> Unit>()
  private val remoteActionListeners = CopyOnWriteArrayList<(String) -> Unit>()
  private val artworkPaletteCache = Collections.synchronizedMap(
    object : LinkedHashMap<String, String>(64, 0.75f, true) {
      override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean =
        size > 64
    },
  )

  @Volatile private var queueItems: List<AudioQueueItem> = emptyList()
  @Volatile private var replayGainMode: ReplayGainMode = ReplayGainMode.TRACK
  @Volatile private var replayGainPreampDb: Double = 0.0
  @Volatile private var playbackRate: Double = 1.0
  @Volatile private var repeatModeValue: Int = Player.REPEAT_MODE_OFF
  @Volatile private var maxCacheBytes: Long = 128L * 1024L * 1024L
  @Volatile private var lookaheadCount: Int = 1
  @Volatile private var allowCellular = false
  private var pendingTarget: String? = null
  private val lastClearGeneration = AtomicLong(0L)
  private val prefetchGeneration = AtomicLong(0L)

  // Clock reads interpolate from player events without posting work to the main thread.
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
  private var mediaDataSourceFactory: DataSource.Factory? = null
  private var exoPlayer: ExoPlayer? = null
  private var mediaSession: MediaSession? = null
  @Volatile private var authHeader: String = ""
  @Volatile private var notificationFavorite: Boolean = false
  @Volatile private var notificationShuffle: Boolean = false

  companion object {
    private const val ACTION_TOGGLE_FAVORITE = "me.c137.grace.ACTION_TOGGLE_FAVORITE"
    private const val ACTION_TOGGLE_SHUFFLE = "me.c137.grace.ACTION_TOGGLE_SHUFFLE"
    private const val ACTION_CYCLE_REPEAT = "me.c137.grace.ACTION_CYCLE_REPEAT"
    private const val PINNED_MEDIA_DIR = "pinned-media"
    private const val MAX_LOOKAHEAD_PREFETCH_BYTES = 48L * 1024L * 1024L
  }

  private fun buildNotificationButtons(player: ExoPlayer): List<CommandButton> {
    val favoriteButton = CommandButton.Builder(
      if (notificationFavorite) CommandButton.ICON_HEART_FILLED else CommandButton.ICON_HEART_UNFILLED,
    )
      .setDisplayName(if (notificationFavorite) "Remove favorite" else "Favorite")
      .setSessionCommand(SessionCommand(ACTION_TOGGLE_FAVORITE, Bundle.EMPTY))
      .build()

    val shuffleButton = CommandButton.Builder(
      if (notificationShuffle) CommandButton.ICON_SHUFFLE_ON else CommandButton.ICON_SHUFFLE_OFF,
    )
      .setDisplayName("Shuffle")
      .setSessionCommand(SessionCommand(ACTION_TOGGLE_SHUFFLE, Bundle.EMPTY))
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

    return listOf(favoriteButton, shuffleButton, repeatButton)
  }

  private fun emitRemoteAction(action: String) {
    for (listener in remoteActionListeners) {
      listener(action)
    }
  }

  private fun startSessionServiceIfNeeded() {
    val ctx = runCatching { requireContext() }.getOrNull() ?: return
    runCatching {
      ctx.startService(Intent(ctx, GraceMediaSessionService::class.java))
    }
  }

  private fun ensureMediaSessionOnMain(player: ExoPlayer): MediaSession {
    mediaSession?.let { return it }
    val ctx = requireContext()
    ensureCacheFactory()
    val httpFactory = httpDataSourceFactory
      ?: throw IllegalStateException("HTTP data source factory is not initialized.")

    val bitmapLoader = CacheBitmapLoader(
      DataSourceBitmapLoader(
        bitmapExecutor,
        DefaultDataSource.Factory(ctx, httpFactory),
      ),
    )

    val launchIntent = Intent().apply {
      setClassName(ctx.packageName, "me.c137.grace.MainActivity")
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val sessionActivity = PendingIntent.getActivity(
      ctx,
      0,
      launchIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val callback = object : MediaSession.Callback {
      override fun onConnect(
        session: MediaSession,
        controller: MediaSession.ControllerInfo,
      ): MediaSession.ConnectionResult {
        val sessionCommands = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon()
          .add(SessionCommand(ACTION_TOGGLE_FAVORITE, Bundle.EMPTY))
          .add(SessionCommand(ACTION_TOGGLE_SHUFFLE, Bundle.EMPTY))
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
            emitRemoteAction("favorite")
          }
          ACTION_TOGGLE_SHUFFLE -> {
            notificationShuffle = !notificationShuffle
            session.setCustomLayout(buildNotificationButtons(player))
            emitRemoteAction("shuffle")
          }
          ACTION_CYCLE_REPEAT -> {
            player.repeatMode = when (player.repeatMode) {
              Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
              Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
              else -> Player.REPEAT_MODE_OFF
            }
            session.setCustomLayout(buildNotificationButtons(player))
            emitRemoteAction("repeat")
          }
        }
        return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
      }
    }

    val session = MediaSession.Builder(ctx, player)
      .setId("grace-media-session")
      .setSessionActivity(sessionActivity)
      .setBitmapLoader(bitmapLoader)
      .setCallback(callback)
      .build()
    session.setCustomLayout(buildNotificationButtons(player))
    mediaSession = session
    GraceMediaSessionRegistry.setSession(session)
    startSessionServiceIfNeeded()
    return session
  }

  private fun requireContext() =
    NitroModules.applicationContext
      ?: GraceAudioAppContext.applicationContext
      ?: throw IllegalStateException("Android application context is not initialized.")

  private fun getPinnedDir(): File {
    val ctx = requireContext()
    val dir = File(ctx.filesDir, PINNED_MEDIA_DIR)
    if (!dir.exists()) dir.mkdirs()
    return dir
  }

  private fun getPinnedFile(trackId: String): File? {
    val encoded = Uri.encode(trackId)
    if (encoded.isEmpty() || encoded == "." || encoded == "..") return null
    val dir = runCatching { getPinnedDir() }.getOrNull() ?: return null
    return File(dir, encoded)
  }

  @Synchronized
  private fun ensureCacheFactory(): DataSource.Factory {
    mediaDataSourceFactory?.let { return it }
    val ctx = requireContext()
    val cacheDir = File(ctx.cacheDir, "grace-media-cache")
    if (!cacheDir.exists()) cacheDir.mkdirs()
    val dbProvider = StandaloneDatabaseProvider(ctx)
    val evictor = LeastRecentlyUsedCacheEvictor(maxCacheBytes)
    val cache = SimpleCache(cacheDir, evictor, dbProvider)
    simpleCache = cache

    val httpFactory = DefaultHttpDataSource.Factory()
      .setUserAgent("GraceAndroid/0.2.0")
      .setAllowCrossProtocolRedirects(true)
      .setConnectTimeoutMs(10_000)
      .setReadTimeoutMs(15_000)
    if (authHeader.isNotBlank()) {
      httpFactory.setDefaultRequestProperties(mapOf("Authorization" to authHeader))
    }
    httpDataSourceFactory = httpFactory

    val cacheFactory = CacheDataSource.Factory()
      .setCache(cache)
      .setUpstreamDataSourceFactory(httpFactory)
      .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
    cacheDataSourceFactory = cacheFactory

    val resolvedFactory = DataSource.Factory {
      PinnedAwareDataSource(
        fileDataSource = FileDataSource(),
        cacheDataSource = cacheFactory.createDataSource(),
        resolvePinnedFile = ::getPinnedFile,
      )
    }
    mediaDataSourceFactory = resolvedFactory
    return resolvedFactory
  }

  private fun ensurePlayerOnMain(): ExoPlayer {
    exoPlayer?.let { return it }
    val ctx = requireContext()
    val dataSourceFactory = ensureCacheFactory()
    val mediaSourceFactory = DefaultMediaSourceFactory(ctx).setDataSourceFactory(dataSourceFactory)
    val audioAttributes = AudioAttributes.Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
      .build()

    val loadControl = DefaultLoadControl.Builder()
      .setBufferDurationsMs(15_000, 45_000, 1_500, 3_000)
      .setPrioritizeTimeOverSizeThresholds(true)
      .build()

    val player = ExoPlayer.Builder(ctx)
      .setMediaSourceFactory(mediaSourceFactory)
      .setLoadControl(loadControl)
      .setAudioAttributes(audioAttributes, true)
      .setHandleAudioBecomingNoisy(true)
      .setWakeMode(C.WAKE_MODE_LOCAL)
      .build()

    applyAudioOffloadOnMain(player)
    player.setPlaybackSpeed(playbackRate.toFloat())
    player.repeatMode = repeatModeValue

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

  private fun buildMediaItem(item: AudioQueueItem): MediaItem {
    val metaBuilder = MediaMetadata.Builder()
      .setTitle(item.title)
      .setArtist(item.artist)
      .setAlbumTitle(item.album)
    if (!item.artworkUrl.isNullOrEmpty()) {
      metaBuilder.setArtworkUri(Uri.parse(item.artworkUrl))
    }
    // Resolve pins at open time so pinning or unpinning never invalidates a queued URI.
    return MediaItem.Builder()
      .setMediaId(item.trackId)
      .setUri(Uri.parse(item.streamUrl))
      .setCustomCacheKey(item.trackId)
      .setMediaMetadata(metaBuilder.build())
      .build()
  }

  private fun applyAudioOffloadOnMain(player: ExoPlayer) {
    val canOffload = kotlin.math.abs(playbackRate - 1.0) < 0.01
    val offloadPrefs = TrackSelectionParameters.AudioOffloadPreferences.Builder()
      .setAudioOffloadMode(
        if (canOffload) {
          TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED
        } else {
          TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_DISABLED
        },
      )
      .setIsGaplessSupportRequired(true)
      .setIsSpeedChangeSupportRequired(false)
      .build()
    player.trackSelectionParameters = player.trackSelectionParameters
      .buildUpon()
      .setAudioOffloadPreferences(offloadPrefs)
      .build()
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
      currentIndex = if (player.mediaItemCount == 0) -1.0 else player.currentMediaItemIndex.toDouble(),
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

  private fun canPrefetch(): Boolean {
    if (lookaheadCount == 0) return false
    val manager = requireContext().getSystemService(ConnectivityManager::class.java) ?: return false
    val network = manager.activeNetwork ?: return false
    val capabilities = manager.getNetworkCapabilities(network) ?: return false
    return allowCellular || (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) &&
      !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR))
  }

  @Synchronized
  private fun cancelPrefetch() {
    prefetchGeneration.incrementAndGet()
    pendingTarget = null
  }

  // Both the native gapless transition and the JS planner request the same single job.
  @Synchronized
  private fun scheduleLookaheadPrefetch(currentIndex: Int) {
    val item = queueItems.getOrNull(currentIndex + 1)
    if (currentIndex < 0 || item == null || lookaheadCount == 0) {
      cancelPrefetch()
      return
    }
    if (pendingTarget == item.trackId) return
    val generation = prefetchGeneration.incrementAndGet()
    pendingTarget = item.trackId
    prefetchExecutor.execute {
      try {
        if (generation != prefetchGeneration.get() || !canPrefetch()) return@execute
        if (getPinnedFile(item.trackId)?.isFile == true) return@execute
        ensureCacheFactory()
        val source = cacheDataSourceFactory?.createDataSource() ?: return@execute
        var remaining = item.sizeBytes.toLong().takeIf { it > 0L }
          ?.coerceAtMost(MAX_LOOKAHEAD_PREFETCH_BYTES) ?: MAX_LOOKAHEAD_PREFETCH_BYTES
        if (simpleCache?.isCached(item.trackId, 0L, remaining) == true) return@execute
        val spec = DataSpec.Builder()
          .setUri(Uri.parse(item.streamUrl))
          .setKey(item.trackId)
          .setLength(remaining)
          .build()
        try {
          source.open(spec)
          val buffer = ByteArray(64 * 1024)
          var untilNetworkCheck = 1024 * 1024
          while (remaining > 0L && generation == prefetchGeneration.get()) {
            val read = source.read(buffer, 0, min(buffer.size.toLong(), remaining).toInt())
            if (read <= 0) break
            remaining -= read
            untilNetworkCheck -= read
            if (untilNetworkCheck <= 0) {
              if (!canPrefetch()) break
              untilNetworkCheck = 1024 * 1024
            }
          }
        } finally {
          source.close()
          // Closing a cancelled CacheDataSource can commit its last partial span.
          if (generation < lastClearGeneration.get()) simpleCache?.removeResource(item.trackId)
        }
      } catch (_: Exception) {
        // Speculative reads are optional. Playback retries on demand.
      } finally {
        mainHandler.post {
          if (generation == prefetchGeneration.get()) {
            exoPlayer?.let { syncFromPlayer(it, null) }
          }
        }
      }
    }
  }

  override fun reorderQueue(items: Array<AudioQueueItem>, currentIndex: Double) {
    val reordered = items.toList()
    val target = currentIndex.toInt()
    mainHandler.post {
      val player = exoPlayer ?: return@post
      if (reordered.getOrNull(target)?.trackId != player.currentMediaItem?.mediaId) return@post
      // Leave the playing MediaSource in place, including its buffered samples and position.
      val current = player.currentMediaItemIndex
      queueItems = reordered
      player.replaceMediaItems(current + 1, player.mediaItemCount, reordered.drop(target + 1).map(::buildMediaItem))
      player.replaceMediaItems(0, current, reordered.take(target).map(::buildMediaItem))
      syncFromPlayer(player, null)
      scheduleLookaheadPrefetch(target)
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
        val mediaItems = itemList.map(::buildMediaItem)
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

  override fun insertNext(items: Array<AudioQueueItem>): Promise<Unit> {
    val promise = Promise<Unit>()
    val itemList = items.toList()
    if (itemList.isEmpty()) {
      promise.resolve(Unit)
      return promise
    }
    mainHandler.post {
      try {
        val player = ensurePlayerOnMain()
        val currentIdx = player.currentMediaItemIndex
        val insertIndex = if (currentIdx >= 0 && currentIdx < queueItems.size) {
          currentIdx + 1
        } else {
          queueItems.size
        }
        val mutable = queueItems.toMutableList()
        val safeIndex = insertIndex.coerceIn(0, mutable.size)
        mutable.addAll(safeIndex, itemList)
        queueItems = mutable
        val mediaItems = itemList.map(::buildMediaItem)
        player.addMediaItems(safeIndex, mediaItems)
        if (player.playbackState == Player.STATE_IDLE && mutable.isNotEmpty()) {
          player.prepare()
        }
        syncFromPlayer(player, null)
        scheduleLookaheadPrefetch(player.currentMediaItemIndex)
        promise.resolve(Unit)
      } catch (t: Throwable) {
        promise.reject(t)
      }
    }
    return promise
  }

  override fun appendQueue(items: Array<AudioQueueItem>): Promise<Unit> {
    val promise = Promise<Unit>()
    val itemList = items.toList()
    if (itemList.isEmpty()) {
      promise.resolve(Unit)
      return promise
    }
    mainHandler.post {
      try {
        val player = ensurePlayerOnMain()
        val mutable = queueItems.toMutableList()
        mutable.addAll(itemList)
        queueItems = mutable
        val mediaItems = itemList.map(::buildMediaItem)
        player.addMediaItems(mediaItems)
        if (player.playbackState == Player.STATE_IDLE && mutable.isNotEmpty()) {
          player.prepare()
        }
        syncFromPlayer(player, null)
        scheduleLookaheadPrefetch(player.currentMediaItemIndex)
        promise.resolve(Unit)
      } catch (t: Throwable) {
        promise.reject(t)
      }
    }
    return promise
  }

  override fun removeQueueItem(index: Double): Promise<Unit> {
    val promise = Promise<Unit>()
    val idx = index.toInt()
    mainHandler.post {
      try {
        val player = ensurePlayerOnMain()
        if (idx in 0 until player.mediaItemCount && idx in queueItems.indices) {
          val mutable = queueItems.toMutableList()
          mutable.removeAt(idx)
          queueItems = mutable
          player.removeMediaItem(idx)
          applyReplayGainOnMain(player)
          syncFromPlayer(player, null)
          scheduleLookaheadPrefetch(player.currentMediaItemIndex)
        }
        promise.resolve(Unit)
      } catch (t: Throwable) {
        promise.reject(t)
      }
    }
    return promise
  }

  override fun moveQueueItem(fromIndex: Double, toIndex: Double): Promise<Unit> {
    val promise = Promise<Unit>()
    val from = fromIndex.toInt()
    val to = toIndex.toInt()
    mainHandler.post {
      try {
        val player = ensurePlayerOnMain()
        if (
          from in 0 until player.mediaItemCount &&
          to in 0 until player.mediaItemCount &&
          from in queueItems.indices &&
          to in queueItems.indices &&
          from != to
        ) {
          val mutable = queueItems.toMutableList()
          val moved = mutable.removeAt(from)
          mutable.add(to, moved)
          queueItems = mutable
          player.moveMediaItem(from, to)
          syncFromPlayer(player, null)
          scheduleLookaheadPrefetch(player.currentMediaItemIndex)
        }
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
      startSessionServiceIfNeeded()
      if (player.playbackState == Player.STATE_ENDED && player.mediaItemCount > 0) {
        val targetIndex = player.currentMediaItemIndex.coerceIn(0, player.mediaItemCount - 1)
        player.seekTo(targetIndex, 0L)
      }
      if (player.playbackState == Player.STATE_IDLE && player.mediaItemCount > 0) {
        player.prepare()
      }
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

  override fun setPlaybackRate(rate: Double) {
    val clamped = if (rate.isNaN()) 1.0 else rate.coerceIn(0.5, 2.0)
    playbackRate = clamped
    mainHandler.post {
      exoPlayer?.let { player ->
        val posMs = max(0L, player.currentPosition)
        clockAnchorPositionMs.set(posMs)
        clockAnchorElapsedMs.set(SystemClock.elapsedRealtime())
        clockRunning.set(player.isPlaying)
        applyAudioOffloadOnMain(player)
        player.setPlaybackSpeed(clamped.toFloat())
      }
    }
  }

  override fun setRepeatMode(mode: String) {
    val target = when (mode) {
      "one" -> Player.REPEAT_MODE_ONE
      "all" -> Player.REPEAT_MODE_ALL
      else -> Player.REPEAT_MODE_OFF
    }
    repeatModeValue = target
    mainHandler.post {
      exoPlayer?.let { player ->
        player.repeatMode = target
        mediaSession?.setCustomLayout(buildNotificationButtons(player))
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
    allowCellular: Boolean,
  ) {
    this.maxCacheBytes = max(16L * 1024L * 1024L, maxCacheBytes.toLong())
    cancelPrefetch()
    this.allowCellular = allowCellular
    this.lookaheadCount = lookaheadCount.toInt().coerceIn(0, 1)
  }

  override fun prefetchTracks(items: Array<AudioQueueItem>): Promise<Unit> {
    val promise = Promise<Unit>()
    mainHandler.post {
      val index = exoPlayer?.currentMediaItemIndex ?: -1
      if (index >= 0 && items.firstOrNull()?.trackId == queueItems.getOrNull(index + 1)?.trackId) {
        scheduleLookaheadPrefetch(index)
      }
      prefetchExecutor.execute { promise.resolve(Unit) }
    }
    return promise
  }

  override fun getCachedTrackIds(): Array<String> {
    synchronized(cacheLock) {
      val ids = LinkedHashSet<String>()
      val cache = runCatching {
        ensureCacheFactory()
        simpleCache
      }.getOrNull()
      if (cache != null) {
        for (key in cache.keys) {
          if (cache.getCachedSpans(key).isNotEmpty()) {
            ids.add(key)
          }
        }
      }
      val pinnedDir = runCatching { getPinnedDir() }.getOrNull()
      if (pinnedDir != null && pinnedDir.isDirectory) {
        pinnedDir.listFiles()?.forEach { file ->
          if (file.isFile && !file.name.endsWith(".part") && file.length() > 0L) {
            val decoded = Uri.decode(file.name)
            if (decoded.isNotEmpty()) ids.add(decoded)
          }
        }
      }
      return ids.toTypedArray()
    }
  }

  override fun pinTracks(items: Array<AudioQueueItem>): Promise<Unit> {
    val promise = Promise<Unit>()
    val list = items.toList()
    if (list.isEmpty()) {
      promise.resolve(Unit)
      return promise
    }
    cancelPrefetch()
    prefetchExecutor.execute {
      try {
        ensureCacheFactory()
        val dir = getPinnedDir()
        val cacheFactory = cacheDataSourceFactory
          ?: throw IllegalStateException("Cache data source factory is not initialized.")

        for (item in list) {
          val encoded = Uri.encode(item.trackId)
          if (encoded.isEmpty() || encoded == "." || encoded == "..") continue
          val targetFile = File(dir, encoded)
          if (targetFile.isFile && targetFile.length() > 0L) {
            continue
          }
          val partFile = File(dir, "$encoded.part")
          val dataSource = cacheFactory.createDataSource()
          // A known range lets SimpleCache finish a complete pin without probing HTTP for EOF.
          val size = item.sizeBytes.toLong()
          val dataSpec = DataSpec.Builder()
            .apply { if (size > 0L) setLength(size) }
            .setUri(Uri.parse(item.streamUrl))
            .setKey(item.trackId)
            .build()
          try {
            val length = dataSource.open(dataSpec)
            FileOutputStream(partFile).use { out ->
              val buffer = ByteArray(64 * 1024)
              while (true) {
                val read = dataSource.read(buffer, 0, buffer.size)
                if (read == C.RESULT_END_OF_INPUT || read < 0) break
                if (read > 0) out.write(buffer, 0, read)
              }
              out.flush()
            }
            val expected = if (size > 0L) size else length
            check(partFile.length() > 0L && (expected <= 0L || partFile.length() == expected)) {
              "Incomplete offline download."
            }
            check(partFile.renameTo(targetFile)) { "Cannot publish offline download." }
          } catch (t: Throwable) {
            partFile.delete()
            throw t
          } finally {
            runCatching { dataSource.close() }
          }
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

  override fun evictTrack(trackId: String) {
    synchronized(cacheLock) {
      getPinnedFile(trackId)?.let { file ->
        if (file.exists()) file.delete()
      }
      simpleCache?.removeResource(trackId)
    }
    mainHandler.post {
      exoPlayer?.let { syncFromPlayer(it, null) }
    }
  }

  override fun clearCache() {
    synchronized(this) {
      cancelPrefetch()
      lastClearGeneration.set(prefetchGeneration.get())
    }
    synchronized(cacheLock) {
      // Clear transient streaming cache only; explicitly pinned offline files stay intact until unpinned.
      simpleCache?.let { cache ->
        for (key in cache.keys.toList()) {
          cache.removeResource(key)
        }
      }
    }
    mainHandler.post {
      exoPlayer?.let { syncFromPlayer(it, null) }
    }
  }

  override fun setSystemBarsStyle(isDark: Boolean) {
    mainHandler.post {
      val activity = NitroModules.applicationContext?.currentActivity ?: return@post
      val window = activity.window ?: return@post
      val controller = WindowCompat.getInsetsController(window, window.decorView)
      controller.isAppearanceLightStatusBars = !isDark
      controller.isAppearanceLightNavigationBars = !isDark
    }
  }

  override fun getPlaybackClockMs(): Double {
    val base = clockAnchorPositionMs.get()
    if (!clockRunning.get()) return base.toDouble()
    val elapsed = max(0L, SystemClock.elapsedRealtime() - clockAnchorElapsedMs.get())
    val scaledDelta = (elapsed.toDouble() * playbackRate).toLong()
    val duration = currentSnapshot.durationMs.toLong()
    val computed = if (duration > 0L) min(duration, base + scaledDelta) else base + scaledDelta
    return computed.toDouble()
  }

  override fun getSnapshot(): AudioPlaybackSnapshot =
    currentSnapshot.copy(cacheUsedBytes = (simpleCache?.cacheSpace ?: 0L).toDouble())

  override fun onStateChange(listener: (snapshot: AudioPlaybackSnapshot) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  override fun onRemoteAction(listener: (action: String) -> Unit): () -> Unit {
    remoteActionListeners.add(listener)
    return { remoteActionListeners.remove(listener) }
  }

  override fun setPredictiveBackMode(mode: String) {
    GracePredictiveBackBridge.setMode(mode)
  }

  override fun onPredictiveBackEvent(
    listener: (phase: String, progress: Double, edge: Double) -> Unit,
  ): () -> Unit = GracePredictiveBackBridge.addListener(listener)

  override fun getMaterialYouPaletteJson(): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      return """{"supported":false}"""
    }
    val context = NitroModules.applicationContext ?: return """{"supported":false}"""
    return runCatching {
      fun resHex(id: Int): String = colorIntToHex(ContextCompat.getColor(context, id))
      fun resColor(id: Int): Int = ContextCompat.getColor(context, id)

      val accentLight = resColor(android.R.color.system_accent1_600)
      val accentDark = resColor(android.R.color.system_accent1_200)
      val n1_10 = resColor(android.R.color.system_neutral1_10)
      val n1_50 = resColor(android.R.color.system_neutral1_50)
      val n1_100 = resColor(android.R.color.system_neutral1_100)
      val n2_100 = resColor(android.R.color.system_neutral2_100)
      val n2_200 = resColor(android.R.color.system_neutral2_200)
      val n2_500 = resColor(android.R.color.system_neutral2_500)
      val n2_700 = resColor(android.R.color.system_neutral2_700)
      val n1_900 = resColor(android.R.color.system_neutral1_900)
      val n1_800 = resColor(android.R.color.system_neutral1_800)
      val n2_800 = resColor(android.R.color.system_neutral2_800)
      val n2_900 = resColor(android.R.color.system_neutral2_900)
      val n2_300 = resColor(android.R.color.system_neutral2_300)
      val n2_400 = resColor(android.R.color.system_neutral2_400)

      val darkCanvas = ColorUtils.blendARGB(n1_900, Color.BLACK, 0.45f)
      val darkSurface = ColorUtils.blendARGB(n2_900, Color.BLACK, 0.25f)
      val darkElevated = ColorUtils.blendARGB(n2_800, n1_900, 0.42f)
      val darkCard = ColorUtils.blendARGB(n2_800, darkCanvas, 0.35f)

      val lightObj = JSONObject().apply {
        put("canvas", colorIntToHex(n1_10))
        put("sidebar", colorIntToHex(n1_50))
        put("deck", colorIntToHex(n1_50))
        put("surface", colorIntToHex(n2_100))
        put("elevated", "#ffffff")
        put("card", colorIntToHex(n1_50))
        put("hover", colorIntToRgba(accentLight, 0.08))
        put("active", colorIntToRgba(accentLight, 0.14))
        put("border", colorIntToHex(n2_200))
        put("borderStrong", colorIntToHex(n2_300))
        put("ink", colorIntToHex(n1_900))
        put("inkSecondary", colorIntToHex(n2_700))
        put("inkMuted", colorIntToHex(n2_500))
        put("live", "#16a34a")
        put("accent", colorIntToHex(accentLight))
        put("accentSoft", colorIntToRgba(accentLight, 0.14))
        put("scrubberTrack", colorIntToRgba(n1_900, 0.14))
        put("scrubberFill", colorIntToHex(accentLight))
      }

      val darkObj = JSONObject().apply {
        put("canvas", colorIntToHex(darkCanvas))
        put("sidebar", colorIntToHex(darkSurface))
        put("deck", colorIntToHex(darkSurface))
        put("surface", colorIntToHex(darkSurface))
        put("elevated", colorIntToHex(darkElevated))
        put("card", colorIntToHex(darkCard))
        put("hover", colorIntToRgba(accentDark, 0.1))
        put("active", colorIntToRgba(accentDark, 0.18))
        put("border", colorIntToRgba(n2_300, 0.14))
        put("borderStrong", colorIntToRgba(n2_300, 0.24))
        put("ink", resHex(android.R.color.system_neutral1_50))
        put("inkSecondary", colorIntToHex(n2_300))
        put("inkMuted", colorIntToHex(n2_400))
        put("live", "#22c55e")
        put("accent", colorIntToHex(accentDark))
        put("accentSoft", colorIntToRgba(accentDark, 0.22))
        put("scrubberTrack", colorIntToRgba(Color.WHITE, 0.18))
        put("scrubberFill", colorIntToHex(accentDark))
      }

      JSONObject().apply {
        put("supported", true)
        put("light", lightObj)
        put("dark", darkObj)
      }.toString()
    }.getOrElse { """{"supported":false}""" }
  }

  override fun extractArtworkPaletteJson(coverUrl: String, authHeader: String): Promise<String> {
    val trimmedUrl = coverUrl.trim()
    val promise = Promise<String>()
    if (trimmedUrl.isEmpty()) {
      promise.resolve("")
      return promise
    }
    val cached = artworkPaletteCache[trimmedUrl]
    if (cached != null) {
      promise.resolve(cached)
      return promise
    }

    bitmapExecutor.execute {
      try {
        val bitmap = fetchSmallBitmap(trimmedUrl, authHeader.trim())
        if (bitmap == null) {
          promise.resolve("")
          return@execute
        }
        val palette = Palette.from(bitmap).maximumColorCount(16).generate()
        bitmap.recycle()

        val seedColor =
          palette.mutedSwatch?.rgb
            ?: palette.darkVibrantSwatch?.rgb
            ?: palette.vibrantSwatch?.rgb
            ?: palette.dominantSwatch?.rgb
            ?: Color.rgb(58, 70, 52)

        val accentSeed =
          palette.lightVibrantSwatch?.rgb
            ?: palette.vibrantSwatch?.rgb
            ?: palette.lightMutedSwatch?.rgb
            ?: palette.dominantSwatch?.rgb
            ?: seedColor

        val baseHsl = FloatArray(3)
        ColorUtils.colorToHSL(seedColor, baseHsl)
        val accentHsl = FloatArray(3)
        ColorUtils.colorToHSL(accentSeed, accentHsl)

        // Keep hue authentic while normalizing saturation and luminance into a calm, seamless dark veil.
        val washHue = baseHsl[0]
        val washSat = baseHsl[1].coerceIn(0.10f, 0.36f)

        val backdropTop = ColorUtils.HSLToColor(floatArrayOf(washHue, washSat, 0.20f))
        val backdropMid = ColorUtils.HSLToColor(floatArrayOf(washHue, washSat * 0.85f, 0.10f))
        val backdropBottom = ColorUtils.HSLToColor(floatArrayOf(washHue, washSat * 0.65f, 0.04f))
        val darkSurface = ColorUtils.HSLToColor(floatArrayOf(washHue, washSat * 0.72f, 0.09f))
        val darkElevated = ColorUtils.HSLToColor(floatArrayOf(washHue, washSat * 0.68f, 0.14f))
        val darkCard = ColorUtils.HSLToColor(floatArrayOf(washHue, washSat * 0.70f, 0.12f))

        val darkAccentHue = accentHsl[0]
        val darkAccentSat = accentHsl[1].coerceIn(0.28f, 0.68f)
        val darkAccent = ColorUtils.HSLToColor(floatArrayOf(darkAccentHue, darkAccentSat, 0.76f))
        val accentOn = if (ColorUtils.calculateLuminance(darkAccent) > 0.35) "#111311" else "#ffffff"

        val lightAccent = ColorUtils.HSLToColor(floatArrayOf(darkAccentHue, darkAccentSat.coerceAtLeast(0.35f), 0.38f))
        val lightCanvas = ColorUtils.HSLToColor(floatArrayOf(washHue, washSat.coerceAtMost(0.24f), 0.97f))
        val lightSurface = ColorUtils.HSLToColor(floatArrayOf(washHue, washSat.coerceAtMost(0.26f), 0.92f))

        val json = JSONObject().apply {
          put("backdropTopHex", colorIntToHex(backdropTop))
          put("backdropMidHex", colorIntToHex(backdropMid))
          put("backdropBottomHex", colorIntToHex(backdropBottom))
          put("accentHex", colorIntToHex(darkAccent))
          put("accentOnHex", accentOn)
          put("surfaceHex", colorIntToHex(darkSurface))
          put("elevatedHex", colorIntToHex(darkElevated))
          put("groupedCardHex", colorIntToHex(darkCard))
          put("lightAccentHex", colorIntToHex(lightAccent))
          put("lightCanvasHex", colorIntToHex(lightCanvas))
          put("lightSurfaceHex", colorIntToHex(lightSurface))
        }.toString()

        artworkPaletteCache[trimmedUrl] = json
        promise.resolve(json)
      } catch (_: Throwable) {
        promise.resolve("")
      }
    }
    return promise
  }

  private fun fetchSmallBitmap(urlStr: String, auth: String): Bitmap? {
    val conn = (URL(urlStr).openConnection() as? HttpURLConnection) ?: return null
    return try {
      conn.connectTimeout = 5000
      conn.readTimeout = 5000
      conn.instanceFollowRedirects = true
      if (auth.isNotEmpty()) {
        conn.setRequestProperty("Authorization", auth)
      }
      if (conn.responseCode !in 200..299) return null
      val bytes = conn.inputStream.use { it.readBytes() }
      if (bytes.isEmpty()) return null
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      val maxDim = max(bounds.outWidth, bounds.outHeight)
      var sampleSize = 1
      while (maxDim / sampleSize > 160) {
        sampleSize *= 2
      }
      val decodeOpts = BitmapFactory.Options().apply {
        inSampleSize = sampleSize
        inPreferredConfig = Bitmap.Config.ARGB_8888
      }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)
    } finally {
      conn.disconnect()
    }
  }

  private fun colorIntToHex(color: Int): String =
    String.format("#%02x%02x%02x", Color.red(color), Color.green(color), Color.blue(color))

  private fun colorIntToRgba(color: Int, alpha: Double): String =
    "rgba(${Color.red(color)}, ${Color.green(color)}, ${Color.blue(color)}, $alpha)"
}

@OptIn(UnstableApi::class)
private class PinnedAwareDataSource(
  private val fileDataSource: FileDataSource,
  private val cacheDataSource: CacheDataSource,
  private val resolvePinnedFile: (String) -> File?,
) : DataSource {
  private var activeSource: DataSource? = null

  override fun addTransferListener(transferListener: TransferListener) {
    fileDataSource.addTransferListener(transferListener)
    cacheDataSource.addTransferListener(transferListener)
  }

  override fun open(dataSpec: DataSpec): Long {
    val targetSpec: DataSpec
    val selected: DataSource
    if (dataSpec.uri.scheme == "file") {
      targetSpec = dataSpec
      selected = fileDataSource
    } else {
      val pinned = dataSpec.key?.let(resolvePinnedFile)
      if (pinned != null && pinned.isFile && pinned.length() > 0L) {
        targetSpec = dataSpec.buildUpon().setUri(Uri.fromFile(pinned)).build()
        selected = fileDataSource
      } else {
        targetSpec = dataSpec
        selected = cacheDataSource
      }
    }
    activeSource = selected
    return selected.open(targetSpec)
  }

  override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
    return activeSource?.read(buffer, offset, length) ?: C.RESULT_END_OF_INPUT
  }

  override fun getUri(): Uri? = activeSource?.uri

  override fun getResponseHeaders(): Map<String, List<String>> {
    return activeSource?.responseHeaders ?: emptyMap()
  }

  override fun close() {
    val source = activeSource ?: return
    try {
      source.close()
    } finally {
      activeSource = null
    }
  }
}
