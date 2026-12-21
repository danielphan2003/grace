package com.margelo.nitro.app.graceaudio

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSourceBitmapLoader
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import kotlin.math.min
import kotlin.math.pow
import okhttp3.OkHttpClient

@OptIn(UnstableApi::class)
class GracePlaybackService : MediaSessionService() {
  private var session: MediaSession? = null

  override fun onCreate() {
    super.onCreate()
    GraceAudioController.initContext(applicationContext)
    val player = GraceAudioController.ensurePlayer(applicationContext)
    val bitmapLoader = DataSourceBitmapLoader.Builder(this)
      .setDataSourceFactory(
        DefaultDataSource.Factory(this, OkHttpDataSource.Factory(GraceAudioController.httpClient)),
      )
      .build()

    val builder = MediaSession.Builder(this, player)
      .setBitmapLoader(bitmapLoader)
      .setCallback(object : MediaSession.Callback {
        override fun onCustomCommand(
          session: MediaSession,
          controller: MediaSession.ControllerInfo,
          customCommand: SessionCommand,
          args: Bundle,
        ): ListenableFuture<SessionResult> {
          if (customCommand.customAction == ACTION_TOGGLE_FAVORITE) {
            GraceAudioController.emitRemoteCommand("toggleFavorite")
          }
          return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }
      })

    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    if (launchIntent != null) {
      val pi = PendingIntent.getActivity(
        this,
        0,
        launchIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
      builder.setSessionActivity(pi)
    }

    val created = builder.build()
    session = created
    addSession(created)
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

  override fun onDestroy() {
    session?.let {
      removeSession(it)
      it.release()
    }
    session = null
    super.onDestroy()
  }

  companion object {
    const val ACTION_TOGGLE_FAVORITE = "me.c137.grace.nitro.TOGGLE_FAVORITE"
  }
}

@OptIn(UnstableApi::class)
object GraceAudioController {
  private val EMPTY_STATE = GraceAudioState(
    isPlaying = false,
    isBuffering = false,
    positionMs = 0.0,
    durationMs = 0.0,
    currentIndex = -1.0,
    activeTrackId = "",
    error = "",
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  @Volatile private var appContext: Context? = null
  private var player: ExoPlayer? = null
  private var currentTracks: List<GraceAudioTrack> = emptyList()
  @Volatile private var authHeader: String = ""
  @Volatile private var replayGainMode: String = "track"
  @Volatile private var repeatMode: Int = Player.REPEAT_MODE_OFF
  @Volatile private var playbackSpeed: Float = 1.0f
  @Volatile private var uiActive: Boolean = true
  @Volatile private var lastError: String = ""
  @Volatile private var latestState: GraceAudioState = EMPTY_STATE
  @Volatile private var stateListener: Callback<(state: GraceAudioState) -> Unit>? = null
  @Volatile private var remoteCommandListener: Callback<(command: String) -> Unit>? = null

  internal val httpClient: OkHttpClient = OkHttpClient.Builder()
    .addInterceptor { chain ->
      val header = authHeader
      val original = chain.request()
      val req = if (header.isNotBlank() && original.header("Authorization") == null) {
        original.newBuilder().header("Authorization", header).build()
      } else {
        original
      }
      chain.proceed(req)
    }
    .build()

  fun initContext(context: Context) {
    appContext = context.applicationContext
  }

  private fun requireAppContext(): Context? {
    appContext?.let { return it }
    val resolved = runCatching { AndroidHost.context.applicationContext }.getOrNull()
    if (resolved != null) appContext = resolved
    return resolved
  }

  private val positionTicker = object : Runnable {
    override fun run() {
      val p = player
      if (uiActive && p != null && p.isPlaying) {
        publishState()
        mainHandler.postDelayed(this, 250L)
      }
    }
  }

  fun setUiActive(active: Boolean) {
    uiActive = active
    mainHandler.post {
      mainHandler.removeCallbacks(positionTicker)
      val p = player
      if (active && p != null) {
        publishState()
        if (p.isPlaying) {
          mainHandler.postDelayed(positionTicker, 250L)
        }
      }
    }
  }

  private fun applyOffloadPreference(p: ExoPlayer) {
    // Hardware DSP audio offload lets the AP CPU sleep with the screen off when playing at 1x speed.
    val allowOffload = kotlin.math.abs(playbackSpeed - 1.0f) < 0.001f
    val offloadPrefs = TrackSelectionParameters.AudioOffloadPreferences.Builder()
      .setAudioOffloadMode(
        if (allowOffload) {
          TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED
        } else {
          TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_DISABLED
        },
      )
      .setIsGaplessSupportRequired(true)
      .build()
    p.trackSelectionParameters = p.trackSelectionParameters
      .buildUpon()
      .setAudioOffloadPreferences(offloadPrefs)
      .build()
  }

  fun ensurePlayer(context: Context): ExoPlayer {
    player?.let { return it }
    val ctx = context.applicationContext
    appContext = ctx
    val okFactory = OkHttpDataSource.Factory(httpClient)
    val dsFactory = DefaultDataSource.Factory(ctx, okFactory)
    val mediaSourceFactory = DefaultMediaSourceFactory(dsFactory)
    // Burst-buffer 45s-120s of audio so Wi-Fi/cellular radios sleep longer between fetches.
    val loadControl = DefaultLoadControl.Builder()
      .setBufferDurationsMs(45_000, 120_000, 1_500, 3_000)
      .setPrioritizeTimeOverSizeThresholds(true)
      .build()
    val attrs = AudioAttributes.Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
      .build()

    val created = ExoPlayer.Builder(ctx)
      .setMediaSourceFactory(mediaSourceFactory)
      .setLoadControl(loadControl)
      .setAudioAttributes(attrs, true)
      .setHandleAudioBecomingNoisy(true)
      .setWakeMode(C.WAKE_MODE_NETWORK)
      .build()
    created.repeatMode = repeatMode
    created.setPlaybackSpeed(playbackSpeed)
    applyOffloadPreference(created)

    created.addListener(object : Player.Listener {
      override fun onIsPlayingChanged(isPlaying: Boolean) {
        mainHandler.removeCallbacks(positionTicker)
        if (uiActive && isPlaying) mainHandler.postDelayed(positionTicker, 250L)
        publishState()
      }

      override fun onPlaybackStateChanged(playbackState: Int) {
        if (playbackState == Player.STATE_READY) lastError = ""
        applyReplayGain()
        publishState()
      }

      override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
        lastError = ""
        applyReplayGain()
        publishState()
      }

      override fun onPlayerError(error: PlaybackException) {
        lastError = error.localizedMessage ?: "Audio playback error"
        publishState()
      }
    })
    player = created
    return created
  }

  private fun ensureServiceStarted(preferForeground: Boolean) {
    val ctx = requireAppContext() ?: return
    val intent = Intent(ctx, GracePlaybackService::class.java)
    runCatching {
      if (preferForeground) {
        ContextCompat.startForegroundService(ctx, intent)
      } else {
        ctx.startService(intent)
      }
    }.onFailure {
      runCatching { ctx.startService(intent) }
    }
  }

  private fun buildMediaItem(t: GraceAudioTrack): MediaItem {
    val metaBuilder = MediaMetadata.Builder()
      .setTitle(t.title)
      .setArtist(t.artist)
      .setAlbumTitle(t.album)
    if (t.coverUrl.isNotBlank()) {
      metaBuilder.setArtworkUri(Uri.parse(t.coverUrl))
    }
    return MediaItem.Builder()
      .setMediaId(t.id)
      .setUri(Uri.parse(t.streamUrl))
      .setMediaMetadata(metaBuilder.build())
      .build()
  }

  private fun applyReplayGain() {
    val p = player ?: return
    if (replayGainMode == "off") {
      p.volume = 1.0f
      return
    }
    val idx = p.currentMediaItemIndex
    val track = currentTracks.getOrNull(idx)
    if (track == null || !track.replayGainDb.isFinite() || track.replayGainDb < -50.0) {
      p.volume = 1.0f
      return
    }
    var gain = 10.0.pow(track.replayGainDb / 20.0)
    if (track.replayGainPeak.isFinite() && track.replayGainPeak > 0.0 && gain * track.replayGainPeak > 1.0) {
      gain = 1.0 / track.replayGainPeak
    }
    p.volume = min(1.0, gain.coerceAtLeast(0.05)).toFloat()
  }

  fun setQueue(
    tracks: Array<GraceAudioTrack>,
    startIndex: Int,
    startPositionMs: Long,
    autoPlay: Boolean,
  ) {
    mainHandler.post {
      val ctx = requireAppContext() ?: return@post
      if (tracks.isNotEmpty()) {
        ensureServiceStarted(autoPlay)
      }
      val p = ensurePlayer(ctx)
      currentTracks = tracks.toList()
      val nextAuth = tracks.firstOrNull { it.authHeader.isNotBlank() }?.authHeader
      if (nextAuth != null) authHeader = nextAuth
      lastError = ""
      val items = tracks.map(::buildMediaItem)
      if (items.isEmpty()) {
        p.clearMediaItems()
        p.playWhenReady = false
      } else {
        val clamped = startIndex.coerceIn(0, items.lastIndex)
        p.setMediaItems(items, clamped, startPositionMs.coerceAtLeast(0L))
        p.prepare()
        applyReplayGain()
        p.playWhenReady = autoPlay
      }
      publishState()
    }
  }

  fun updateUpcomingQueue(tracks: Array<GraceAudioTrack>, currentIndex: Int) {
    mainHandler.post {
      val ctx = requireAppContext() ?: return@post
      val p = ensurePlayer(ctx)
      val nextTracks = tracks.toList()
      nextTracks.firstOrNull { it.authHeader.isNotBlank() }?.let { authHeader = it.authHeader }

      val activeIdx = p.currentMediaItemIndex
      val activeId = p.currentMediaItem?.mediaId
      val target = nextTracks.getOrNull(currentIndex)
      if (
        p.mediaItemCount > 0 &&
        activeIdx in 0 until p.mediaItemCount &&
        target != null &&
        activeId == target.id
      ) {
        if (activeIdx + 1 < p.mediaItemCount) {
          p.removeMediaItems(activeIdx + 1, p.mediaItemCount)
        }
        if (activeIdx > 0) {
          p.removeMediaItems(0, activeIdx)
        }
        val before = nextTracks.subList(0, currentIndex).map(::buildMediaItem)
        val after = nextTracks.subList(currentIndex + 1, nextTracks.size).map(::buildMediaItem)
        if (before.isNotEmpty()) p.addMediaItems(0, before)
        if (after.isNotEmpty()) p.addMediaItems(after)
        currentTracks = nextTracks
        applyReplayGain()
        publishState()
      } else {
        val pos = p.currentPosition.coerceAtLeast(0L)
        val playing = p.isPlaying
        setQueue(tracks, currentIndex, pos, playing)
      }
    }
  }

  fun play() {
    mainHandler.post {
      val ctx = requireAppContext() ?: return@post
      ensureServiceStarted(true)
      val p = ensurePlayer(ctx)
      p.playWhenReady = true
      p.play()
      publishState()
    }
  }

  fun pause() {
    mainHandler.post {
      player?.pause()
      publishState()
    }
  }

  fun seek(positionMs: Long) {
    mainHandler.post {
      player?.seekTo(positionMs.coerceAtLeast(0L))
      publishState()
    }
  }

  fun next() {
    mainHandler.post {
      val p = player ?: return@post
      if (p.hasNextMediaItem()) p.seekToNextMediaItem()
      publishState()
    }
  }

  fun previous() {
    mainHandler.post {
      val p = player ?: return@post
      if (p.hasPreviousMediaItem()) p.seekToPreviousMediaItem() else p.seekTo(0L)
      publishState()
    }
  }

  fun setReplayGainMode(mode: String) {
    replayGainMode = mode
    mainHandler.post { applyReplayGain() }
  }

  fun setRepeatMode(mode: String) {
    val exoMode = when (mode) {
      "one" -> Player.REPEAT_MODE_ONE
      "all" -> Player.REPEAT_MODE_ALL
      else -> Player.REPEAT_MODE_OFF
    }
    repeatMode = exoMode
    mainHandler.post {
      player?.repeatMode = exoMode
    }
  }

  fun setPlaybackSpeed(speed: Float) {
    val clamped = speed.coerceIn(0.5f, 2.0f)
    playbackSpeed = clamped
    mainHandler.post {
      player?.let { p ->
        p.setPlaybackSpeed(clamped)
        applyOffloadPreference(p)
      }
    }
  }

  fun updateTrackFavorite(trackId: String, favorite: Boolean) {
    mainHandler.post {
      currentTracks = currentTracks.map {
        if (it.id == trackId) it.copy(isFavorite = favorite) else it
      }
    }
  }

  fun clearAuth() {
    authHeader = ""
  }

  fun setStateListener(listener: Callback<(state: GraceAudioState) -> Unit>?) {
    stateListener = listener
    if (listener != null) {
      mainHandler.post { publishState() }
    }
  }

  fun setRemoteCommandListener(listener: Callback<(command: String) -> Unit>?) {
    remoteCommandListener = listener
  }

  fun emitRemoteCommand(command: String) {
    remoteCommandListener?.callAndForget(command)
  }

  fun currentState(): GraceAudioState = latestState

  private fun computeMainThreadState(): GraceAudioState {
    val p = player ?: return EMPTY_STATE.copy(error = lastError)
    val idx = p.currentMediaItemIndex
    val activeTrack = currentTracks.getOrNull(idx)
    val dur = if (p.duration != C.TIME_UNSET && p.duration > 0L) {
      p.duration.toDouble()
    } else {
      activeTrack?.durationMs ?: 0.0
    }
    return GraceAudioState(
      isPlaying = p.isPlaying,
      isBuffering = p.playbackState == Player.STATE_BUFFERING,
      positionMs = p.currentPosition.coerceAtLeast(0L).toDouble(),
      durationMs = dur,
      currentIndex = if (currentTracks.isEmpty()) -1.0 else idx.toDouble(),
      activeTrackId = activeTrack?.id ?: "",
      error = lastError,
    )
  }

  private fun publishState() {
    val state = computeMainThreadState()
    latestState = state
    stateListener?.callAndForget(state)
  }
}
