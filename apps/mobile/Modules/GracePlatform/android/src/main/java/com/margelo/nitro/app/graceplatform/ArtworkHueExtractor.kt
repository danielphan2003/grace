package com.margelo.nitro.app.graceplatform

import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin

/**
 * Extracts the dominant circular hue in degrees ([0, 360)) from ARGB pixels.
 *
 * Returns [HUE_NEUTRAL] (-2.0) when opaque pixels were decoded but the artwork
 * is monochrome/achromatic (including faint JPEG chroma noise), and
 * [HUE_UNAVAILABLE] (-1.0) when there are no opaque pixels to sample.
 */
object ArtworkHueExtractor {
  const val HUE_UNAVAILABLE = -1.0
  const val HUE_NEUTRAL = -2.0

  private const val MIN_PIXEL_SATURATION = 0.18
  private const val MIN_PIXEL_VALUE = 0.15
  private const val MAX_PIXEL_VALUE = 0.96
  private const val MIN_AVG_CHROMA_WEIGHT = 0.005

  fun extractDominantHue(pixels: IntArray): Double {
    var opaquePixels = 0
    var sinSum = 0.0
    var cosSum = 0.0
    var weightSum = 0.0

    for (pixel in pixels) {
      val alpha = (pixel ushr 24) and 0xFF
      if (alpha < 128) continue
      opaquePixels++

      val r = ((pixel ushr 16) and 0xFF) / 255.0
      val g = ((pixel ushr 8) and 0xFF) / 255.0
      val b = (pixel and 0xFF) / 255.0

      val max = maxOf(r, g, b)
      val min = minOf(r, g, b)
      val delta = max - min
      val value = max
      val sat = if (max <= 0.0) 0.0 else delta / max

      if (
        sat < MIN_PIXEL_SATURATION ||
          value < MIN_PIXEL_VALUE ||
          value > MAX_PIXEL_VALUE ||
          delta <= 0.0
      ) {
        continue
      }

      var hueDeg =
        when (max) {
          r -> 60.0 * (((g - b) / delta) % 6.0)
          g -> 60.0 * (((b - r) / delta) + 2.0)
          else -> 60.0 * (((r - g) / delta) + 4.0)
        }
      if (hueDeg < 0.0) hueDeg += 360.0

      val weight = sat * sat * (0.4 + 0.6 * value)
      val rad = Math.toRadians(hueDeg)
      sinSum += sin(rad) * weight
      cosSum += cos(rad) * weight
      weightSum += weight
    }

    if (opaquePixels == 0) return HUE_UNAVAILABLE
    if (weightSum <= 0.0 || (weightSum / opaquePixels) < MIN_AVG_CHROMA_WEIGHT) {
      return HUE_NEUTRAL
    }

    var deg = Math.toDegrees(atan2(sinSum, cosSum))
    if (deg < 0.0) deg += 360.0
    return deg
  }
}
