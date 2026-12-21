package com.margelo.nitro.app.graceplatform

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.lang.ref.WeakReference
import java.nio.ByteBuffer
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

class HybridGracePlatform : HybridGracePlatformSpec() {
  private val random = SecureRandom()
  private val http = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(20, TimeUnit.SECONDS)
    .build()
  private val downloadHttp = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(120, TimeUnit.SECONDS)
    .build()

  private fun context(): Context =
    appContext ?: AndroidHost.context.applicationContext.also { appContext = it }

  private fun prefs() =
    context().getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)

  private fun offlineDir(): File =
    File(context().filesDir, "offline_audio").apply { mkdirs() }

  private fun offlineCoversDir(): File =
    File(context().filesDir, "offline_covers").apply { mkdirs() }

  private fun offlineLyricsDir(): File =
    File(context().filesDir, "offline_lyrics").apply { mkdirs() }

  private fun hashedBaseName(trackId: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(trackId.toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }.take(32)
  }

  private fun hashedFileName(trackId: String): String = "${hashedBaseName(trackId)}.audio"

  @Synchronized
  private fun readPinIndex(): MutableMap<String, String> {
    val raw = prefs().getString(KEY_PIN_INDEX, null) ?: return mutableMapOf()
    val out = mutableMapOf<String, String>()
    runCatching {
      val obj = JSONObject(raw)
      val keys = obj.keys()
      while (keys.hasNext()) {
        val k = keys.next()
        val v = obj.optString(k, "")
        if (k.isNotEmpty() && v.isNotEmpty()) out[k] = v
      }
    }
    return out
  }

  @Synchronized
  private fun writePinIndex(map: Map<String, String>) {
    val obj = JSONObject()
    for ((k, v) in map) obj.put(k, v)
    prefs().edit().putString(KEY_PIN_INDEX, obj.toString()).apply()
  }

  override fun randomBytes(length: Double): ArrayBuffer {
    val bytes = ByteArray(length.toInt().coerceAtLeast(0))
    random.nextBytes(bytes)
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun getItem(key: String): String? {
    if (key == KEY_CONNECTION) {
      migrateLegacyComposeSessionIfNeeded(context())
    }
    return prefs().getString(key, null)
  }

  override fun setItem(key: String, value: String) {
    prefs().edit().putString(key, value).apply()
  }

  override fun removeItem(key: String) {
    prefs().edit().remove(key).apply()
  }

  override fun listPinnedTrackIds(): Array<String> {
    val dir = offlineDir()
    val index = readPinIndex()
    val valid = mutableListOf<String>()
    var dirty = false
    for ((trackId, fileName) in index.entries.toList()) {
      val f = File(dir, fileName)
      if (f.isFile && f.length() > 0L) {
        valid.add(trackId)
      } else {
        index.remove(trackId)
        dirty = true
      }
    }
    if (dirty) writePinIndex(index)
    return valid.toTypedArray()
  }

  override fun getLocalAudioUri(trackId: String): String? {
    val index = readPinIndex()
    val fileName = index[trackId] ?: hashedFileName(trackId)
    val file = File(offlineDir(), fileName)
    return if (file.isFile && file.length() > 0L) "file://${file.absolutePath}" else null
  }

  override fun pinTrack(trackId: String, url: String, authHeader: String): Promise<String> =
    Promise.async {
      val dir = offlineDir()
      val fileName = hashedFileName(trackId)
      val target = File(dir, fileName)
      val tmp = File(dir, "$fileName.part")
      try {
        val reqBuilder = Request.Builder().url(url)
        if (authHeader.isNotBlank()) reqBuilder.header("Authorization", authHeader)
        downloadHttp.newCall(reqBuilder.build()).execute().use { res ->
          if (!res.isSuccessful) throw RuntimeException("Download failed (${res.code})")
          val body = res.body ?: throw RuntimeException("Empty download body")
          body.byteStream().use { input ->
            tmp.outputStream().use { output -> input.copyTo(output) }
          }
        }
        if (target.exists()) target.delete()
        if (!tmp.renameTo(target)) throw RuntimeException("Could not save offline track")
        val index = readPinIndex()
        index[trackId] = fileName
        writePinIndex(index)
        "file://${target.absolutePath}"
      } finally {
        if (tmp.exists()) tmp.delete()
      }
    }

  override fun unpinTrack(trackId: String): Promise<Unit> =
    Promise.async {
      val index = readPinIndex()
      val fileName = index.remove(trackId) ?: hashedFileName(trackId)
      writePinIndex(index)
      val file = File(offlineDir(), fileName)
      if (file.exists()) file.delete()
      val base = hashedBaseName(trackId)
      File(offlineCoversDir(), "$base.cover").delete()
      File(offlineLyricsDir(), "$base.json").delete()
    }

  override fun clearOfflineFiles(): Promise<Unit> =
    Promise.async {
      writePinIndex(emptyMap())
      offlineDir().listFiles()?.forEach { it.delete() }
      offlineCoversDir().listFiles()?.forEach { it.delete() }
      offlineLyricsDir().listFiles()?.forEach { it.delete() }
    }

  override fun getLocalCoverUri(trackId: String): String? {
    val file = File(offlineCoversDir(), "${hashedBaseName(trackId)}.cover")
    return if (file.isFile && file.length() > 0L) "file://${file.absolutePath}" else null
  }

  override fun pinCover(trackId: String, url: String, authHeader: String): Promise<String> =
    Promise.async {
      if (url.isBlank()) return@async ""
      val dir = offlineCoversDir()
      val target = File(dir, "${hashedBaseName(trackId)}.cover")
      if (target.isFile && target.length() > 0L) return@async "file://${target.absolutePath}"
      val tmp = File(dir, "${hashedBaseName(trackId)}.cover.part")
      try {
        val reqBuilder = Request.Builder().url(url)
        if (authHeader.isNotBlank()) reqBuilder.header("Authorization", authHeader)
        http.newCall(reqBuilder.build()).execute().use { res ->
          if (!res.isSuccessful) return@async ""
          val body = res.body ?: return@async ""
          body.byteStream().use { input ->
            tmp.outputStream().use { output -> input.copyTo(output) }
          }
        }
        if (target.exists()) target.delete()
        if (!tmp.renameTo(target)) return@async ""
        "file://${target.absolutePath}"
      } finally {
        if (tmp.exists()) tmp.delete()
      }
    }

  override fun readLocalCover(uri: String): Promise<ArrayBuffer> =
    Promise.async {
      val path = if (uri.startsWith("file://")) Uri.parse(uri).path else uri
      val file = if (path != null) File(path).canonicalFile else throw RuntimeException("Invalid cover path")
      val allowedDir = offlineCoversDir().canonicalFile
      if (!file.path.startsWith(allowedDir.path + File.separator) || !file.isFile) {
        throw RuntimeException("Offline cover not found")
      }
      ArrayBuffer.copy(ByteBuffer.wrap(file.readBytes()))
    }

  override fun getLocalLyrics(trackId: String): String? {
    val file = File(offlineLyricsDir(), "${hashedBaseName(trackId)}.json")
    if (!file.isFile || file.length() == 0L) return null
    return runCatching { file.readText(Charsets.UTF_8) }.getOrNull()
  }

  override fun saveLocalLyrics(trackId: String, json: String) {
    val dir = offlineLyricsDir()
    val base = hashedBaseName(trackId)
    val target = File(dir, "$base.json")
    val tmp = File(dir, "$base.json.part")
    runCatching {
      tmp.writeText(json, Charsets.UTF_8)
      if (target.exists()) target.delete()
      tmp.renameTo(target)
    }
    if (tmp.exists()) tmp.delete()
  }

  override fun isNetworkMetered(): Boolean {
    val cm = context().getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      ?: return false
    return runCatching { cm.isActiveNetworkMetered }.getOrDefault(false)
  }

  private fun loadImageBytes(url: String, authHeader: String): ByteArray? {
    if (url.isBlank()) return null
    if (url.startsWith("file://")) {
      val path = Uri.parse(url).path ?: return null
      val file = File(path)
      return if (file.isFile && file.length() > 0L) runCatching { file.readBytes() }.getOrNull() else null
    }
    val reqBuilder = Request.Builder().url(url)
    if (authHeader.isNotBlank()) reqBuilder.header("Authorization", authHeader)
    return runCatching {
      http.newCall(reqBuilder.build()).execute().use { res ->
        if (res.isSuccessful) res.body?.bytes() else null
      }
    }.getOrNull()
  }

  override fun extractImageHue(url: String, authHeader: String): Promise<Double> =
    Promise.async {
      val bytes = loadImageBytes(url, authHeader) ?: return@async -1.0
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      var sampleSize = 1
      val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
      while (maxDim / sampleSize > 128) sampleSize *= 2
      val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }

      var bmp: Bitmap? = null
      var scaled: Bitmap? = null
      try {
        bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts) ?: return@async -1.0
        scaled = Bitmap.createScaledBitmap(bmp, 32, 32, true)
        val hsv = FloatArray(3)
        var sinSum = 0.0
        var cosSum = 0.0
        var weightSum = 0.0
        for (y in 0 until scaled.height) {
          for (x in 0 until scaled.width) {
            val pixel = scaled.getPixel(x, y)
            if (Color.alpha(pixel) < 128) continue
            Color.colorToHSV(pixel, hsv)
            val sat = hsv[1].toDouble()
            val value = hsv[2].toDouble()
            if (sat < 0.18 || value < 0.15 || value > 0.96) continue
            val weight = sat * sat * (0.4 + 0.6 * value)
            val rad = Math.toRadians(hsv[0].toDouble())
            sinSum += kotlin.math.sin(rad) * weight
            cosSum += kotlin.math.cos(rad) * weight
            weightSum += weight
          }
        }
        if (weightSum <= 0.0) return@async -1.0
        var deg = Math.toDegrees(kotlin.math.atan2(sinSum, cosSum))
        if (deg < 0) deg += 360.0
        deg
      } finally {
        if (scaled != null && scaled !== bmp) scaled.recycle()
        bmp?.recycle()
      }
    }

  override fun renderGeneratedCover(
    album: String,
    artist: String,
    title: String,
    sizePx: Double,
  ): ArrayBuffer {
    val bytes = GraceArtworkRenderer.renderGeneratedCoverPng(album, artist, title, sizePx.toInt())
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun renderBrandMark(sizePx: Double): ArrayBuffer {
    val bytes = GraceArtworkRenderer.renderBrandMarkPng(sizePx.toInt())
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun renderBlurredCover(
    url: String,
    authHeader: String,
    album: String,
    artist: String,
    title: String,
  ): Promise<ArrayBuffer> =
    Promise.async {
      var bmp: Bitmap? = null
      try {
        if (url.isNotBlank()) {
          val bytes = loadImageBytes(url, authHeader)
          if (bytes != null) {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            var sampleSize = 1
            val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
            while (maxDim / sampleSize > 128) sampleSize *= 2
            bmp = BitmapFactory.decodeByteArray(
              bytes,
              0,
              bytes.size,
              BitmapFactory.Options().apply { inSampleSize = sampleSize },
            )
          }
        }
        val source = bmp ?: GraceArtworkRenderer.renderGeneratedCoverBitmap(album, artist, title, 128)
        try {
          val blurred = GraceArtworkRenderer.blurBitmapToPng(source)
          ArrayBuffer.copy(ByteBuffer.wrap(blurred))
        } finally {
          if (source !== bmp) source.recycle()
        }
      } finally {
        bmp?.recycle()
      }
    }

  override fun renderQrCode(content: String, sizePx: Double): ArrayBuffer {
    val bytes = GraceArtworkRenderer.renderQrCodePng(content, sizePx.toInt())
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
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

  override fun setBackPressListener(listener: Callback<() -> Unit>?) {
    backPressListener = listener
  }

  override fun exitApp() {
    currentActivityRef?.get()?.runOnUiThread {
      currentActivityRef?.get()?.moveTaskToBack(true)
    }
  }

  override fun openBrowser(url: String) {
    runCatching {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context().startActivity(intent)
    }
  }

  override fun getDeviceName(): String {
    val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
    val model = Build.MODEL?.trim().orEmpty()
    return if (model.startsWith(manufacturer, ignoreCase = true)) model else "$manufacturer $model".trim()
  }

  companion object : HybridGracePlatformSpec.Companion {
    private const val KEY_PIN_INDEX = "__grace_pin_index_v1"
    private const val KEY_CONNECTION = "grace.connection.v1"
    private const val KEY_LEGACY_MIGRATED = "__grace_legacy_compose_migrated_v1"
    private val legacyMigrationLock = Any()
    @Volatile private var legacyMigrationChecked = false

    @Volatile private var appContext: Context? = null
    @Volatile private var currentActivityRef: WeakReference<Activity>? = null
    @Volatile private var pendingUrl: String? = null
    @Volatile private var urlListener: Callback<(url: String) -> Unit>? = null
    @Volatile private var backPressListener: Callback<() -> Unit>? = null

    override fun constructor(): HybridGracePlatform = HybridGracePlatform()

    private fun migrateLegacyComposeSessionIfNeeded(ctx: Context) {
      if (legacyMigrationChecked) return
      synchronized(legacyMigrationLock) {
        if (legacyMigrationChecked) return
        val kv = ctx.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)
        if (kv.getBoolean(KEY_LEGACY_MIGRATED, false) || kv.contains(KEY_CONNECTION)) {
          legacyMigrationChecked = true
          return
        }
        val legacy = ctx.getSharedPreferences("grace", Context.MODE_PRIVATE)
        val encrypted = legacy.getString("session", null)
        val editor = kv.edit().putBoolean(KEY_LEGACY_MIGRATED, true)
        if (!encrypted.isNullOrBlank()) {
          runCatching {
            val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            val key = keyStore.getKey("grace-session", null) as? SecretKey ?: return@runCatching
            val raw = Base64.getUrlDecoder().decode(encrypted)
            if (raw.size <= 12) return@runCatching
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, raw, 0, 12))
            val payload = JSONObject(String(cipher.doFinal(raw, 12, raw.size - 12), Charsets.UTF_8))
            val token = payload.optString("token", "").trim()
            val serverUrl =
              legacy.getString("server", null)?.trim()?.trimEnd('/')?.ifEmpty { null }
                ?: "https://grace.c-137.me"
            if (token.isNotEmpty()) {
              val conn = JSONObject().put("serverUrl", serverUrl).put("token", token)
              editor.putString(KEY_CONNECTION, conn.toString())
            }
          }
        }
        editor.commit()
        legacyMigrationChecked = true
      }
    }

    fun initContext(activity: Activity) {
      appContext = activity.applicationContext
      currentActivityRef = WeakReference(activity)
      migrateLegacyComposeSessionIfNeeded(activity.applicationContext)
    }

    fun handleOpenUrl(url: String) {
      val listener = urlListener
      if (listener == null) {
        pendingUrl = url
      } else {
        listener.callAndForget(url)
      }
    }

    fun handleBackPress(): Boolean {
      val listener = backPressListener ?: return false
      listener.callAndForget()
      return true
    }
  }
}
