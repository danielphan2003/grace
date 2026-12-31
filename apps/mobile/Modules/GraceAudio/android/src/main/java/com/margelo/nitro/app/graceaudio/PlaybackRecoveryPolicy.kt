package com.margelo.nitro.app.graceaudio

/**
 * Pure Kotlin state-machine and policy helpers for Grace Android playback recovery.
 *
 * Kept free of Android framework imports so it is directly exercised by JVM unit tests
 * via Bazel `kt_jvm_test`, matching `QueueDiffPlanner` and `VolumeHoldSkipMachine`.
 */
object PlaybackRecoveryPolicy {
  val RETRY_DELAYS_MS: LongArray = longArrayOf(400L, 1_500L, 4_000L, 8_000L, 15_000L, 30_000L)
  const val MAX_CONSECUTIVE_ERROR_SKIPS: Int = 5
  const val MAX_STALL_RECOVERIES: Int = 2
  const val NETWORK_RETRY_POLL_MS: Long = 15_000L
  const val NETWORK_FALLBACK_RETRY_MS: Long = 30_000L
  const val MAX_NETWORK_POLL_CHECKS: Int = 8
  const val DOZE_ALARM_THRESHOLD_MS: Long = 8_000L
  const val RECOVERY_WAKE_LOCK_TIMEOUT_MS: Long = 120_000L
  const val STALL_PROGRESS_EPSILON_MS: Long = 500L

  const val ERROR_WAITING_FOR_CONNECTION = "Waiting for connection..."
  const val ERROR_RECONNECTING = "Reconnecting..."
  const val ERROR_RETRYING_PLAYBACK = "Retrying playback..."
  const val ERROR_CONNECTION_LOST = "Connection lost"
  const val ERROR_PLAYBACK_GENERIC = "Audio playback error"

  data class ErrorContext(
    val wasTryingToPlay: Boolean,
    val isLocal: Boolean,
    val isAuthError: Boolean,
    val isPermanentHttpStatus: Boolean,
    val isMissingLocalFile: Boolean,
    val isLocalParsingError: Boolean,
    val isParsingError: Boolean,
    val isDecoderOrAudioError: Boolean,
    val isCacheOrMediaError: Boolean,
    val isNetworkFailureCode: Boolean,
    val httpStatus: Int?,
    val hasValidMediaItem: Boolean,
    val hasInternetConnection: Boolean,
    val retryAttempt: Int,
    val hasNextTrack: Boolean,
    val consecutiveErrorSkips: Int,
    val localizedMessage: String?,
  )

  sealed class ErrorDecision {
    data object WaitForNetwork : ErrorDecision()
    data class Retry(
      val attemptIndex: Int,
      val delayMs: Long,
      val label: String,
      val evictCache: Boolean,
    ) : ErrorDecision()
    data object SkipNext : ErrorDecision()
    data class StopTerminal(val label: String) : ErrorDecision()
  }

  data class StallContext(
    val playWhenReady: Boolean,
    val isBuffering: Boolean,
    val currentMediaItemIndex: Int,
    val trackedIndex: Int,
    val currentPositionMs: Long,
    val trackedPositionMs: Long,
    val stallRecoveryCount: Int,
    val activeUri: String,
    val isLocal: Boolean,
  )

  sealed class StallDecision {
    data object Ignore : StallDecision()
    data object Rearm : StallDecision()
    data class Recover(
      val nextRecoveryCount: Int,
      val evictCache: Boolean,
    ) : StallDecision()
    data class Exhausted(val isLocal: Boolean) : StallDecision()
  }

  // Give local playback one quick renderer reset. Keep the full grace period for slow
  // content providers on retry and for every network load.
  fun stallTimeoutMs(isLocal: Boolean, stallRecoveryCount: Int): Long =
    if (isLocal && stallRecoveryCount == 0) 2_000L else 10_000L

