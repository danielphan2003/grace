package me.c137.grace

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.media.MediaRecorder
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.margelo.nitro.app.graceplatform.HybridGracePlatform
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/**
 * Quick Settings tile that records a short microphone clip and asks Grace to identify and save
 * it as a Music Memory. Mirrors Audile's tile flow: a translucent activity requests the runtime
 * permission and starts the microphone foreground service (Android 14+ requires a visible
 * activity before a background start of a microphone FGS).
 */
class RecognizeTileService : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    qsTile?.let { tile ->
      tile.label = getString(R.string.recognize_tile)
      tile.state = Tile.STATE_INACTIVE
      tile.updateTile()
    }
  }

  @SuppressLint("StartActivityAndCollapseDeprecated")
  override fun onClick() {
    super.onClick()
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

/** Invisible launch surface so the tile can request RECORD_AUDIO and start the FGS. */
class RecognizeTileActivity : Activity() {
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
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    ) {
      launchRecognition()
    } else {
      requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), PERMISSION_REQUEST)
    }
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray,
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode != PERMISSION_REQUEST) return
    if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
      launchRecognition()
    } else {
      finish()
    }
  }

  private fun launchRecognition() {
    ContextCompat.startForegroundService(this, RecognizeForegroundService.intent(this))
    finish()
  }

  companion object {
    private const val PERMISSION_REQUEST = 4931

    fun intent(context: android.content.Context): Intent =
      Intent(context, RecognizeTileActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
      }
  }
}

/**
 * Records nine seconds of microphone audio, posts it to /api/recognition/identify with
 * saveMemory=true, and reports the outcome in a notification. The saved memory syncs to every
 * connected Grace device through the normal MemoryRecorded sync event.
 */
class RecognizeForegroundService : Service() {
  private val working = AtomicBoolean(false)
  private val cancelled = AtomicBoolean(false)
  @Volatile private var recorder: MediaRecorder? = null
  @Volatile private var clip: File? = null
  private var worker: Thread? = null

  override fun onCreate() {
    super.onCreate()
    val manager = getSystemService(NotificationManager::class.java)
    manager?.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, "Song recognition", NotificationManager.IMPORTANCE_LOW),
    )
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (!working.compareAndSet(false, true)) return START_NOT_STICKY
    ServiceCompat.startForeground(
      this,
      NOTIFICATION_ID,
      notification("Listening for music..."),
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      } else {
        0
      },
    )
    worker = Thread({ runRecognition() }, "grace-recognize").apply {
      isDaemon = true
      start()
    }
    return START_NOT_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onDestroy() {
    cancelled.set(true)
    runCatching { recorder?.stop() }
    runCatching { recorder?.release() }
    recorder = null
    clip?.delete()
    clip = null
    super.onDestroy()
  }

  private fun runRecognition() {
    try {
      val connection = HybridGracePlatform.readConnection(applicationContext)
      if (connection == null) {
        notify("Open Grace to pair a server first")
        return
      }
      val audio = recordClip()
      if (audio == null) {
        notify("Could not record audio")
        return
      }
      val base64 = Base64.getEncoder().encodeToString(audio)
      val result = identify(connection.first, connection.second, base64)
      notify(result)
    } catch (_: Throwable) {
      notify("Could not identify this clip. Try again.")
    } finally {
      working.set(false)
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
  }

  private fun recordClip(): ByteArray? {
    val file = File.createTempFile("recognize-", ".m4a", cacheDir)
    clip = file
    @Suppress("DEPRECATION")
    val mic = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(this) else MediaRecorder()
    recorder = mic
    runCatching {
      mic.setAudioSource(MediaRecorder.AudioSource.MIC)
      mic.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
      mic.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
      mic.setAudioSamplingRate(44100)
      mic.setAudioEncodingBitRate(96000)
      mic.setMaxDuration(RECORD_MS)
      mic.setOutputFile(file.absolutePath)
      mic.prepare()
      mic.start()
    }.onFailure {
      cancelRecording()
      return null
    }
    val deadline = System.currentTimeMillis() + RECORD_MS
    while (!cancelled.get() && System.currentTimeMillis() < deadline) {
      runCatching { Thread.sleep(100) }
    }
    val stopped = runCatching { mic.stop() }.isSuccess
    cancelRecording()
    if (!stopped) return null
    val bytes = runCatching { file.readBytes() }.getOrNull()
    file.delete()
    return if (bytes != null && bytes.isNotEmpty()) bytes else null
  }

  private fun cancelRecording() {
    val mic = recorder
    recorder = null
    if (mic != null) runCatching { mic.release() }
  }

  private fun identify(serverUrl: String, token: String, audioBase64: String): String {
    val endpoint = URL("${serverUrl.trimEnd('/')}/api/recognition/identify")
    val body = JSONObject()
      .put("audioBase64", audioBase64)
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
    return try {
      connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
      val status = connection.responseCode
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
      if (status !in 200..299) {
        if (status == 429) "Recognition is busy. Try again in a moment." else "Could not identify this clip. Try again."
      } else {
        val song = runCatching { JSONObject(text).optJSONObject("song") }.getOrNull()
        val title = song?.optString("title", "")?.trim().orEmpty()
        val artist = song?.optString("artist", "")?.trim().orEmpty()
        when {
          title.isNotEmpty() && artist.isNotEmpty() -> "Saved to Memories: $title - $artist"
          title.isNotEmpty() -> "Saved to Memories: $title"
          else -> "No match. Try closer to the music."
        }
      }
    } catch (_: Throwable) {
      "Could not reach Grace. Try again."
    } finally {
      connection.disconnect()
    }
  }

  private fun notify(message: String) {
    val manager = getSystemService(NotificationManager::class.java) ?: return
    manager.notify(NOTIFICATION_ID + 1, notification(message))
  }

  private fun notification(message: String) =
    NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle("Grace")
      .setContentText(message)
      .setOngoing(false)
      .setAutoCancel(true)
      .setContentIntent(openAppIntent())
      .build()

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

  companion object {
    private const val CHANNEL_ID = "grace_recognize"
    private const val NOTIFICATION_ID = 4932
    private const val RECORD_MS = 9_000

    fun intent(context: android.content.Context): Intent =
      Intent(context, RecognizeForegroundService::class.java)
  }
}
