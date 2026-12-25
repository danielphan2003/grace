package me.c137.grace

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Icon
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.view.KeyEvent
import android.widget.RemoteViews
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.margelo.nitro.app.graceplatform.HybridGracePlatform
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.Base64
import org.json.JSONObject

/**
 * Quick Settings tile for continuous song recognition. Tapping while idle opens a transparent
 * permission surface that starts the microphone foreground service; tapping while listening turns
 * the session off, and tapping while paused resumes it.
 */
class RecognizeTileService : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    updateTile()
  }

  private fun updateTile() {
    val tile = qsTile ?: return
    tile.label = getString(R.string.recognize_tile)
    when (RecognizeForegroundService.sessionState) {
      RecognizeForegroundService.SessionState.LISTENING -> {
        tile.state = Tile.STATE_ACTIVE
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          tile.subtitle = getString(R.string.recognize_tile_subtitle_listening)
        }
      }
      RecognizeForegroundService.SessionState.PAUSED -> {
        tile.state = Tile.STATE_INACTIVE
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          tile.subtitle = getString(R.string.recognize_tile_subtitle_paused)
        }
      }
      RecognizeForegroundService.SessionState.IDLE -> {
        tile.state = Tile.STATE_INACTIVE
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          tile.subtitle = null
        }
      }
    }
    tile.updateTile()
  }

  @SuppressLint("StartActivityAndCollapseDeprecated")
  override fun onClick() {
    super.onClick()
    when (RecognizeForegroundService.sessionState) {
      RecognizeForegroundService.SessionState.LISTENING -> {
        startService(RecognizeForegroundService.intent(this, RecognizeForegroundService.ACTION_STOP))
        updateTile()
      }
      RecognizeForegroundService.SessionState.PAUSED -> {
        startService(RecognizeForegroundService.intent(this, RecognizeForegroundService.ACTION_RESUME))
        updateTile()
      }
      RecognizeForegroundService.SessionState.IDLE -> {
        val intent = RecognizeTileActivity.intent(this)
        if (Build.VERSION.SDK_INT >= 34) {
          val pending = PendingIntent.getActivity(
            this,
            0,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
          )
          startActivityAndCollapse(pending)
        } else {
          @Suppress("DEPRECATION")
          startActivityAndCollapse(intent)
        }
      }
    }
  }

  companion object {
    fun requestUpdate(context: Context) {
      runCatching {
        TileService.requestListeningState(
          context,
          ComponentName(context, RecognizeTileService::class.java),
        )
      }
    }
  }
}

/**
 * Invisible launch surface used by both the Quick Settings tile and in-app top-bar action. Android
 * 14+ requires a visible activity before starting a microphone foreground service, and this is also
 * where the microphone and notification runtime permissions are requested.
 */
class RecognizeTileActivity : Activity() {
  private var asked = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isStatusBarContrastEnforced = false
      window.isNavigationBarContrastEnforced = false
    }
  }

  override fun onResume() {
    super.onResume()
    if (asked) return
    val missing = mutableListOf<String>()
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      missing.add(Manifest.permission.RECORD_AUDIO)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      missing.add(Manifest.permission.POST_NOTIFICATIONS)
    }
    if (missing.isEmpty()) {
      launchRecognition()
      return
    }
    asked = true
    requestPermissions(missing.toTypedArray(), PERMISSION_REQUEST)
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray,
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode != PERMISSION_REQUEST) return
    val micGranted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    if (micGranted) launchRecognition() else finish()
  }

  private fun launchRecognition() {
    runCatching {
      ContextCompat.startForegroundService(
        this,
        RecognizeForegroundService.intent(this, RecognizeForegroundService.ACTION_START),
      )
    }
    finish()
  }

  companion object {
    private const val PERMISSION_REQUEST = 4931

    fun intent(context: Context): Intent =
      Intent(context, RecognizeTileActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
      }
  }
}

/**
 * Continuous microphone recognition session. Records short clips back to back, posts matches to
 * Grace as Memories, and keeps a Live Update (or a high-importance ongoing notification fallback)
 * with Pause/Resume and Turn off actions. Starting a session pauses any active media playback so the
 * microphone does not compete with Grace or another player.
 */
class RecognizeForegroundService : Service() {
  enum class SessionState {
    IDLE,
    LISTENING,
    PAUSED,
  }