  fun isOffloadSafeMimeType(mime: String?, aacOffloadEnabled: Boolean): Boolean {
    val normalized = mime?.lowercase() ?: return false
    return when {
      normalized.startsWith("audio/aac") || normalized.startsWith("audio/mp4a") -> aacOffloadEnabled
      else -> normalized == "audio/opus" || normalized == "audio/mpeg" ||
        normalized == "audio/mpeg-l1" || normalized == "audio/mpeg-l2"
    }
  }

  fun isTransientNetworkError(
    isLocal: Boolean,
    isAuthError: Boolean,
    isPermanentHttpStatus: Boolean,
    httpStatus: Int?,
    isNetworkFailureCode: Boolean,
  ): Boolean =
    !isLocal &&
      !isAuthError &&
      !isPermanentHttpStatus &&
      httpStatus == null &&
      isNetworkFailureCode

  fun maxRetriesFor(httpStatus: Int?, isTransientNetworkError: Boolean): Int =
    when {
      httpStatus in setOf(502, 503, 504) -> 1
      isTransientNetworkError -> RETRY_DELAYS_MS.size
      else -> 3
    }

  fun retryErrorLabel(
    attempt: Int,
    isParsingError: Boolean,
    isDecoderOrAudioError: Boolean,
    isLocal: Boolean,
  ): String =
    when {
      attempt == 0 -> ""
      isParsingError || isDecoderOrAudioError || isLocal -> ERROR_RETRYING_PLAYBACK
      else -> ERROR_RECONNECTING
    }

  fun terminalErrorLabel(
    httpStatus: Int?,
    isTransientNetworkError: Boolean,
    localizedMessage: String?,
  ): String =
    when (httpStatus) {
      401 -> "Sign in again to play"
      403 -> "Playback not authorized"
      404, 410 -> "Audio unavailable"
      502, 503, 504 -> "Stream unavailable"
      else -> if (isTransientNetworkError) ERROR_CONNECTION_LOST else localizedMessage ?: ERROR_PLAYBACK_GENERIC
    }

  fun decidePlayerError(ctx: ErrorContext): ErrorDecision {
    val transientNet = isTransientNetworkError(
      isLocal = ctx.isLocal,
      isAuthError = ctx.isAuthError,
      isPermanentHttpStatus = ctx.isPermanentHttpStatus,
      httpStatus = ctx.httpStatus,
      isNetworkFailureCode = ctx.isNetworkFailureCode,
    )
    val maxRetries = maxRetriesFor(ctx.httpStatus, transientNet)

    if (
      ctx.wasTryingToPlay &&
      !ctx.isAuthError &&
      !ctx.isPermanentHttpStatus &&
      !ctx.isMissingLocalFile &&
      !ctx.isLocalParsingError &&
      ctx.hasValidMediaItem
    ) {
      if (!ctx.isLocal && !ctx.hasInternetConnection) {
        return ErrorDecision.WaitForNetwork
      }
      if (ctx.retryAttempt < maxRetries) {
        val attempt = ctx.retryAttempt
        val delayMs = RETRY_DELAYS_MS[attempt]
        val label = retryErrorLabel(
          attempt = attempt,
          isParsingError = ctx.isParsingError,
          isDecoderOrAudioError = ctx.isDecoderOrAudioError,
          isLocal = ctx.isLocal,
        )
        val evictCache = !ctx.isLocal && (ctx.isCacheOrMediaError || attempt >= 1)
        return ErrorDecision.Retry(
          attemptIndex = attempt,
          delayMs = delayMs,
          label = label,
          evictCache = evictCache,
        )
      }
    }

    if (
      !ctx.isAuthError &&
      ctx.wasTryingToPlay &&
      ctx.hasNextTrack &&
      ctx.consecutiveErrorSkips < MAX_CONSECUTIVE_ERROR_SKIPS
    ) {
      return ErrorDecision.SkipNext
    }

    return ErrorDecision.StopTerminal(
      terminalErrorLabel(
        httpStatus = ctx.httpStatus,
        isTransientNetworkError = transientNet,
        localizedMessage = ctx.localizedMessage,
      ),
    )
  }

