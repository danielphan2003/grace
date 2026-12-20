package com.margelo.nitro.app.graceplatform

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.os.Build
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.nio.ByteBuffer
import java.security.SecureRandom
import okhttp3.OkHttpClient
import okhttp3.Request

class HybridGracePlatform : HybridGracePlatformSpec() {
  private val random = SecureRandom()
  private val http = OkHttpClient()

  private fun prefs() =
    AndroidHost.context.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)

  private fun offlineDir(): File =
    File(AndroidHost.context.filesDir, "offline_audio").apply { mkdirs() }

  private fun safeFileName(trackId: String): String =
    trackId.replace(Regex("[^A-Za-z0-9._-]"), "_") + ".audio"

  override fun randomBytes(length: Double): ArrayBuffer {
    val bytes = ByteArray(length.toInt().coerceAtLeast(0))
    random.nextBytes(bytes)
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun getItem(key: String): String? = prefs().getString(key, null)

  override fun setItem(key: String, value: String) {
    prefs().edit().putString(key, value).apply()
  }

  override fun removeItem(key: String) {
    prefs().edit().remove(key).apply()
  }

  override fun listPinnedTrackIds(): Array<String> {
    val dir = offlineDir()
    val files = dir.listFiles() ?: return emptyArray()
    return files
      .asSequence()
      .filter { it.isFile && it.name.endsWith(".audio") && it.length() > 0 }
      .map { it.name.removeSuffix(".audio") }
      .toList()
      .toTypedArray()
  }

  override fun getLocalAudioUri(trackId: String): String? {
    val file = File(offlineDir(), safeFileName(trackId))
    return if (file.isFile && file.length() > 0) file.toURI().toString() else null
  }

  override fun pinTrack(trackId: String, url: String, authHeader: String): Promise<String> =
    Promise.async {
      val target = File(offlineDir(), safeFileName(trackId))
      val tmp = File(offlineDir(), "${safeFileName(trackId)}.part")
      val req = Request.Builder().url(url).apply {
        if (authHeader.isNotBlank()) header("Authorization", authHeader)
      }.build()
      http.newCall(req).execute().use { res ->
        if (!res.isSuccessful) throw RuntimeException("Download failed: HTTP ${res.code}")
        val body = res.body ?: throw RuntimeException("Empty audio response")
        tmp.outputStream().use { out -> body.byteStream().copyTo(out) }
      }
      if (!tmp.renameTo(target)) {
        tmp.copyTo(target, overwrite = true)
        tmp.delete()
      }
      target.toURI().toString()
    }

  override fun unpinTrack(trackId: String): Promise<Unit> =
    Promise.async {
      val target = File(offlineDir(), safeFileName(trackId))
      if (target.exists()) target.delete()
    }

  override fun extractImageHue(url: String, authHeader: String): Promise<Double> =
    Promise.async {
      val req = Request.Builder().url(url).apply {
        if (authHeader.isNotBlank()) header("Authorization", authHeader)
      }.build()
      val bytes = http.newCall(req).execute().use { res ->
        if (!res.isSuccessful) throw RuntimeException("Cover HTTP ${res.code}")
        res.body?.bytes() ?: throw RuntimeException("Empty cover body")
      }
      val opts = BitmapFactory.Options().apply { inSampleSize = 4 }
      val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
        ?: return@async -1.0
      val scaled = Bitmap.createScaledBitmap(bmp, 24, 24, true)
      if (scaled !== bmp) bmp.recycle()
      val hsv = FloatArray(3)
      var sinSum = 0.0
      var cosSum = 0.0
      var weightSum = 0.0
      for (y in 0 until scaled.height) {
        for (x in 0 until scaled.width) {
          val pixel = scaled.getPixel(x, y)
          Color.colorToHSV(pixel, hsv)
          val sat = hsv[1].toDouble()
          val value = hsv[2].toDouble()
          if (sat < 0.12 || value < 0.12 || value > 0.96) continue
          val weight = sat * sat * value
          val rad = Math.toRadians(hsv[0].toDouble())
          sinSum += kotlin.math.sin(rad) * weight
          cosSum += kotlin.math.cos(rad) * weight
          weightSum += weight
        }
      }
      scaled.recycle()
      if (weightSum <= 0.0) return@async -1.0
      var deg = Math.toDegrees(kotlin.math.atan2(sinSum, cosSum))
      if (deg < 0) deg += 360.0
      deg
    }

  override fun setOpenUrlListener(listener: Callback<(url: String) -> Unit>?) {
    urlListener = listener
    if (listener != null) {
      val pending = pendingUrl
      if (pending != null) {
        pendingUrl = null
        listener.callAndForget(pending)
      }
    }
  }

  override fun getDeviceName(): String {
    val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
    val model = Build.MODEL?.trim().orEmpty()
    return if (model.startsWith(manufacturer, ignoreCase = true)) model else "$manufacturer $model".trim()
  }

  companion object : HybridGracePlatformSpec.Companion {
    @Volatile private var pendingUrl: String? = null
    @Volatile private var urlListener: Callback<(url: String) -> Unit>? = null

    override fun constructor(): HybridGracePlatform = HybridGracePlatform()

    fun handleOpenUrl(url: String) {
      val listener = urlListener
      if (listener == null) {
        pendingUrl = url
      } else {
        listener.callAndForget(url)
      }
    }
  }
}
