package com.margelo.nitro.app.graceplatform

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ArtworkHueExtractorTest {
  private fun argb(a: Int, r: Int, g: Int, b: Int): Int =
    ((a and 0xFF) shl 24) or ((r and 0xFF) shl 16) or ((g and 0xFF) shl 8) or (b and 0xFF)

  @Test
  fun emptyOrFullyTransparentPixelsReturnUnavailable() {
    assertEquals(
      ArtworkHueExtractor.HUE_UNAVAILABLE,
      ArtworkHueExtractor.extractDominantHue(IntArray(0)),
      0.001,
    )
    val transparent = IntArray(64) { argb(0, 200, 30, 30) }
    assertEquals(
      ArtworkHueExtractor.HUE_UNAVAILABLE,
      ArtworkHueExtractor.extractDominantHue(transparent),
      0.001,
    )
  }

  @Test
  fun pureGrayscaleArtworkReturnsNeutralHue() {
    val pixels = IntArray(1024) { idx ->
      val shade = (idx * 255) / 1023
      argb(255, shade, shade, shade)
    }
    assertEquals(
      ArtworkHueExtractor.HUE_NEUTRAL,
      ArtworkHueExtractor.extractDominantHue(pixels),
      0.001,
    )
  }

  @Test
  fun grayscaleWithFaintJpegChromaNoiseStillReturnsNeutralHue() {
    val pixels = IntArray(1024) { idx ->
      if (idx < 80) {
        // Slight warm JPEG tint (~8% of pixels at sat ~0.20, val ~0.35).
        argb(255, 90, 76, 72)
      } else {
        argb(255, 110, 110, 110)
      }
    }
    assertEquals(
      ArtworkHueExtractor.HUE_NEUTRAL,
      ArtworkHueExtractor.extractDominantHue(pixels),
      0.001,
    )
  }

  @Test
  fun darkCoverWithSmallVividAccentKeepsAccentHue() {
    val pixels = IntArray(1024) { idx ->
      if (idx < 16) {
        // ~1.5% vivid blue accent on a black cover.
        argb(255, 20, 80, 230)
      } else {
        argb(255, 16, 16, 16)
      }
    }
    val hue = ArtworkHueExtractor.extractDominantHue(pixels)
    assertTrue("Expected chromatic blue hue around 223°, got $hue", hue in 215.0..235.0)
  }

  @Test
  fun saturatedChromaticCoversExtractAccurateHueDegrees() {
    val red = IntArray(256) { argb(255, 220, 40, 40) }
    val redHue = ArtworkHueExtractor.extractDominantHue(red)
    assertTrue("Expected red hue near 0°/360°, got $redHue", redHue < 5.0 || redHue > 355.0)

    val green = IntArray(256) { argb(255, 40, 210, 60) }
    val greenHue = ArtworkHueExtractor.extractDominantHue(green)
    assertEquals(127.0, greenHue, 2.0)

    val teal = IntArray(256) { argb(255, 30, 190, 190) }
    val tealHue = ArtworkHueExtractor.extractDominantHue(teal)
    assertEquals(180.0, tealHue, 1.0)
  }
}
