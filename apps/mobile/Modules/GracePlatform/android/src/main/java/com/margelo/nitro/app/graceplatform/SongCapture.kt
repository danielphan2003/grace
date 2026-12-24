package com.margelo.nitro.app.graceplatform

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.pm.PackageManager
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.margelo.nitro.core.Promise
import java.io.File
import java.util.Base64

// All transitions run on the main thread. Leaving the activity discards the recording.
object SongCapture {
  const val PERMISSION = 4923
  private val handler = Handler(Looper.getMainLooper())
  private val timeout = Runnable { finish(true) }
  private var owner: Activity? = null
  private var pending: Promise<String>? = null
  private var recorder: MediaRecorder? = null
  private var clip: File? = null
  private var dialog: AlertDialog? = null

  fun request(activity: Activity, promise: Promise<String>) {
    if (pending != null || activity.isFinishing || activity.isDestroyed || !activity.hasWindowFocus()) {
      promise.resolve("")
      return
    }
    owner = activity
    pending = promise
    if (hasPermission(activity)) permissionResult(activity)
    else activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), PERMISSION)
  }

  private fun hasPermission(activity: Activity) =
    activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

  fun permissionResult(activity: Activity) {
    if (owner !== activity) return
    if (!hasPermission(activity)) {
      finish(false, "denied")
      return
    }
    runCatching {
      val file = File.createTempFile("listen-", ".m4a", activity.cacheDir)
      clip = file
      @Suppress("DEPRECATION")
      val mic = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(activity) else MediaRecorder()
      recorder = mic
      mic.setAudioSource(MediaRecorder.AudioSource.MIC)
      mic.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
      mic.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
      mic.setAudioSamplingRate(44100)
      mic.setAudioEncodingBitRate(96000)
      mic.setMaxDuration(10000)
      mic.setOutputFile(file.absolutePath)
      mic.prepare()
      mic.start()
      dialog = AlertDialog.Builder(activity)
        .setTitle("Listening for 9 seconds")
        .setMessage("Grace will send this clip to your server and save a match to Memories.")
        .setPositiveButton("Identify now") { _, _ -> finish(true) }
        .setNegativeButton("Cancel") { _, _ -> finish(false) }
        .setOnCancelListener { finish(false) }
        .show()
      handler.postDelayed(timeout, 9000)
    }.onFailure { finish(false, "error") }
  }

  fun cancel(activity: Activity) {
    if (owner === activity) finish(false)
  }

  private fun finish(send: Boolean, fallback: String = "") {
    val promise = pending ?: return
    pending = null
    owner = null
    handler.removeCallbacks(timeout)
    dialog?.dismiss()
    dialog = null
    val stopped = runCatching { recorder?.stop() }.isSuccess
    runCatching { recorder?.release() }
    recorder = null
    val file = clip
    clip = null
    val result = when {
      !send -> fallback
      !stopped || file == null || file.length() !in 1L..5242880L -> "error"
      else -> runCatching { Base64.getEncoder().encodeToString(file.readBytes()) }.getOrDefault("error")
    }
    file?.delete()
    promise.resolve(result)
  }
}
