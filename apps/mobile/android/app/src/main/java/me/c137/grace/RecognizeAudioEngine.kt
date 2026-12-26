package me.c137.grace

import java.net.URLEncoder
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.LinkedHashMap
import java.util.Locale
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.sqrt

/**
 * Pure, Android-framework-independent audio analysis, WAV framing, capture evaluation, adaptive
 * scheduling, and source-routing primitives used by [RecognizeForegroundService].
 */
object RecognizeAudioEngine {
  const val INTERNAL_SAMPLE_RATE = 16_000
  const val FALLBACK_SAMPLE_RATE = 44_100
  const val CHANNELS = 1
  const val BITS_PER_SAMPLE = 16
  const val WAV_HEADER_BYTES = 44
  const val FAST_RECORD_MS = 5_000
  const val EXTENDED_RECORD_MS = 10_000
  const val MIN_IDENTIFY_INTERVAL_MS = 8_000L
  const val EARLY_SILENCE_CHECK_MS = 2_500
  const val MIN_ACTIVE_CLIP_MS = 3_000L
  const val TRAILING_SILENCE_GRACE_MS = 1_500L
  const val INTERNAL_SILENCE_RMS = 20.0
  const val INTERNAL_REPROBE_COOLDOWN_MS = 15_000L
  const val MIC_SILENCE_MAX_AMPLITUDE = 180
  const val MAX_AUDIO_BYTES = 5 * 1024 * 1024
  const val DUPLICATE_MATCH_WINDOW_MS = 5 * 60_000L
  const val DUPLICATE_MATCH_MAX_ENTRIES = 64
  const val DEFAULT_RECENT_WINDOW_MS = 500L
  const val DEFAULT_RATE_LIMIT_BACKOFF_MS = 10_000L
  const val MAX_RATE_LIMIT_BACKOFF_MS = 60_000L
  const val PCM_16_MAX_AMPLITUDE = 32_768.0
  const val DEFAULT_ACTIVE_FRAME_THRESHOLD = 20
}

/**
 * Summary statistics computed over signed 16-bit little-endian PCM samples.
 */
data class PcmStats(
  val sampleCount: Long,
  val rms: Double,
  val peak: Int,
  val dbfs: Double,
  val activeFrameRatio: Double,
) {
  companion object {
    val EMPTY = PcmStats(
      sampleCount = 0L,
      rms = 0.0,
      peak = 0,
      dbfs = Double.NEGATIVE_INFINITY,
      activeFrameRatio = 0.0,
    )
  }
}

/**
 * Encoded or raw clip produced by a capture cycle.
 */
data class RecordedClip(
  val bytes: ByteArray,
  val mimeType: String,
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is RecordedClip) return false
    return mimeType == other.mimeType && bytes.contentEquals(other.bytes)
  }

  override fun hashCode(): Int = 31 * bytes.contentHashCode() + mimeType.hashCode()
}

/**
 * Audio source used to capture a recognition clip.
 */
enum class CaptureSource {
  INTERNAL,
  MICROPHONE,
}

/**
 * Outcome emitted by [InternalCaptureEvaluator] while streaming PCM chunks.
 */
enum class CaptureDecision {
  CONTINUE,
  FALLBACK_SILENT,
  COMPLETE,
  OVER_BUDGET,
}

/**
 * Result of a single [CaptureSessionRouter.captureCycle] execution.
 */
data class CaptureCycleResult(
  val clip: RecordedClip?,
  val source: CaptureSource?,
  val attemptedInternal: Boolean,
  val fellBackToMic: Boolean,
)

fun interface InternalCapturer {
  fun capture(): RecordedClip?
}

fun interface MicCapturer {
  fun capture(): RecordedClip?
}

/**
 * Converts RMS amplitude on the signed 16-bit PCM scale (full scale = 32768) to dBFS.
 */
fun rmsToDbfs(rms: Double): Double =
  if (rms <= 0.0) Double.NEGATIVE_INFINITY else 20.0 * log10(rms / RecognizeAudioEngine.PCM_16_MAX_AMPLITUDE)

/**
 * Parses a positive integer `Retry-After` header value in seconds, returning null when missing or
 * invalid.
 */
fun parseRetryAfterSeconds(headerValue: String?): Int? {
  val trimmed = headerValue?.trim().orEmpty()
  if (trimmed.isEmpty()) return null
  val parsed = trimmed.toIntOrNull() ?: return null
  return if (parsed > 0) parsed else null
}

