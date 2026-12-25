package com.margelo.nitro.app.graceplatform

import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RadialGradient
import android.graphics.Shader
import android.graphics.Typeface
import android.os.Build
import androidx.core.graphics.PathParser
import androidx.core.graphics.withSave
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import java.io.ByteArrayOutputStream
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.sin

// Exact 1:1 port of Compose CoverArt.kt (720-unit print sleeves: HARBOR, PALM, TIDE)
// plus Grace brand mark, blurred haze cover, and pairing QR code rendering.
internal object GraceArtworkRenderer {
  private enum class Style { HARBOR, PALM, TIDE }

  private class Edition(
    val style: Style,
    val ink: Int,
    val sun: Int,
    val paper: Int = 0,
    val sky: IntArray = intArrayOf(),
    val hills: IntArray = intArrayOf(),
    val sea: IntArray = intArrayOf(),
    val waves: IntArray = intArrayOf(),
  )

  private val editions = listOf(
    Edition(
      Style.HARBOR, 0xfff4da, 0xffe6bd,
      sky = intArrayOf(0x15343d, 0x86b9b0, 0xdce2a5),
      hills = intArrayOf(0x749d89, 0x467972, 0x245461, 0x163949, 0x102736),
      sea = intArrayOf(0x95b6a0, 0x325661, 0x102135),
    ),
    Edition(
      Style.HARBOR, 0xfff4da, 0xffe6bd,
      sky = intArrayOf(0x283477, 0x7684ce, 0xefacb0, 0xffddae),
      hills = intArrayOf(0xb383a4, 0x8072a8, 0x53588f, 0x313e78, 0x152350),
      sea = intArrayOf(0xf5b19e, 0x7b79b2, 0x283970, 0x0c1636),
    ),
    Edition(Style.PALM, 0xfff4ce, 0xbd4359, 0xf3d9cd),
    Edition(Style.TIDE, 0xebfaff, 0x8dcbeb, 0x192662, waves = intArrayOf(0x526dcc, 0x4164c8)),
    Edition(Style.PALM, 0xfff4ce, 0xffd98b, 0xf16540),
    Edition(Style.TIDE, 0x181f35, 0xd53928, 0xefe1bd, waves = intArrayOf(0x643639, 0x241b35)),
  )

  private val harborShorePath by lazy {
    PathParser.createPathFromPathData(
      "M0 416q56 12 123 57l114 11L0 494ZM720 411l-72 29-59 36-68 10 199 6Z",
    )
  }
  private val harborLighthousePath by lazy {
    PathParser.createPathFromPathData(
      "M252 545h110l-15 13h-82ZM280 527h53v17h-53ZM286 517h27v11h-27ZM300 488h3v35h-3Z",
    )
  }
  private val harborCloudPath by lazy {
    PathParser.createPathFromPathData(
      "M137 244Q196 217 247 249Q284 200 363 208Q299 217 249 272Q211 233 137 244ZM332 164Q351 157 367 167Q382 152 399 155Q383 158 367 175Q353 163 332 164Z",
    )
  }
  private val palmHillPath by lazy {
    PathParser.createPathFromPathData("M-95 378Q386 380 700 727Q225 771 -95 616Z")
  }
  private val tideWavePath by lazy {
    PathParser.createPathFromPathData("M-702 100Q-282 -278 0 -20T700 -10L700 810H-702Z")
  }
  private val brandTopPath by lazy {
    PathParser.createPathFromPathData(
      "M25.4,45 A30,30 0,0 1,79.2,37.7 C67.9,37.8 58.1,42.2 51,50.5 C43.4,45.3 34.6,43.6 25.4,45 Z",
    )
  }
  private val brandMiddlePath by lazy {
    PathParser.createPathFromPathData(
      "M24.3,49.8 C36.3,51.1 45.2,57 51.7,64 C60.5,51.6 69.3,44.9 81.7,42.5 A30,30 0,0 1,83,61.7 C72.6,67.9 63.4,70 52.5,66.4 C41.2,62.6 33.1,60.6 25.4,63.1 A30,30 0,0 1,24.3,49.8 Z",
    )
  }
  private val brandBottomPath by lazy {
    PathParser.createPathFromPathData(
      "M27.4,67.9 C36.5,65.5 43.1,68.6 52.5,71.4 C61.5,74.2 70.7,74.6 80.2,68.6 A30,30 0,0 1,27.4,67.9 Z",
    )
  }