  fun decideStallTimeout(ctx: StallContext): StallDecision {
    if (!ctx.playWhenReady || !ctx.isBuffering) return StallDecision.Ignore
    if (
      ctx.currentMediaItemIndex != ctx.trackedIndex ||
      ctx.currentPositionMs > ctx.trackedPositionMs + STALL_PROGRESS_EPSILON_MS
    ) {
      return StallDecision.Rearm
    }
    if (ctx.stallRecoveryCount >= MAX_STALL_RECOVERIES) {
      return StallDecision.Exhausted(isLocal = ctx.isLocal)
    }
    return StallDecision.Recover(
      nextRecoveryCount = ctx.stallRecoveryCount + 1,
      evictCache = ctx.activeUri.isNotBlank() && !ctx.isLocal,
    )
  }

  data class ResumePoint(val index: Int, val positionMs: Long)

  fun resumePoint(mediaIds: List<String>, trackId: String, index: Int, positionMs: Long): ResumePoint {
    if (trackId.isEmpty()) return ResumePoint(0, 0L)
    val liveIndex = resolveLiveTrackIndex(mediaIds, index, trackId, index)
    return if (liveIndex < 0) ResumePoint(0, 0L) else ResumePoint(liveIndex, positionMs.coerceAtLeast(0L))
  }

  fun resolveLiveTrackIndex(
    mediaIds: List<String>,
    currentIndex: Int,
    trackId: String,
    fallbackIndex: Int,
  ): Int {
    if (trackId.isNotEmpty()) {
      if (currentIndex in mediaIds.indices && mediaIds[currentIndex] == trackId) {
        return currentIndex
      }
      for (i in mediaIds.indices) {
        if (mediaIds[i] == trackId) return i
      }
      return -1
    }
    return if (fallbackIndex in mediaIds.indices) fallbackIndex else -1
  }

  fun shouldClearLastErrorOnPlayWhenReadyFalse(hadActiveRecovery: Boolean): Boolean =
    hadActiveRecovery

  fun isRecoveryBusy(
    isPlaying: Boolean,
    playWhenReady: Boolean,
    isBuffering: Boolean,
    stallRecoveryInFlight: Boolean,
    retryInFlight: Boolean,
    retryEvictInFlight: Boolean,
    retryPendingPlay: Boolean,
    hasRetryRunnable: Boolean,
    hasNetworkCallback: Boolean,
    hasNetworkPollRunnable: Boolean,
  ): Boolean =
    isPlaying ||
      playWhenReady ||
      isBuffering ||
      stallRecoveryInFlight ||
      retryInFlight ||
      retryEvictInFlight ||
      retryPendingPlay ||
      hasRetryRunnable ||
      hasNetworkCallback ||
      hasNetworkPollRunnable

  fun shouldReportBuffering(
    isPlayerBuffering: Boolean,
    stallRecoveryInFlight: Boolean,
    retryInFlight: Boolean,
    retryEvictInFlight: Boolean,
    retryPendingPlay: Boolean,
    hasRetryRunnable: Boolean,
    lastError: String,
  ): Boolean =
    isPlayerBuffering ||
      stallRecoveryInFlight ||
      retryInFlight ||
      retryEvictInFlight ||
      (retryPendingPlay && hasRetryRunnable && lastError.isEmpty())

  fun shouldUseDozeAlarm(delayMs: Long): Boolean = delayMs >= DOZE_ALARM_THRESHOLD_MS

  fun computeRetryAlarmTriggerElapsedMs(elapsedRealtimeMs: Long, delayMs: Long): Long =
    elapsedRealtimeMs + delayMs.coerceAtLeast(1L)

  fun shouldHoldRecoveryWakeLock(
    hasRetryRunnable: Boolean,
    retryEvictInFlight: Boolean,
    stallRecoveryInFlight: Boolean,
    retryInFlight: Boolean,
  ): Boolean =
    hasRetryRunnable || retryEvictInFlight || stallRecoveryInFlight || retryInFlight
}