  private sealed interface IdentifyOutcome {
    data class Match(val title: String, val artist: String) : IdentifyOutcome
    data object NoMatch : IdentifyOutcome
    data object Busy : IdentifyOutcome
    data object Error : IdentifyOutcome
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  @Volatile private var worker: Thread? = null
  @Volatile private var recorder: MediaRecorder? = null
  @Volatile private var activeConnection: HttpURLConnection? = null
  @Volatile private var lastResultLabel: String? = null
  private var lastMatchKey: String? = null
  private var lastMatchAtMs = 0L
  private var notifiedNetworkError = false
  private var resultSequence = 0

  override fun onCreate() {
    super.onCreate()
    ensureChannels()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_PAUSE -> handlePause()
      ACTION_RESUME -> handleResume()
      ACTION_STOP -> handleStop()
      else -> handleStart()
    }
    return START_NOT_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onDestroy() {
    setSessionState(SessionState.IDLE)
    RecognizeTileService.requestUpdate(this)
    worker?.interrupt()
    activeConnection?.let { runCatching { it.disconnect() } }
    activeConnection = null
    val mic = recorder
    recorder = null
    if (mic != null) {
      runCatching { mic.stop() }
      runCatching { mic.release() }
    }
    super.onDestroy()
  }

  private fun handleStart() {
    ensureChannels()
    when (sessionState) {
      SessionState.LISTENING -> {
        ensureForeground()
      }
      SessionState.PAUSED -> {
        setSessionState(SessionState.LISTENING)
        ensureForeground()
        updateSessionNotification()
        startWorker()
        RecognizeTileService.requestUpdate(this)
      }
      SessionState.IDLE -> {
        lastResultLabel = null
        lastMatchKey = null
        lastMatchAtMs = 0L
        notifiedNetworkError = false
        setSessionState(SessionState.LISTENING)
        pauseCurrentPlayback()
        ensureForeground()
        if (sessionState != SessionState.LISTENING) return
        startWorker()
        postLaunchPrompt()
        RecognizeTileService.requestUpdate(this)
      }
    }
  }

  private fun handlePause() {
    if (sessionState != SessionState.LISTENING) return
    setSessionState(SessionState.PAUSED)
    cancelLaunchPrompt()
    updateSessionNotification()
    RecognizeTileService.requestUpdate(this)
  }

  private fun handleResume() {
    if (sessionState != SessionState.PAUSED) return
    setSessionState(SessionState.LISTENING)
    cancelLaunchPrompt()
    ensureForeground()
    updateSessionNotification()
    startWorker()
    RecognizeTileService.requestUpdate(this)
  }

  private fun handleStop() {
    setSessionState(SessionState.IDLE)
    RecognizeTileService.requestUpdate(this)
    worker?.interrupt()
    activeConnection?.let { runCatching { it.disconnect() } }
    activeConnection = null
    stopForegroundCompat()
    stopSelf()
  }

  private fun stopSessionFromWorker() {
    setSessionState(SessionState.IDLE)
    RecognizeTileService.requestUpdate(this)
    stopForegroundCompat()
    stopSelf()
  }