/**
 * Analyzes [length] bytes of signed 16-bit little-endian PCM from [bytes].
 * Any trailing odd byte is ignored for sample statistics.
 */
fun analyzePcm16Le(
  bytes: ByteArray,
  length: Int = bytes.size,
  activeThreshold: Int = RecognizeAudioEngine.DEFAULT_ACTIVE_FRAME_THRESHOLD,
): PcmStats {
  val usableBytes = minOf(length, bytes.size).coerceAtLeast(0)
  val sampleCount = usableBytes / 2
  if (sampleCount == 0) return PcmStats.EMPTY

  var sumSquares = 0.0
  var peak = 0
  var activeFrames = 0L
  for (i in 0 until sampleCount) {
    val lo = bytes[i * 2].toInt() and 0xFF
    val hi = bytes[i * 2 + 1].toInt()
    val sample = ((hi shl 8) or lo).toShort().toInt()
    val magnitude = abs(sample)
    if (magnitude > peak) peak = magnitude
    if (magnitude >= activeThreshold) activeFrames++
    val d = sample.toDouble()
    sumSquares += d * d
  }

  val rms = sqrt(sumSquares / sampleCount)
  return PcmStats(
    sampleCount = sampleCount.toLong(),
    rms = rms,
    peak = peak,
    dbfs = rmsToDbfs(rms),
    activeFrameRatio = activeFrames.toDouble() / sampleCount.toDouble(),
  )
}

/**
 * Wraps the first [pcmLength] bytes of raw interleaved PCM in a canonical 44-byte RIFF/WAVE
 * header using a single exact-sized allocation.
 */
fun wrapPcmAsWav(
  pcm: ByteArray,
  sampleRate: Int = RecognizeAudioEngine.INTERNAL_SAMPLE_RATE,
  channels: Int = RecognizeAudioEngine.CHANNELS,
  bitsPerSample: Int = RecognizeAudioEngine.BITS_PER_SAMPLE,
  pcmLength: Int = pcm.size,
): ByteArray {
  require(sampleRate > 0) { "sampleRate must be positive: $sampleRate" }
  require(channels > 0) { "channels must be positive: $channels" }
  require(bitsPerSample > 0 && bitsPerSample % 8 == 0) {
    "bitsPerSample must be a positive multiple of 8: $bitsPerSample"
  }
  require(pcmLength in 0..pcm.size) {
    "pcmLength ($pcmLength) must be within 0..${pcm.size}"
  }
  val bytesPerSample = bitsPerSample / 8
  val byteRate = sampleRate * channels * bytesPerSample
  val blockAlign = channels * bytesPerSample
  val out = ByteArray(RecognizeAudioEngine.WAV_HEADER_BYTES + pcmLength)
  ByteBuffer.wrap(out, 0, RecognizeAudioEngine.WAV_HEADER_BYTES)
    .order(ByteOrder.LITTLE_ENDIAN)
    .apply {
      put("RIFF".toByteArray(Charsets.US_ASCII))
      putInt(36 + pcmLength)
      put("WAVE".toByteArray(Charsets.US_ASCII))
      put("fmt ".toByteArray(Charsets.US_ASCII))
      putInt(16)
      putShort(1)
      putShort(channels.toShort())
      putInt(sampleRate)
      putInt(byteRate)
      putShort(blockAlign.toShort())
      putShort(bitsPerSample.toShort())
      put("data".toByteArray(Charsets.US_ASCII))
      putInt(pcmLength)
    }
  if (pcmLength > 0) {
    System.arraycopy(pcm, 0, out, RecognizeAudioEngine.WAV_HEADER_BYTES, pcmLength)
  }
  return out
}

/**
 * Plans adaptive capture durations and pacing delays between SongRec identify requests.
 *
 * Starts at [fastRecordMs] for fast time-to-first-match, expands to [extendedRecordMs] after a
 * no-match cycle, and resets to [fastRecordMs] on match or session reset.
 */
