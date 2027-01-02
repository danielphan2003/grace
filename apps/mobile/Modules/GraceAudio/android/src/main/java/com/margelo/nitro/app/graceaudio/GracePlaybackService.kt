package com.margelo.nitro.app.graceaudio

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionParameters
import androidx.media3.common.util.BitmapLoader
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSourceBitmapLoader
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.CacheWriter
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DecoderReuseEvaluation
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.audio.AudioOffloadSupport
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.AudioTrackAudioOutputProvider
import androidx.media3.exoplayer.audio.DefaultAudioOffloadSupportProvider
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import org.json.JSONObject
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.margelo.nitro.app.graceplatform.RelayE2eeInterceptor
import com.margelo.nitro.app.graceplatform.RelayE2eeRegistry
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.io.InterruptedIOException
import java.util.AbstractList
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReferenceArray
import kotlin.math.min
import kotlin.math.pow
import okhttp3.CacheControl
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient

@OptIn(UnstableApi::class)
class GracePlaybackService : MediaSessionService() {
  private var session: MediaSession? = null

  override fun onCreate() {
    super.onCreate()
    RelayE2eeRegistry.ensureLoaded(applicationContext)
    GraceAudioController.initContext(applicationContext)
    val sessionPlayer = GraceAudioController.ensureSessionPlayer(applicationContext)
    val notifIcon = resources.getIdentifier("ic_notification", "drawable", packageName)
    if (notifIcon != 0) {
      val provider = DefaultMediaNotificationProvider.Builder(this).build().apply {
        setSmallIcon(notifIcon)
      }
      setMediaNotificationProvider(provider)
    }

    val baseBitmapLoader = DataSourceBitmapLoader.Builder(this)
      .setDataSourceFactory(
        DefaultDataSource.Factory(this, OkHttpDataSource.Factory(GraceAudioController.httpClient)),
      )
      .build()
    // Prefer Grace's authoritative coverUrl (artworkUri) over embedded stream artworkData so
    // refetched cover art immediately replaces stale embedded FLAC/MP3 tags in Android controls.
    val bitmapLoader = object : BitmapLoader by baseBitmapLoader {
      override fun loadBitmapFromMetadata(metadata: MediaMetadata): ListenableFuture<Bitmap>? {
        val artworkUri = metadata.artworkUri
        if (artworkUri != null) {
          return baseBitmapLoader.loadBitmap(artworkUri)
        }
        return baseBitmapLoader.loadBitmapFromMetadata(metadata)
      }
    }

    val favoriteCommand = SessionCommand(ACTION_TOGGLE_FAVORITE, Bundle.EMPTY)
    val builder = MediaSession.Builder(this, sessionPlayer)
      .setBitmapLoader(bitmapLoader)
      .setCallback(object : MediaSession.Callback {
        override fun onConnect(
          session: MediaSession,
          controller: MediaSession.ControllerInfo,
        ): MediaSession.ConnectionResult {
          val base = super.onConnect(session, controller)
          val commands = base.availableSessionCommands.buildUpon()
            .add(favoriteCommand)
            .build()
          return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
            .setAvailableSessionCommands(commands)
            .setAvailablePlayerCommands(base.availablePlayerCommands)
            .build()
        }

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

    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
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
    GraceAudioController.attachSession(this, created)
    addSession(created)
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

  override fun onTaskRemoved(rootIntent: Intent?) {
    val p = session?.player
    val keepPlaying =
      p != null &&
      (p.playWhenReady || GraceAudioController.hasActiveRecovery()) &&
      p.mediaItemCount > 0 &&
      p.playbackState != Player.STATE_ENDED
    if (!keepPlaying) {
      pauseAllPlayersAndStopSelf()
    }
    // Intentionally skip super.onTaskRemoved when keeping playback alive so Media3
    // never pauses or stops active/buffering playback when swiped from Recents.
  }

  override fun onDestroy() {
    GraceAudioController.persistBackgroundCheckpointNow()
    GraceAudioController.detachSession(session)
    session?.let {
      removeSession(it)
      it.release()
    }
    session = null
    GraceAudioController.releasePlayerIfIdle(cancelIfPaused = true)
    super.onDestroy()
  }

  companion object {
    const val ACTION_TOGGLE_FAVORITE = "me.c137.grace.TOGGLE_FAVORITE"
  }
}

private class TrackSnapshotList(initial: List<GraceAudioTrack>) : AbstractList<GraceAudioTrack>() {
  private val items = AtomicReferenceArray(initial.toTypedArray())

  override val size: Int
    get() = items.length()

  override fun get(index: Int): GraceAudioTrack = items.get(index)

  fun update(index: Int, track: GraceAudioTrack) {
    items.set(index, track)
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

  private const val TAG = "GraceAudio"
  private const val ACTION_RETRY_ALARM = "me.c137.grace.RETRY_ALARM"
  private const val EXTRA_RETRY_GEN = "retry_gen"
  private const val EXTRA_RETRY_TASK_SEQ = "retry_task_seq"
  private const val POSITION_TICK_MS = 1_000L
  private const val PREWARM_BYTES = 256L * 1024L
  private const val VOLUME_KEY_JS_FALLBACK_DELAY_MS = 180L
  private const val VOLUME_KEY_DEDUP_WINDOW_MS = 3_000L

  private data class VolumeKeyFallbackDedup(
    val command: String,
    val expiresAtUptimeMs: Long,
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private val cacheIoExecutor = Executors.newSingleThreadExecutor()
  private val cacheEvictExecutor = Executors.newSingleThreadExecutor()
  private val prewarmLock = Any()
  private val prewarmQueue = ArrayDeque<String>()
  private var prewarmWorkerRunning = false
  @Volatile private var prewarmGeneration: Long = 0L
  @Volatile private var activePrewarmTask: Future<*>? = null
  @Volatile private var activePrewarmCancel: AtomicBoolean? = null
  @Volatile private var appContext: Context? = null
  private var player: ExoPlayer? = null
  private var sessionPlayer: ScreenOffVolumeForwardingPlayer? = null
  private val streamCacheLock = Any()
  @Volatile private var streamCache: SimpleCache? = null
  private var activeSession: MediaSession? = null
  private var transportCommandSeq: Long = 0L
  private var pendingVolumeKeyDedup: VolumeKeyFallbackDedup? = null
  private var volumeKeyFallbackRunnable: Runnable? = null
  private var lastOffloadAllowed: Boolean? = null
  private var offloadDisabledTrackId: String? = null
  private var lastWakeMode: Int = C.WAKE_MODE_NONE
  @Volatile private var currentTracks: List<GraceAudioTrack> = emptyList()
  private val trackIndexCache = TrackIndexCache()

  private var retryAttempt: Int = 0
  private var retryGeneration: Long = 0L
  private var retryTaskSeq: Long = 0L
  private var activeRetryTaskSeq: Long = 0L
  private var retryRunnable: Runnable? = null
  private var retryAlarmRegistered: Boolean = false
  private var recoveryWakeLock: PowerManager.WakeLock? = null
  private var retryNetworkCallback: ConnectivityManager.NetworkCallback? = null
  private var retryNetworkPollRunnable: Runnable? = null
  private var retryNetworkPollAttempts: Int = 0
  private var retryResumePosMs: Long = 0L
  private var retryPendingPlay: Boolean = false
  private var retryInFlight: Boolean = false
  private var retryEvictInFlight: Boolean = false
  private var hadPlaybackError: Boolean = false
  private var consecutiveErrorSkips: Int = 0
  private var autoSkippingAfterError: Boolean = false

  private val retryAlarmReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (intent.action != ACTION_RETRY_ALARM) return
      val gen = intent.getLongExtra(EXTRA_RETRY_GEN, -1L)
      val taskSeq = intent.getLongExtra(EXTRA_RETRY_TASK_SEQ, 0L)
      val dispatch = Runnable {
        if (taskSeq <= 0L || retryGeneration != gen || activeRetryTaskSeq != taskSeq) return@Runnable
        retryRunnable?.run()
      }
      if (Looper.myLooper() == Looper.getMainLooper()) {
        dispatch.run()
      } else {
        mainHandler.post(dispatch)
      }
    }
  }

  private var inReleasePlayerIfIdle: Boolean = false
  private var stallWatchdogRunnable: Runnable? = null
  private var stallRecoveryCount: Int = 0
  private var stallRecoveryGeneration: Long = 0L
  private var stallRecoveryInFlight: Boolean = false
  private const val CHECKPOINT_TICK_MS = 10_000L
  private const val CHECKPOINT_PREFS_NAME = "grace_nitro_kv"
  private const val CHECKPOINT_KEY = "grace.playback.checkpoint.v1"

  private const val AUTH_ORIGIN_CACHE_LIMIT = 8_192
  private const val AUTH_ORIGIN_PREFIX_LIMIT = 16_384
  private val authHeadersByOrigin = ConcurrentHashMap<String, String>()
  private val authOriginByUrl = ConcurrentHashMap<String, OriginDescriptor>()
  private val authOriginPrefixLock = Any()
  private val authOriginPrefixesLocked = LinkedHashMap<String, AuthOriginPrefix>()
  @Volatile private var authOriginPrefixSnapshot: Array<AuthOriginPrefix> = emptyArray()
  @Volatile private var replayGainMode: String = "track"
  @Volatile private var repeatMode: Int = Player.REPEAT_MODE_OFF
  @Volatile private var playbackSpeed: Float = 1.0f
  @Volatile private var audioOffloadEnabled: Boolean = false
  @Volatile private var aacOffloadEnabled: Boolean = false
  @Volatile private var ignoreAudioFocus: Boolean = false
  @Volatile private var volumeLongPressSkip: Boolean = true
  @Volatile private var uiActive: Boolean = false
  @Volatile private var lastError: String = ""
  @Volatile private var latestState: GraceAudioState = EMPTY_STATE
  @Volatile private var stateListener: Callback<(state: GraceAudioState) -> Unit>? = null
  @Volatile private var remoteCommandListener: Callback<(command: String) -> Unit>? = null

  private val volumeSkipDetector = ScreenOffVolumeSkipDetector(
    onSkipNext = { dispatchVolumeKeySkip("volumeNext") },
    onSkipPrevious = { dispatchVolumeKeySkip("volumePrevious") },
  )

  private fun isVolumeSkipPlaybackActive(p: Player): Boolean =
    p.isPlaying || (p.playWhenReady && p.playbackState == Player.STATE_BUFFERING)

  private fun updateVolumeSkipPlaybackState(p: Player) {
    volumeSkipDetector.setPlaybackActive(requireAppContext(), isVolumeSkipPlaybackActive(p))
  }

  private fun consumeVolumeKeyDedup(command: String): Boolean {
    val dedup = pendingVolumeKeyDedup ?: return false
    val now = SystemClock.uptimeMillis()
    if (now > dedup.expiresAtUptimeMs) {
      pendingVolumeKeyDedup = null
      return false
    }
    if (dedup.command != command) return false
    pendingVolumeKeyDedup = null
    return true
  }

  private fun dispatchVolumeKeySkip(command: String) {
    volumeKeyFallbackRunnable?.let { mainHandler.removeCallbacks(it) }
    volumeKeyFallbackRunnable = null
    val listener = remoteCommandListener
    if (listener == null) {
      executeNativeVolumeKeySkip(command)
      return
    }
    val startSeq = transportCommandSeq
    listener.callAndForget(command)
    val fallback = Runnable {
      volumeKeyFallbackRunnable = null
      if (transportCommandSeq != startSeq) return@Runnable
      pendingVolumeKeyDedup = VolumeKeyFallbackDedup(
        command = command,
        expiresAtUptimeMs = SystemClock.uptimeMillis() + VOLUME_KEY_DEDUP_WINDOW_MS,
      )
      executeNativeVolumeKeySkip(command)
    }
    volumeKeyFallbackRunnable = fallback
    mainHandler.postDelayed(fallback, VOLUME_KEY_JS_FALLBACK_DELAY_MS)
  }

  private fun executeNativeVolumeKeySkip(command: String) {
    val ctx = requireAppContext() ?: return
    val p = ensurePlayer(ctx)
    if (!ensurePlayerMediaItems(p)) return
    if (command == "volumeNext") {
      skipNextOnPlayer(p)
    } else {
      if (p.currentPosition > 3_000L) {
        cancelAutoRetry()
        cancelStallRecovery()
        p.seekTo(0L)
        if (p.playbackState == Player.STATE_IDLE && p.mediaItemCount > 0) {
          p.prepare()
        }
        if (p.playWhenReady) {
          armStallWatchdog(p)
        }
        publishState()
      } else {
        skipPreviousOnPlayer(p)
      }
    }
  }

  private class OriginDescriptor(
    val key: String,
    val scheme: String,
    val host: String,
    val port: Int,
    val relayNodeId: String?,
  )

  private class AuthOriginPrefix(
    val prefix: String,
    val descriptor: OriginDescriptor,
    val relay: Boolean,
  ) {
    val key: String get() = descriptor.key
  }

  private fun originKey(url: HttpUrl): String {
    val base = "${url.scheme.lowercase()}://${url.host.lowercase()}:${url.port}"
    return if (url.host.equals(RelayE2eeRegistry.VIRTUAL_HOST, ignoreCase = true)) {
      val nodeId = url.pathSegments.firstOrNull().orEmpty()
      "$base/$nodeId"
    } else {
      base
    }
  }

  private fun originDescriptor(url: HttpUrl): OriginDescriptor {
    val scheme = url.scheme.lowercase()
    val host = url.host.lowercase()
    val port = url.port
    val relay = host.equals(RelayE2eeRegistry.VIRTUAL_HOST, ignoreCase = true)
    val relayNodeId = if (relay) url.pathSegments.firstOrNull().orEmpty() else null
    val key = if (relayNodeId != null) "$scheme://$host:$port/$relayNodeId" else "$scheme://$host:$port"
    return OriginDescriptor(key, scheme, host, port, relayNodeId)
  }

  private fun fastOrigin(raw: String): OriginDescriptor? {
    val len = raw.length
    val schemeEnd = raw.indexOf("://")
    if (schemeEnd <= 0 || schemeEnd + 3 >= len) return null
    val isHttps = when {
      schemeEnd == 4 && raw.regionMatches(0, "http", 0, 4, ignoreCase = true) -> false
      schemeEnd == 5 && raw.regionMatches(0, "https", 0, 5, ignoreCase = true) -> true
      else -> return null
    }
    val authStart = schemeEnd + 3
    var authorityEnd = len
    var i = authStart
    while (i < len) {
      val c = raw[i]
      if (c == '/' || c == '?' || c == '#') {
        authorityEnd = i
        break
      }
      if (c == '@' || c == '[' || c == ']' || c == '%' || c == '\\' || c <= ' ' || c.code >= 128) {
        return null
      }
      i += 1
    }
    if (authStart >= authorityEnd) return null
    var colon = -1
    for (j in authStart until authorityEnd) {
      val c = raw[j]
      if (c == ':') {
        if (colon != -1) return null
        colon = j
      } else if (
        c == '[' || c == ']' || c == '@' || c == '%' || c == '\\' || c <= ' ' || c.code >= 128
      ) {
        return null
      }
    }
    val hostEnd = if (colon == -1) authorityEnd else colon
    if (hostEnd <= authStart) return null
    var port = if (isHttps) 443 else 80
    if (colon != -1) {
      if (colon + 1 >= authorityEnd) return null
      var parsed = 0
      for (j in colon + 1 until authorityEnd) {
        val c = raw[j]
        if (c < '0' || c > '9') return null
        parsed = parsed * 10 + (c - '0')
        if (parsed > 65535) return null
      }
      if (parsed <= 0) return null
      port = parsed
    }
    val hostLen = hostEnd - authStart
    if (
      hostLen == RelayE2eeRegistry.VIRTUAL_HOST.length &&
      raw.regionMatches(authStart, RelayE2eeRegistry.VIRTUAL_HOST, 0, hostLen, ignoreCase = true)
    ) {
      return null
    }
    val first = raw[authStart]
    val last = raw[hostEnd - 1]
    if (first == '.' || first == '-' || last == '.' || last == '-') return null
    val host = StringBuilder(hostLen)
    var prevDot = false
    for (j in authStart until hostEnd) {
      val c = raw[j]
      when {
        c in 'A'..'Z' -> host.append((c.code + 32).toChar())
        c in 'a'..'z' || c in '0'..'9' || c == '-' -> host.append(c)
        c == '.' -> {
          if (prevDot) return null
          host.append(c)
        }
        else -> return null
      }
      prevDot = c == '.'
    }
    val scheme = if (isHttps) "https" else "http"
    val normalizedHost = host.toString()
    return OriginDescriptor("$scheme://$normalizedHost:$port", scheme, normalizedHost, port, null)
  }

  private fun isSafePrefixHost(host: String): Boolean {
    if (host.isEmpty()) return false
    for (i in host.indices) {
      val c = host[i]
      if (c in 'a'..'z' || c in '0'..'9' || c == '-' || c == '.') continue
      return false
    }
    return true
  }

  private fun isSafePrefixNodeId(nodeId: String): Boolean {
    if (nodeId.isEmpty() || nodeId == "." || nodeId == "..") return false
    for (i in nodeId.indices) {
      val c = nodeId[i]
      if (c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c == '-' || c == '_' || c == '.' || c == '~') {
        continue
      }
      return false
    }
    return true
  }

  private fun registerOriginPrefixes(descriptor: OriginDescriptor) {
    if (!isSafePrefixHost(descriptor.host)) return
    val scheme = descriptor.scheme
    val defaultPort = when (scheme) {
      "https" -> 443
      "http" -> 80
      else -> return
    }
    val explicitBase = "$scheme://${descriptor.host}:${descriptor.port}"
    val bareBase = "$scheme://${descriptor.host}"
    val relayNodeId = descriptor.relayNodeId
    val explicitPrefix: String
    var barePrefix: String? = null
    if (relayNodeId != null) {
      if (!isSafePrefixNodeId(relayNodeId)) return
      explicitPrefix = "$explicitBase/$relayNodeId/"
      if (descriptor.port == defaultPort) barePrefix = "$bareBase/$relayNodeId/"
    } else {
      explicitPrefix = "$explicitBase/"
      if (descriptor.port == defaultPort) barePrefix = "$bareBase/"
    }
    val relay = relayNodeId != null
    synchronized(authOriginPrefixLock) {
      var changed = false
      if (!authOriginPrefixesLocked.containsKey(explicitPrefix)) {
        if (authOriginPrefixesLocked.size >= AUTH_ORIGIN_PREFIX_LIMIT) authOriginPrefixesLocked.clear()
        authOriginPrefixesLocked[explicitPrefix] = AuthOriginPrefix(explicitPrefix, descriptor, relay)
        changed = true
      }
      if (barePrefix != null && !authOriginPrefixesLocked.containsKey(barePrefix)) {
        if (authOriginPrefixesLocked.size >= AUTH_ORIGIN_PREFIX_LIMIT) authOriginPrefixesLocked.clear()
        authOriginPrefixesLocked[barePrefix] = AuthOriginPrefix(barePrefix, descriptor, relay)
        changed = true
      }
      if (changed) {
        authOriginPrefixSnapshot = authOriginPrefixesLocked.values.toTypedArray()
      }
    }
  }

  private fun isSafeRelayPrefixMatch(url: String, start: Int): Boolean {
    val len = url.length
    var i = start
    while (i < len) {
      val c = url[i]
      if (c == '?' || c == '#') return true
      if (c == '%' || c == '\\' || c <= ' ' || c.code >= 128) return false
      if (c == '.' && i > 0 && url[i - 1] == '/') {
        val next = if (i + 1 < len) url[i + 1] else '\u0000'
        if (next == '/' || next == '?' || next == '#' || next == '\u0000') return false
        if (next == '.') {
          val after = if (i + 2 < len) url[i + 2] else '\u0000'
          if (after == '/' || after == '?' || after == '#' || after == '\u0000') return false
        }
      }
      i += 1
    }
    return true
  }

  private fun resolveOriginDescriptor(url: String): OriginDescriptor? {
    val descriptor = fastOrigin(url) ?: url.toHttpUrlOrNull()?.let(::originDescriptor) ?: return null
    cacheOriginDescriptor(url, descriptor)
    return descriptor
  }

  private fun cacheOriginDescriptor(url: String, descriptor: OriginDescriptor) {
    if (authOriginByUrl.size >= AUTH_ORIGIN_CACHE_LIMIT) {
      authOriginByUrl.clear()
    }
    authOriginByUrl[url] = descriptor
  }

  private fun registerAuthHeader(url: String, header: String) {
    if (url.isBlank() || header.isBlank() || isLocalUri(url)) return
    val cached = authOriginByUrl[url]
    val key = if (cached != null) {
      cached.key
    } else {
      val prefixes = authOriginPrefixSnapshot
      var matched: AuthOriginPrefix? = null
      for (i in prefixes.indices) {
        val entry = prefixes[i]
        if (!url.startsWith(entry.prefix)) continue
        if (entry.relay && !isSafeRelayPrefixMatch(url, entry.prefix.length)) continue
        matched = entry
        break
      }
      if (matched != null) {
        val descriptor = matched.descriptor
        cacheOriginDescriptor(url, descriptor)
        descriptor.key
      } else {
        val descriptor = resolveOriginDescriptor(url) ?: return
        registerOriginPrefixes(descriptor)
        descriptor.key
      }
    }
    if (authHeadersByOrigin[key] == header) return
    authHeadersByOrigin[key] = header
  }

  private fun registerTrackAuthHeaders(tracks: List<GraceAudioTrack>) {
    for (i in tracks.indices) {
      val track = tracks[i]
      val header = track.authHeader
      if (header.isBlank()) continue
      registerAuthHeader(track.streamUrl, header)
      registerAuthHeader(track.coverUrl, header)
    }
  }

  private val baseHttpClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(12, TimeUnit.SECONDS)
    .readTimeout(25, TimeUnit.SECONDS)
    .retryOnConnectionFailure(true)
    .build()

  internal val httpClient: OkHttpClient = baseHttpClient.newBuilder()
    .addInterceptor { chain ->
      val original = chain.request()
      val header = authHeadersByOrigin[originKey(original.url)]
      val req = if (!header.isNullOrBlank() && original.header("Authorization") == null) {
        original.newBuilder().header("Authorization", header).build()
      } else {
        original
      }
      chain.proceed(req)
    }
    .addInterceptor(RelayE2eeInterceptor(baseHttpClient) { requireAppContext() })
    .build()

  fun initContext(context: Context) {
    appContext = context.applicationContext
    RelayE2eeRegistry.ensureLoaded(appContext)
    volumeSkipDetector.setEnabled(appContext, volumeLongPressSkip)
  }

  internal fun attachSession(context: Context, session: MediaSession) {
    appContext = context.applicationContext
    activeSession = session
    volumeSkipDetector.sync(appContext)
    refreshNotificationLayout()
  }

  internal fun detachSession(session: MediaSession?) {
    if (activeSession === session) {
      activeSession = null
      volumeSkipDetector.sync(requireAppContext())
    }
  }

  internal fun hasActiveRecovery(): Boolean =
    stallRecoveryInFlight ||
      retryInFlight ||
      retryEvictInFlight ||
      retryPendingPlay ||
      retryRunnable != null ||
      retryNetworkCallback != null ||
      retryNetworkPollRunnable != null

  internal fun releasePlayerIfIdle(cancelIfPaused: Boolean = false) {
    mainHandler.post {
      val p = player ?: return@post
      if (cancelIfPaused && activeSession == null && !p.playWhenReady) {
        cancelAutoRetry()
        cancelStallRecovery()
      }
      val busy = PlaybackRecoveryPolicy.isRecoveryBusy(
        isPlaying = p.isPlaying,
        playWhenReady = p.playWhenReady,
        isBuffering = p.playbackState == Player.STATE_BUFFERING,
        stallRecoveryInFlight = stallRecoveryInFlight,
        retryInFlight = retryInFlight,
        retryEvictInFlight = retryEvictInFlight,
        retryPendingPlay = retryPendingPlay,
        hasRetryRunnable = retryRunnable != null,
        hasNetworkCallback = retryNetworkCallback != null,
        hasNetworkPollRunnable = retryNetworkPollRunnable != null,
      )
      if (!busy && activeSession == null) {
        inReleasePlayerIfIdle = true
        try {
          persistBackgroundCheckpointNow()
          volumeKeyFallbackRunnable?.let { mainHandler.removeCallbacks(it) }
          volumeKeyFallbackRunnable = null
          pendingVolumeKeyDedup = null
          volumeSkipDetector.release()
          sessionPlayer = null
          cancelAutoRetry()
          cancelStallRecovery()
          releaseRecoveryWakeLock()
          unregisterRetryAlarmReceiver()
          mainHandler.removeCallbacks(positionTicker)
          mainHandler.removeCallbacks(checkpointTicker)
          // Keep the exact paused position alongside currentTracks. The last UI tick may
          // be old, and the persisted checkpoint is for a later process launch.
          latestState = if (p.playbackState == Player.STATE_ENDED) EMPTY_STATE else computeMainThreadState()
          p.release()
          player = null
          lastOffloadAllowed = null
          offloadDisabledTrackId = null
          lastWakeMode = C.WAKE_MODE_NONE
        } finally {
          inReleasePlayerIfIdle = false
        }
      }
    }
  }

  private fun maybeReleaseIfDetached() {
    if (!inReleasePlayerIfIdle && activeSession == null && player != null) {
      releasePlayerIfIdle()
    }
  }

  internal fun persistBackgroundCheckpointNow() {
    val p = player ?: return
    val ctx = requireAppContext() ?: return
    val idx = p.currentMediaItemIndex
    if (idx < 0 || idx >= p.mediaItemCount) return
    val trackId = p.getMediaItemAt(idx).mediaId
    if (trackId.isBlank()) return
    val posMs = p.currentPosition.coerceAtLeast(0L)
    val payload = JSONObject()
      .put("trackId", trackId)
      .put("positionMs", posMs)
      .put("updatedAtMs", System.currentTimeMillis())
      .toString()
    runCatching {
      ctx.getSharedPreferences(CHECKPOINT_PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .putString(CHECKPOINT_KEY, payload)
        .apply()
    }
  }

  private val checkpointTicker = object : Runnable {
    override fun run() {
      val p = player
      if (p != null && p.isPlaying) {
        persistBackgroundCheckpointNow()
        mainHandler.postDelayed(this, CHECKPOINT_TICK_MS)
      }
    }
  }

  private fun requireAppContext(): Context? {
    appContext?.let { return it }
    val resolved = runCatching { AndroidHost.context.applicationContext }.getOrNull()
    if (resolved != null) appContext = resolved
    return resolved
  }

  private fun ensureStreamCache(ctx: Context): SimpleCache? {
    streamCache?.let { return it }
    synchronized(streamCacheLock) {
      streamCache?.let { return it }
      return runCatching {
        val dir = File(ctx.cacheDir, "streams")
        SimpleCache(
          dir,
          LeastRecentlyUsedCacheEvictor(256L shl 20),
          StandaloneDatabaseProvider(ctx),
        ).also { streamCache = it }
      }.getOrNull()
    }
  }

  private fun refreshNotificationLayout() {
    val session = activeSession ?: return
    val ctx = requireAppContext() ?: return
    val p = player ?: return
    if (remoteCommandListener == null) {
      session.setMediaButtonPreferences(emptyList())
      return
    }
    val track = currentTracks.getOrNull(p.currentMediaItemIndex)
    val isFav = track?.isFavorite == true
    val iconName = if (isFav) "ic_favorite_filled" else "ic_favorite_border"
    val iconRes = ctx.resources.getIdentifier(iconName, "drawable", ctx.packageName)
    if (iconRes == 0) return
    val cmd = SessionCommand(GracePlaybackService.ACTION_TOGGLE_FAVORITE, Bundle.EMPTY)
    val btn = CommandButton.Builder(CommandButton.ICON_UNDEFINED)
      .setDisplayName(if (isFav) "Unfavorite" else "Favorite")
      .setCustomIconResId(iconRes)
      .setSessionCommand(cmd)
      .build()
    session.setMediaButtonPreferences(listOf(btn))
  }

  private val positionTicker = object : Runnable {
    override fun run() {
      val p = player
      if (uiActive && p != null && p.isPlaying) {
        publishState()
        mainHandler.postDelayed(this, POSITION_TICK_MS)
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
          mainHandler.postDelayed(positionTicker, POSITION_TICK_MS)
        }
      }
    }
  }

  private class OffloadTrackSelector(context: Context) : DefaultTrackSelector(context) {
    fun onAacPreferenceChanged() = invalidate()
  }

  // Media3 can select the next item before it becomes current. Filter the candidate format
  // here so a transition never needs a second selection based on the previous renderer's MIME.
  private fun audioOutputProvider(context: Context): AudioTrackAudioOutputProvider {
    val platform = DefaultAudioOffloadSupportProvider(context)
    return AudioTrackAudioOutputProvider.Builder(context)
      .setAudioOffloadSupportProvider { format, attributes ->
        if (PlaybackRecoveryPolicy.isOffloadSafeMimeType(format.sampleMimeType, aacOffloadEnabled)) {
          platform.getAudioOffloadSupport(format, attributes)
        } else {
          AudioOffloadSupport.DEFAULT_UNSUPPORTED
        }
      }
      .build()
  }

  private fun applyOffloadPreference(p: ExoPlayer) {
    val activeTrackId = currentTracks.getOrNull(p.currentMediaItemIndex)?.id
    val disabledForTrack = offloadDisabledTrackId != null && offloadDisabledTrackId == activeTrackId
    val allowOffload =
      audioOffloadEnabled &&
        !disabledForTrack &&
        kotlin.math.abs(playbackSpeed - 1.0f) < 0.001f
    if (lastOffloadAllowed == allowOffload) return
    lastOffloadAllowed = allowOffload
    val offloadPrefs = TrackSelectionParameters.AudioOffloadPreferences.Builder()
      .setAudioOffloadMode(
        if (allowOffload) {
          TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED
        } else {
          TrackSelectionParameters.AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_DISABLED
        },
      )
      .setIsGaplessSupportRequired(false)
      .build()
    p.trackSelectionParameters = p.trackSelectionParameters
      .buildUpon()
      .setAudioOffloadPreferences(offloadPrefs)
      .build()
    syncWakeMode(p)
  }

  private fun isLocalUri(uri: String): Boolean =
    uri.startsWith("file://") || uri.startsWith("content://")

  private fun playbackStateName(state: Int): String =
    when (state) {
      Player.STATE_IDLE -> "IDLE"
      Player.STATE_BUFFERING -> "BUFFERING"
      Player.STATE_READY -> "READY"
      Player.STATE_ENDED -> "ENDED"
      else -> state.toString()
    }

  private fun transitionReasonName(reason: Int): String =
    when (reason) {
      Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT -> "REPEAT"
      Player.MEDIA_ITEM_TRANSITION_REASON_AUTO -> "AUTO"
      Player.MEDIA_ITEM_TRANSITION_REASON_SEEK -> "SEEK"
      Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED -> "PLAYLIST_CHANGED"
      else -> reason.toString()
    }

  private fun formatAudioTrackConfig(cfg: AudioSink.AudioTrackConfig): String =
    "offload=${cfg.offload}, tunneling=${cfg.tunneling}, encoding=${cfg.encoding}, " +
      "sampleRate=${cfg.sampleRate}, channelConfig=${cfg.channelConfig}, bufferSize=${cfg.bufferSize}"

  private fun audioEventContext(eventTime: AnalyticsListener.EventTime): String {
    val idx = eventTime.windowIndex
    val trackId = currentTracks.getOrNull(idx)?.id ?: ""
    return "trackId=$trackId, index=$idx, pos=${eventTime.eventPlaybackPositionMs}"
  }

  private fun createPlaybackAnalyticsListener(): AnalyticsListener =
    object : AnalyticsListener {
      override fun onMediaItemTransition(
        eventTime: AnalyticsListener.EventTime,
        mediaItem: MediaItem?,
        reason: Int,
      ) {
        val mediaId = mediaItem?.mediaId ?: ""
        Log.i(
          TAG,
          "analytics:mediaItemTransition mediaId=$mediaId reason=${transitionReasonName(reason)} " +
            "uiActive=$uiActive offloadPref=$audioOffloadEnabled aacOffloadPref=$aacOffloadEnabled " +
            "${audioEventContext(eventTime)}",
        )
      }

      override fun onPlaybackStateChanged(
        eventTime: AnalyticsListener.EventTime,
        state: Int,
      ) {
        Log.i(
          TAG,
          "analytics:playbackState state=${playbackStateName(state)} uiActive=$uiActive " +
            "${audioEventContext(eventTime)}",
        )
      }

      override fun onAudioInputFormatChanged(
        eventTime: AnalyticsListener.EventTime,
        format: Format,
        decoderReuseEvaluation: DecoderReuseEvaluation?,
      ) {
        Log.i(
          TAG,
          "analytics:audioInputFormat mime=${format.sampleMimeType} sampleRate=${format.sampleRate} " +
            "channels=${format.channelCount} delay=${format.encoderDelay} padding=${format.encoderPadding} " +
            "reuse=${decoderReuseEvaluation?.result} ${audioEventContext(eventTime)}",
        )
      }

      override fun onAudioDecoderInitialized(
        eventTime: AnalyticsListener.EventTime,
        decoderName: String,
        initializedTimestampMs: Long,
        initializationDurationMs: Long,
      ) {
        Log.i(
          TAG,
          "analytics:audioDecoderInit decoder=$decoderName initMs=$initializationDurationMs " +
            "${audioEventContext(eventTime)}",
        )
      }

      override fun onAudioDecoderReleased(
        eventTime: AnalyticsListener.EventTime,
        decoderName: String,
      ) {
        Log.i(
          TAG,
          "analytics:audioDecoderReleased decoder=$decoderName ${audioEventContext(eventTime)}",
        )
      }

      override fun onAudioTrackInitialized(
        eventTime: AnalyticsListener.EventTime,
        audioTrackConfig: AudioSink.AudioTrackConfig,
      ) {
        Log.i(
          TAG,
          "analytics:audioTrackInit ${formatAudioTrackConfig(audioTrackConfig)} " +
            "${audioEventContext(eventTime)}",
        )
      }

      override fun onAudioTrackReleased(
        eventTime: AnalyticsListener.EventTime,
        audioTrackConfig: AudioSink.AudioTrackConfig,
      ) {
        Log.i(
          TAG,
          "analytics:audioTrackReleased ${formatAudioTrackConfig(audioTrackConfig)} " +
            "${audioEventContext(eventTime)}",
        )
      }

      override fun onAudioPositionAdvancing(
        eventTime: AnalyticsListener.EventTime,
        playoutStartSystemTimeMs: Long,
      ) {
        Log.i(
          TAG,
          "analytics:audioPositionAdvancing playoutStartMs=$playoutStartSystemTimeMs " +
            "${audioEventContext(eventTime)}",
        )
      }

      override fun onAudioUnderrun(
        eventTime: AnalyticsListener.EventTime,
        bufferSize: Int,
        bufferSizeMs: Long,
        elapsedSinceLastFeedMs: Long,
      ) {
        Log.w(
          TAG,
          "analytics:audioUnderrun bufferSize=$bufferSize bufferSizeMs=$bufferSizeMs " +
            "elapsedMs=$elapsedSinceLastFeedMs ${audioEventContext(eventTime)}",
        )
      }

      override fun onAudioSinkError(
        eventTime: AnalyticsListener.EventTime,
        audioSinkError: Exception,
      ) {
        Log.w(
          TAG,
          "analytics:audioSinkError error=${audioSinkError.javaClass.simpleName}: " +
            "${audioSinkError.message} ${audioEventContext(eventTime)}",
        )
      }
    }

  private fun syncWakeMode(p: ExoPlayer) {
    val activeUri = currentTracks.getOrNull(p.currentMediaItemIndex)?.streamUrl.orEmpty()
    val desired = if (isLocalUri(activeUri)) C.WAKE_MODE_LOCAL else C.WAKE_MODE_NETWORK
    if (lastWakeMode != desired) {
      lastWakeMode = desired
      p.setWakeMode(desired)
    }
  }

  private fun hasInternetConnection(): Boolean {
    val ctx = requireAppContext() ?: return true
    val cm = ctx.getSystemService(ConnectivityManager::class.java) ?: return true
    val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
    return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
  }

  private fun ensureRetryAlarmReceiver(ctx: Context): Boolean {
    if (retryAlarmRegistered) return true
    return runCatching {
      ContextCompat.registerReceiver(
        ctx.applicationContext,
        retryAlarmReceiver,
        IntentFilter(ACTION_RETRY_ALARM),
        ContextCompat.RECEIVER_NOT_EXPORTED,
      )
      retryAlarmRegistered = true
      true
    }.onFailure {
      Log.w(TAG, "Failed to register retry alarm receiver", it)
    }.getOrDefault(false)
  }

  private fun unregisterRetryAlarmReceiver() {
    if (!retryAlarmRegistered) return
    retryAlarmRegistered = false
    val ctx = requireAppContext() ?: return
    runCatching { ctx.unregisterReceiver(retryAlarmReceiver) }
  }

  private fun retryAlarmPendingIntent(
    ctx: Context,
    gen: Long,
    taskSeq: Long,
    create: Boolean,
  ): PendingIntent? {
    val intent = Intent(ACTION_RETRY_ALARM)
      .setPackage(ctx.packageName)
      .putExtra(EXTRA_RETRY_GEN, gen)
      .putExtra(EXTRA_RETRY_TASK_SEQ, taskSeq)
    val flags = (if (create) PendingIntent.FLAG_UPDATE_CURRENT else PendingIntent.FLAG_NO_CREATE) or
      PendingIntent.FLAG_IMMUTABLE
    return PendingIntent.getBroadcast(ctx, 0, intent, flags)
  }

  private fun cancelRetryAlarm() {
    val ctx = requireAppContext() ?: return
    val pi = retryAlarmPendingIntent(ctx, 0L, 0L, create = false) ?: return
    runCatching { ctx.getSystemService(AlarmManager::class.java)?.cancel(pi) }
    runCatching { pi.cancel() }
  }

  private fun clearScheduledRetryTask() {
    retryRunnable?.let { mainHandler.removeCallbacks(it) }
    retryRunnable = null
    activeRetryTaskSeq = 0L
    cancelRetryAlarm()
    syncRecoveryWakeLock()
  }

  private fun ensureRecoveryWakeLock(ctx: Context): PowerManager.WakeLock? {
    recoveryWakeLock?.let { return it }
    val pm = ctx.getSystemService(PowerManager::class.java) ?: return null
    return pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "grace:playback_recovery").apply {
      setReferenceCounted(false)
    }.also { recoveryWakeLock = it }
  }

  private fun releaseRecoveryWakeLock() {
    val wl = recoveryWakeLock ?: return
    runCatching {
      if (wl.isHeld) wl.release()
    }
  }

  private fun syncRecoveryWakeLock() {
    val shouldHold = PlaybackRecoveryPolicy.shouldHoldRecoveryWakeLock(
      hasRetryRunnable = retryRunnable != null,
      retryEvictInFlight = retryEvictInFlight,
      stallRecoveryInFlight = stallRecoveryInFlight,
      retryInFlight = retryInFlight,
    )
    if (shouldHold) {
      val ctx = requireAppContext() ?: return
      runCatching {
        ensureRecoveryWakeLock(ctx)?.acquire(PlaybackRecoveryPolicy.RECOVERY_WAKE_LOCK_TIMEOUT_MS)
      }.onFailure {
        Log.w(TAG, "Failed to acquire recovery wake lock", it)
      }
    } else {
      releaseRecoveryWakeLock()
    }
  }

  private fun scheduleRetryTask(delayMs: Long, gen: Long, action: () -> Unit) {
    retryRunnable?.let { mainHandler.removeCallbacks(it) }
    cancelRetryAlarm()
    val taskSeq = ++retryTaskSeq
    activeRetryTaskSeq = taskSeq
    val task = object : Runnable {
      override fun run() {
        if (retryRunnable !== this || activeRetryTaskSeq != taskSeq) return
        retryRunnable = null
        activeRetryTaskSeq = 0L
        mainHandler.removeCallbacks(this)
        cancelRetryAlarm()
        if (retryGeneration != gen) {
          syncRecoveryWakeLock()
          return
        }
        action()
        syncRecoveryWakeLock()
      }
    }
    retryRunnable = task
    syncRecoveryWakeLock()
    mainHandler.postDelayed(task, delayMs)
    if (PlaybackRecoveryPolicy.shouldUseDozeAlarm(delayMs)) {
      val ctx = requireAppContext()
      if (ctx != null && ensureRetryAlarmReceiver(ctx)) {
        val am = ctx.getSystemService(AlarmManager::class.java)
        val pi = retryAlarmPendingIntent(ctx, gen, taskSeq, create = true)
        if (am != null && pi != null) {
          val triggerAt = PlaybackRecoveryPolicy.computeRetryAlarmTriggerElapsedMs(
            SystemClock.elapsedRealtime(),
            delayMs,
          )
          runCatching {
            am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
          }.onFailure {
            Log.w(TAG, "Failed to schedule Doze retry alarm", it)
          }
        }
      }
    }
  }

  private fun unregisterRetryNetworkCallback() {
    retryNetworkPollRunnable?.let { mainHandler.removeCallbacks(it) }
    retryNetworkPollRunnable = null
    retryNetworkPollAttempts = 0
    val cb = retryNetworkCallback ?: return
    retryNetworkCallback = null
    val ctx = requireAppContext() ?: return
    runCatching { ctx.getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
  }

  private fun cancelAutoRetry() {
    retryGeneration += 1L
    retryAttempt = 0
    retryResumePosMs = 0L
    retryPendingPlay = false
    retryEvictInFlight = false
    unregisterRetryNetworkCallback()
    clearScheduledRetryTask()
    maybeReleaseIfDetached()
  }

  private fun extractHttpStatusCode(error: Throwable?): Int? {
    var cur: Throwable? = error
    var depth = 0
    while (cur != null && depth < 8) {
      if (cur is HttpDataSource.InvalidResponseCodeException) {
        return cur.responseCode
      }
      cur = cur.cause
      depth += 1
    }
    return null
  }

  private fun evictStreamCacheAndRun(url: String, isStillValid: () -> Boolean, onDone: () -> Unit) {
    val ctx = requireAppContext()
    if (ctx == null || url.isBlank() || isLocalUri(url)) {
      mainHandler.post {
        if (isStillValid()) onDone()
      }
      return
    }
    cacheEvictExecutor.execute {
      runCatching {
        ensureStreamCache(ctx)?.removeResource(url)
      }
      mainHandler.post {
        if (isStillValid()) onDone()
      }
    }
  }

  private fun resolveLiveTrackIndex(p: ExoPlayer, trackId: String, fallbackIndex: Int): Int {
    val mediaIds = List(p.mediaItemCount) { i -> p.getMediaItemAt(i).mediaId }
    val resolved = PlaybackRecoveryPolicy.resolveLiveTrackIndex(
      mediaIds = mediaIds,
      currentIndex = p.currentMediaItemIndex,
      trackId = trackId,
      fallbackIndex = fallbackIndex,
    )
    return if (resolved >= 0) resolved else C.INDEX_UNSET
  }

  private fun skipToNextAfterFailure(p: ExoPlayer, keepPlaying: Boolean): Boolean {
    val nextIdx = p.nextMediaItemIndex
    if (
      nextIdx == C.INDEX_UNSET ||
      nextIdx == p.currentMediaItemIndex ||
      consecutiveErrorSkips >= PlaybackRecoveryPolicy.MAX_CONSECUTIVE_ERROR_SKIPS
    ) {
      Log.w(
        TAG,
        "Skip unavailable after failure (index=${p.currentMediaItemIndex}, next=$nextIdx, skips=$consecutiveErrorSkips)",
      )
      return false
    }
    consecutiveErrorSkips += 1
    cancelAutoRetry()
    cancelStallRecovery()
    stallRecoveryCount = 0
    lastError = ""
    hadPlaybackError = false
    autoSkippingAfterError = true
    try {
      p.seekToNextMediaItem()
    } finally {
      autoSkippingAfterError = false
    }
    p.prepare()
    if (keepPlaying) {
      ensureServiceStarted(true)
      p.playWhenReady = true
      p.play()
      armStallWatchdog(p)
    }
    publishState()
    return true
  }

  private fun cancelStallWatchdog() {
    stallWatchdogRunnable?.let { mainHandler.removeCallbacks(it) }
    stallWatchdogRunnable = null
  }

  private fun cancelStallRecovery() {
    stallRecoveryGeneration += 1L
    stallRecoveryInFlight = false
    cancelStallWatchdog()
    syncRecoveryWakeLock()
    maybeReleaseIfDetached()
  }

  private fun armStallWatchdog(p: ExoPlayer) {
    if (!p.playWhenReady || p.playbackState != Player.STATE_BUFFERING || p.mediaItemCount == 0) {
      cancelStallWatchdog()
      return
    }
    if (stallWatchdogRunnable != null) return
    val trackedIndex = p.currentMediaItemIndex
    val trackedPos = p.currentPosition.coerceAtLeast(0L)
    val trackedItem = p.currentMediaItem ?: return
    val trackedTrackId = trackedItem.mediaId
    val activeUri = trackedItem.localConfiguration?.uri?.toString().orEmpty()
    val isLocal = isLocalUri(activeUri)
    val runnable = Runnable {
      stallWatchdogRunnable = null
      val current = player ?: return@Runnable
      if (current.currentMediaItem?.mediaId != trackedTrackId) {
        armStallWatchdog(current)
        return@Runnable
      }
      when (
        val decision = PlaybackRecoveryPolicy.decideStallTimeout(
          PlaybackRecoveryPolicy.StallContext(
            playWhenReady = current.playWhenReady,
            isBuffering = current.playbackState == Player.STATE_BUFFERING,
            currentMediaItemIndex = current.currentMediaItemIndex,
            trackedIndex = trackedIndex,
            currentPositionMs = current.currentPosition.coerceAtLeast(0L),
            trackedPositionMs = trackedPos,
            stallRecoveryCount = stallRecoveryCount,
            activeUri = activeUri,
            isLocal = isLocal,
          ),
        )
      ) {
        PlaybackRecoveryPolicy.StallDecision.Ignore -> return@Runnable
        PlaybackRecoveryPolicy.StallDecision.Rearm -> {
          armStallWatchdog(current)
          return@Runnable
        }
        is PlaybackRecoveryPolicy.StallDecision.Exhausted -> {
          Log.w(
            TAG,
            "Stall recovery exhausted (trackId=$trackedTrackId, index=$trackedIndex, pos=$trackedPos, local=${decision.isLocal})",
          )
          if (!skipToNextAfterFailure(current, keepPlaying = true)) {
            if (!decision.isLocal) {
              // Set retry state and schedule recovery before calling current.stop() so the
              // synchronous STATE_IDLE event already carries the retry error instead of a blank
              // idle snapshot that clears client-side autoPlayIntent.
              retryPendingPlay = true
              retryResumePosMs = trackedPos
              if (!hasInternetConnection()) {
                retryGeneration += 1L
                retryEvictInFlight = false
                unregisterRetryNetworkCallback()
                clearScheduledRetryTask()
                lastError = PlaybackRecoveryPolicy.ERROR_WAITING_FOR_CONNECTION
                waitForNetworkAndRetry(trackedTrackId, trackedIndex, trackedPos)
              } else {
                lastError = PlaybackRecoveryPolicy.ERROR_RECONNECTING
                val gen = retryGeneration
                scheduleRetryTask(PlaybackRecoveryPolicy.RETRY_DELAYS_MS.last(), gen) {
                  executeAutoRetry(trackedTrackId, trackedIndex, trackedPos)
                }
              }
              // Stop the stalled player so it enters STATE_IDLE (ensuring executeAutoRetry's
              // prepare() actually runs even at position 0) and stop hammering a dead socket.
              current.stop()
              current.playWhenReady = true
            } else {
              current.playWhenReady = false
              lastError = PlaybackRecoveryPolicy.ERROR_PLAYBACK_GENERIC
            }
            publishState()
          }
          return@Runnable
        }
        is PlaybackRecoveryPolicy.StallDecision.Recover -> {
          stallRecoveryCount = decision.nextRecoveryCount
          Log.w(
            TAG,
            "Stall watchdog triggered (trackId=$trackedTrackId, index=$trackedIndex, pos=$trackedPos, local=$isLocal, recovery=$stallRecoveryCount)",
          )
          // If a track transition or stream stalled in buffering, fall back out of DSP offload for
          // this track, evict any poisoned partial stream cache span, and re-prepare cleanly.
          // prepare() is a no-op while buffering. Mark recovery before stop() publishes
          // STATE_IDLE so clients keep their play intent across the renderer reset.
          val recoveryGen = ++stallRecoveryGeneration
          stallRecoveryInFlight = true
          syncRecoveryWakeLock()
          current.stop()
          offloadDisabledTrackId = trackedTrackId
          applyOffloadPreference(current)
          if (decision.evictCache) {
            cancelPendingPrewarms()
            current.playWhenReady = true
            evictStreamCacheAndRun(activeUri, { stallRecoveryGeneration == recoveryGen }) {
              val live = player
              if (live == null || !live.playWhenReady) {
                stallRecoveryInFlight = false
                syncRecoveryWakeLock()
                if (live != null) publishState()
                return@evictStreamCacheAndRun
              }
              val liveIdx = resolveLiveTrackIndex(live, trackedTrackId, trackedIndex)
              if (liveIdx == C.INDEX_UNSET) {
                Log.w(TAG, "Stall recovery aborted: active track removed (trackId=$trackedTrackId)")
                stallRecoveryInFlight = false
                syncRecoveryWakeLock()
                live.playWhenReady = false
                lastError = ""
                publishState()
                return@evictStreamCacheAndRun
              }
              try {
                live.seekTo(liveIdx, trackedPos)
                live.prepare()
                live.playWhenReady = true
                live.play()
                armStallWatchdog(live)
              } finally {
                stallRecoveryInFlight = false
                syncRecoveryWakeLock()
              }
              publishState()
            }
          } else {
            // stop() retains the item, position and playWhenReady.
            try {
              current.prepare()
              armStallWatchdog(current)
            } finally {
              stallRecoveryInFlight = false
              syncRecoveryWakeLock()
            }
            publishState()
          }
        }
      }
    }
    stallWatchdogRunnable = runnable
    mainHandler.postDelayed(runnable, PlaybackRecoveryPolicy.stallTimeoutMs(isLocal, stallRecoveryCount))
  }

  private fun scheduleNetworkPoll(
    trackId: String,
    resumeIndex: Int,
    resumePosMs: Long,
    gen: Long,
    delayMs: Long,
    bounded: Boolean,
  ) {
    retryNetworkPollRunnable?.let { mainHandler.removeCallbacks(it) }
    val poll = Runnable {
      retryNetworkPollRunnable = null
      if (retryGeneration != gen || !retryPendingPlay || player == null) return@Runnable
      if (hasInternetConnection()) {
        unregisterRetryNetworkCallback()
        retryAttempt = 0
        executeAutoRetry(trackId, resumeIndex, resumePosMs)
        return@Runnable
      }
      if (!bounded || retryNetworkPollAttempts < PlaybackRecoveryPolicy.MAX_NETWORK_POLL_CHECKS) {
        retryNetworkPollAttempts += 1
        scheduleNetworkPoll(trackId, resumeIndex, resumePosMs, gen, delayMs, bounded)
      }
    }
    retryNetworkPollRunnable = poll
    mainHandler.postDelayed(poll, delayMs)
  }

  private fun waitForNetworkAndRetry(trackId: String, resumeIndex: Int, resumePosMs: Long) {
    if (retryNetworkCallback != null || retryNetworkPollRunnable != null) return
    val gen = retryGeneration
    val ctx = requireAppContext()
    val cm = ctx?.getSystemService(ConnectivityManager::class.java)
    if (cm == null) {
      scheduleNetworkPoll(
        trackId,
        resumeIndex,
        resumePosMs,
        gen,
        PlaybackRecoveryPolicy.NETWORK_FALLBACK_RETRY_MS,
        bounded = false,
      )
      return
    }
    val onRecovered: (ConnectivityManager.NetworkCallback) -> Unit = { self ->
      mainHandler.post {
        if (retryNetworkCallback !== self || retryGeneration != gen || !retryPendingPlay) return@post
        if (!hasInternetConnection()) return@post
        unregisterRetryNetworkCallback()
        retryAttempt = 0
        executeAutoRetry(trackId, resumeIndex, resumePosMs)
      }
    }
    val cb = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        onRecovered(this)
      }

      override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
        if (networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
          onRecovered(this)
        }
      }
    }
    retryNetworkCallback = cb
    val registered = runCatching { cm.registerDefaultNetworkCallback(cb) }.onFailure {
      Log.w(TAG, "Failed to register network callback; falling back to periodic polling", it)
      retryNetworkCallback = null
    }.isSuccess
    retryNetworkPollAttempts = 0
    scheduleNetworkPoll(
      trackId = trackId,
      resumeIndex = resumeIndex,
      resumePosMs = resumePosMs,
      gen = gen,
      delayMs = if (registered) {
        PlaybackRecoveryPolicy.NETWORK_RETRY_POLL_MS
      } else {
        PlaybackRecoveryPolicy.NETWORK_FALLBACK_RETRY_MS
      },
      bounded = registered,
    )
  }