  private fun pauseCurrentPlayback() {
    runCatching {
      val audio = getSystemService(AudioManager::class.java) ?: return
      if (!audio.isMusicActive) return
      audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PAUSE))
      audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_MEDIA_PAUSE))
    }
  }

  private fun startWorker() {
    val existing = worker
    if (existing != null && existing.isAlive) return
    worker = Thread({ runWorker() }, "grace-recognize").apply {
      isDaemon = true
      start()
    }
  }

  private fun runWorker() {
    try {
      while (sessionState != SessionState.IDLE) {
        if (sessionState == SessionState.PAUSED) {
          sleepQuietly(80)
          continue
        }
        val connection = HybridGracePlatform.readConnection(applicationContext)
        if (connection == null) {
          postErrorNotification(getString(R.string.recognize_error_pair_first))
          mainHandler.post { stopSessionFromWorker() }
          return
        }
        val audio = recordClip()
        if (audio == null) continue
        if (sessionState != SessionState.LISTENING) continue
        when (val outcome = identify(connection.first, connection.second, audio)) {
          is IdentifyOutcome.Match -> {
            notifiedNetworkError = false
            handleMatch(outcome.title, outcome.artist)
          }
          is IdentifyOutcome.NoMatch -> {
            notifiedNetworkError = false
          }
          is IdentifyOutcome.Busy -> {
            notifiedNetworkError = false
          }
          is IdentifyOutcome.Error -> {
            if (!notifiedNetworkError) {
              postErrorNotification(getString(R.string.recognize_error_network))
              notifiedNetworkError = true
            }
          }
        }
        sleepQuietly(350)
      }
    } finally {
      cleanupRecorder()
    }
  }

  private fun recordClip(): ByteArray? {
    if (sessionState != SessionState.LISTENING) return null
    val file = File.createTempFile("recognize-", ".m4a", cacheDir)
    val mic = startRecorder(file)
    if (mic == null) {
      file.delete()
      return null
    }
    recorder = mic
    val deadline = SystemClock.elapsedRealtime() + RECORD_MS
    var interrupted = false
    while (sessionState == SessionState.LISTENING && SystemClock.elapsedRealtime() < deadline) {
      try {
        Thread.sleep(50)
      } catch (_: InterruptedException) {
        interrupted = true
        break
      }
    }
    val shouldKeep = !interrupted &&
      sessionState == SessionState.LISTENING &&
      SystemClock.elapsedRealtime() >= deadline
    val stopped = runCatching { mic.stop() }.isSuccess
    recorder = null
    runCatching { mic.release() }
    if (!shouldKeep || !stopped) {
      file.delete()
      return null
    }
    val bytes = runCatching { file.readBytes() }.getOrNull()
    file.delete()
    return if (bytes != null && bytes.isNotEmpty() && bytes.size <= MAX_AUDIO_BYTES) bytes else null
  }

  private fun startRecorder(file: File): MediaRecorder? {
    val sources = intArrayOf(
      MediaRecorder.AudioSource.UNPROCESSED,
      MediaRecorder.AudioSource.MIC,
    )
    for (source in sources) {
      val mic = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(this) else {
        @Suppress("DEPRECATION")
        MediaRecorder()
      }
      val ok = runCatching {
        mic.setAudioSource(source)
        mic.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
        mic.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
        mic.setAudioSamplingRate(44100)
        mic.setAudioChannels(1)
        mic.setAudioEncodingBitRate(128_000)
        mic.setMaxDuration(RECORD_MS + 500)
        mic.setOutputFile(file.absolutePath)
        mic.prepare()
        mic.start()
      }.isSuccess
      if (ok) return mic
      runCatching { mic.release() }
      file.delete()
    }
    return null
  }

  private fun identify(serverUrl: String, token: String, audio: ByteArray): IdentifyOutcome {
    val endpoint = URL("${serverUrl.trimEnd('/')}/api/recognition/identify")
    val body = JSONObject()
      .put("audioBase64", Base64.getEncoder().encodeToString(audio))
      .put("mimeType", "audio/mp4")
      .put("saveMemory", true)
      .toString()
    val connection = (endpoint.openConnection() as HttpURLConnection).apply {
      requestMethod = "POST"
      connectTimeout = 15_000
      readTimeout = 45_000
      doOutput = true
      setRequestProperty("Authorization", "Bearer $token")
      setRequestProperty("Content-Type", "application/json")
      setRequestProperty("Accept", "application/json")
    }
    activeConnection = connection
    return try {
      connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
      val status = connection.responseCode
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
      if (status == 429) {
        IdentifyOutcome.Busy
      } else if (status !in 200..299) {
        IdentifyOutcome.Error
      } else {
        val song = runCatching { JSONObject(text).optJSONObject("song") }.getOrNull()
        val title = song?.optString("title", "")?.trim().orEmpty()
        val artist = song?.optString("artist", "")?.trim().orEmpty()
        if (title.isEmpty() || artist.isEmpty()) {
          IdentifyOutcome.NoMatch
        } else {
          IdentifyOutcome.Match(title, artist)
        }
      }
    } catch (_: Throwable) {
      IdentifyOutcome.Error
    } finally {
      if (activeConnection === connection) activeConnection = null
      connection.disconnect()
    }
  }

  private fun handleMatch(title: String, artist: String) {
    val key = "${title.lowercase()}\u0000${artist.lowercase()}"
    val now = System.currentTimeMillis()
    if (key == lastMatchKey && now - lastMatchAtMs < DUPLICATE_MATCH_WINDOW_MS) return
    lastMatchKey = key
    lastMatchAtMs = now
    lastResultLabel = "$title · $artist"
    updateSessionNotification()
    val manager = getSystemService(NotificationManager::class.java) ?: return
    val saved = getString(R.string.recognize_result_saved)
    val notification = Notification.Builder(this, CHANNEL_RESULT)
      .setSmallIcon(R.drawable.ic_recognize_tile)
      .setContentTitle(title)
      .setContentText("$artist · $saved")
      .setStyle(Notification.BigTextStyle().bigText("$title\n$artist\n$saved"))
      .setAutoCancel(true)
      .setContentIntent(openAppIntent())
      .setCategory(Notification.CATEGORY_STATUS)
      .build()
    manager.notify(RESULT_NOTIFICATION_ID_BASE + resultSequence++, notification)
  }

  private fun postErrorNotification(message: String) {
    val manager = getSystemService(NotificationManager::class.java) ?: return
    val notification = Notification.Builder(this, CHANNEL_RESULT)
      .setSmallIcon(R.drawable.ic_recognize_tile)
      .setContentTitle(getString(R.string.recognize_tile))
      .setContentText(message)
      .setAutoCancel(true)
      .setContentIntent(openAppIntent())
      .setCategory(Notification.CATEGORY_STATUS)
      .build()
    manager.notify(ERROR_NOTIFICATION_ID, notification)
  }

  private fun ensureChannels() {
    val manager = getSystemService(NotificationManager::class.java) ?: return
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_LIVE, "Song recognition", NotificationManager.IMPORTANCE_DEFAULT)
        .apply {
          setSound(null, null)
          enableVibration(false)
          setShowBadge(false)
        },
    )
    manager.createNotificationChannel(
      NotificationChannel(
        CHANNEL_FALLBACK,
        "Song recognition session",
        NotificationManager.IMPORTANCE_HIGH,
      ).apply {
        setSound(null, null)
        enableVibration(false)
        setShowBadge(false)
      },
    )
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_RESULT, "Song recognition results", NotificationManager.IMPORTANCE_HIGH)
        .apply {
          enableVibration(true)
          setShowBadge(true)
        },
    )
    manager.createNotificationChannel(
      NotificationChannel(
        CHANNEL_PROMPT,
        "Song recognition launch prompt",
        NotificationManager.IMPORTANCE_HIGH,
      ).apply {
        setSound(null, null)
        enableVibration(true)
        setShowBadge(false)
      },
    )
  }

  private fun ensureForeground() {
    runCatching {
      ServiceCompat.startForeground(
        this,
        SESSION_NOTIFICATION_ID,
        buildSessionNotification(),
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        } else {
          0
        },
      )
    }.onFailure {
      setSessionState(SessionState.IDLE)
      RecognizeTileService.requestUpdate(this)
      stopSelf()
    }
  }

  private fun updateSessionNotification() {
    if (sessionState == SessionState.IDLE) return
    val manager = getSystemService(NotificationManager::class.java) ?: return
    runCatching { manager.notify(SESSION_NOTIFICATION_ID, buildSessionNotification()) }
  }

  private fun stopForegroundCompat() {
    cancelLaunchPrompt()
    runCatching { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
    runCatching {
      getSystemService(NotificationManager::class.java)?.cancel(SESSION_NOTIFICATION_ID)
    }
  }

  private fun cancelLaunchPrompt() {
    runCatching {
      getSystemService(NotificationManager::class.java)?.cancel(PROMPT_NOTIFICATION_ID)
    }
  }

  private fun postLaunchPrompt() {
    val manager = getSystemService(NotificationManager::class.java) ?: return
    val listening = sessionState == SessionState.LISTENING
    val builder = Notification.Builder(this, CHANNEL_PROMPT)
      .setSmallIcon(R.drawable.ic_recognize_tile)
      .setContentTitle(
        getString(
          if (listening) {
            R.string.recognize_notification_title_listening
          } else {
            R.string.recognize_notification_title_paused
          },
        ),
      )
      .setContentText(sessionText(listening))
      .setAutoCancel(true)
      .setTimeoutAfter(LAUNCH_PROMPT_TIMEOUT_MS)
      .setContentIntent(openAppIntent())
      .setCategory(Notification.CATEGORY_SERVICE)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
    if (listening) {
      addAction(
        builder,
        R.drawable.ic_recognize_pause,
        R.string.recognize_action_pause,
        ACTION_PAUSE,
        ACTION_PAUSE_REQUEST,
        null,
        resolveSemanticAction(SEMANTIC_PAUSE),
      )
    } else {
      addAction(
        builder,
        R.drawable.ic_recognize_play,
        R.string.recognize_action_resume,
        ACTION_RESUME,
        ACTION_RESUME_REQUEST,
        null,
        resolveSemanticAction(SEMANTIC_PLAY),
      )
    }
    addAction(
      builder,
      R.drawable.ic_recognize_stop,
      R.string.recognize_action_turn_off,
      ACTION_STOP,
      ACTION_STOP_REQUEST,
      Color.rgb(255, 82, 82),
      resolveSemanticAction(SEMANTIC_STOP),
    )
    runCatching { manager.notify(PROMPT_NOTIFICATION_ID, builder.build()) }
  }

  private fun buildSessionNotification(): Notification {
    val manager = getSystemService(NotificationManager::class.java)
    return if (supportsLiveUpdates(manager)) {
      buildLiveNotification()
    } else {
      buildFallbackNotification()
    }
  }

  private fun supportsLiveUpdates(manager: NotificationManager?): Boolean {
    if (manager == null || Build.VERSION.SDK_INT < 36) return false
    if (!manager.canPostPromotedNotifications()) return false
    return runCatching {
      Notification.Builder::class.java.getMethod("setRequestPromotedOngoing", java.lang.Boolean.TYPE)
    }.isSuccess
  }

  private fun buildLiveNotification(): Notification {
    val listening = sessionState == SessionState.LISTENING
    val builder = Notification.Builder(this, CHANNEL_LIVE)
      .setSmallIcon(R.drawable.ic_recognize_tile)
      .setContentTitle(
        getString(
          if (listening) {
            R.string.recognize_notification_title_listening
          } else {
            R.string.recognize_notification_title_paused
          },
        ),
      )
      .setContentText(sessionText(listening))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setContentIntent(openAppIntent())
      .setCategory(Notification.CATEGORY_SERVICE)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
    if (Build.VERSION.SDK_INT >= 36) {
      val style = Notification.ProgressStyle()
        .setProgressIndeterminate(listening)
        .setStyledByProgress(false)
        .setProgress(0)
      builder.setStyle(style)
      builder.setShortCriticalText(
        getString(
          if (listening) {
            R.string.recognize_tile_subtitle_listening
          } else {
            R.string.recognize_tile_subtitle_paused
          },
        ),
      )
    }
    if (listening) {
      addAction(
        builder,
        R.drawable.ic_recognize_pause,
        R.string.recognize_action_pause,
        ACTION_PAUSE,
        ACTION_PAUSE_REQUEST,
        null,
        resolveSemanticAction(SEMANTIC_PAUSE),
      )
    } else {
      addAction(
        builder,
        R.drawable.ic_recognize_play,
        R.string.recognize_action_resume,
        ACTION_RESUME,
        ACTION_RESUME_REQUEST,
        null,
        resolveSemanticAction(SEMANTIC_PLAY),
      )
    }
    addAction(
      builder,
      R.drawable.ic_recognize_stop,
      R.string.recognize_action_turn_off,
      ACTION_STOP,
      ACTION_STOP_REQUEST,
      Color.rgb(255, 82, 82),
      resolveSemanticAction(SEMANTIC_STOP),
    )
    requestPromotedOngoing(builder)
    return builder.build()
  }

  private fun buildFallbackNotification(): Notification {
    val listening = sessionState == SessionState.LISTENING
    val title = getString(
      if (listening) {
        R.string.recognize_notification_title_listening
      } else {
        R.string.recognize_notification_title_paused
      },
    )
    val views = RemoteViews(packageName, R.layout.notification_recognize)
    views.setTextViewText(R.id.recognize_title, title)
    views.setTextViewText(R.id.recognize_status, sessionText(listening))
    views.setTextViewText(
      R.id.recognize_pause,
      getString(
        if (listening) R.string.recognize_action_pause else R.string.recognize_action_resume,
      ),
    )
    views.setOnClickPendingIntent(
      R.id.recognize_pause,
      servicePendingIntent(if (listening) ACTION_PAUSE else ACTION_RESUME, ACTION_PAUSE_REQUEST),
    )
    views.setOnClickPendingIntent(
      R.id.recognize_stop,
      servicePendingIntent(ACTION_STOP, ACTION_STOP_REQUEST),
    )
    views.setOnClickPendingIntent(R.id.recognize_root, openAppIntent())
    return Notification.Builder(this, CHANNEL_FALLBACK)
      .setSmallIcon(R.drawable.ic_recognize_tile)
      .setContentTitle(title)
      .setContentText(sessionText(listening))
      .setCustomContentView(views)
      .setCustomBigContentView(views)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setAutoCancel(false)
      .setContentIntent(openAppIntent())
      .setCategory(Notification.CATEGORY_SERVICE)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .build()
  }

  private fun sessionText(listening: Boolean): String {
    if (!listening) return getString(R.string.recognize_notification_text_paused)
    val last = lastResultLabel
    return if (last != null) "Listening · Last: $last" else {
      getString(R.string.recognize_notification_text_listening)
    }
  }

  private fun resolveSemanticAction(api37Value: Int): Int =
    if (Build.VERSION.SDK_INT >= 37) api37Value else Notification.Action.SEMANTIC_ACTION_NONE

  private fun requestPromotedOngoing(builder: Notification.Builder) {
    runCatching {
      builder.addExtras(Bundle().apply { putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true) })
    }
    runCatching {
      val method = Notification.Builder::class.java.getMethod(
        "setRequestPromotedOngoing",
        java.lang.Boolean.TYPE,
      )
      method.invoke(builder, true)
    }
  }

  private fun actionTitle(titleRes: Int, danger: Boolean): CharSequence {
    val title = getString(titleRes)
    if (!danger || Build.VERSION.SDK_INT < 37) return title
    return runCatching {
      val annotation = Notification::class.java
        .getMethod("createSemanticStyleAnnotation", Int::class.javaPrimitiveType)
        .invoke(null, SEMANTIC_STYLE_DANGER) as android.text.Annotation
      SpannableStringBuilder().append(title, annotation, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }.getOrDefault(title)
  }

  private fun addAction(
    builder: Notification.Builder,
    iconRes: Int,
    titleRes: Int,
    action: String,
    requestCode: Int,
    tintColor: Int?,
    semanticAction: Int,
  ) {
    val icon = Icon.createWithResource(this, iconRes).apply {
      if (tintColor != null) setTint(tintColor)
    }
    val pending = servicePendingIntent(action, requestCode)
    val notificationAction = Notification.Action.Builder(
      icon,
      actionTitle(titleRes, tintColor != null),
      pending,
    )
      .setSemanticAction(semanticAction)
      .build()
    builder.addAction(notificationAction)
  }

  private fun servicePendingIntent(action: String, requestCode: Int): PendingIntent =
    PendingIntent.getService(
      this,
      requestCode,
      intent(this, action),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun openAppIntent(): PendingIntent {
    val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    } ?: Intent(this, MainActivity::class.java)
    return PendingIntent.getActivity(
      this,
      1,
      launch,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
  }

  private fun cleanupRecorder() {
    val mic = recorder
    recorder = null
    if (mic != null) {
      runCatching { mic.stop() }
      runCatching { mic.release() }
    }
    activeConnection?.let { runCatching { it.disconnect() } }
    activeConnection = null
  }

  private fun sleepQuietly(ms: Long) {
    try {
      Thread.sleep(ms)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
    }
  }

  companion object {
    const val ACTION_START = "me.c137.grace.action.RECOGNIZE_START"
    const val ACTION_PAUSE = "me.c137.grace.action.RECOGNIZE_PAUSE"
    const val ACTION_RESUME = "me.c137.grace.action.RECOGNIZE_RESUME"
    const val ACTION_STOP = "me.c137.grace.action.RECOGNIZE_STOP"

    @Volatile
    var sessionState: SessionState = SessionState.IDLE
      private set

    internal fun setSessionState(next: SessionState) {
      sessionState = next
    }

    private const val CHANNEL_LIVE = "grace_recognize_live"
    private const val CHANNEL_FALLBACK = "grace_recognize_session"
    private const val CHANNEL_RESULT = "grace_recognize_results"
    private const val CHANNEL_PROMPT = "grace_recognize_launch_prompt"
    private const val SESSION_NOTIFICATION_ID = 4932
    private const val PROMPT_NOTIFICATION_ID = 4933
    private const val RESULT_NOTIFICATION_ID_BASE = 4960
    private const val ERROR_NOTIFICATION_ID = 4950
    private const val LAUNCH_PROMPT_TIMEOUT_MS = 6_000L
    private const val RECORD_MS = 10_000
    private const val MAX_AUDIO_BYTES = 5 * 1024 * 1024
    private const val DUPLICATE_MATCH_WINDOW_MS = 5 * 60_000L
    private const val ACTION_PAUSE_REQUEST = 41
    private const val ACTION_RESUME_REQUEST = 43
    private const val ACTION_STOP_REQUEST = 42
    private const val SEMANTIC_PLAY = 13
    private const val SEMANTIC_PAUSE = 14
    private const val SEMANTIC_STOP = 15
    private const val SEMANTIC_STYLE_DANGER = 4
    private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"

    fun intent(context: Context, action: String): Intent =
      Intent(context, RecognizeForegroundService::class.java).setAction(action)
  }
}