  private fun coverSeed(album: String, artist: String, title: String): Int {
    var seed = 2166136261L.toInt()
    for (c in "$album\u0000$artist\u0000${if (album.isEmpty()) title else ""}") {
      seed = (seed xor c.code) * 16777619
    }
    return seed
  }

  private fun edition(seed: Int) =
    editions[((seed xor (seed ushr 3)).toUInt() % editions.size.toUInt()).toInt()]

  private class Roll(private var seed: Int) {
    operator fun invoke(limit: Int): Int {
      seed = seed * 1664525 + 1013904223
      return ((seed ushr 16) * limit) ushr 16
    }
  }

  private fun Path.bar(x: Int, y: Int, w: Int, h: Int) =
    addRect(x.toFloat(), y.toFloat(), (x + w).toFloat(), (y + h).toFloat(), Path.Direction.CW)

  private val grain by lazy {
    val roll = Roll(173)
    val dots = Path().apply { repeat(128) { bar(roll(72), roll(72), 1 + roll(3), 1) } }
    val tile = Bitmap.createBitmap(72, 72, Bitmap.Config.ARGB_8888)
    Canvas(tile).apply {
      val paint = Paint()
      paint.color = 0x21ffffff
      drawPath(dots, paint)
      translate(2f, 2f)
      paint.color = 0x1a111934
      drawPath(dots, paint)
    }
    BitmapShader(tile, Shader.TileMode.REPEAT, Shader.TileMode.REPEAT)
  }

  private class Sleeve(
    private val canvas: Canvas,
    private val album: String,
    private val artist: String,
    private val title: String,
  ) {
    private val seed = coverSeed(album, artist, title)
    private val palette = edition(seed)
    private val style = palette.style
    private val layout = Roll(seed)
    private val x = (when (style) {
      Style.HARBOR -> 516
      Style.PALM -> 310
      Style.TIDE -> 432
    }) - layout(136)
    private val y = if (style == Style.TIDE) 410 - layout(58) else 332 - layout(76)
    private val radius = (when (style) {
      Style.HARBOR -> 91
      Style.PALM -> 192
      Style.TIDE -> 224
    }) + layout(42)
    private val roll = Roll(seed xor 0x9e3779b9.toInt())
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)

    private fun color(rgb: Int, alpha: Int = 255): Paint {
      paint.shader = null
      paint.color = rgb or (alpha shl 24)
      return paint
    }

    private fun fill(rgb: Int, path: Path) =
      canvas.drawPath(path, color(rgb))

    private fun gradient(top: Float, bottom: Float, colors: IntArray) {
      val opaque = IntArray(colors.size) { colors[it] or 0xff000000.toInt() }
      color(0).shader = LinearGradient(0f, top, 0f, bottom, opaque, null, Shader.TileMode.CLAMP)
      canvas.drawRect(0f, top, 720f, bottom, paint)
    }

    private fun sun() =
      canvas.drawCircle(x.toFloat(), y.toFloat(), radius.toFloat(), color(palette.sun))

