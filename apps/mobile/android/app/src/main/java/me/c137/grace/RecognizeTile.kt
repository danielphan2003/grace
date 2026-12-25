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
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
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
import android.util.Log
import android.widget.RemoteViews
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.margelo.nitro.app.graceplatform.HybridGracePlatform
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.Base64
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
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
 * 14+ requires a visible activity before starting a microphone/mediaProjection foreground service,
 * and this is where runtime permissions and the optional MediaProjection grant are requested.
 */
class RecognizeTileActivity : Activity() {
  private var askedPermissions = false
  private var askedProjection = false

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
    if (askedPermissions || askedProjection) return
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
      requestProjectionOrLaunch()
      return
    }
    askedPermissions = true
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
    if (micGranted) requestProjectionOrLaunch() else finish()
  }

  private fun requestProjectionOrLaunch() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || askedProjection) {
      launchRecognition(null, null)
      return
    }
    askedProjection = true
    val manager = getSystemService(MediaProjectionManager::class.java)
    if (manager == null) {
      launchRecognition(null, null)
      return
    }
    runCatching {
      @Suppress("DEPRECATION")
      startActivityForResult(manager.createScreenCaptureIntent(), MEDIA_PROJECTION_REQUEST)
    }.onFailure { err ->
      Log.w(TAG, "MediaProjection prompt unavailable; falling back to microphone", err)
      launchRecognition(null, null)
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    @Suppress("DEPRECATION")
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode != MEDIA_PROJECTION_REQUEST) return
    if (resultCode == RESULT_OK && data != null) {
      launchRecognition(resultCode, data)
    } else {
      launchRecognition(null, null)
    }
  }

  private fun launchRecognition(projectionResultCode: Int?, projectionData: Intent?) {
    runCatching {
      ContextCompat.startForegroundService(
        this,
        RecognizeForegroundService.startIntent(this, projectionResultCode, projectionData),
      )
    }
    finish()
  }

  companion object {
    private const val TAG = "GraceRecognize"
    private const val PERMISSION_REQUEST = 4931
    private const val MEDIA_PROJECTION_REQUEST = 4932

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
    data class RateLimited(val retryAfterSec: Int?) : IdentifyOutcome
    data object Error : IdentifyOutcome
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val workerGeneration = AtomicLong(0L)
  private val workerRef = AtomicReference<Thread?>(null)
  private val recorderLock = Any()
  private var activeMediaRecorder: MediaRecorder? = null
  private var activeAudioRecord: AudioRecord? = null
  @Volatile private var mediaProjection: MediaProjection? = null
  private var projectionCallback: MediaProjection.Callback? = null
  @Volatile private var activeConnection: HttpURLConnection? = null
  @Volatile private var lastResultLabel: String? = null
  @Volatile private var activeCaptureSource: CaptureSource? = null
  @Volatile private var rateLimitedShown = false
  private var notifiedNetworkError = false
  private var resultSequence = 0
  private val captureSchedule = AdaptiveCaptureSchedule()
  private val captureRouter = CaptureSessionRouter(
    internalCapturer = {
      val projection = mediaProjection
      if (projection != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        recordInternalClip(projection, captureSchedule.currentRecordMs)
      } else {
        null
      }
    },
    micCapturer = { recordMicClip(captureSchedule.currentRecordMs) },
    isListening = {
      sessionState == SessionState.LISTENING && workerRef.get() === Thread.currentThread()
    },
    isInternalPlaybackActive = {
      getSystemService(AudioManager::class.java)?.isMusicActive == true
    },
    clockMs = { SystemClock.elapsedRealtime() },
    internalReprobeCooldownMs = RecognizeAudioEngine.INTERNAL_REPROBE_COOLDOWN_MS,
  )

  override fun onCreate() {
    super.onCreate()
    ensureChannels()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_PAUSE -> handlePause()
      ACTION_RESUME -> handleResume()
      ACTION_STOP -> handleStop()
      else -> handleStart(intent)
    }
    return START_NOT_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onDestroy() {
    setSessionState(SessionState.IDLE)
    workerGeneration.incrementAndGet()
    RecognizeTileService.requestUpdate(this)
    workerRef.getAndSet(null)?.interrupt()
    cleanupRecorder()
    releaseMediaProjection()
    super.onDestroy()
  }

  private fun readProjectionGrant(intent: Intent?): Pair<Int, Intent>? {
    if (intent == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
    val resultCode = intent.getIntExtra(EXTRA_PROJECTION_RESULT_CODE, Int.MIN_VALUE)
    if (resultCode != Activity.RESULT_OK) return null
    val data = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableExtra(EXTRA_PROJECTION_DATA, Intent::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent.getParcelableExtra(EXTRA_PROJECTION_DATA)
    }
    return if (data != null) resultCode to data else null
  }

  private fun acquireMediaProjection(grant: Pair<Int, Intent>?) {
    if (grant == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    releaseMediaProjection()
    val manager = getSystemService(MediaProjectionManager::class.java) ?: return
    val projection = runCatching {
      manager.getMediaProjection(grant.first, grant.second)
    }.onFailure { err ->
      Log.w(TAG, "Failed to acquire MediaProjection; continuing with microphone", err)
    }.getOrNull() ?: return
    val callback = object : MediaProjection.Callback() {
      override fun onStop() {
        mainHandler.post {
          if (mediaProjection === projection) {
            mediaProjection = null
            projectionCallback = null
            activeCaptureSource = CaptureSource.MICROPHONE
            captureRouter.onProjectionRevoked()
            updateSessionNotification()
          }
        }
      }
    }
    val registered = runCatching {
      projection.registerCallback(callback, mainHandler)
    }.isSuccess
    if (!registered) {
      runCatching { projection.stop() }
      return
    }
    mediaProjection = projection
    projectionCallback = callback
    captureRouter.onProjectionAcquired()
  }

  private fun releaseMediaProjection() {
    val projection = mediaProjection
    val callback = projectionCallback
    mediaProjection = null
    projectionCallback = null
    captureRouter.onProjectionRevoked()
    if (projection != null) {
      if (callback != null) {
        runCatching { projection.unregisterCallback(callback) }
      }
      runCatching { projection.stop() }
    }
  }

  private fun handleStart(intent: Intent?) {
    ensureChannels()
    val projectionGrant = readProjectionGrant(intent)
    val useProjection = projectionGrant != null || mediaProjection != null
    when (sessionState) {
      SessionState.LISTENING -> {
        ensureForeground(useProjection)
        if (projectionGrant != null && sessionState == SessionState.LISTENING) {
          acquireMediaProjection(projectionGrant)
          updateSessionNotification()
        }
      }
      SessionState.PAUSED -> {
        setSessionState(SessionState.LISTENING)
        ensureForeground(useProjection)
        if (projectionGrant != null && sessionState == SessionState.LISTENING) {
          acquireMediaProjection(projectionGrant)
        }
        updateSessionNotification()
        startWorker()
        RecognizeTileService.requestUpdate(this)
      }
      SessionState.IDLE -> {
        lastResultLabel = null
        activeCaptureSource = null
        rateLimitedShown = false
        captureSchedule.reset()
        captureRouter.resetSession()
        notifiedNetworkError = false
        setSessionState(SessionState.LISTENING)
        if (!useProjection) {
          pauseCurrentPlayback()
        }
        ensureForeground(useProjection)
        if (sessionState != SessionState.LISTENING) return
        if (projectionGrant != null) {
          acquireMediaProjection(projectionGrant)
          updateSessionNotification()
        }
        startWorker()
        RecognizeTileService.requestUpdate(this)
      }
    }
  }

  private fun handlePause() {
    if (sessionState != SessionState.LISTENING) return
    setSessionState(SessionState.PAUSED)
    activeConnection?.let { runCatching { it.disconnect() } }
    activeConnection = null
    updateSessionNotification()
    RecognizeTileService.requestUpdate(this)
  }

  private fun handleResume() {
    if (sessionState != SessionState.PAUSED) return
    setSessionState(SessionState.LISTENING)
    ensureForeground(mediaProjection != null)
    updateSessionNotification()
    startWorker()
    RecognizeTileService.requestUpdate(this)
  }

  private fun handleStop() {
    setSessionState(SessionState.IDLE)
    activeCaptureSource = null
    rateLimitedShown = false
    captureSchedule.reset()
    workerGeneration.incrementAndGet()
    RecognizeTileService.requestUpdate(this)
    workerRef.getAndSet(null)?.interrupt()
    activeConnection?.let { runCatching { it.disconnect() } }
    activeConnection = null
    releaseMediaProjection()
    stopForegroundCompat()
    stopSelf()
  }

  private fun stopSessionFromWorker(generation: Long) {
    if (workerGeneration.get() != generation) return
    setSessionState(SessionState.IDLE)
    workerGeneration.incrementAndGet()
    workerRef.getAndSet(null)
    RecognizeTileService.requestUpdate(this)
    releaseMediaProjection()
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
    val existing = workerRef.get()
    if (existing != null && existing.isAlive) return
    val generation = workerGeneration.incrementAndGet()
    val thread = Thread({ runWorker(generation) }, "grace-recognize").apply {
      isDaemon = true
    }
    workerRef.set(thread)
    thread.start()
  }

  private fun isCurrentWorker(generation: Long): Boolean =
    workerGeneration.get() == generation && !Thread.currentThread().isInterrupted

  private fun runWorker(generation: Long) {
    try {
      while (sessionState != SessionState.IDLE && isCurrentWorker(generation)) {
        if (sessionState == SessionState.PAUSED) {
          sleepQuietly(80)
          continue
        }
        val iterationOk = runCatching {
          val connection = HybridGracePlatform.readConnection(applicationContext)
          if (connection == null) {
            if (isCurrentWorker(generation)) {
              postErrorNotification(getString(R.string.recognize_error_pair_first))
              mainHandler.post { stopSessionFromWorker(generation) }
            }
            return
          }
          val nowMs = SystemClock.elapsedRealtime()
          if (captureSchedule.isRateLimited(nowMs)) {
            rateLimitedShown = true
            sleepWhileListening(captureSchedule.rateLimitUntilMs - nowMs, generation)
            if (isCurrentWorker(generation) &&
              sessionState == SessionState.LISTENING &&
              !captureSchedule.isRateLimited(SystemClock.elapsedRealtime())
            ) {
              rateLimitedShown = false
              updateSessionNotification()
            }
            return@runCatching
          }
          if (rateLimitedShown) {
            rateLimitedShown = false
            updateSessionNotification()
          }
          val recordMs = captureSchedule.currentRecordMs
          val intervalWaitMs = (captureSchedule.nextDelayMs(nowMs) - recordMs).coerceAtLeast(0L)
          if (intervalWaitMs > 0L) {
            sleepWhileListening(intervalWaitMs, generation)
            return@runCatching
          }
          val cycle = runCatching { captureRouter.captureCycle() }
            .onFailure { err -> Log.w(TAG, "Capture cycle failed; backing off", err) }
            .getOrNull()
          if (!isCurrentWorker(generation)) return@runCatching
          val clip = cycle?.clip
          if (cycle?.source != null && cycle.source != activeCaptureSource) {
            activeCaptureSource = cycle.source
            updateSessionNotification()
          }
          if (clip == null) {
            if (sessionState == SessionState.LISTENING && isCurrentWorker(generation)) {
              sleepWhileListening(NULL_CLIP_BACKOFF_MS, generation)
            }
            return@runCatching
          }
          if (sessionState != SessionState.LISTENING || !isCurrentWorker(generation)) return@runCatching

          val preIdentifyWaitMs = captureSchedule.nextDelayMs(SystemClock.elapsedRealtime())
          if (preIdentifyWaitMs > 0L) {
            sleepWhileListening(preIdentifyWaitMs, generation)
            if (sessionState != SessionState.LISTENING || !isCurrentWorker(generation)) return@runCatching
          }

          val outcome = runCatching {
            identify(connection.first, connection.second, clip.bytes, clip.mimeType)
          }.onFailure { err ->
            Log.w(TAG, "Recognition request threw unexpectedly", err)
          }.getOrDefault(IdentifyOutcome.Error)
          val identifiedAtMs = SystemClock.elapsedRealtime()
          if (sessionState != SessionState.LISTENING || !isCurrentWorker(generation)) return@runCatching

          when (outcome) {
            is IdentifyOutcome.Match -> {
              captureSchedule.onMatch(identifiedAtMs)
              val clearRateLimit = rateLimitedShown
              rateLimitedShown = false
              notifiedNetworkError = false
              if (clearRateLimit) updateSessionNotification()
              handleMatch(outcome.title, outcome.artist)
            }
            is IdentifyOutcome.NoMatch -> {
              captureSchedule.onNoMatch(identifiedAtMs)
              val clearRateLimit = rateLimitedShown
              rateLimitedShown = false
              notifiedNetworkError = false
              if (clearRateLimit) updateSessionNotification()
            }
            is IdentifyOutcome.RateLimited -> {
              captureSchedule.onRateLimited(identifiedAtMs, outcome.retryAfterSec)
              rateLimitedShown = true
              notifiedNetworkError = false
              updateSessionNotification()
            }
            is IdentifyOutcome.Error -> {
              captureSchedule.onNetworkError(identifiedAtMs)
              val clearRateLimit = rateLimitedShown
              rateLimitedShown = false
              if (clearRateLimit) updateSessionNotification()
              if (!notifiedNetworkError) {
                postErrorNotification(getString(R.string.recognize_error_network))
                notifiedNetworkError = true
              }
            }
          }
        }.onFailure { err ->
          Log.w(TAG, "Recognition worker iteration failed; retrying after backoff", err)
          if (sessionState == SessionState.LISTENING && isCurrentWorker(generation)) {
            sleepWhileListening(NULL_CLIP_BACKOFF_MS, generation)
          }
        }.isSuccess
        if (!iterationOk && sessionState == SessionState.IDLE) break
      }
    } finally {
      cleanupRecorder(expectedGeneration = generation)
      workerRef.compareAndSet(Thread.currentThread(), null)
    }
  }

  private data class InternalAudioRecord(
    val record: AudioRecord,
    val sampleRate: Int,
    val bufferSize: Int,
  )

  private fun createInternalAudioRecord(projection: MediaProjection): InternalAudioRecord? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
    val channelMask = AudioFormat.CHANNEL_IN_MONO
    val encoding = AudioFormat.ENCODING_PCM_16BIT
    val candidateRates = intArrayOf(
      RecognizeAudioEngine.INTERNAL_SAMPLE_RATE,
      RecognizeAudioEngine.FALLBACK_SAMPLE_RATE,
    )
    for (sampleRate in candidateRates) {
      val minBuffer = AudioRecord.getMinBufferSize(sampleRate, channelMask, encoding)
      if (minBuffer <= 0) {
        Log.w(TAG, "AudioRecord.getMinBufferSize invalid ($minBuffer) at ${sampleRate}Hz; trying next rate")
        continue
      }
      val bufferSize = maxOf(minBuffer * 2, sampleRate * 2 / 4)
      val record = runCatching {
        val config = AudioPlaybackCaptureConfiguration.Builder(projection)
          .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
          .addMatchingUsage(AudioAttributes.USAGE_GAME)
          .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
          .build()
        val format = AudioFormat.Builder()
          .setEncoding(encoding)
          .setSampleRate(sampleRate)
          .setChannelMask(channelMask)
          .build()
        AudioRecord.Builder()
          .setAudioFormat(format)
          .setBufferSizeInBytes(bufferSize)
          .setAudioPlaybackCaptureConfig(config)
          .build()
      }.onFailure { err ->
        Log.w(TAG, "AudioPlaybackCapture failed at ${sampleRate}Hz; trying next rate", err)
      }.getOrNull() ?: continue
      if (record.state != AudioRecord.STATE_INITIALIZED) {
        Log.w(TAG, "AudioRecord not initialized at ${sampleRate}Hz; trying next rate")
        runCatching { record.release() }
        continue
      }
      return InternalAudioRecord(record = record, sampleRate = sampleRate, bufferSize = bufferSize)
    }
    Log.w(TAG, "AudioPlaybackCapture unavailable at all sample rates; falling back to mic")
    return null
  }

  private fun recordInternalClip(projection: MediaProjection, recordMs: Int): RecordedClip? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
    val initialized = createInternalAudioRecord(projection) ?: return null
    val record = initialized.record
    val sampleRate = initialized.sampleRate
    val bufferSize = initialized.bufferSize
    val abortedBeforeStart = synchronized(recorderLock) {
      if (sessionState != SessionState.LISTENING ||
        workerRef.get() !== Thread.currentThread() ||
        Thread.currentThread().isInterrupted
      ) {
        true
      } else {
        activeAudioRecord = record
        false
      }
    }
    if (abortedBeforeStart) {
      runCatching { record.release() }
      return null
    }
    val out = ByteArrayOutputStream(sampleRate * 2 * (recordMs / 1000).coerceAtLeast(1))
    val buf = ByteArray(bufferSize)
    val startMs = SystemClock.elapsedRealtime()
    val deadline = startMs + recordMs
    val evaluator = InternalCaptureEvaluator(
      sampleRate = sampleRate,
      channels = RecognizeAudioEngine.CHANNELS,
      bitsPerSample = RecognizeAudioEngine.BITS_PER_SAMPLE,
      recordMs = recordMs.toLong(),
      startMs = startMs,
    )
    var interrupted = false
    var readError = false
    try {
      record.startRecording()
      while (
        sessionState == SessionState.LISTENING &&
        workerRef.get() === Thread.currentThread() &&
        SystemClock.elapsedRealtime() < deadline
      ) {
        val read = record.read(buf, 0, buf.size)
        val nowMs = SystemClock.elapsedRealtime()
        val decision = if (read > 0) {
          val next = evaluator.onChunk(buf, read, nowMs)
          if (next != CaptureDecision.OVER_BUDGET) {
            out.write(buf, 0, read)
          }
          next
        } else if (read < 0) {
          Log.w(TAG, "AudioRecord.read returned error $read; falling back to mic")
          readError = true
          break
        } else {
          evaluator.onTick(nowMs)
        }
        when (decision) {
          CaptureDecision.FALLBACK_SILENT, CaptureDecision.OVER_BUDGET -> return null
          CaptureDecision.COMPLETE -> break
          CaptureDecision.CONTINUE -> Unit
        }
        if (Thread.currentThread().isInterrupted) {
          interrupted = true
          break
        }
      }
    } catch (_: Throwable) {
      interrupted = true
    } finally {
      synchronized(recorderLock) {
        if (activeAudioRecord === record) {
          activeAudioRecord = null
          runCatching { record.stop() }
          runCatching { record.release() }
        }
      }
    }
    if (readError || interrupted || sessionState != SessionState.LISTENING || workerRef.get() !== Thread.currentThread()) {
      return null
    }
    if (evaluator.finish(SystemClock.elapsedRealtime()) != CaptureDecision.COMPLETE) return null
    val rawPcm = out.toByteArray()
    val trimmedLength = minOf(evaluator.activePcmByteLength.toInt(), rawPcm.size)
    if (trimmedLength <= 0) return null
    val wav = wrapPcmAsWav(
      rawPcm,
      sampleRate,
      RecognizeAudioEngine.CHANNELS,
      RecognizeAudioEngine.BITS_PER_SAMPLE,
      pcmLength = trimmedLength,
    )
    return if (wav.size <= RecognizeAudioEngine.MAX_AUDIO_BYTES) {
      RecordedClip(wav, "audio/wav")
    } else {
      null
    }
  }

  private fun recordMicClip(recordMs: Int): RecordedClip? {
    if (sessionState != SessionState.LISTENING || workerRef.get() !== Thread.currentThread()) return null
    val file = runCatching { File.createTempFile("recognize-", ".m4a", cacheDir) }
      .onFailure { err -> Log.w(TAG, "Failed to create temp mic file", err) }
      .getOrNull() ?: return null
    val mic = startRecorder(file, recordMs)
    if (mic == null) {
      runCatching { file.delete() }
      return null
    }
    val abortedBeforeStart = synchronized(recorderLock) {
      if (sessionState != SessionState.LISTENING ||
        workerRef.get() !== Thread.currentThread() ||
        Thread.currentThread().isInterrupted
      ) {
        true
      } else {
        activeMediaRecorder = mic
        false
      }
    }
    if (abortedBeforeStart) {
      runCatching { mic.stop() }
      runCatching { mic.release() }
      runCatching { file.delete() }
      return null
    }
    val levelGate = MicLevelGate()
    val deadline = SystemClock.elapsedRealtime() + recordMs
    var interrupted = false
    while (
      sessionState == SessionState.LISTENING &&
      workerRef.get() === Thread.currentThread() &&
      SystemClock.elapsedRealtime() < deadline
    ) {
      runCatching { mic.maxAmplitude }.getOrNull()?.let { levelGate.recordAmplitude(it) }
      try {
        Thread.sleep(50)
      } catch (_: InterruptedException) {
        interrupted = true
        break
      }
    }
    if (!interrupted && sessionState == SessionState.LISTENING && workerRef.get() === Thread.currentThread()) {
      runCatching { mic.maxAmplitude }.getOrNull()?.let { levelGate.recordAmplitude(it) }
    }
    val shouldKeep = !interrupted &&
      sessionState == SessionState.LISTENING &&
      workerRef.get() === Thread.currentThread() &&
      SystemClock.elapsedRealtime() >= deadline &&
      !levelGate.isSilent
    val stopped = synchronized(recorderLock) {
      if (activeMediaRecorder === mic) {
        activeMediaRecorder = null
        val ok = runCatching { mic.stop() }.isSuccess
        runCatching { mic.release() }
        ok
      } else {
        false
      }
    }
    if (!shouldKeep || !stopped) {
      runCatching { file.delete() }
      return null
    }
    val bytes = runCatching { file.readBytes() }.getOrNull()
    runCatching { file.delete() }
    return if (bytes != null && bytes.isNotEmpty() && bytes.size <= RecognizeAudioEngine.MAX_AUDIO_BYTES) {
      RecordedClip(bytes, "audio/mp4")
    } else {
      null
    }
  }

  private fun startRecorder(file: File, recordMs: Int): MediaRecorder? {
    val sources = intArrayOf(
      MediaRecorder.AudioSource.MIC,
      MediaRecorder.AudioSource.UNPROCESSED,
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
        mic.setMaxDuration(recordMs + 500)
        mic.setOutputFile(file.absolutePath)
        mic.prepare()
        mic.start()
      }.isSuccess
      if (ok) return mic
      runCatching { mic.release() }
      runCatching { file.delete() }
    }
    return null
  }

  private fun identify(
    serverUrl: String,
    token: String,
    audio: ByteArray,
    mimeType: String,
  ): IdentifyOutcome {
    val endpoint = URL("${serverUrl.trimEnd('/')}/api/recognition/identify")
    val body = JSONObject()
      .put("audioBase64", Base64.getEncoder().encodeToString(audio))
      .put("mimeType", mimeType)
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
        val retryAfterHeader = parseRetryAfterSeconds(connection.getHeaderField("Retry-After"))
        val retryAfterJson = runCatching {
          JSONObject(text).optInt("retryAfterSec", -1)
        }.getOrNull()?.takeIf { it > 0 }
        IdentifyOutcome.RateLimited(retryAfterHeader ?: retryAfterJson)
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
    if (!captureRouter.shouldAcceptMatch(title, artist)) return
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
    manager.deleteNotificationChannel(LEGACY_CHANNEL_LIVE)
    manager.deleteNotificationChannel(LEGACY_CHANNEL_PROMPT)
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_LIVE, "Song recognition", NotificationManager.IMPORTANCE_HIGH)
        .apply {
          setSound(null, null)
          enableVibration(true)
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
  }

  private fun ensureForeground(useMediaProjection: Boolean) {
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && useMediaProjection) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    } else {
      0
    }
    runCatching {
      ServiceCompat.startForeground(
        this,
        SESSION_NOTIFICATION_ID,
        buildSessionNotification(),
        type,
      )
    }.onFailure { err ->
      Log.e(TAG, "startForeground failed for song recognition", err)
      releaseMediaProjection()
      setSessionState(SessionState.IDLE)
      RecognizeTileService.requestUpdate(this)
      stopSelf()
    }
  }

  private fun updateSessionNotification() {
    if (sessionState == SessionState.IDLE) return
    val manager = getSystemService(NotificationManager::class.java) ?: return
    runCatching { manager.notify(SESSION_NOTIFICATION_ID, buildSessionNotification()) }
      .onFailure { err -> Log.e(TAG, "Failed to update recognition notification", err) }
  }

  private fun stopForegroundCompat() {
    runCatching { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
    val manager = getSystemService(NotificationManager::class.java)
    runCatching { manager?.cancel(SESSION_NOTIFICATION_ID) }
    runCatching { manager?.cancel(ERROR_NOTIFICATION_ID) }
  }

  private fun buildSessionNotification(): Notification {
    val manager = getSystemService(NotificationManager::class.java)
    return if (supportsLiveUpdates(manager)) {
      runCatching { buildLiveNotification() }.getOrElse { err ->
        Log.e(TAG, "Live update notification build failed; using fallback", err)
        buildFallbackNotification()
      }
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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }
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
    val builder = Notification.Builder(this, CHANNEL_FALLBACK)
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
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }
    return builder.build()
  }

  private fun sessionText(listening: Boolean): String {
    if (!listening) return getString(R.string.recognize_notification_text_paused)
    if (captureSchedule.isRateLimited(SystemClock.elapsedRealtime())) {
      return getString(R.string.recognize_notification_text_rate_limited)
    }
    val effectiveSource = activeCaptureSource ?: if (mediaProjection != null) {
      CaptureSource.INTERNAL
    } else {
      CaptureSource.MICROPHONE
    }
    val last = lastResultLabel
    if (last != null) {
      val sourceLabel = getString(
        if (effectiveSource == CaptureSource.INTERNAL) {
          R.string.recognize_source_internal
        } else {
          R.string.recognize_source_mic
        },
      )
      return "Listening ($sourceLabel) · Last: $last"
    }
    return getString(
      if (effectiveSource == CaptureSource.INTERNAL) {
        R.string.recognize_notification_text_listening_internal
      } else {
        R.string.recognize_notification_text_listening_mic
      },
    )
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

  private fun cleanupRecorder(expectedGeneration: Long? = null) {
    synchronized(recorderLock) {
      if (expectedGeneration != null && workerGeneration.get() != expectedGeneration) {
        return
      }
      val mic = activeMediaRecorder
      activeMediaRecorder = null
      if (mic != null) {
        runCatching { mic.stop() }
        runCatching { mic.release() }
      }
      val record = activeAudioRecord
      activeAudioRecord = null
      if (record != null) {
        runCatching { record.stop() }
        runCatching { record.release() }
      }
    }
    if (expectedGeneration == null || workerGeneration.get() == expectedGeneration) {
      activeConnection?.let { runCatching { it.disconnect() } }
      activeConnection = null
    }
  }

  private fun sleepWhileListening(ms: Long, generation: Long) {
    var remaining = ms
    while (remaining > 0L && sessionState == SessionState.LISTENING && isCurrentWorker(generation)) {
      val step = minOf(remaining, 100L)
      sleepQuietly(step)
      remaining -= step
    }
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

    private const val TAG = "GraceRecognize"
    private const val LEGACY_CHANNEL_LIVE = "grace_recognize_live"
    private const val LEGACY_CHANNEL_PROMPT = "grace_recognize_launch_prompt"
    private const val CHANNEL_LIVE = "grace_recognize_live_v2"
    private const val CHANNEL_FALLBACK = "grace_recognize_session"
    private const val CHANNEL_RESULT = "grace_recognize_results"
    private const val SESSION_NOTIFICATION_ID = 4932
    private const val RESULT_NOTIFICATION_ID_BASE = 4960
    private const val ERROR_NOTIFICATION_ID = 4950
    private const val EXTRA_PROJECTION_RESULT_CODE = "me.c137.grace.extra.PROJECTION_RESULT_CODE"
    private const val EXTRA_PROJECTION_DATA = "me.c137.grace.extra.PROJECTION_DATA"
    private const val ACTION_PAUSE_REQUEST = 41
    private const val ACTION_RESUME_REQUEST = 43
    private const val ACTION_STOP_REQUEST = 42
    private const val SEMANTIC_PLAY = 13
    private const val SEMANTIC_PAUSE = 14
    private const val SEMANTIC_STOP = 15
    private const val SEMANTIC_STYLE_DANGER = 4
    private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"
    private const val NULL_CLIP_BACKOFF_MS = 1_000L

    fun intent(context: Context, action: String): Intent =
      Intent(context, RecognizeForegroundService::class.java).setAction(action)

    fun startIntent(
      context: Context,
      projectionResultCode: Int?,
      projectionData: Intent?,
    ): Intent = intent(context, ACTION_START).apply {
      if (projectionResultCode != null && projectionData != null) {
        putExtra(EXTRA_PROJECTION_RESULT_CODE, projectionResultCode)
        putExtra(EXTRA_PROJECTION_DATA, projectionData)
      }
    }
  }
}