class AdaptiveCaptureSchedule(
  val fastRecordMs: Int = RecognizeAudioEngine.FAST_RECORD_MS,
  val extendedRecordMs: Int = RecognizeAudioEngine.EXTENDED_RECORD_MS,
  val minIdentifyIntervalMs: Long = RecognizeAudioEngine.MIN_IDENTIFY_INTERVAL_MS,
  val defaultRateLimitBackoffMs: Long = RecognizeAudioEngine.DEFAULT_RATE_LIMIT_BACKOFF_MS,
  val maxRateLimitBackoffMs: Long = RecognizeAudioEngine.MAX_RATE_LIMIT_BACKOFF_MS,
) {
  init {
    require(fastRecordMs > 0) { "fastRecordMs must be positive: $fastRecordMs" }
    require(extendedRecordMs >= fastRecordMs) {
      "extendedRecordMs ($extendedRecordMs) must be >= fastRecordMs ($fastRecordMs)"
    }
    require(minIdentifyIntervalMs >= 0L) {
      "minIdentifyIntervalMs must be non-negative: $minIdentifyIntervalMs"
    }
    require(defaultRateLimitBackoffMs > 0L) {
      "defaultRateLimitBackoffMs must be positive: $defaultRateLimitBackoffMs"
    }
    require(maxRateLimitBackoffMs >= defaultRateLimitBackoffMs) {
      "maxRateLimitBackoffMs ($maxRateLimitBackoffMs) must be >= defaultRateLimitBackoffMs ($defaultRateLimitBackoffMs)"
    }
  }

  @Volatile
  var currentRecordMs: Int = fastRecordMs
    private set

  @Volatile
  var consecutiveRateLimits: Int = 0
    private set

  @Volatile
  var rateLimitUntilMs: Long = 0L
    private set

  @Volatile
  var lastIdentifyAtMs: Long? = null
    private set

  fun onMatch(nowMs: Long? = null) {
    currentRecordMs = fastRecordMs
    consecutiveRateLimits = 0
    rateLimitUntilMs = 0L
    if (nowMs != null) lastIdentifyAtMs = nowMs
  }

  fun onNoMatch(nowMs: Long? = null) {
    currentRecordMs = extendedRecordMs
    consecutiveRateLimits = 0
    rateLimitUntilMs = 0L
    if (nowMs != null) lastIdentifyAtMs = nowMs
  }

  fun onNetworkError(nowMs: Long? = null) {
    if (nowMs != null) lastIdentifyAtMs = nowMs
  }

  /**
   * Records an HTTP 429 response and returns the backoff duration in milliseconds.
   */
  fun onRateLimited(nowMs: Long, retryAfterSec: Int? = null): Long {
    lastIdentifyAtMs = nowMs
    consecutiveRateLimits = (consecutiveRateLimits + 1).coerceAtMost(6)
    val backoffMs = if (retryAfterSec != null && retryAfterSec > 0) {
      (retryAfterSec.toLong() * 1000L).coerceAtMost(maxRateLimitBackoffMs)
    } else {
      val multiplier = 1L shl (consecutiveRateLimits - 1)
      (defaultRateLimitBackoffMs * multiplier).coerceAtMost(maxRateLimitBackoffMs)
    }
    rateLimitUntilMs = nowMs + backoffMs
    return backoffMs
  }

  fun isRateLimited(nowMs: Long): Boolean = rateLimitUntilMs > nowMs

  /**
   * Computes the minimum delay (in ms) before the next identify request can be sent while
   * respecting [minIdentifyIntervalMs] and any active rate-limit backoff.
   */
  fun nextDelayMs(
    nowMs: Long,
    lastIdentifyAtMs: Long? = this.lastIdentifyAtMs,
    rateLimitUntilMs: Long = this.rateLimitUntilMs,
  ): Long {
    val intervalDelay = if (lastIdentifyAtMs == null || nowMs < lastIdentifyAtMs) {
      0L
    } else {
      (minIdentifyIntervalMs - (nowMs - lastIdentifyAtMs)).coerceAtLeast(0L)
    }
    val rateLimitDelay = (rateLimitUntilMs - nowMs).coerceAtLeast(0L)
    return maxOf(intervalDelay, rateLimitDelay)
  }

  fun reset() {
    currentRecordMs = fastRecordMs
    consecutiveRateLimits = 0
    rateLimitUntilMs = 0L
    lastIdentifyAtMs = null
  }
}

/**
 * Evaluates peak amplitudes sampled from `MediaRecorder.getMaxAmplitude()` so completely silent
 * microphone recordings are skipped instead of uploaded.
 */