    private fun harbor() = canvas.withSave {
      if (seed and 1 != 0) {
        translate(720f, 0f)
        scale(-1f, 1f)
      }
      gradient(0f, 490f, palette.sky)
      val stars = Path().apply { repeat(110) { bar(roll(720), roll(290), 1 + roll(2), 2) } }
      drawPath(stars, color(0xfff6da, 140))
      color(0).shader = RadialGradient(
        x.toFloat(), y.toFloat(), 250f,
        intArrayOf(0x61ffdab3, 0x00ffb688), floatArrayOf(.27f, 1f), Shader.TileMode.CLAMP,
      )
      drawCircle(x.toFloat(), y.toFloat(), 250f, paint)
      sun()
      val wisps = Path().apply {
        repeat(26) {
          moveTo((roll(810) - 105).toFloat(), (192 + roll(145)).toFloat())
          rQuadTo(48f, -8f, (60 + roll(158)).toFloat(), -4f)
          close()
        }
      }
      drawPath(wisps, color(0xffe4d2, 46))
      palette.hills.forEachIndexed { k, rgb ->
        val ridge = Path()
        ridge.moveTo(0f, 485f)
        var jitter = 0
        for (a in 0..720 step 6) {
          jitter = (jitter + roll(13) - 6) * 9 / 10
          val slope = (if (k % 2 == 0) 420 - a else a - 550) * 0.13
          val height = 325 + k * 29 + sin(a / 112.0 + k * 4) * 40 + sin(a / 63.0 - k) * 16 + jitter - slope
          ridge.lineTo(a.toFloat(), minOf(470f, floor(height).toFloat()))
        }
        ridge.lineTo(720f, 485f)
        ridge.close()
        drawPath(ridge, color(rgb))
      }
      gradient(478f, 720f, palette.sea)
      val bright = Path()
      val shadow = Path()
      val reflection = Path()
      repeat(450) { i ->
        val a = roll(720)
        val depth = roll(242)
        val b = depth * depth / 242
        val width = 3 + roll(10 + b / 6)
        val height = 1 + roll(3)
        val ripple = when {
          abs(a - x) < roll(45 + b / 3) -> reflection
          i % 2 == 1 -> bright
          else -> shadow
        }
        ripple.bar(a, 478 + b, width, height)
      }
      drawPath(bright, color(0xffd6cd, 77))
      drawPath(shadow, color(0x142354, 82))
      drawPath(reflection, color(0xffe3ae, 204))
      fill(0x0e1938, harborShorePath)
      fill(0x111934, harborLighthousePath)
      val lamps = Path().apply {
        bar(302, 491, 3, 3)
        for (a in 284 until 332 step 10) bar(a, 532, 6, 5)
      }
      val wake = Path().apply { repeat(34) { bar(286 + roll(41), 561 + roll(50), 2 + roll(10), 1) } }
      drawPath(lamps, color(0xffce87))
      drawPath(wake, color(0xffc598, 140))
      val pines = Path().apply {
        repeat(24) { i ->
          val edge = roll(168)
          val a = if (i % 2 == 1) edge else 720 - edge
          val h = (203 - edge) * (50 + roll(82)) / 100
          bar(a, 726 - h, 2, h)
          for (b in 0 until h step 10) {
            val w = (3 + b * (10 + roll(16)) / 100).toFloat()
            moveTo(a.toFloat(), (704 - h + b).toFloat())
            rLineTo(w, 30f)
            rLineTo(-w, -6f)
            rLineTo(-w, 6f)
            close()
          }
        }
      }
      drawPath(pines, color(0x080f28))
      fill(0xfff6da, harborCloudPath)
    }

    private fun palm() {
      repeat(13) { i ->
        val top = (y + 12 + i * 17).toFloat()
        canvas.drawRect(0f, top, 720f, top + 1 + i * 3 / 2, color(palette.paper))
      }
      fill(0x102939, palmHillPath)
      repeat(26) { i ->
        val h = 330 + roll(490)
        val w = (42 + roll(78)).toFloat()
        val leaf = Path().apply {
          moveTo(0f, 0f)
          quadTo(-w, -floor(h * 0.65).toFloat(), 0f, -h.toFloat())
          quadTo(w, -floor(h * 0.56).toFloat(), 0f, 0f)
          close()
        }
        canvas.withSave {
          translate(700f, 727f)
          rotate((i * 4 - 80).toFloat())
          drawPath(leaf, color(if (i % 2 == 1) 0x103e38 else 0x102939))
        }
      }
    }

    private fun tide() {
      val tilt = roll(20) - 32
      val wave = tideWavePath
      repeat(14) { i ->
        canvas.withSave {
          translate((354 + i * 2).toFloat(), (y + 32 + i * 23).toFloat())
          rotate((tilt + i * 5).toFloat())
          drawPath(wave, color(palette.waves[i % 2]))
        }
      }
    }

    private fun lettering(text: String, left: Int, baseline: Int, size: Int, width: Int, byline: Boolean = false) {
      if (text.isEmpty()) return
      val label = (if (text.length > 32) text.take(31) + "\u2026" else text)
        .replace(invalidText, " ")
      var weight = 0
      for (c in label) {
        if (c.isLowSurrogate()) continue
        weight += when {
          byline -> 88
          c.code >= 0x2e80 -> 100
          c in " ilItfj.,'" -> 28
          c in "MWmw" -> 82
          else -> 54
        }
      }
      val length = minOf(width, (size * weight + 50) / 100)
      val height = minOf(size, width * 100 / weight.coerceAtLeast(1))
      color(palette.ink)
      paint.typeface = if (byline) Typeface.SERIF else italic
      paint.textSize = height.toFloat()
      paint.letterSpacing = (if (byline) 4f else -1f) / height
      paint.textScaleX = 1f
      paint.textScaleX = length / paint.measureText(label).coerceAtLeast(1f)
      canvas.drawText(label, left.toFloat(), baseline.toFloat(), paint)
    }

