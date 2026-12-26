package me.c137.grace

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Random
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class RecognizeAudioEngineTest {
  private val sampleRate = RecognizeAudioEngine.INTERNAL_SAMPLE_RATE
  private val chunkSamples = sampleRate / 10 // 100ms chunks (1,600 samples = 3,200 bytes at 16 kHz)

  @Test
  fun clean16KhzInternalAudioCaptures10sAnd5sWavWithValidHeaders() {
    val pcm10s = encodePcm16Le(generateMusicSignal(durationMs = 10_000, targetDbfs = -18.0))
    val eval10s = InternalCaptureEvaluator(
      sampleRate = sampleRate,
      recordMs = RecognizeAudioEngine.EXTENDED_RECORD_MS.toLong(),
      startMs = 1_000L,
    )
    val res10s = streamThroughEvaluator(eval10s, pcm10s, startMs = 1_000L)

    assertEquals(CaptureDecision.COMPLETE, res10s.decision)
    assertTrue(eval10s.earlySilenceChecked)
    assertEquals(10_000L, eval10s.elapsedMs)
    assertEquals(pcm10s.size.toLong(), eval10s.totalPcmBytes)
    assertEquals(320_000L, eval10s.activePcmByteLength)
    assertEquals((sampleRate * 10).toLong(), eval10s.sampleCount)
    assertTrue(eval10s.cumulativeRms > RecognizeAudioEngine.INTERNAL_SILENCE_RMS)
    assertTrue(eval10s.recentWindowRms > RecognizeAudioEngine.INTERNAL_SILENCE_RMS)

    val wav10s = wrapPcmAsWav(pcm10s, sampleRate, channels = 1, bitsPerSample = 16)
    assertEquals(320_044, wav10s.size)
    assertTrue(wav10s.size <= RecognizeAudioEngine.MAX_AUDIO_BYTES)
    assertValidWavHeader(wav10s, sampleRate, pcm10s.size)
    assertArrayEquals(pcm10s, wav10s.copyOfRange(44, wav10s.size))

    val pcm5s = encodePcm16Le(generateMusicSignal(durationMs = 5_000, targetDbfs = -18.0))
    val eval5s = InternalCaptureEvaluator(
      sampleRate = sampleRate,
      recordMs = RecognizeAudioEngine.FAST_RECORD_MS.toLong(),
      startMs = 0L,
    )
    val res5s = streamThroughEvaluator(eval5s, pcm5s)
    assertEquals(CaptureDecision.COMPLETE, res5s.decision)
    assertEquals(5_000L, eval5s.elapsedMs)
    assertEquals(160_000L, eval5s.activePcmByteLength)

    val wav5s = wrapPcmAsWav(pcm5s, sampleRate, channels = 1, bitsPerSample = 16)
    assertEquals(160_044, wav5s.size)
    assertValidWavHeader(wav5s, sampleRate, pcm5s.size)
    assertArrayEquals(pcm5s, wav5s.copyOfRange(44, wav5s.size))
  }

  @Test
  fun fallback44100HzInternalAudioCapturesFullWavWithValidHeader() {
    val fallbackRate = RecognizeAudioEngine.FALLBACK_SAMPLE_RATE
    val pcm = encodePcm16Le(generateMusicSignal(durationMs = 10_000, targetDbfs = -18.0, rate = fallbackRate))
    val evaluator = InternalCaptureEvaluator(
      sampleRate = fallbackRate,
      recordMs = RecognizeAudioEngine.EXTENDED_RECORD_MS.toLong(),
    )
    val result = streamThroughEvaluator(evaluator, pcm, rate = fallbackRate)

    assertEquals(CaptureDecision.COMPLETE, result.decision)
    assertEquals(882_000L, evaluator.totalPcmBytes)
    assertEquals(882_000L, evaluator.activePcmByteLength)

    val wav = wrapPcmAsWav(pcm, fallbackRate, channels = 1, bitsPerSample = 16)
    assertEquals(882_044, wav.size)
    assertValidWavHeader(wav, fallbackRate, pcm.size)
  }

  @Test
  fun wrapPcmAsWavSupportsPcmLengthTrimmingWithoutExtraCopy() {
    val pcm = encodePcm16Le(generateMusicSignal(durationMs = 2_000, targetDbfs = -18.0))
    val trimmedLength = sampleRate * 2 // 1 second at 16 kHz = 32,000 bytes
    val wav = wrapPcmAsWav(pcm, sampleRate, channels = 1, bitsPerSample = 16, pcmLength = trimmedLength)

    assertEquals(RecognizeAudioEngine.WAV_HEADER_BYTES + trimmedLength, wav.size)
    assertValidWavHeader(wav, sampleRate, trimmedLength)
    assertArrayEquals(pcm.copyOfRange(0, trimmedLength), wav.copyOfRange(44, wav.size))

    val emptyWav = wrapPcmAsWav(pcm, sampleRate, channels = 1, bitsPerSample = 16, pcmLength = 0)
    assertEquals(RecognizeAudioEngine.WAV_HEADER_BYTES, emptyWav.size)
    assertValidWavHeader(emptyWav, sampleRate, 0)
  }

  @Test
  fun analyzePcm16LeMatchesExpectedDbfsAndHandlesEdgeInputs() {
    assertEquals(PcmStats.EMPTY, analyzePcm16Le(ByteArray(0)))
    assertEquals(PcmStats.EMPTY, analyzePcm16Le(byteArrayOf(0x7F), length = 1))

    val zeroDbPcm = encodePcm16Le(generateMusicSignal(durationMs = 1_000, targetDbfs = 0.0))
    val zeroDbStats = analyzePcm16Le(zeroDbPcm)
    assertEquals(sampleRate.toLong(), zeroDbStats.sampleCount)
    assertEquals(32_767, zeroDbStats.peak)
    assertTrue(
      "Expected crest-factor-limited RMS around -10.4 dBFS, got ${zeroDbStats.dbfs} dBFS",
      zeroDbStats.dbfs in -12.0..-9.0,
    )
    assertTrue(zeroDbStats.activeFrameRatio > 0.95)

    for (target in listOf(-18.0, -24.0, -36.0, -60.0)) {
      val pcm = encodePcm16Le(generateMusicSignal(durationMs = 1_000, targetDbfs = target))
      val stats = analyzePcm16Le(pcm)
      assertEquals("dBFS mismatch for $target", target, stats.dbfs, 0.25)
    }

    val clipped = encodePcm16Le(generateClippedSignal(durationMs = 500, drive = 4.0))
    val clippedStats = analyzePcm16Le(clipped)
    assertTrue("Expected full-scale clipped peak, got ${clippedStats.peak}", clippedStats.peak >= 32_767)
    assertTrue(
      "Expected clipped RMS (${clippedStats.dbfs} dBFS) well above unclipped (${zeroDbStats.dbfs} dBFS)",
      clippedStats.dbfs > -4.0 && clippedStats.dbfs > zeroDbStats.dbfs + 5.0,
    )
    assertTrue(clippedStats.activeFrameRatio > 0.99)
  }

  @Test
  fun quietInternalAudioAtMinus24AndMinus36AndMinus60DbfsIsNotRejectedAsSilent() {
    val quietLevels = listOf(-24.0, -36.0, -60.0)
    for (level in quietLevels) {
      val pcm = encodePcm16Le(generateMusicSignal(durationMs = 10_000, targetDbfs = level))
      val evaluator = InternalCaptureEvaluator(sampleRate = sampleRate)
      val result = streamThroughEvaluator(evaluator, pcm)
      assertEquals("Level $level dBFS should complete", CaptureDecision.COMPLETE, result.decision)
      assertTrue(
        "Level $level dBFS RMS (${evaluator.cumulativeRms}) should exceed threshold",
        evaluator.cumulativeRms >= RecognizeAudioEngine.INTERNAL_SILENCE_RMS,
      )
      assertEquals(level, evaluator.stats.dbfs, 0.25)
    }

    // Below -64.29 dBFS threshold (e.g. -66 dBFS -> RMS ~16.4 < 20.0).
    val belowThreshold = encodePcm16Le(generateMusicSignal(durationMs = 10_000, targetDbfs = -66.0))
    val evaluator = InternalCaptureEvaluator(sampleRate = sampleRate)
    val result = streamThroughEvaluator(evaluator, belowThreshold)
    assertEquals(CaptureDecision.FALLBACK_SILENT, result.decision)
    assertEquals(RecognizeAudioEngine.EARLY_SILENCE_CHECK_MS.toLong(), result.stoppedAtElapsedMs)
    assertTrue(evaluator.recentWindowRms < RecognizeAudioEngine.INTERNAL_SILENCE_RMS)
  }

  @Test
  fun pureSilenceAndDigitalDitherBailAtEarlySilenceCheckAndFallbackToMic() {
    val scenarios = listOf(
      "pure silence" to ShortArray(sampleRate * 10),
      "TPDF digital dither" to generateDigitalDither(durationMs = 10_000, seed = 42L),
    )

    for ((name, samples) in scenarios) {
      val pcm = encodePcm16Le(samples)
      val evaluator = InternalCaptureEvaluator(sampleRate = sampleRate)
      val micClip = RecordedClip(byteArrayOf(1, 2, 3, 4), "audio/mp4")
      var micCalls = 0
      var stoppedAtMs = -1L

      val router = CaptureSessionRouter(
        internalCapturer = {
          val streamed = streamThroughEvaluator(evaluator, pcm)
          stoppedAtMs = streamed.stoppedAtElapsedMs
          if (streamed.decision == CaptureDecision.COMPLETE) {
            RecordedClip(wrapPcmAsWav(pcm), "audio/wav")
          } else {
            null
          }
        },
        micCapturer = {
          micCalls++
          micClip
        },
        initialProjectionAvailable = true,
      )

      val cycle = router.captureCycle()
      assertEquals("$name should bail at 2.5s", 2_500L, stoppedAtMs)
      assertTrue("$name should have checked early silence", evaluator.earlySilenceChecked)
      assertEquals(CaptureDecision.FALLBACK_SILENT, evaluator.lastDecision)
      assertTrue(cycle.attemptedInternal)
      assertTrue(cycle.fellBackToMic)
      assertEquals(CaptureSource.MICROPHONE, cycle.source)
      assertEquals(micClip, cycle.clip)
      assertEquals(1, micCalls)
      assertTrue("MediaProjection must remain available after silence fallback", router.projectionAvailable)
    }
  }

  @Test
  fun oneMillisecondClickAtStartFollowedBySilenceBailsToMicAt2500Ms() {
    val samples = ShortArray(sampleRate * 10)
    val clickSamples = sampleRate / 1_000 // 1ms = 16 samples at 16 kHz
    for (i in 0 until clickSamples) {
      samples[i] = 32_767
    }
    val pcm = encodePcm16Le(samples)
    val evaluator = InternalCaptureEvaluator(sampleRate = sampleRate)
    val result = streamThroughEvaluator(evaluator, pcm)

    assertEquals(CaptureDecision.FALLBACK_SILENT, result.decision)
    assertEquals(RecognizeAudioEngine.EARLY_SILENCE_CHECK_MS.toLong(), result.stoppedAtElapsedMs)
    assertTrue(evaluator.earlySilenceChecked)
    assertEquals(0.0, evaluator.recentWindowRms, 0.0)
    assertTrue(
      "Cumulative RMS (${evaluator.cumulativeRms}) was high due to click, proving recentWindowRms caught it",
      evaluator.cumulativeRms > RecognizeAudioEngine.INTERNAL_SILENCE_RMS,
    )
  }

  @Test
  fun zeroByteTicksPastEarlySilenceCheckBailSilent() {
    val evaluator = InternalCaptureEvaluator(sampleRate = sampleRate, startMs = 500L)
    assertEquals(CaptureDecision.CONTINUE, evaluator.onTick(nowMs = 2_999L))
    assertFalse(evaluator.earlySilenceChecked)
    assertEquals(CaptureDecision.FALLBACK_SILENT, evaluator.onTick(nowMs = 3_000L))
    assertTrue(evaluator.earlySilenceChecked)
    assertEquals(0L, evaluator.sampleCount)
  }

  @Test
  fun delayedFadeInAt2SecondsIncludingQuietFadeInPassesWhile3SecondsFallsBackSilent() {
    // Loud fade-in starting at 2.0s passes.
    val fadeAt2s = encodePcm16Le(
      generateFadeIn(durationMs = 10_000, silenceMs = 2_000, rampMs = 500, targetDbfs = -18.0),
    )
    val eval2s = InternalCaptureEvaluator(sampleRate = sampleRate)
    val res2s = streamThroughEvaluator(eval2s, fadeAt2s)
    assertEquals(CaptureDecision.COMPLETE, res2s.decision)
    assertTrue(eval2s.earlySilenceChecked)
    assertTrue(eval2s.recentWindowRms > RecognizeAudioEngine.INTERNAL_SILENCE_RMS)

    // Quiet fade-in starting at 2.0s ramping to -55 dBFS now PASSES because early check uses
    // recentWindowRms instead of cumulativeRms.
    val quietFadeAt2s = encodePcm16Le(
      generateFadeIn(durationMs = 10_000, silenceMs = 2_000, rampMs = 500, targetDbfs = -55.0),
    )
    val evalQuiet2s = InternalCaptureEvaluator(sampleRate = sampleRate)
    val resQuiet2s = streamThroughEvaluator(evalQuiet2s, quietFadeAt2s)
    assertEquals(CaptureDecision.COMPLETE, resQuiet2s.decision)
    assertTrue(evalQuiet2s.earlySilenceChecked)
    assertTrue(evalQuiet2s.recentWindowRms > RecognizeAudioEngine.INTERNAL_SILENCE_RMS)

    // Fade-in starting at 3.0s is still completely silent at t = 2.5s and bails out.
    val fadeAt3s = encodePcm16Le(
      generateFadeIn(durationMs = 10_000, silenceMs = 3_000, rampMs = 500, targetDbfs = -18.0),
    )
    val eval3s = InternalCaptureEvaluator(sampleRate = sampleRate)
    val res3s = streamThroughEvaluator(eval3s, fadeAt3s)
    assertEquals(CaptureDecision.FALLBACK_SILENT, res3s.decision)
    assertEquals(2_500L, res3s.stoppedAtElapsedMs)
    assertEquals(0.0, eval3s.recentWindowRms, 0.0)
  }

  @Test
  fun trailingSilenceCompletesEarlyAndTrimsDeadAirFromActivePcmByteLength() {
    val samples = ShortArray(sampleRate * 10)
    val music = generateMusicSignal(durationMs = 4_000, targetDbfs = -18.0)
    music.copyInto(samples)
    val pcm = encodePcm16Le(samples)

    val evaluator = InternalCaptureEvaluator(
      sampleRate = sampleRate,
      recordMs = RecognizeAudioEngine.EXTENDED_RECORD_MS.toLong(),
    )
    val result = streamThroughEvaluator(evaluator, pcm)

    assertEquals(CaptureDecision.COMPLETE, result.decision)
    assertTrue(
      "Expected early completion around 5.5s-6.0s, got ${result.stoppedAtElapsedMs}ms",
      result.stoppedAtElapsedMs in 5_500L..6_000L,
    )
    assertEquals(4_000L, evaluator.activeDurationMs)
    val expectedActiveBytes = (sampleRate * 4 * 2).toLong() // 128,000 bytes
    assertEquals(expectedActiveBytes, evaluator.activePcmByteLength)
    assertTrue(evaluator.totalPcmBytes > evaluator.activePcmByteLength)

    val trimmedWav = wrapPcmAsWav(
      pcm,
      sampleRate,
      channels = 1,
      bitsPerSample = 16,
      pcmLength = evaluator.activePcmByteLength.toInt(),
    )
    assertEquals(RecognizeAudioEngine.WAV_HEADER_BYTES + expectedActiveBytes.toInt(), trimmedWav.size)
    assertValidWavHeader(trimmedWav, sampleRate, expectedActiveBytes.toInt())
  }

  @Test
  fun shortActiveAudioUnderMinActiveClipMsDoesNotCompleteEarly() {
    val samples = ShortArray(sampleRate * 10)
    val music = generateMusicSignal(durationMs = 2_600, targetDbfs = -18.0)
    music.copyInto(samples)
    val pcm = encodePcm16Le(samples)

    val evaluator = InternalCaptureEvaluator(sampleRate = sampleRate)
    val result = streamThroughEvaluator(evaluator, pcm)
    assertEquals(CaptureDecision.COMPLETE, result.decision)
    assertEquals(10_000L, result.stoppedAtElapsedMs)
    assertEquals(0.0, evaluator.recentWindowRms, 0.0)
    assertEquals((sampleRate * 26 / 10 * 2).toLong(), evaluator.activePcmByteLength)
  }

  @Test
  fun adaptiveCaptureScheduleAdaptsDurationAndEnforcesPacingAndRateLimits() {
    val schedule = AdaptiveCaptureSchedule()
    assertEquals(RecognizeAudioEngine.FAST_RECORD_MS, schedule.currentRecordMs)
    assertEquals(0L, schedule.nextDelayMs(nowMs = 1_000L))

    // Match keeps fast 5s capture and enforces 8s minimum interval.
    schedule.onMatch(nowMs = 5_000L)
    assertEquals(RecognizeAudioEngine.FAST_RECORD_MS, schedule.currentRecordMs)
    assertEquals(8_000L, schedule.nextDelayMs(nowMs = 5_000L))
    assertEquals(3_000L, schedule.nextDelayMs(nowMs = 10_000L))
    assertEquals(0L, schedule.nextDelayMs(nowMs = 13_000L))

    // NoMatch widens to 10s capture.
    schedule.onNoMatch(nowMs = 14_000L)
    assertEquals(RecognizeAudioEngine.EXTENDED_RECORD_MS, schedule.currentRecordMs)
    assertEquals(8_000L, schedule.nextDelayMs(nowMs = 14_000L))

    // Match returns to 5s capture.
    schedule.onMatch(nowMs = 25_000L)
    assertEquals(RecognizeAudioEngine.FAST_RECORD_MS, schedule.currentRecordMs)

    // Explicit Retry-After header takes precedence (clamped to max).
    val explicitBackoff = schedule.onRateLimited(nowMs = 30_000L, retryAfterSec = 15)
    assertEquals(15_000L, explicitBackoff)
    assertTrue(schedule.isRateLimited(nowMs = 44_999L))
    assertFalse(schedule.isRateLimited(nowMs = 45_000L))
    assertEquals(15_000L, schedule.nextDelayMs(nowMs = 30_000L))

    val clampedBackoff = schedule.onRateLimited(nowMs = 50_000L, retryAfterSec = 300)
    assertEquals(RecognizeAudioEngine.MAX_RATE_LIMIT_BACKOFF_MS, clampedBackoff)

    // Reset clears everything cleanly and tests exponential backoff without Retry-After.
    schedule.reset()
    assertEquals(RecognizeAudioEngine.FAST_RECORD_MS, schedule.currentRecordMs)
    assertEquals(0L, schedule.nextDelayMs(nowMs = 50_000L))
    assertEquals(10_000L, schedule.onRateLimited(nowMs = 100_000L))
    assertEquals(20_000L, schedule.onRateLimited(nowMs = 110_000L))
    assertEquals(40_000L, schedule.onRateLimited(nowMs = 130_000L))
    assertEquals(60_000L, schedule.onRateLimited(nowMs = 170_000L))
    assertEquals(60_000L, schedule.onRateLimited(nowMs = 230_000L))

    // Backwards clock jump does not stall pacing indefinitely.
    schedule.onMatch(nowMs = 10_000L)
    assertEquals(0L, schedule.nextDelayMs(nowMs = 5_000L))
  }

  @Test
  fun parseRetryAfterSecondsValidatesHeaderValues() {
    assertNull(parseRetryAfterSeconds(null))
    assertNull(parseRetryAfterSeconds(""))
    assertNull(parseRetryAfterSeconds("   "))
    assertNull(parseRetryAfterSeconds("0"))
    assertNull(parseRetryAfterSeconds("-5"))
    assertNull(parseRetryAfterSeconds("Wed, 21 Oct 2015 07:28:00 GMT"))
    assertEquals(12, parseRetryAfterSeconds("12"))
    assertEquals(30, parseRetryAfterSeconds(" 30 "))
  }

  @Test
  fun internalReprobeCooldownSkipsProbeWhileInactiveAndResumesOnPlaybackOrExpiry() {
    var nowMs = 0L
    var playbackActive = false
    var internalCalls = 0
    var micCalls = 0
    var returnInternalClip = false

    val internalClip = RecordedClip(byteArrayOf(1, 2, 3), "audio/wav")
    val micClip = RecordedClip(byteArrayOf(4, 5, 6), "audio/mp4")

    val router = CaptureSessionRouter(
      internalCapturer = {
        internalCalls++
        if (returnInternalClip) internalClip else null
      },
      micCapturer = {
        micCalls++
        micClip
      },
      isInternalPlaybackActive = { playbackActive },
      clockMs = { nowMs },
      internalReprobeCooldownMs = 15_000L,
      initialProjectionAvailable = true,
    )

    // Cycle 1: probes internal, returns silent -> falls back to mic and starts cooldown.
    val cycle1 = router.captureCycle()
    assertTrue(cycle1.attemptedInternal)
    assertTrue(cycle1.fellBackToMic)
    assertEquals(CaptureSource.MICROPHONE, cycle1.source)
    assertEquals(1, internalCalls)
    assertEquals(1, micCalls)

    // Cycle 2 at t=5s with playback still inactive -> skips internal probe completely.
    nowMs = 5_000L
    val cycle2 = router.captureCycle()
    assertFalse(cycle2.attemptedInternal)
    assertFalse(cycle2.fellBackToMic)
    assertEquals(CaptureSource.MICROPHONE, cycle2.source)
    assertEquals(1, internalCalls)
    assertEquals(2, micCalls)

    // Cycle 3 at t=6s with playback becoming active -> immediately probes internal!
    nowMs = 6_000L
    playbackActive = true
    returnInternalClip = true
    val cycle3 = router.captureCycle()
    assertTrue(cycle3.attemptedInternal)
    assertFalse(cycle3.fellBackToMic)
    assertEquals(CaptureSource.INTERNAL, cycle3.source)
    assertEquals(2, internalCalls)
    assertEquals(2, micCalls)

    // Cycle 4: internal goes silent again with playback inactive -> enters cooldown.
    playbackActive = false
    returnInternalClip = false
    nowMs = 10_000L
    val cycle4 = router.captureCycle()
    assertTrue(cycle4.attemptedInternal)
    assertTrue(cycle4.fellBackToMic)
    assertEquals(3, internalCalls)
    assertEquals(3, micCalls)

    // Cycle 5 at t=24_999 (just before 15s expiry) -> still skips internal.
    nowMs = 24_999L
    val cycle5 = router.captureCycle()
    assertFalse(cycle5.attemptedInternal)
    assertEquals(3, internalCalls)
    assertEquals(4, micCalls)

    // Cycle 6 at t=25_000 (cooldown expired) -> probes internal automatically even when inactive.
    nowMs = 25_000L
    returnInternalClip = true
    val cycle6 = router.captureCycle()
    assertTrue(cycle6.attemptedInternal)
    assertFalse(cycle6.fellBackToMic)
    assertEquals(CaptureSource.INTERNAL, cycle6.source)
    assertEquals(4, internalCalls)
    assertEquals(4, micCalls)
  }

  @Test
  fun micLevelGateSkipsSilenceAndLowAmbientAndPassesAudibleAudio() {
    val gate = MicLevelGate()
    assertTrue("No samples should be silent", gate.isSilent)

    gate.recordAmplitude(0)
    gate.recordAmplitude(0)
    assertTrue("All-zero mic should be silent", gate.isSilent)

    gate.recordAmplitude(RecognizeAudioEngine.MIC_SILENCE_MAX_AMPLITUDE - 1)
    assertTrue("Low ambient below threshold should be silent", gate.isSilent)

    gate.recordAmplitude(RecognizeAudioEngine.MIC_SILENCE_MAX_AMPLITUDE)
    assertFalse("Amplitude at threshold should pass", gate.isSilent)

    gate.reset()
    assertTrue(gate.isSilent)
    assertEquals(0, gate.sampleCount)
    assertEquals(0, gate.peakAmplitude)

    // Custom threshold for noisy bar scenario.
    val noisyGate = MicLevelGate(silenceMaxAmplitude = 500)
    noisyGate.recordAmplitude(-10) // clamped to 0
    noisyGate.recordAmplitude(420)
    assertTrue(noisyGate.isSilent)
    noisyGate.recordAmplitude(1_850)
    assertFalse(noisyGate.isSilent)
    assertEquals(1_850, noisyGate.peakAmplitude)
  }

  @Test
  fun mediaProjectionRevokedMidSessionRoutesSubsequentCyclesDirectlyToMicrophone() {
    val internalClip = RecordedClip(byteArrayOf(10, 20, 30), "audio/wav")
    val micClip = RecordedClip(byteArrayOf(40, 50, 60), "audio/mp4")
    var internalCalls = 0
    var micCalls = 0
    var revokeDuringInternal = false
    lateinit var router: CaptureSessionRouter

    router = CaptureSessionRouter(
      internalCapturer = {
        internalCalls++
        if (revokeDuringInternal) {
          router.onProjectionRevoked()
          null
        } else {
          internalClip
        }
      },
      micCapturer = {
        micCalls++
        micClip
      },
      initialProjectionAvailable = true,
    )

    val cycle1 = router.captureCycle()
    assertEquals(CaptureSource.INTERNAL, cycle1.source)
    assertTrue(cycle1.attemptedInternal)
    assertFalse(cycle1.fellBackToMic)

    revokeDuringInternal = true
    val cycle2 = router.captureCycle()
    assertEquals(CaptureSource.MICROPHONE, cycle2.source)
    assertTrue(cycle2.attemptedInternal)
    assertTrue(cycle2.fellBackToMic)
    assertFalse(router.projectionAvailable)

    val cycle3 = router.captureCycle()
    assertEquals(CaptureSource.MICROPHONE, cycle3.source)
    assertFalse(cycle3.attemptedInternal)
    assertFalse(cycle3.fellBackToMic)
    assertEquals(2, internalCalls)
    assertEquals(2, micCalls)
  }

  @Test
  fun emulatedMicrophoneWithCalibratedNoiseFloorsCompletesAndHandsOffNonEmptyAudio() {
    val cleanMusic = generateMusicSignal(durationMs = 5_000, targetDbfs = -20.0)
    val noiseFloors = listOf(
      "HVAC hum" to generateHvacHum(durationMs = 5_000, targetDbfs = -48.0, seed = 101L),
      "cafe babble" to generateCafeBabble(durationMs = 5_000, targetDbfs = -36.0, seed = 202L),
    )
    val snrTargets = listOf(15.0, 5.0, 0.0, -3.0)

    for ((noiseName, noise) in noiseFloors) {
      for (targetSnr in snrTargets) {
        val mixed = mixAtSnr(signal = cleanMusic, noise = noise, targetSnrDb = targetSnr)
        val measuredSnr = measureSnrDb(
          signal = cleanMusic,
          scaledNoise = subtractClipped(mixed, cleanMusic),
        )
        assertEquals(
          "SNR calibration for $noiseName at ${targetSnr}dB",
          targetSnr,
          measuredSnr,
          0.6,
        )

        val wav = wrapPcmAsWav(encodePcm16Le(mixed), sampleRate)
        val router = CaptureSessionRouter(
          internalCapturer = { null },
          micCapturer = { RecordedClip(wav, "audio/wav") },
          initialProjectionAvailable = false,
        )
        val cycle = router.captureCycle()
        assertFalse(cycle.attemptedInternal)
        assertEquals(CaptureSource.MICROPHONE, cycle.source)
        assertNotNull(cycle.clip)
        assertEquals(160_044, cycle.clip!!.bytes.size)
        assertTrue(cycle.clip!!.bytes.size <= RecognizeAudioEngine.MAX_AUDIO_BYTES)

        val stats = analyzePcm16Le(
          cycle.clip!!.bytes.copyOfRange(44, cycle.clip!!.bytes.size),
        )
        assertEquals((sampleRate * 5).toLong(), stats.sampleCount)
        assertTrue(stats.rms > RecognizeAudioEngine.INTERNAL_SILENCE_RMS)
        assertTrue(stats.activeFrameRatio > 0.8)
      }
    }
  }

  @Test
  fun multiEntryDuplicateMatchFilterSuppressesAlternatingRepeatsAndBoundsMemory() {
    var nowMs = 0L
    val filter = DuplicateMatchFilter(
      windowMs = RecognizeAudioEngine.DUPLICATE_MATCH_WINDOW_MS,
      clockMs = { nowMs },
      maxEntries = 64,
    )

    // A -> B -> A suppresses second A inside the 5-minute window.
    assertTrue(filter.shouldAccept("Bohemian Rhapsody", "Queen"))
    nowMs = 15_000L
    assertTrue(filter.shouldAccept("Don't Stop Me Now", "Queen"))
    nowMs = 30_000L
    assertFalse(filter.shouldAccept("bohemian rhapsody", "QUEEN"))
    assertFalse(filter.shouldAccept("don't stop me now", "queen"))

    // Exact 5-minute boundary allows A again while B is still suppressed.
    nowMs = RecognizeAudioEngine.DUPLICATE_MATCH_WINDOW_MS
    assertTrue(filter.shouldAccept("Bohemian Rhapsody", "Queen"))
    assertFalse(filter.shouldAccept("Don't Stop Me Now", "Queen"))

    // Bounding evicts oldest entries when exceeding maxEntries.
    nowMs = 400_000L
    for (i in 0 until 70) {
      assertTrue(filter.shouldAccept("Track $i", "Artist $i"))
      nowMs += 100L
    }
    assertEquals(64, filter.trackedEntryCount)
    // Oldest entries (0..5) were evicted so Track 0 is accepted again.
    assertTrue(filter.shouldAccept("Track 0", "Artist 0"))
    // Recent entry (69) is still suppressed.
    assertFalse(filter.shouldAccept("Track 69", "Artist 69"))

    // Backwards wall-clock jump evicts future-stamped entries and allows matches.
    nowMs = 0L
    assertTrue(filter.shouldAccept("Track 69", "Artist 69"))
    assertEquals(1, filter.trackedEntryCount)

    // Session reset clears suppression while leaving router projection state untouched.
    val router = CaptureSessionRouter(
      internalCapturer = { null },
      micCapturer = { null },
      clockMs = { nowMs },
      initialProjectionAvailable = true,
    )
    assertTrue(router.shouldAcceptMatch("Track A", "Artist A"))
    assertTrue(router.shouldAcceptMatch("Track B", "Artist B"))
    assertFalse(router.shouldAcceptMatch("track a", "artist a"))
    router.resetSession()
    assertTrue(router.shouldAcceptMatch("track a", "artist a"))
    assertTrue(router.projectionAvailable)
  }

  @Test
  fun oversizedBufferGuardRejectsBytePastMaxAudioBytes() {
    val maxAudioBytes = 10_044
    val maxPcmBytes = maxAudioBytes - RecognizeAudioEngine.WAV_HEADER_BYTES
    val evaluator = InternalCaptureEvaluator(
      sampleRate = sampleRate,
      recordMs = 10_000L,
      earlySilenceCheckMs = 2_500L,
      maxAudioBytes = maxAudioBytes,
      startMs = 0L,
    )

    val exactChunk = encodePcm16Le(generateMusicSignal(durationMs = 500, targetDbfs = -18.0))
      .copyOf(maxPcmBytes)
    assertEquals(CaptureDecision.CONTINUE, evaluator.onChunk(exactChunk, exactChunk.size, nowMs = 100L))
    assertEquals(maxPcmBytes.toLong(), evaluator.totalPcmBytes)
    assertEquals(maxAudioBytes.toLong(), evaluator.totalWavBytes)

    val extra = byteArrayOf(0x11)
    assertEquals(CaptureDecision.OVER_BUDGET, evaluator.onChunk(extra, extra.size, nowMs = 150L))
    assertEquals(maxPcmBytes.toLong(), evaluator.totalPcmBytes)
    assertEquals(CaptureDecision.OVER_BUDGET, evaluator.finish(nowMs = 200L))
  }

  @Test
  fun nonContiguousAndBackwardsTimestampsStayMonotonicAndDoNotMutateTerminalState() {
    val evaluator = InternalCaptureEvaluator(
      sampleRate = sampleRate,
      recordMs = 5_000L,
      earlySilenceCheckMs = 2_500L,
      startMs = 1_000L,
    )
    val musicChunk = encodePcm16Le(generateMusicSignal(durationMs = 100, targetDbfs = -18.0))
    val silentChunk = encodePcm16Le(ShortArray(chunkSamples))

    assertEquals(CaptureDecision.CONTINUE, evaluator.onChunk(musicChunk, musicChunk.size, nowMs = 2_000L))
    assertEquals(1_000L, evaluator.elapsedMs)

    // Backwards timestamp does not regress elapsedMs.
    assertEquals(CaptureDecision.CONTINUE, evaluator.onChunk(musicChunk, musicChunk.size, nowMs = 1_200L))
    assertEquals(1_000L, evaluator.elapsedMs)

    // Non-contiguous jump past early silence check triggers check exactly once.
    assertEquals(CaptureDecision.CONTINUE, evaluator.onChunk(musicChunk, musicChunk.size, nowMs = 3_600L))
    assertTrue(evaluator.earlySilenceChecked)
    assertEquals(2_600L, evaluator.elapsedMs)

    // Jump past recordMs reaches terminal COMPLETE state and ignores subsequent chunks.
    val expectedPcmBytes = evaluator.totalPcmBytes + silentChunk.size
    assertEquals(CaptureDecision.COMPLETE, evaluator.onChunk(silentChunk, silentChunk.size, nowMs = 6_500L))
    val terminalSamples = evaluator.sampleCount
    val terminalElapsed = evaluator.elapsedMs
    assertEquals(expectedPcmBytes, evaluator.totalPcmBytes)

    // Post-terminal chunk does not mutate any counters or decision.
    assertEquals(CaptureDecision.COMPLETE, evaluator.onChunk(musicChunk, musicChunk.size, nowMs = 9_999L))
    assertEquals(terminalSamples, evaluator.sampleCount)
    assertEquals(terminalElapsed, evaluator.elapsedMs)
    assertEquals(expectedPcmBytes, evaluator.totalPcmBytes)
  }

  @Test
  fun pausedOrStoppedSessionsAndExceptionsAreHandledSafely() {
    var listening = false
    var internalCalls = 0
    var micCalls = 0
    val validClip = RecordedClip(byteArrayOf(1, 2, 3), "audio/wav")

    // Already paused before cycle starts.
    val pausedRouter = CaptureSessionRouter(
      internalCapturer = {
        internalCalls++
        validClip
      },
      micCapturer = {
        micCalls++
        validClip
      },
      isListening = { listening },
      initialProjectionAvailable = true,
    )
    val pausedResult = pausedRouter.captureCycle()
    assertNull(pausedResult.clip)
    assertNull(pausedResult.source)
    assertFalse(pausedResult.attemptedInternal)
    assertEquals(0, internalCalls)
    assertEquals(0, micCalls)

    // Concurrent stop during silent internal bail: mic must never be invoked.
    listening = true
    val stopDuringSilentRouter = CaptureSessionRouter(
      internalCapturer = {
        internalCalls++
        listening = false
        null
      },
      micCapturer = {
        micCalls++
        validClip
      },
      isListening = { listening },
      initialProjectionAvailable = true,
    )
    val stopDuringSilent = stopDuringSilentRouter.captureCycle()
    assertNull(stopDuringSilent.clip)
    assertNull(stopDuringSilent.source)
    assertTrue(stopDuringSilent.attemptedInternal)
    assertFalse(stopDuringSilent.fellBackToMic)
    assertEquals(0, micCalls)

    // Session pauses mid-mic-capture: discards returned mic clip cleanly.
    listening = true
    val midMicRouter = CaptureSessionRouter(
      internalCapturer = { null },
      micCapturer = {
        micCalls++
        listening = false
        validClip
      },
      isListening = { listening },
      initialProjectionAvailable = true,
    )
    val midMic = midMicRouter.captureCycle()
    assertNull(midMic.clip)
    assertNull(midMic.source)
    assertTrue(midMic.attemptedInternal)
    assertTrue(midMic.fellBackToMic)
    assertEquals(1, micCalls)

    // Exception safety: internal capturer throws -> falls back to mic.
    listening = true
    val micClip = RecordedClip(byteArrayOf(7, 8, 9), "audio/mp4")
    val internalThrowsRouter = CaptureSessionRouter(
      internalCapturer = { throw IllegalStateException("internal failed") },
      micCapturer = { micClip },
      isListening = { true },
      initialProjectionAvailable = true,
    )
    val fallbackAfterThrow = internalThrowsRouter.captureCycle()
    assertEquals(CaptureSource.MICROPHONE, fallbackAfterThrow.source)
    assertEquals(micClip, fallbackAfterThrow.clip)
    assertTrue(fallbackAfterThrow.attemptedInternal)
    assertTrue(fallbackAfterThrow.fellBackToMic)

    // Exception safety: both capturers throw -> returns null clip without crashing.
    val bothThrowRouter = CaptureSessionRouter(
      internalCapturer = { throw RuntimeException("internal boom") },
      micCapturer = { throw RuntimeException("mic boom") },
      isListening = { true },
      isInternalPlaybackActive = { throw SecurityException("audio manager error") },
      initialProjectionAvailable = true,
    )
    val failedCycle = bothThrowRouter.captureCycle()
    assertNull(failedCycle.clip)
    assertNull(failedCycle.source)
    assertTrue(failedCycle.attemptedInternal)
    assertTrue(failedCycle.fellBackToMic)

    // Early reader exit via finish(): empty -> FALLBACK_SILENT; valid -> COMPLETE; silent -> FALLBACK_SILENT.
    val emptyEval = InternalCaptureEvaluator(sampleRate = sampleRate)
    assertEquals(CaptureDecision.FALLBACK_SILENT, emptyEval.finish(nowMs = 400L))

    val shortValidEval = InternalCaptureEvaluator(sampleRate = sampleRate)
    val shortMusic = encodePcm16Le(generateMusicSignal(durationMs = 500, targetDbfs = -18.0))
    assertEquals(CaptureDecision.CONTINUE, shortValidEval.onChunk(shortMusic, shortMusic.size, nowMs = 500L))
    assertEquals(CaptureDecision.COMPLETE, shortValidEval.finish(nowMs = 500L))

    val shortSilentEval = InternalCaptureEvaluator(sampleRate = sampleRate)
    val shortSilence = encodePcm16Le(ShortArray(sampleRate / 2))
    assertEquals(CaptureDecision.CONTINUE, shortSilentEval.onChunk(shortSilence, shortSilence.size, nowMs = 500L))
    assertEquals(CaptureDecision.FALLBACK_SILENT, shortSilentEval.finish(nowMs = 500L))
  }

  @Test
  fun duplicateMatchFilterHandlesConcurrentShouldAcceptAndReset() {
    val filter = DuplicateMatchFilter(
      windowMs = RecognizeAudioEngine.DUPLICATE_MATCH_WINDOW_MS,
      clockMs = { 1_000L },
      maxEntries = 32,
    )
    val failure = java.util.concurrent.atomic.AtomicReference<Throwable?>(null)
    val workers = (0 until 4).map { workerIdx ->
      Thread {
        runCatching {
          for (i in 0 until 500) {
            filter.shouldAccept("Track ${workerIdx}_${i % 40}", "Artist $i", nowMs = 1_000L + i)
            if (i % 50 == 0) {
              assertTrue(filter.trackedEntryCount <= 32)
            }
          }
        }.onFailure { failure.compareAndSet(null, it) }
      }
    }
    val resetter = Thread {
      runCatching {
        for (i in 0 until 200) {
          filter.reset()
          Thread.yield()
        }
      }.onFailure { failure.compareAndSet(null, it) }
    }
    (workers + resetter).forEach { it.start() }
    (workers + resetter).forEach { it.join() }
    failure.get()?.let { throw it }
    filter.reset()
    assertEquals(0, filter.trackedEntryCount)
  }

  @Test
  fun wrapPcmAsWavRejectsInvalidParameters() {
    val pcm = ByteArray(100)
    assertThrowsIllegalArgument { wrapPcmAsWav(pcm, sampleRate = 0, channels = 1, bitsPerSample = 16) }
    assertThrowsIllegalArgument { wrapPcmAsWav(pcm, sampleRate = 16_000, channels = 0, bitsPerSample = 16) }
    assertThrowsIllegalArgument { wrapPcmAsWav(pcm, sampleRate = 16_000, channels = 1, bitsPerSample = 12) }
    assertThrowsIllegalArgument { wrapPcmAsWav(pcm, sampleRate = 16_000, channels = 1, bitsPerSample = 16, pcmLength = -1) }
    assertThrowsIllegalArgument { wrapPcmAsWav(pcm, sampleRate = 16_000, channels = 1, bitsPerSample = 16, pcmLength = 101) }
  }

  // ---- Deterministic test harness helpers & synthetic PCM16-LE generators ----

  private data class StreamResult(
    val decision: CaptureDecision,
    val stoppedAtElapsedMs: Long,
  )

  private fun assertValidWavHeader(wav: ByteArray, expectedRate: Int, expectedPcmSize: Int) {
    val header = ByteBuffer.wrap(wav, 0, RecognizeAudioEngine.WAV_HEADER_BYTES)
      .order(ByteOrder.LITTLE_ENDIAN)
    assertEquals("RIFF", readAscii(wav, 0, 4))
    assertEquals(36 + expectedPcmSize, header.getInt(4))
    assertEquals("WAVE", readAscii(wav, 8, 4))
    assertEquals("fmt ", readAscii(wav, 12, 4))
    assertEquals(16, header.getInt(16))
    assertEquals(1.toShort(), header.getShort(20))
    assertEquals(1.toShort(), header.getShort(22))
    assertEquals(expectedRate, header.getInt(24))
    assertEquals(expectedRate * 2, header.getInt(28))
    assertEquals(2.toShort(), header.getShort(32))
    assertEquals(16.toShort(), header.getShort(34))
    assertEquals("data", readAscii(wav, 36, 4))
    assertEquals(expectedPcmSize, header.getInt(40))
  }

  private fun streamThroughEvaluator(
    evaluator: InternalCaptureEvaluator,
    pcm: ByteArray,
    startMs: Long = 0L,
    rate: Int = sampleRate,
  ): StreamResult {
    val bytesPerChunk = (rate / 10) * 2
    var offset = 0
    while (offset < pcm.size) {
      val len = minOf(bytesPerChunk, pcm.size - offset)
      val chunk = pcm.copyOfRange(offset, offset + len)
      offset += len
      val elapsedMs = ((offset / 2).toLong() * 1000L) / rate
      val decision = evaluator.onChunk(chunk, chunk.size, nowMs = startMs + elapsedMs)
      if (decision != CaptureDecision.CONTINUE) {
        return StreamResult(decision = decision, stoppedAtElapsedMs = elapsedMs)
      }
    }
    val totalElapsedMs = ((pcm.size / 2).toLong() * 1000L) / rate
    return StreamResult(
      decision = evaluator.finish(nowMs = startMs + totalElapsedMs),
      stoppedAtElapsedMs = totalElapsedMs,
    )
  }

  private fun generateMusicSignal(
    durationMs: Int,
    targetDbfs: Double,
    rate: Int = sampleRate,
  ): ShortArray {
    val totalSamples = (rate.toLong() * durationMs / 1000L).toInt()
    val raw = DoubleArray(totalSamples)
    val freqs = doubleArrayOf(220.0, 277.18, 329.63, 440.0, 554.37, 659.25)
    val weights = doubleArrayOf(0.32, 0.16, 0.24, 0.22, 0.12, 0.10)
    val phases = doubleArrayOf(0.0, 0.7, 1.3, 2.1, 0.4, 1.8)

    for (i in 0 until totalSamples) {
      val t = i.toDouble() / rate
      val envelope = 0.75 + 0.25 * sin(2.0 * PI * 2.0 * t)
      var acc = 0.0
      for (k in freqs.indices) {
        acc += weights[k] * sin(2.0 * PI * freqs[k] * t + phases[k])
      }
      raw[i] = acc * envelope
    }

    return if (targetDbfs >= 0.0) {
      val peak = raw.maxOf { abs(it) }.coerceAtLeast(1e-9)
      val scale = 32_767.0 / peak
      ShortArray(totalSamples) { i -> clampPcm16((raw[i] * scale).roundToInt()) }
    } else {
      val rms = computeRms(raw).coerceAtLeast(1e-9)
      val targetRms = RecognizeAudioEngine.PCM_16_MAX_AMPLITUDE * 10.0.pow(targetDbfs / 20.0)
      val scale = targetRms / rms
      ShortArray(totalSamples) { i -> clampPcm16((raw[i] * scale).roundToInt()) }
    }
  }

  private fun generateFadeIn(
    durationMs: Int,
    silenceMs: Int,
    rampMs: Int,
    targetDbfs: Double,
  ): ShortArray {
    val music = generateMusicSignal(durationMs, targetDbfs)
    val silenceSamples = (sampleRate.toLong() * silenceMs / 1000L).toInt()
    val rampSamples = (sampleRate.toLong() * rampMs / 1000L).toInt()
    return ShortArray(music.size) { i ->
      when {
        i < silenceSamples -> 0
        i < silenceSamples + rampSamples && rampSamples > 0 -> {
          val gain = (i - silenceSamples + 1).toDouble() / rampSamples.toDouble()
          clampPcm16((music[i] * gain).roundToInt())
        }
        else -> music[i]
      }
    }
  }

  private fun generateDigitalDither(durationMs: Int, seed: Long): ShortArray {
    val totalSamples = (sampleRate.toLong() * durationMs / 1000L).toInt()
    val rng = Random(seed)
    return ShortArray(totalSamples) {
      (rng.nextInt(2) - rng.nextInt(2)).toShort()
    }
  }

  private fun generateHvacHum(durationMs: Int, targetDbfs: Double, seed: Long): ShortArray {
    val totalSamples = (sampleRate.toLong() * durationMs / 1000L).toInt()
    val rng = Random(seed)
    val raw = DoubleArray(totalSamples)
    for (i in 0 until totalSamples) {
      val t = i.toDouble() / sampleRate
      val hum = 0.65 * sin(2.0 * PI * 60.0 * t) +
        0.25 * sin(2.0 * PI * 120.0 * t) +
        0.10 * sin(2.0 * PI * 180.0 * t)
      val air = (rng.nextDouble() * 2.0 - 1.0) * 0.25
      raw[i] = hum + air
    }
    return scaleToDbfs(raw, targetDbfs)
  }

  private fun generateCafeBabble(durationMs: Int, targetDbfs: Double, seed: Long): ShortArray {
    val totalSamples = (sampleRate.toLong() * durationMs / 1000L).toInt()
    val rng = Random(seed)
    val raw = DoubleArray(totalSamples)
    var burstGain = 0.3
    var smoothed = 0.0
    for (i in 0 until totalSamples) {
      if (i % (sampleRate / 5) == 0) {
        burstGain = 0.25 + rng.nextDouble() * 1.4
      }
      val t = i.toDouble() / sampleRate
      val white = rng.nextDouble() * 2.0 - 1.0
      smoothed = 0.85 * smoothed + 0.15 * white
      val chatter = 0.4 * sin(2.0 * PI * 380.0 * t + 0.5 * sin(2.0 * PI * 4.5 * t)) +
        0.3 * sin(2.0 * PI * 720.0 * t + 0.8 * sin(2.0 * PI * 3.1 * t))
      raw[i] = burstGain * (0.65 * smoothed + 0.35 * chatter)
    }
    return scaleToDbfs(raw, targetDbfs)
  }

  private fun generateClippedSignal(durationMs: Int, drive: Double): ShortArray {
    val base = generateMusicSignal(durationMs, targetDbfs = 0.0)
    return ShortArray(base.size) { i -> clampPcm16((base[i] * drive).roundToInt()) }
  }

  private fun mixAtSnr(signal: ShortArray, noise: ShortArray, targetSnrDb: Double): ShortArray {
    require(signal.size == noise.size) { "Signal and noise lengths must match" }
    val signalRms = computeRms(signal).coerceAtLeast(1e-9)
    val noiseRms = computeRms(noise).coerceAtLeast(1e-9)
    val desiredNoiseRms = signalRms / 10.0.pow(targetSnrDb / 20.0)
    val noiseScale = desiredNoiseRms / noiseRms
    return ShortArray(signal.size) { i ->
      clampPcm16((signal[i] + noise[i] * noiseScale).roundToInt())
    }
  }

  private fun subtractClipped(mixed: ShortArray, signal: ShortArray): ShortArray =
    ShortArray(mixed.size) { i -> clampPcm16(mixed[i] - signal[i]) }

  private fun measureSnrDb(signal: ShortArray, scaledNoise: ShortArray): Double {
    val signalRms = computeRms(signal)
    val noiseRms = computeRms(scaledNoise).coerceAtLeast(1e-9)
    return 20.0 * log10(signalRms / noiseRms)
  }

  private fun scaleToDbfs(raw: DoubleArray, targetDbfs: Double): ShortArray {
    val rms = computeRms(raw).coerceAtLeast(1e-9)
    val targetRms = RecognizeAudioEngine.PCM_16_MAX_AMPLITUDE * 10.0.pow(targetDbfs / 20.0)
    val scale = targetRms / rms
    return ShortArray(raw.size) { i -> clampPcm16((raw[i] * scale).roundToInt()) }
  }

  private fun computeRms(samples: DoubleArray): Double {
    var sum = 0.0
    for (s in samples) sum += s * s
    return sqrt(sum / samples.size)
  }

  private fun computeRms(samples: ShortArray): Double {
    var sum = 0.0
    for (s in samples) {
      val d = s.toDouble()
      sum += d * d
    }
    return sqrt(sum / samples.size)
  }

  private fun clampPcm16(value: Int): Short = value.coerceIn(-32_768, 32_767).toShort()

  private fun encodePcm16Le(samples: ShortArray): ByteArray {
    val out = ByteArray(samples.size * 2)
    for (i in samples.indices) {
      val s = samples[i].toInt()
      out[i * 2] = (s and 0xFF).toByte()
      out[i * 2 + 1] = ((s ushr 8) and 0xFF).toByte()
    }
    return out
  }

  private fun readAscii(bytes: ByteArray, offset: Int, length: Int): String =
    String(bytes, offset, length, Charsets.US_ASCII)

  @Test
  fun recognizedNotificationDeepLinkPrefersMemoryAndFallsBackToSearch() {
    assertEquals(
      "grace://memory/mem_123-abc",
      buildRecognizedNotificationDeepLink("mem_123-abc", "Sugarcoat", "KISS OF LIFE"),
    )
    assertEquals(
      "grace://memory/mem%20with%20space%2Fslash",
      buildRecognizedNotificationDeepLink("  mem with space/slash  ", "Sugarcoat", "KISS OF LIFE"),
    )
    assertEquals(
      "grace://search?q=Sugarcoat%20KISS%20OF%20LIFE",
      buildRecognizedNotificationDeepLink(null, "Sugarcoat", "KISS OF LIFE"),
    )
    assertEquals(
      "grace://search?q=Sugarcoat%20KISS%20OF%20LIFE",
      buildRecognizedNotificationDeepLink("   ", "Sugarcoat", "KISS OF LIFE"),
    )
    assertNull(buildRecognizedNotificationDeepLink(null, "  ", ""))
  }

  private fun assertThrowsIllegalArgument(block: () -> Unit) {
    try {
      block()
      fail("Expected IllegalArgumentException")
    } catch (_: IllegalArgumentException) {
      // Expected.
    }
  }
}