class MicLevelGate(
  val silenceMaxAmplitude: Int = RecognizeAudioEngine.MIC_SILENCE_MAX_AMPLITUDE,
) {
  init {
    require(silenceMaxAmplitude >= 0) {
      "silenceMaxAmplitude must be non-negative: $silenceMaxAmplitude"
    }
  }

  var sampleCount: Int = 0
    private set

  var peakAmplitude: Int = 0
    private set

  val isSilent: Boolean
    get() = sampleCount == 0 || peakAmplitude < silenceMaxAmplitude

  fun recordAmplitude(amplitude: Int) {
    val clamped = amplitude.coerceAtLeast(0)
    sampleCount++
    if (clamped > peakAmplitude) {
      peakAmplitude = clamped
    }
  }

  fun reset() {
    sampleCount = 0
    peakAmplitude = 0
  }
}

/**
 * Streaming evaluator for internal playback PCM16-LE capture.
 *
 * Uses a sliding recent-window RMS at [earlySilenceCheckMs] so a quiet late fade-in passes while
 * a brief click followed by silence bails back to the microphone. After sufficient active audio
 * ([minActiveClipMs]), contiguous trailing silence ([trailingSilenceGraceMs]) completes capture
 * early and exposes [activePcmByteLength] so trailing dead air can be trimmed before upload.
 */