    fun draw() {
      canvas.clipRect(0, 0, 720, 720)
      val name = album.ifEmpty { title.ifEmpty { "Grace" } }
      if (style != Style.HARBOR) {
        canvas.drawRect(0f, 0f, 720f, 720f, color(palette.paper))
        sun()
      }
      when (style) {
        Style.HARBOR -> {
          harbor()
          lettering(name, 44, 96, 67, 588)
          lettering(artist.uppercase(), 48, 142, 18, 576, byline = true)
        }
        Style.PALM -> {
          palm()
          val split = name.indexOf(' ')
          if (split > 0) lettering(name.take(split), 40, 511, 120, 560)
          lettering(name.substring(split + 1), 54, 631, 120, 556)
        }
        Style.TIDE -> {
          tide()
          lettering(name, 48, 100, 76, 580)
        }
      }
      color(0).shader = grain
      canvas.drawRect(0f, 0f, 720f, 720f, paint)
    }

    private companion object {
      val invalidText = Regex("[\\u0000-\\u001f\\ud800-\\udfff\\ufffe\\uffff]")
      val italic: Typeface = Typeface.create(Typeface.SERIF, Typeface.ITALIC)
    }
  }

  fun renderGeneratedCoverBitmap(album: String, artist: String, title: String, sizePx: Int): Bitmap {
    val dim = sizePx.coerceIn(32, 1024)
    val bitmap = Bitmap.createBitmap(dim, dim, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    canvas.scale(dim / 720f, dim / 720f)
    Sleeve(canvas, album, artist, title).draw()
    return bitmap
  }

  private data class CoverCacheKey(
    val album: String,
    val artist: String,
    val title: String,
    val sizePx: Int,
  )

  private const val COVER_CACHE_MAX_BYTES = 4 * 1024 * 1024
  private const val COVER_CACHE_MAX_ENTRIES = 64
  private val coverCacheLock = Any()
  private var coverCacheBytes = 0L
  private val coverCache = object : LinkedHashMap<CoverCacheKey, ByteArray>(32, 0.75f, true) {}

  private fun putCachedGeneratedCover(key: CoverCacheKey, bytes: ByteArray) {
    if (bytes.size > COVER_CACHE_MAX_BYTES) return
    synchronized(coverCacheLock) {
      coverCache[key]?.let { coverCacheBytes -= it.size.toLong() }
      coverCache[key] = bytes
      coverCacheBytes += bytes.size.toLong()
      val iterator = coverCache.entries.iterator()
      while (
        (coverCache.size > COVER_CACHE_MAX_ENTRIES || coverCacheBytes > COVER_CACHE_MAX_BYTES) &&
          iterator.hasNext()
      ) {
        val entry = iterator.next()
        iterator.remove()
        coverCacheBytes -= entry.value.size.toLong()
      }
    }
  }

  fun renderGeneratedCoverWebp(album: String, artist: String, title: String, sizePx: Int): ByteArray {
    val dim = sizePx.coerceIn(32, 1024)
    val key = CoverCacheKey(album, artist, title, dim)
    synchronized(coverCacheLock) {
      coverCache[key]?.let { return it }
    }
    val bmp = renderGeneratedCoverBitmap(album, artist, title, dim)
    val bytes = try {
      encodeWebp(bmp, 88)
    } finally {
      bmp.recycle()
    }
    putCachedGeneratedCover(key, bytes)
    return bytes
  }

  // Exact vector paths from res/drawable/ic_launcher_foreground.xml scaled 1.32x inside 72dp indigo badge.
  fun renderBrandMarkPng(sizePx: Int): ByteArray {
    val dim = sizePx.coerceIn(48, 512)
    val bmp = Bitmap.createBitmap(dim, dim, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    canvas.withSave {
      val scaleFactor = (dim / 108f) * 1.32f
      val offset = (dim - 108f * scaleFactor) / 2f
      translate(offset, offset)
      scale(scaleFactor, scaleFactor)

      paint.color = 0xFFFFE5AC.toInt()
      drawPath(brandTopPath, paint)
      paint.color = 0xFFFFAD88.toInt()
      drawPath(brandMiddlePath, paint)
      paint.color = 0xFFA3B8FF.toInt()
      drawPath(brandBottomPath, paint)
    }
    return try {
      encodePng(bmp)
    } finally {
      bmp.recycle()
    }
  }

  fun renderQrCodePng(content: String, sizePx: Int): ByteArray {
    val dim = sizePx.coerceIn(128, 512)
    val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, dim, dim)
    val pixels = IntArray(matrix.width * matrix.height) { i ->
      if (matrix[i % matrix.width, i / matrix.width]) Color.BLACK else Color.WHITE
    }
    val bmp = Bitmap.createBitmap(pixels, matrix.width, matrix.height, Bitmap.Config.ARGB_8888)
    return try {
      encodePng(bmp)
    } finally {
      bmp.recycle()
    }
  }

  // Smooth separable 3-pass box blur on a 96x96 cover thumbnail with subtle vibrancy lift
  // so the glassy Now Playing backdrop preserves rich Symfonium-style artwork color depth.
  fun blurBitmapToWebp(source: Bitmap): ByteArray {
    val w = 96
    val h = 96
    val scaled = Bitmap.createScaledBitmap(source, w, h, true)
    val pixels = IntArray(w * h)
    scaled.getPixels(pixels, 0, w, 0, 0, w, h)
    if (scaled !== source) scaled.recycle()

    val hsv = FloatArray(3)
    for (i in pixels.indices) {
      Color.colorToHSV(pixels[i], hsv)
      hsv[1] = (hsv[1] * 1.24f).coerceIn(0f, 1f)
      hsv[2] = (hsv[2] * 1.06f).coerceIn(0f, 1f)
      pixels[i] = Color.HSVToColor(0xFF, hsv)
    }

    val temp = IntArray(w * h)
    repeat(3) {
      boxBlurHorizontal(pixels, temp, w, h, 10)
      boxBlurVertical(temp, pixels, w, h, 10)
    }
    val out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    out.setPixels(pixels, 0, w, 0, 0, w, h)
    return try {
      encodeWebp(out, 86)
    } finally {
      out.recycle()
    }
  }

  private fun boxBlurHorizontal(src: IntArray, dst: IntArray, w: Int, h: Int, radius: Int) {
    val div = radius * 2 + 1
    for (y in 0 until h) {
      val row = y * w
      var rSum = 0
      var gSum = 0
      var bSum = 0
      for (i in -radius..radius) {
        val c = src[row + i.coerceIn(0, w - 1)]
        rSum += (c shr 16) and 0xff
        gSum += (c shr 8) and 0xff
        bSum += c and 0xff
      }
      for (x in 0 until w) {
        dst[row + x] = (0xff shl 24) or ((rSum / div) shl 16) or ((gSum / div) shl 8) or (bSum / div)
        val add = src[row + (x + radius + 1).coerceIn(0, w - 1)]
        val sub = src[row + (x - radius).coerceIn(0, w - 1)]
        rSum += ((add shr 16) and 0xff) - ((sub shr 16) and 0xff)
        gSum += ((add shr 8) and 0xff) - ((sub shr 8) and 0xff)
        bSum += (add and 0xff) - (sub and 0xff)
      }
    }
  }

  private fun boxBlurVertical(src: IntArray, dst: IntArray, w: Int, h: Int, radius: Int) {
    val div = radius * 2 + 1
    for (x in 0 until w) {
      var rSum = 0
      var gSum = 0
      var bSum = 0
      for (i in -radius..radius) {
        val c = src[i.coerceIn(0, h - 1) * w + x]
        rSum += (c shr 16) and 0xff
        gSum += (c shr 8) and 0xff
        bSum += c and 0xff
      }
      for (y in 0 until h) {
        dst[y * w + x] = (0xff shl 24) or ((rSum / div) shl 16) or ((gSum / div) shl 8) or (bSum / div)
        val add = src[(y + radius + 1).coerceIn(0, h - 1) * w + x]
        val sub = src[(y - radius).coerceIn(0, h - 1) * w + x]
        rSum += ((add shr 16) and 0xff) - ((sub shr 16) and 0xff)
        gSum += ((add shr 8) and 0xff) - ((sub shr 8) and 0xff)
        bSum += (add and 0xff) - (sub and 0xff)
      }
    }
  }

  private fun encodePng(bitmap: Bitmap): ByteArray {
    val stream = ByteArrayOutputStream()
    bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
    return stream.toByteArray()
  }

  private fun encodeWebp(bitmap: Bitmap, quality: Int): ByteArray {
    val stream = ByteArrayOutputStream()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      bitmap.compress(Bitmap.CompressFormat.WEBP_LOSSY, quality, stream)
    } else {
      @Suppress("DEPRECATION")
      bitmap.compress(Bitmap.CompressFormat.WEBP, quality, stream)
    }
    return stream.toByteArray()
  }
}