  private fun executeAutoRetry(trackId: String, fallbackIndex: Int, resumePosMs: Long) {
    val p = player ?: return
    val liveIdx = resolveLiveTrackIndex(p, trackId, fallbackIndex)
    if (p.mediaItemCount == 0 || liveIdx == C.INDEX_UNSET) {
      cancelAutoRetry()
      p.playWhenReady = false
      lastError = ""
      publishState()
      return
    }
    retryInFlight = true
    syncRecoveryWakeLock()
    try {
      lastError = ""
      if (activeSession == null) {
        if (uiActive) {
          ensureServiceStarted(true)
        } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
          requireAppContext()?.let { ctx ->
            runCatching { ctx.startService(Intent(ctx, GracePlaybackService::class.java)) }
              .onFailure { Log.w(TAG, "Background playback service restart skipped during auto-retry", it) }
          }
        }
      }
      if (liveIdx != p.currentMediaItemIndex || resumePosMs > 0L) {
        p.seekTo(liveIdx, resumePosMs.coerceAtLeast(0L))
      }
      if (p.playbackState == Player.STATE_IDLE || p.playbackState == Player.STATE_ENDED) {
        p.prepare()
      }
      p.playWhenReady = true
      p.play()
      armStallWatchdog(p)
    } finally {
      retryInFlight = false
      syncRecoveryWakeLock()
      maybeReleaseIfDetached()
    }
    publishState()
  }

  private fun ensurePlayer(context: Context, restoreQueue: Boolean = true): ExoPlayer {
    player?.let { return it }
    val ctx = context.applicationContext
    appContext = ctx
    val okFactory = OkHttpDataSource.Factory(httpClient)
      .setCacheControl(CacheControl.Builder().noStore().build())
    val upstreamOrCached = ensureStreamCache(ctx)?.let { cache ->
      CacheDataSource.Factory()
        .setCache(cache)
        .setUpstreamDataSourceFactory(okFactory)
        .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
    } ?: okFactory
    val dsFactory = DefaultDataSource.Factory(ctx, upstreamOrCached)
    val mediaSourceFactory = DefaultMediaSourceFactory(dsFactory).setLoadErrorHandlingPolicy(
      object : DefaultLoadErrorHandlingPolicy() {
        override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
          val httpStatus = extractHttpStatusCode(loadErrorInfo.exception)
          if (httpStatus in setOf(401, 403, 404, 410)) {
            return C.TIME_UNSET
          }
          if (httpStatus in setOf(502, 503, 504) && loadErrorInfo.errorCount >= 2) {
            return C.TIME_UNSET
          }
          return super.getRetryDelayMsFor(loadErrorInfo)
        }
      },
    )
    // Match OG Grace's proven LoadControl: fast start (250ms/500ms) and safe memory envelope for lossless FLAC.
    val loadControl = DefaultLoadControl.Builder()
      .setBufferDurationsMs(30_000, 120_000, 250, 500)
      .setBackBuffer(15_000, true)
      .build()
    val attrs = buildMusicAudioAttributes()

    val created = ExoPlayer.Builder(ctx)
      .setTrackSelector(OffloadTrackSelector(ctx))
      .setAudioOutputProvider(audioOutputProvider(ctx))
      .setMediaSourceFactory(mediaSourceFactory)
      .setLoadControl(loadControl)
      .setAudioAttributes(attrs, !ignoreAudioFocus)
      .setHandleAudioBecomingNoisy(true)
      .setWakeMode(C.WAKE_MODE_LOCAL)
      .build()
    lastWakeMode = C.WAKE_MODE_LOCAL
    created.repeatMode = repeatMode
    created.setPlaybackSpeed(playbackSpeed)
    lastOffloadAllowed = null
    applyOffloadPreference(created)

    created.addListener(object : Player.Listener {
      override fun onIsPlayingChanged(isPlaying: Boolean) {
        updateVolumeSkipPlaybackState(created)
        mainHandler.removeCallbacks(positionTicker)
        mainHandler.removeCallbacks(checkpointTicker)
        if (isPlaying) {
          cancelAutoRetry()
          cancelStallRecovery()
          syncWakeMode(created)
          stallRecoveryCount = 0
          consecutiveErrorSkips = 0
          hadPlaybackError = false
          lastError = ""
          if (uiActive) mainHandler.postDelayed(positionTicker, POSITION_TICK_MS)
          mainHandler.postDelayed(checkpointTicker, CHECKPOINT_TICK_MS)
        } else {
          persistBackgroundCheckpointNow()
        }
        publishState()
      }

      override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        if (!playWhenReady) {
          if (reason != Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST) {
            Log.w(
              TAG,
              "playWhenReady became false (reason=$reason, state=${created.playbackState}, index=${created.currentMediaItemIndex})",
            )
          }
          val hadActiveRecovery = hasActiveRecovery()
          cancelAutoRetry()
          cancelStallRecovery()
          if (PlaybackRecoveryPolicy.shouldClearLastErrorOnPlayWhenReadyFalse(hadActiveRecovery)) {
            lastError = ""
          }
          publishState()
        } else if (created.playbackState == Player.STATE_BUFFERING) {
          armStallWatchdog(created)
        }
        updateVolumeSkipPlaybackState(created)
      }

      override fun onPlaybackStateChanged(playbackState: Int) {
        updateVolumeSkipPlaybackState(created)
        when (playbackState) {
          Player.STATE_READY -> {
            cancelAutoRetry()
            cancelStallRecovery()
            stallRecoveryCount = 0
            consecutiveErrorSkips = 0
            hadPlaybackError = false
            lastError = ""
          }
          Player.STATE_BUFFERING -> {
            armStallWatchdog(created)
          }
          else -> {
            cancelStallWatchdog()
          }
        }
        publishState()
      }

      override fun onPositionDiscontinuity(
        oldPosition: Player.PositionInfo,
        newPosition: Player.PositionInfo,
        reason: Int,
      ) {
        if (
          reason == Player.DISCONTINUITY_REASON_SEEK &&
          !autoSkippingAfterError &&
          !retryInFlight &&
          !stallRecoveryInFlight
        ) {
          cancelAutoRetry()
          cancelStallRecovery()
          lastError = ""
          if (created.playWhenReady && created.playbackState == Player.STATE_BUFFERING) {
            armStallWatchdog(created)
          }
        }
        publishState()
      }

      override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
        persistBackgroundCheckpointNow()
        val resumeAfterError = hadPlaybackError || retryPendingPlay
        lastError = ""
        cancelAutoRetry()
        cancelStallRecovery()
        stallRecoveryCount = 0
        applyReplayGain()
        applyOffloadPreference(created)
        syncWakeMode(created)
        if (
          !autoSkippingAfterError &&
          created.playbackState == Player.STATE_IDLE &&
          created.mediaItemCount > 0 &&
          (created.playWhenReady || resumeAfterError)
        ) {
          hadPlaybackError = false
          ensureServiceStarted(true)
          created.prepare()
          created.playWhenReady = true
          created.play()
        } else if (created.playWhenReady && created.playbackState == Player.STATE_BUFFERING) {
          armStallWatchdog(created)
        }
        refreshNotificationLayout()
        publishState()
      }

      override fun onPlayerError(error: PlaybackException) {
        cancelStallRecovery()
        val idx = created.currentMediaItemIndex
        val pos = created.currentPosition.coerceAtLeast(0L).let { if (it > 0L) it else retryResumePosMs }
        val wasTryingToPlay = created.playWhenReady || retryPendingPlay || retryRunnable != null
        hadPlaybackError = true
        retryPendingPlay = wasTryingToPlay

        val code = error.errorCode
        val httpStatus = extractHttpStatusCode(error)
        val isAuthError =
          httpStatus == 401 ||
          (code == PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS && error.message?.contains("401") == true)
        val isPermanentHttpStatus = httpStatus == 403 || httpStatus == 404 || httpStatus == 410
        val isDecoderOrAudioError = code in 4000..5999
        val isParsingError = code in 3000..3999
        val isCacheOrMediaError =
          code in 3000..4999 ||
          code == PlaybackException.ERROR_CODE_IO_UNSPECIFIED ||
          code == PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE

        val failedTrackId = currentTracks.getOrNull(idx)?.id ?: ""
        if (isDecoderOrAudioError && offloadDisabledTrackId != failedTrackId) {
          // Vendor DSP offload can reject heterogeneous codec/sample-rate transitions; disable offload for this track and retry immediately.
          offloadDisabledTrackId = failedTrackId
          applyOffloadPreference(created)
        }

        val activeUri = currentTracks.getOrNull(idx)?.streamUrl.orEmpty()
        val isLocal = isLocalUri(activeUri)
        val isMissingLocalFile = activeUri.startsWith("file://") && runCatching {
          val path = Uri.parse(activeUri).path
          path.isNullOrBlank() || !File(path).exists()
        }.getOrDefault(false)
        val isLocalParsingError = isLocal && isParsingError
        val isNetworkFailureCode =
          code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
          code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
          code == PlaybackException.ERROR_CODE_IO_UNSPECIFIED
        val isTransientNetworkError = PlaybackRecoveryPolicy.isTransientNetworkError(
          isLocal = isLocal,
          isAuthError = isAuthError,
          isPermanentHttpStatus = isPermanentHttpStatus,
          httpStatus = httpStatus,
          isNetworkFailureCode = isNetworkFailureCode,
        )

        Log.w(
          TAG,
          "Player error (trackId=$failedTrackId, index=$idx, pos=$pos, code=$code, http=$httpStatus, local=$isLocal, attempt=$retryAttempt, transientNet=$isTransientNetworkError, playIntent=$wasTryingToPlay): ${error.message}",
        )

        val hasNextTrack =
          created.nextMediaItemIndex != C.INDEX_UNSET &&
          created.nextMediaItemIndex != idx
        val decision = PlaybackRecoveryPolicy.decidePlayerError(
          PlaybackRecoveryPolicy.ErrorContext(
            wasTryingToPlay = wasTryingToPlay,
            isLocal = isLocal,
            isAuthError = isAuthError,
            isPermanentHttpStatus = isPermanentHttpStatus,
            isMissingLocalFile = isMissingLocalFile,
            isLocalParsingError = isLocalParsingError,
            isParsingError = isParsingError,
            isDecoderOrAudioError = isDecoderOrAudioError,
            isCacheOrMediaError = isCacheOrMediaError,
            isNetworkFailureCode = isNetworkFailureCode,
            httpStatus = httpStatus,
            hasValidMediaItem = idx in 0 until created.mediaItemCount,
            hasInternetConnection = if (isLocal) true else hasInternetConnection(),
            retryAttempt = retryAttempt,
            hasNextTrack = hasNextTrack,
            consecutiveErrorSkips = consecutiveErrorSkips,
            localizedMessage = error.localizedMessage,
          ),
        )
        when (decision) {
          PlaybackRecoveryPolicy.ErrorDecision.WaitForNetwork -> {
            retryGeneration += 1L
            retryEvictInFlight = false
            unregisterRetryNetworkCallback()
            clearScheduledRetryTask()
            lastError = PlaybackRecoveryPolicy.ERROR_WAITING_FOR_CONNECTION
            retryResumePosMs = pos
            waitForNetworkAndRetry(failedTrackId, idx, pos)
            publishState()
            return
          }
          is PlaybackRecoveryPolicy.ErrorDecision.Retry -> {
            retryAttempt = decision.attemptIndex + 1
            retryResumePosMs = pos
            // Keep first retry silent so transient HTTP/2 or handoff blips recover seamlessly.
            lastError = decision.label
            val gen = retryGeneration
            scheduleRetryTask(decision.delayMs, gen) {
              if (decision.evictCache) {
                retryEvictInFlight = true
                syncRecoveryWakeLock()
                evictStreamCacheAndRun(activeUri, { retryGeneration == gen }) {
                  retryEvictInFlight = false
                  executeAutoRetry(failedTrackId, idx, pos)
                  syncRecoveryWakeLock()
                }
              } else {
                executeAutoRetry(failedTrackId, idx, pos)
              }
            }
            publishState()
            return
          }
          PlaybackRecoveryPolicy.ErrorDecision.SkipNext -> {
            if (skipToNextAfterFailure(created, keepPlaying = true)) {
              return
            }
            cancelAutoRetry()
            created.playWhenReady = false
            lastError = PlaybackRecoveryPolicy.terminalErrorLabel(
              httpStatus = httpStatus,
              isTransientNetworkError = isTransientNetworkError,
              localizedMessage = error.localizedMessage,
            )
            Log.w(TAG, "Stopping playback after unrecovered error (trackId=$failedTrackId, index=$idx, label=$lastError)")
            publishState()
          }
          is PlaybackRecoveryPolicy.ErrorDecision.StopTerminal -> {
            cancelAutoRetry()
            created.playWhenReady = false
            lastError = decision.label
            Log.w(TAG, "Stopping playback after unrecovered error (trackId=$failedTrackId, index=$idx, label=$lastError)")
            publishState()
          }
        }
      }
    })
    created.addAnalyticsListener(createPlaybackAnalyticsListener())
    player = created
    // A MediaSession or queue edit can recreate the player before the next play command.
    // Restore its timeline without starting a load while paused.
    if (restoreQueue) ensurePlayerMediaItems(created)
    ensureSessionPlayer(ctx)
    return created
  }

  fun ensureSessionPlayer(context: Context): Player {
    val ctx = context.applicationContext
    appContext = ctx
    val exo = ensurePlayer(ctx)
    sessionPlayer?.let { return it }
    val wrapper = ScreenOffVolumeForwardingPlayer(
      player = exo,
      onRemoteVolumeAdjust = { direction ->
        volumeSkipDetector.onRemoteVolumeAdjust(requireAppContext(), direction)
      },
      onRemoteMuteChange = { muted ->
        volumeSkipDetector.onRemoteMuteChange(requireAppContext(), muted)
      },
    )
    sessionPlayer = wrapper
    volumeSkipDetector.attachPlayer(ctx, wrapper)
    updateVolumeSkipPlaybackState(exo)
    return wrapper
  }

  private fun ensureServiceStarted(preferForeground: Boolean) {
    val ctx = requireAppContext() ?: return
    val intent = Intent(ctx, GracePlaybackService::class.java)
    // While the Activity is in the foreground (uiActive == true), regular startService avoids
    // the strict 5s ForegroundServiceDidNotStartInTimeException deadline if playback immediately
    // pauses or fails; Media3 still promotes the service to foreground as soon as audio plays.
    val useForegroundStart = preferForeground && !uiActive
    try {
      if (useForegroundStart) {
        ContextCompat.startForegroundService(ctx, intent)
      } else {
        ctx.startService(intent)
      }
    } catch (e: RuntimeException) {
      val failure = if (useForegroundStart) {
        try {
          ctx.startService(intent)
          return
        } catch (fallback: RuntimeException) {
          fallback
        }
      } else {
        e
      }
      Log.e(TAG, "Failed to start playback service", failure)
      lastError = "Playback service unavailable"
    }
  }

  private fun queueTrackSnapshot(t: GraceAudioTrack): QueueTrackSnapshot =
    QueueTrackSnapshot(
      id = t.id,
      streamUrl = t.streamUrl,
      coverUrl = t.coverUrl,
      title = t.title,
      artist = t.artist,
      album = t.album,
      authHeader = t.authHeader,
    )

  private fun buildMediaMetadata(t: GraceAudioTrack): MediaMetadata {
    val metaBuilder = MediaMetadata.Builder()
      .setTitle(t.title)
      .setArtist(t.artist)
      .setAlbumTitle(t.album)
    if (t.coverUrl.isNotBlank()) {
      metaBuilder.setArtworkUri(Uri.parse(t.coverUrl))
    }
    return metaBuilder.build()
  }

  private fun buildMediaItem(t: GraceAudioTrack): MediaItem =
    MediaItem.Builder()
      .setMediaId(t.id)
      .setUri(Uri.parse(t.streamUrl))
      .setMediaMetadata(buildMediaMetadata(t))
      .build()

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

  private fun replaceCurrentTracks(
    nextTracks: List<GraceAudioTrack>,
    reuseIndices: Boolean = false,
  ) {
    currentTracks = TrackSnapshotList(nextTracks)
    trackIndexCache.onTracksReplaced(reuseIndices)
  }

  private fun clearCurrentTracks() {
    currentTracks = emptyList()
    trackIndexCache.onTracksCleared()
  }

  private fun isSamePlaylist(next: List<GraceAudioTrack>, p: ExoPlayer): Boolean {
    if (next.size != currentTracks.size || p.mediaItemCount != next.size) return false
    for (i in next.indices) {
      val a = next[i]
      val b = currentTracks[i]
      if (
        a.id != b.id ||
        a.streamUrl != b.streamUrl ||
        a.title != b.title ||
        a.artist != b.artist ||
        a.album != b.album ||
        a.coverUrl != b.coverUrl
      ) {
        return false
      }
    }
    return true
  }

  fun setQueue(
    tracks: Array<GraceAudioTrack>,
    startIndex: Int,
    startPositionMs: Long,
    autoPlay: Boolean,
  ) {
    mainHandler.post {
      transportCommandSeq += 1L
      pendingVolumeKeyDedup = null
      val ctx = requireAppContext() ?: return@post
      mainHandler.removeCallbacks(positionTicker)
      cancelAutoRetry()
      cancelStallRecovery()
      stallRecoveryCount = 0
      consecutiveErrorSkips = 0
      hadPlaybackError = false
      if (tracks.isNotEmpty()) {
        ensureServiceStarted(autoPlay)
      }
      val p = ensurePlayer(ctx, restoreQueue = false)
      val nextTracks = tracks.toList()
      registerTrackAuthHeaders(nextTracks)
      lastError = ""

      if (nextTracks.isEmpty()) {
        clearCurrentTracks()
        p.clearMediaItems()
        p.playWhenReady = false
      } else {
        val clamped = startIndex.coerceIn(0, nextTracks.lastIndex)
        val safePos = startPositionMs.coerceAtLeast(0L)
        if (isSamePlaylist(nextTracks, p)) {
          // Fast-path: jump cleanly inside the live playlist without tearing down buffered MediaSources.
          replaceCurrentTracks(nextTracks, reuseIndices = true)
          p.seekTo(clamped, safePos)
          if (p.playbackState == Player.STATE_IDLE || p.playbackState == Player.STATE_ENDED) {
            p.prepare()
          }
        } else {
          cancelPendingPrewarms()
          offloadDisabledTrackId = null
          replaceCurrentTracks(nextTracks)
          val items = nextTracks.map(::buildMediaItem)
          p.setMediaItems(items, clamped, safePos)
          p.prepare()
        }
        syncWakeMode(p)
        applyReplayGain()
        applyOffloadPreference(p)
        refreshNotificationLayout()
        p.playWhenReady = autoPlay
        if (autoPlay) {
          p.play()
          armStallWatchdog(p)
        }
      }
      publishState()
    }
  }

  fun updateUpcomingQueue(tracks: Array<GraceAudioTrack>, currentIndex: Int) {
    mainHandler.post {
      val ctx = requireAppContext() ?: return@post
      val p = ensurePlayer(ctx)
      val nextTracks = tracks.toList()
      val oldTracks = currentTracks

      val activeIdx = p.currentMediaItemIndex
      val activeId = p.currentMediaItem?.mediaId
      val target = nextTracks.getOrNull(currentIndex)
      val plan = QueueDiffPlanner.plan(
        oldTracks = oldTracks,
        newTracks = nextTracks,
        playerItemCount = p.mediaItemCount,
        activeOldIndex = activeIdx,
        activeNewIndex = currentIndex,
        trackId = GraceAudioTrack::id,
        sameItem = { a, b ->
          a === b ||
            (
              a.id == b.id &&
                a.streamUrl == b.streamUrl &&
                a.coverUrl == b.coverUrl &&
                a.title == b.title &&
                a.artist == b.artist &&
                a.album == b.album &&
                a.authHeader == b.authHeader
            )
        },
        sameActiveMetadata = { a, b ->
          a === b ||
            (
              a.coverUrl == b.coverUrl &&
                a.title == b.title &&
                a.artist == b.artist &&
                a.album == b.album &&
                a.authHeader == b.authHeader
            )
        },
      )
      val activeMatches =
        p.mediaItemCount > 0 &&
          activeIdx in 0 until p.mediaItemCount &&
          activeIdx in oldTracks.indices &&
          target != null &&
          activeId == target.id &&
          oldTracks[activeIdx].id == activeId
      if (activeMatches && plan.incremental) {
        val afterChanged = nextTracks.subList(plan.afterActive.newStart, plan.afterActive.newEnd)
        val beforeChanged = nextTracks.subList(plan.beforeActive.newStart, plan.beforeActive.newEnd)
        registerTrackAuthHeaders(afterChanged)
        registerTrackAuthHeaders(beforeChanged)
        // Apply edits strictly after the active MediaItem first (using pre-shift indices), then
        // strictly before it, so the currently playing MediaItem is never torn down or restarted.
        if (plan.afterActive.oldStart < plan.afterActive.oldEnd) {
          p.removeMediaItems(plan.afterActive.oldStart, plan.afterActive.oldEnd)
        }
        if (afterChanged.isNotEmpty()) {
          p.addMediaItems(plan.afterActive.oldStart, afterChanged.map(::buildMediaItem))
        }
        if (plan.beforeActive.oldStart < plan.beforeActive.oldEnd) {
          p.removeMediaItems(plan.beforeActive.oldStart, plan.beforeActive.oldEnd)
        }
        if (beforeChanged.isNotEmpty()) {
          p.addMediaItems(plan.beforeActive.oldStart, beforeChanged.map(::buildMediaItem))
        }
        if (plan.activeMetadataChanged) {
          registerTrackAuthHeaders(listOf(target))
          val updatedActiveIdx = p.currentMediaItemIndex
          if (
            updatedActiveIdx in 0 until p.mediaItemCount &&
            p.getMediaItemAt(updatedActiveIdx).mediaId == target.id
          ) {
            // Preserve the live MediaItem URI/localConfiguration so Media3 updates MediaMetadata
            // (including refetched cover art) in-place without restarting playback.
            val liveItem = p.getMediaItemAt(updatedActiveIdx)
            val updatedItem = liveItem.buildUpon()
              .setMediaMetadata(buildMediaMetadata(target))
              .build()
            p.replaceMediaItem(updatedActiveIdx, updatedItem)
          }
        }
        replaceCurrentTracks(nextTracks)
        applyReplayGain()
        refreshNotificationLayout()
        publishState()
      } else {
        val pos = p.currentPosition.coerceAtLeast(0L)
        val playing = p.isPlaying || p.playWhenReady
        setQueue(tracks, currentIndex, pos, playing)
      }
    }
  }

  private fun ensurePlayerMediaItems(p: ExoPlayer): Boolean {
    if (p.mediaItemCount > 0) return true
    if (currentTracks.isEmpty()) return false
    val saved = latestState
    val resume = PlaybackRecoveryPolicy.resumePoint(
      mediaIds = currentTracks.map { it.id },
      trackId = saved.activeTrackId,
      index = saved.currentIndex.toInt(),
      positionMs = saved.positionMs.toLong(),
    )
    p.setMediaItems(currentTracks.map(::buildMediaItem), resume.index, resume.positionMs)
    return p.mediaItemCount > 0
  }

  fun seekToIndex(index: Int, positionMs: Long, autoPlay: Boolean) {
    mainHandler.post {
      transportCommandSeq += 1L
      val ctx = requireAppContext() ?: return@post
      val p = ensurePlayer(ctx)
      if (!ensurePlayerMediaItems(p)) return@post
      if (index !in 0 until p.mediaItemCount) return@post
      if (
        positionMs <= 0L &&
        p.currentMediaItemIndex == index &&
        ((index == 0 && consumeVolumeKeyDedup("volumeNext")) ||
          (index == p.mediaItemCount - 1 && consumeVolumeKeyDedup("volumePrevious")))
      ) {
        publishState()
        return@post
      }
      pendingVolumeKeyDedup = null
      cancelAutoRetry()
      cancelStallRecovery()
      stallRecoveryCount = 0
      consecutiveErrorSkips = 0
      hadPlaybackError = false
      lastError = ""
      if (autoPlay) {
        ensureServiceStarted(true)
      }
      p.seekTo(index, positionMs.coerceAtLeast(0L))
      if (p.playbackState == Player.STATE_IDLE || p.playbackState == Player.STATE_ENDED) {
        p.prepare()
      }
      syncWakeMode(p)
      applyReplayGain()
      applyOffloadPreference(p)
      refreshNotificationLayout()
      p.playWhenReady = autoPlay
      if (autoPlay) {
        p.play()
        armStallWatchdog(p)
      }
      publishState()
    }
  }

  fun play() {
    mainHandler.post {
      val ctx = requireAppContext() ?: return@post
      cancelAutoRetry()
      cancelStallRecovery()
      stallRecoveryCount = 0
      consecutiveErrorSkips = 0
      hadPlaybackError = false
      val p = ensurePlayer(ctx)
      if (!ensurePlayerMediaItems(p)) {
        publishState()
        return@post
      }
      lastError = ""
      ensureServiceStarted(true)
      if (p.playbackState == Player.STATE_ENDED) {
        p.seekTo(0, 0L)
      } else if (p.playbackState == Player.STATE_IDLE) {
        p.prepare()
      }
      p.playWhenReady = true
      p.play()
      armStallWatchdog(p)
      publishState()
    }
  }

  fun pause() {
    mainHandler.post {
      cancelAutoRetry()
      cancelStallRecovery()
      consecutiveErrorSkips = 0
      hadPlaybackError = false
      lastError = ""
      player?.pause()
      publishState()
    }
  }

  fun seek(positionMs: Long) {
    mainHandler.post {
      transportCommandSeq += 1L
      if (positionMs <= 0L && consumeVolumeKeyDedup("volumePrevious")) {
        publishState()
        return@post
      }
      if (currentTracks.isEmpty()) return@post
      val p = player ?: ensurePlayer(requireAppContext() ?: return@post)
      cancelAutoRetry()
      cancelStallRecovery()
      p.seekTo(positionMs.coerceAtLeast(0L))
      if (p.playbackState == Player.STATE_IDLE && p.mediaItemCount > 0) {
        lastError = ""
        p.prepare()
      }
      if (p.playWhenReady) {
        armStallWatchdog(p)
      }
      publishState()
    }
  }

  private fun beginSkip(p: ExoPlayer): Boolean {
    val hadError =
      hadPlaybackError ||
      retryPendingPlay ||
      retryEvictInFlight ||
      retryRunnable != null ||
      retryNetworkCallback != null ||
      retryNetworkPollRunnable != null ||
      lastError.isNotEmpty() ||
      p.playbackState == Player.STATE_IDLE ||
      p.playerError != null
    cancelAutoRetry()
    cancelStallRecovery()
    stallRecoveryCount = 0
    consecutiveErrorSkips = 0
    hadPlaybackError = false
    lastError = ""
    return hadError
  }

  private fun finishSkip(p: ExoPlayer, hadError: Boolean) {
    if (p.playbackState == Player.STATE_IDLE || p.playbackState == Player.STATE_ENDED) {
      p.prepare()
    }
    if (hadError || p.playWhenReady) {
      ensureServiceStarted(true)
      p.playWhenReady = true
      p.play()
      armStallWatchdog(p)
    }
    publishState()
  }

  private fun skipNextOnPlayer(p: ExoPlayer) {
    val hadError = beginSkip(p)
    if (p.hasNextMediaItem()) {
      p.seekToNextMediaItem()
      finishSkip(p, hadError)
    } else {
      publishState()
    }
  }

  private fun skipPreviousOnPlayer(p: ExoPlayer) {
    val hadError = beginSkip(p)
    if (p.hasPreviousMediaItem()) {
      p.seekToPreviousMediaItem()
    } else {
      p.seekTo(0L)
    }
    finishSkip(p, hadError)
  }

  fun next() {
    mainHandler.post {
      transportCommandSeq += 1L
      if (consumeVolumeKeyDedup("volumeNext")) {
        publishState()
        return@post
      }
      val ctx = requireAppContext() ?: return@post
      val p = ensurePlayer(ctx)
      if (!ensurePlayerMediaItems(p)) return@post
      skipNextOnPlayer(p)
    }
  }

  fun previous() {
    mainHandler.post {
      transportCommandSeq += 1L
      if (consumeVolumeKeyDedup("volumePrevious")) {
        publishState()
        return@post
      }
      val ctx = requireAppContext() ?: return@post
      val p = ensurePlayer(ctx)
      if (!ensurePlayerMediaItems(p)) return@post
      skipPreviousOnPlayer(p)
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

  private fun buildMusicAudioAttributes(): AudioAttributes =
    AudioAttributes.Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
      .build()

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

  fun setAudioOffloadEnabled(enabled: Boolean) {
    audioOffloadEnabled = enabled
    mainHandler.post {
      if (enabled) offloadDisabledTrackId = null
      player?.let { applyOffloadPreference(it) }
    }
  }

  fun setAacOffloadEnabled(enabled: Boolean) {
    if (aacOffloadEnabled == enabled) return
    aacOffloadEnabled = enabled
    mainHandler.post {
      if (enabled && audioOffloadEnabled) offloadDisabledTrackId = null
      player?.let {
        applyOffloadPreference(it)
        (it.trackSelector as OffloadTrackSelector).onAacPreferenceChanged()
      }
    }
  }

  fun setIgnoreAudioFocus(ignore: Boolean) {
    ignoreAudioFocus = ignore
    mainHandler.post {
      player?.setAudioAttributes(buildMusicAudioAttributes(), !ignore)
    }
  }

  fun setVolumeLongPressSkip(enabled: Boolean) {
    volumeLongPressSkip = enabled
    volumeSkipDetector.setEnabled(requireAppContext(), enabled)
  }

  fun updateTrackFavorite(trackId: String, favorite: Boolean) {
    mainHandler.post {
      val tracks = currentTracks as? TrackSnapshotList
      if (tracks != null) {
        trackIndexCache.updateFavorites(
          tracks = tracks,
          trackId = trackId,
          favorite = favorite,
          idOf = { it.id },
          isFavorite = { it.isFavorite },
          copyWithFavorite = { track, value -> track.copy(isFavorite = value) },
          replace = tracks::update,
        )
      }
      refreshNotificationLayout()
    }
  }

  private fun cancelPendingPrewarms() {
    synchronized(prewarmLock) {
      prewarmGeneration += 1L
      prewarmQueue.clear()
      activePrewarmCancel?.set(true)
      activePrewarmTask?.cancel(true)
      activePrewarmTask = null
    }
  }

  private fun drainPrewarmQueue(ctx: Context) {
    synchronized(prewarmLock) {
      if (prewarmWorkerRunning) return
      val nextUrl = prewarmQueue.removeFirstOrNull() ?: return
      prewarmWorkerRunning = true
      val gen = prewarmGeneration
      val cancelFlag = AtomicBoolean(false)
      activePrewarmCancel = cancelFlag
      activePrewarmTask = cacheIoExecutor.submit {
        try {
          if (cancelFlag.get() || prewarmGeneration != gen) return@submit
          val cache = ensureStreamCache(ctx) ?: return@submit
          val cachedBytes = runCatching { cache.getCachedBytes(nextUrl, 0L, PREWARM_BYTES) }.getOrDefault(0L)
          if (cachedBytes >= PREWARM_BYTES) return@submit
          val upstream = OkHttpDataSource.Factory(httpClient)
          val cacheSource = CacheDataSource.Factory()
            .setCache(cache)
            .setUpstreamDataSourceFactory(upstream)
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
            .createDataSource()
          val spec = DataSpec.Builder()
            .setUri(Uri.parse(nextUrl))
            .setPosition(0L)
            .setLength(PREWARM_BYTES)
            .build()
          val progressListener = CacheWriter.ProgressListener { _, _, _ ->
            if (cancelFlag.get() || prewarmGeneration != gen || Thread.currentThread().isInterrupted) {
              throw InterruptedIOException("prewarm cancelled")
            }
          }
          val writer = CacheWriter(cacheSource, spec, ByteArray(16 * 1024), progressListener)
          runCatching { writer.cache() }
        } finally {
          val hasMore = synchronized(prewarmLock) {
            prewarmWorkerRunning = false
            activePrewarmTask = null
            prewarmQueue.isNotEmpty()
          }
          if (hasMore) drainPrewarmQueue(ctx)
        }
      }
    }
  }

  fun clearAuth() {
    authHeadersByOrigin.clear()
    authOriginByUrl.clear()
    synchronized(authOriginPrefixLock) {
      authOriginPrefixesLocked.clear()
      authOriginPrefixSnapshot = emptyArray()
    }
    cancelPendingPrewarms()
  }

  fun prewarmUrl(url: String, header: String) {
    if (url.isBlank() || isLocalUri(url)) return
    registerAuthHeader(url, header)
    val ctx = requireAppContext() ?: return
    synchronized(prewarmLock) {
      if (!prewarmQueue.contains(url)) {
        while (prewarmQueue.size >= 2) {
          prewarmQueue.removeFirst()
        }
        prewarmQueue.addLast(url)
      }
    }
    drainPrewarmQueue(ctx)
  }

  fun clearStreamCache(): Promise<Unit> =
    Promise.async {
      cancelPendingPrewarms()
      val ctx = requireAppContext() ?: return@async
      val cache = ensureStreamCache(ctx) ?: return@async
      for (key in cache.keys.toList()) {
        runCatching { cache.removeResource(key) }
      }
    }

  fun clearJsListeners() {
    stateListener = null
    remoteCommandListener = null
    mainHandler.post { refreshNotificationLayout() }
  }

  fun setStateListener(listener: Callback<(state: GraceAudioState) -> Unit>?) {
    stateListener = listener
    if (listener != null) {
      mainHandler.post { publishState() }
    }
  }

  fun setRemoteCommandListener(listener: Callback<(command: String) -> Unit>?) {
    remoteCommandListener = listener
    mainHandler.post { refreshNotificationLayout() }
  }

  fun emitRemoteCommand(command: String) {
    remoteCommandListener?.callAndForget(command)
  }

  fun currentState(): GraceAudioState = latestState

  fun getLiveQueue(): Array<GraceAudioTrack> = currentTracks.toTypedArray()

  private fun computeMainThreadState(): GraceAudioState {
    val p = player ?: return latestState.copy(isPlaying = false, isBuffering = false, error = lastError)
    val idx = p.currentMediaItemIndex
    val activeTrack = currentTracks.getOrNull(idx)
    val dur = if (p.duration != C.TIME_UNSET && p.duration > 0L) {
      p.duration.toDouble()
    } else {
      activeTrack?.durationMs ?: 0.0
    }
    return GraceAudioState(
      isPlaying = p.isPlaying,
      isBuffering = PlaybackRecoveryPolicy.shouldReportBuffering(
        isPlayerBuffering = p.playbackState == Player.STATE_BUFFERING,
        stallRecoveryInFlight = stallRecoveryInFlight,
        retryInFlight = retryInFlight,
        retryEvictInFlight = retryEvictInFlight,
        retryPendingPlay = retryPendingPlay,
        hasRetryRunnable = retryRunnable != null,
        lastError = lastError,
      ),
      positionMs = p.currentPosition.coerceAtLeast(0L).toDouble(),
      durationMs = dur,
      currentIndex = idx.toDouble(),
      activeTrackId = activeTrack?.id ?: "",
      error = lastError,
    )
  }

  private fun publishState() {
    val snapshot = computeMainThreadState()
    latestState = snapshot
    stateListener?.callAndForget(snapshot)
  }
}