class InternalCaptureEvaluator(
  val sampleRate: Int = RecognizeAudioEngine.INTERNAL_SAMPLE_RATE,
  val channels: Int = RecognizeAudioEngine.CHANNELS,
  val bitsPerSample: Int = RecognizeAudioEngine.BITS_PER_SAMPLE,
  val recordMs: Long = RecognizeAudioEngine.EXTENDED_RECORD_MS.toLong(),
  val earlySilenceCheckMs: Long = RecognizeAudioEngine.EARLY_SILENCE_CHECK_MS.toLong(),
  val silenceRmsThreshold: Double = RecognizeAudioEngine.INTERNAL_SILENCE_RMS,
  val maxAudioBytes: Int = RecognizeAudioEngine.MAX_AUDIO_BYTES,
  val recentWindowMs: Long = RecognizeAudioEngine.DEFAULT_RECENT_WINDOW_MS,
  val activeFrameThreshold: Int = RecognizeAudioEngine.DEFAULT_ACTIVE_FRAME_THRESHOLD,
  val minActiveClipMs: Long = RecognizeAudioEngine.MIN_ACTIVE_CLIP_MS,
  val trailingSilenceGraceMs: Long = RecognizeAudioEngine.TRAILING_SILENCE_GRACE_MS,
  private val startMs: Long = 0L,
) {
  init {
    require(sampleRate > 0) { "sampleRate must be positive: $sampleRate" }
    require(channels > 0) { "channels must be positive: $channels" }
    require(bitsPerSample == 16) { "Only 16-bit PCM is supported: $bitsPerSample" }
    require(recordMs > 0L) { "recordMs must be positive: $recordMs" }
    require(earlySilenceCheckMs in 0L..recordMs) {
      "earlySilenceCheckMs ($earlySilenceCheckMs) must be within 0..$recordMs"
    }
    require(silenceRmsThreshold >= 0.0) {
      "silenceRmsThreshold must be non-negative: $silenceRmsThreshold"
    }
    require(maxAudioBytes >= RecognizeAudioEngine.WAV_HEADER_BYTES) {
      "maxAudioBytes must fit WAV header: $maxAudioBytes"
    }
    require(recentWindowMs > 0L) { "recentWindowMs must be positive: $recentWindowMs" }
    require(minActiveClipMs >= 0L) { "minActiveClipMs must be non-negative: $minActiveClipMs" }
    require(trailingSilenceGraceMs >= 0L) {
      "trailingSilenceGraceMs must be non-negative: $trailingSilenceGraceMs"
    }
  }

  private val maxPcmBytes: Long = (maxAudioBytes - RecognizeAudioEngine.WAV_HEADER_BYTES).toLong()
  private val recentCapacity: Int =
    maxOf(1, ((sampleRate.toLong() * channels * recentWindowMs) / 1000L).toInt())
  private val recentSamples = ShortArray(recentCapacity)
  private var recentHead = 0
  private var recentCount = 0
  private var recentSumSquares = 0L

  private var sumSquares = 0.0
  private var activeFrames = 0L
  private var seenActiveAudio = false

  var elapsedMs: Long = 0L
    private set

  var activeDurationMs: Long = 0L
    private set

  var trailingSilenceMs: Long = 0L
    private set

  var activePcmByteLength: Long = 0L
    private set

  var totalPcmBytes: Long = 0L
    private set

  var sampleCount: Long = 0L
    private set

  var peak: Int = 0
    private set

  var earlySilenceChecked: Boolean = false
    private set

  var lastDecision: CaptureDecision = CaptureDecision.CONTINUE
    private set

  val totalWavBytes: Long
    get() = RecognizeAudioEngine.WAV_HEADER_BYTES + totalPcmBytes

  val cumulativeRms: Double
    get() = if (sampleCount == 0L) 0.0 else sqrt(sumSquares / sampleCount)

  val recentWindowRms: Double
    get() = if (recentCount == 0) 0.0 else sqrt(recentSumSquares.toDouble() / recentCount)

  val stats: PcmStats
    get() = if (sampleCount == 0L) {
      PcmStats.EMPTY
    } else {
      val rms = cumulativeRms
      PcmStats(
        sampleCount = sampleCount,
        rms = rms,
        peak = peak,
        dbfs = rmsToDbfs(rms),
        activeFrameRatio = activeFrames.toDouble() / sampleCount.toDouble(),
      )
    }

  /**
   * Feeds a PCM16-LE chunk observed at [nowMs] (same clock domain as [startMs]).
   * Elapsed time is clamped monotonically to handle non-contiguous or backwards timestamps.
   * Once a terminal decision has been returned, subsequent calls return it without mutating state.
   */
  fun onChunk(bytes: ByteArray, length: Int = bytes.size, nowMs: Long): CaptureDecision {
    if (lastDecision != CaptureDecision.CONTINUE) return lastDecision

    val rawElapsed = (nowMs - startMs).coerceAtLeast(0L)
    val prevElapsed = elapsedMs
    val nextElapsed = maxOf(prevElapsed, rawElapsed)
    val deltaMs = nextElapsed - prevElapsed
    elapsedMs = nextElapsed

    val usableBytes = minOf(length, bytes.size).coerceAtLeast(0)
    if (totalPcmBytes + usableBytes > maxPcmBytes) {
      lastDecision = CaptureDecision.OVER_BUDGET
      return lastDecision
    }

    totalPcmBytes += usableBytes
    val chunkSamples = usableBytes / 2
    var chunkSumSquares = 0.0
    for (i in 0 until chunkSamples) {
      val lo = bytes[i * 2].toInt() and 0xFF
      val hi = bytes[i * 2 + 1].toInt()
      val sample = ((hi shl 8) or lo).toShort()
      val sampleInt = sample.toInt()
      val magnitude = abs(sampleInt)
      if (magnitude > peak) peak = magnitude
      if (magnitude >= activeFrameThreshold) activeFrames++
      val sq = sampleInt.toLong() * sampleInt.toLong()
      val sqDouble = sq.toDouble()
      sumSquares += sqDouble
      chunkSumSquares += sqDouble
      pushRecentSample(sample, sq)
    }
    sampleCount += chunkSamples

    if (chunkSamples > 0) {
      val chunkRms = sqrt(chunkSumSquares / chunkSamples)
      if (chunkRms >= silenceRmsThreshold) {
        seenActiveAudio = true
        activeDurationMs += deltaMs
        activePcmByteLength = (totalPcmBytes / 2L) * 2L
      }
    }

    if (!earlySilenceChecked && elapsedMs >= earlySilenceCheckMs) {
      earlySilenceChecked = true
      if (isRecentSilent()) {
        lastDecision = CaptureDecision.FALLBACK_SILENT
        return lastDecision
      }
    }

    if (seenActiveAudio) {
      if (isRecentSilent()) {
        trailingSilenceMs += deltaMs
        if (activeDurationMs >= minActiveClipMs && trailingSilenceMs >= trailingSilenceGraceMs) {
          lastDecision = CaptureDecision.COMPLETE
          return lastDecision
        }
      } else {
        trailingSilenceMs = 0L
      }
    }

    if (elapsedMs >= recordMs) {
      lastDecision = if (isFinalSilent()) CaptureDecision.FALLBACK_SILENT else CaptureDecision.COMPLETE
      return lastDecision
    }

    return CaptureDecision.CONTINUE
  }

  /**
   * Advances time without adding PCM bytes (for example when `AudioRecord.read` returns 0).
   */
  fun onTick(nowMs: Long): CaptureDecision = onChunk(EMPTY_BYTES, 0, nowMs)

  /**
   * Finalizes evaluation when the capture loop ends (deadline reached or reader stopped early).
   */
  fun finish(nowMs: Long? = null): CaptureDecision {
    if (lastDecision != CaptureDecision.CONTINUE) return lastDecision
    if (nowMs != null) {
      elapsedMs = maxOf(elapsedMs, (nowMs - startMs).coerceAtLeast(0L))
    }
    lastDecision = when {
      totalPcmBytes > maxPcmBytes -> CaptureDecision.OVER_BUDGET
      isFinalSilent() -> CaptureDecision.FALLBACK_SILENT
      else -> CaptureDecision.COMPLETE
    }
    return lastDecision
  }

  private fun isRecentSilent(): Boolean = recentCount == 0 || recentWindowRms < silenceRmsThreshold

  private fun isFinalSilent(): Boolean =
    sampleCount == 0L ||
      (cumulativeRms < silenceRmsThreshold && recentWindowRms < silenceRmsThreshold)

  private fun pushRecentSample(sample: Short, sq: Long) {
    if (recentCount == recentCapacity) {
      val evicted = recentSamples[recentHead].toLong()
      recentSumSquares -= evicted * evicted
    } else {
      recentCount++
    }
    recentSamples[recentHead] = sample
    recentSumSquares += sq
    recentHead = (recentHead + 1) % recentCapacity
  }

  companion object {
    private val EMPTY_BYTES = ByteArray(0)
  }
}

/**
 * Suppresses repeated notifications for the same tracks (case-insensitive) within [windowMs]
 * across up to [maxEntries] recent matches, handling alternating A -> B -> A repeats.
 */
class DuplicateMatchFilter(
  private val windowMs: Long = RecognizeAudioEngine.DUPLICATE_MATCH_WINDOW_MS,
  private val clockMs: () -> Long = { System.currentTimeMillis() },
  private val maxEntries: Int = RecognizeAudioEngine.DUPLICATE_MATCH_MAX_ENTRIES,
) {
  init {
    require(windowMs >= 0L) { "windowMs must be non-negative: $windowMs" }
    require(maxEntries > 0) { "maxEntries must be positive: $maxEntries" }
  }

  private val recentMatches = LinkedHashMap<String, Long>()

  val trackedEntryCount: Int
    @Synchronized get() = recentMatches.size

  /**
   * Returns `true` if the match should be emitted and records it, or `false` if the same track
   * was already accepted within [windowMs].
   */
  @Synchronized
  fun shouldAccept(title: String, artist: String, nowMs: Long = clockMs()): Boolean {
    evictExpired(nowMs)
    val key = "${title.lowercase(Locale.ROOT)}\u0000${artist.lowercase(Locale.ROOT)}"
    val lastSeen = recentMatches[key]
    if (lastSeen != null && nowMs >= lastSeen && (nowMs - lastSeen) < windowMs) {
      return false
    }
    recentMatches.remove(key)
    recentMatches[key] = nowMs
    while (recentMatches.size > maxEntries) {
      val iterator = recentMatches.entries.iterator()
      if (iterator.hasNext()) {
        iterator.next()
        iterator.remove()
      }
    }
    return true
  }

  @Synchronized
  fun reset() {
    recentMatches.clear()
  }

  private fun evictExpired(nowMs: Long) {
    val iterator = recentMatches.entries.iterator()
    while (iterator.hasNext()) {
      val recordedAt = iterator.next().value
      val elapsed = nowMs - recordedAt
      if (elapsed < 0L || elapsed >= windowMs) {
        iterator.remove()
      }
    }
  }
}

/**
 * Coordinates capture-source routing between internal playback capture and microphone fallback,
 * while tracking MediaProjection availability, silent internal re-probe cooldown, exception
 * safety, and duplicate match suppression.
 */
class CaptureSessionRouter(
  private val internalCapturer: InternalCapturer,
  private val micCapturer: MicCapturer,
  private val isListening: () -> Boolean = { true },
  private val isInternalPlaybackActive: () -> Boolean = { true },
  private val clockMs: () -> Long = { System.currentTimeMillis() },
  private val internalReprobeCooldownMs: Long = RecognizeAudioEngine.INTERNAL_REPROBE_COOLDOWN_MS,
  duplicateWindowMs: Long = RecognizeAudioEngine.DUPLICATE_MATCH_WINDOW_MS,
  initialProjectionAvailable: Boolean = false,
) {
  init {
    require(internalReprobeCooldownMs >= 0L) {
      "internalReprobeCooldownMs must be non-negative: $internalReprobeCooldownMs"
    }
  }

  @Volatile
  var projectionAvailable: Boolean = initialProjectionAvailable
    private set

  @Volatile
  var lastSource: CaptureSource? = null
    private set

  @Volatile
  private var lastInternalSilentAtMs: Long? = null

  private val duplicateMatchFilter = DuplicateMatchFilter(duplicateWindowMs, clockMs)

  fun onProjectionAcquired() {
    lastInternalSilentAtMs = null
    projectionAvailable = true
  }

  fun onProjectionRevoked() {
    lastInternalSilentAtMs = null
    projectionAvailable = false
  }

  fun resetSession() {
    lastSource = null
    lastInternalSilentAtMs = null
    duplicateMatchFilter.reset()
  }

  fun shouldAcceptMatch(title: String, artist: String, nowMs: Long = clockMs()): Boolean =
    duplicateMatchFilter.shouldAccept(title, artist, nowMs)

  /**
   * Executes one capture cycle.
   *
   * When [projectionAvailable] is true, internal capture is attempted first unless a recent
   * silent fallback is still within [internalReprobeCooldownMs] and [isInternalPlaybackActive]
   * returns false. Returning `null` (or throwing) from [internalCapturer] falls back to
   * [micCapturer] for this cycle without clearing [projectionAvailable]. Once playback resumes
   * or the cooldown expires, internal capture is probed again automatically.
   */
  fun captureCycle(): CaptureCycleResult {
    if (!isListening()) {
      return CaptureCycleResult(
        clip = null,
        source = null,
        attemptedInternal = false,
        fellBackToMic = false,
      )
    }

    val nowMs = clockMs()
    val lastSilent = lastInternalSilentAtMs
    val inCooldown = lastSilent != null &&
      nowMs >= lastSilent &&
      (nowMs - lastSilent) < internalReprobeCooldownMs
    val skipInternal = inCooldown && !runCatching { isInternalPlaybackActive() }.getOrDefault(true)
    val tryInternal = projectionAvailable && !skipInternal

    if (tryInternal) {
      val internal = runCatching { internalCapturer.capture() }.getOrNull()
      if (!isListening()) {
        return CaptureCycleResult(
          clip = null,
          source = null,
          attemptedInternal = true,
          fellBackToMic = false,
        )
      }
      if (internal != null) {
        lastInternalSilentAtMs = null
        lastSource = CaptureSource.INTERNAL
        return CaptureCycleResult(
          clip = internal,
          source = CaptureSource.INTERNAL,
          attemptedInternal = true,
          fellBackToMic = false,
        )
      }
      if (projectionAvailable) {
        lastInternalSilentAtMs = clockMs()
      }
    }

    val mic = runCatching { micCapturer.capture() }.getOrNull()
    if (!isListening()) {
      return CaptureCycleResult(
        clip = null,
        source = null,
        attemptedInternal = tryInternal,
        fellBackToMic = tryInternal,
      )
    }
    if (mic != null) {
      lastSource = CaptureSource.MICROPHONE
      return CaptureCycleResult(
        clip = mic,
        source = CaptureSource.MICROPHONE,
        attemptedInternal = tryInternal,
        fellBackToMic = tryInternal,
      )
    }

    return CaptureCycleResult(
      clip = null,
      source = null,
      attemptedInternal = tryInternal,
      fellBackToMic = tryInternal,
    )
  }
}

private fun encodeDeepLinkPart(value: String): String =
  URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")

internal fun buildRecognizedMemoryDeepLink(memoryId: String?): String? {
  val trimmed = memoryId?.trim().orEmpty()
  if (trimmed.isEmpty()) return null
  return "grace://memory/${encodeDeepLinkPart(trimmed)}"
}

internal fun buildRecognizedSearchDeepLink(title: String, artist: String): String? {
  val query = listOf(title.trim(), artist.trim()).filter { it.isNotEmpty() }.joinToString(" ")
  if (query.isEmpty()) return null
  return "grace://search?q=${encodeDeepLinkPart(query)}"
}

internal fun buildRecognizedNotificationDeepLink(
  memoryId: String?,
  title: String,
  artist: String,
): String? =
  buildRecognizedMemoryDeepLink(memoryId) ?: buildRecognizedSearchDeepLink(title, artist)
