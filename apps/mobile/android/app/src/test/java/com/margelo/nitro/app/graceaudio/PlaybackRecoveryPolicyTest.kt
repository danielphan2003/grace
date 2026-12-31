package com.margelo.nitro.app.graceaudio

import com.margelo.nitro.app.graceaudio.PlaybackRecoveryPolicy.ErrorContext
import com.margelo.nitro.app.graceaudio.PlaybackRecoveryPolicy.ErrorDecision
import com.margelo.nitro.app.graceaudio.PlaybackRecoveryPolicy.ResumePoint
import com.margelo.nitro.app.graceaudio.PlaybackRecoveryPolicy.StallContext
import com.margelo.nitro.app.graceaudio.PlaybackRecoveryPolicy.StallDecision
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackRecoveryPolicyTest {
  private fun baseErrorContext(
    wasTryingToPlay: Boolean = true,
    isLocal: Boolean = false,
    isAuthError: Boolean = false,
    isPermanentHttpStatus: Boolean = false,
    isMissingLocalFile: Boolean = false,
    isLocalParsingError: Boolean = false,
    isParsingError: Boolean = false,
    isDecoderOrAudioError: Boolean = false,
    isCacheOrMediaError: Boolean = false,
    isNetworkFailureCode: Boolean = true,
    httpStatus: Int? = null,
    hasValidMediaItem: Boolean = true,
    hasInternetConnection: Boolean = true,
    retryAttempt: Int = 0,
    hasNextTrack: Boolean = true,
    consecutiveErrorSkips: Int = 0,
    localizedMessage: String? = "boom",
  ) = ErrorContext(
    wasTryingToPlay = wasTryingToPlay,
    isLocal = isLocal,
    isAuthError = isAuthError,
    isPermanentHttpStatus = isPermanentHttpStatus,
    isMissingLocalFile = isMissingLocalFile,
    isLocalParsingError = isLocalParsingError,
    isParsingError = isParsingError,
    isDecoderOrAudioError = isDecoderOrAudioError,
    isCacheOrMediaError = isCacheOrMediaError,
    isNetworkFailureCode = isNetworkFailureCode,
    httpStatus = httpStatus,
    hasValidMediaItem = hasValidMediaItem,
    hasInternetConnection = hasInternetConnection,
    retryAttempt = retryAttempt,
    hasNextTrack = hasNextTrack,
    consecutiveErrorSkips = consecutiveErrorSkips,
    localizedMessage = localizedMessage,
  )

  @Test
  fun authErrorStopsImmediatelyWithoutRetryOrSkip() {
    val decision = PlaybackRecoveryPolicy.decidePlayerError(
      baseErrorContext(isAuthError = true, httpStatus = 401, isNetworkFailureCode = false),
    )
    assertEquals(ErrorDecision.StopTerminal("Sign in again to play"), decision)
  }

  @Test
  fun permanentHttpStatusSkipsWhenPlayingAndStopsWhenExhausted() {
    assertEquals(
      ErrorDecision.SkipNext,
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isPermanentHttpStatus = true, httpStatus = 404, isNetworkFailureCode = false),
      ),
    )
    assertEquals(
      ErrorDecision.StopTerminal("Audio unavailable"),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(
          isPermanentHttpStatus = true,
          httpStatus = 410,
          isNetworkFailureCode = false,
          consecutiveErrorSkips = PlaybackRecoveryPolicy.MAX_CONSECUTIVE_ERROR_SKIPS,
        ),
      ),
    )
  }

  @Test
  fun upstream502To504KeepsSingleFastRetry() {
    val first = PlaybackRecoveryPolicy.decidePlayerError(
      baseErrorContext(httpStatus = 503, isNetworkFailureCode = false, retryAttempt = 0),
    )
    assertEquals(ErrorDecision.Retry(0, 400L, "", evictCache = false), first)

    val second = PlaybackRecoveryPolicy.decidePlayerError(
      baseErrorContext(httpStatus = 503, isNetworkFailureCode = false, retryAttempt = 1),
    )
    assertEquals(ErrorDecision.SkipNext, second)
  }

  @Test
  fun transientNetworkErrorUsesAllSixBackoffsAndReportsConnectionLostWhenExhausted() {
    val delays = mutableListOf<Long>()
    for (attempt in PlaybackRecoveryPolicy.RETRY_DELAYS_MS.indices) {
      val decision = PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(retryAttempt = attempt),
      ) as ErrorDecision.Retry
      delays.add(decision.delayMs)
      if (attempt == 0) {
        assertEquals("", decision.label)
        assertFalse(decision.evictCache)
      } else {
        assertEquals(PlaybackRecoveryPolicy.ERROR_RECONNECTING, decision.label)
        assertTrue(decision.evictCache)
      }
    }
    assertEquals(PlaybackRecoveryPolicy.RETRY_DELAYS_MS.toList(), delays)

    assertEquals(
      ErrorDecision.StopTerminal(PlaybackRecoveryPolicy.ERROR_CONNECTION_LOST),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(
          retryAttempt = PlaybackRecoveryPolicy.RETRY_DELAYS_MS.size,
          consecutiveErrorSkips = PlaybackRecoveryPolicy.MAX_CONSECUTIVE_ERROR_SKIPS,
        ),
      ),
    )
  }

  @Test
  fun offlineRemoteErrorWaitsForNetworkWhilePausedErrorNeverAutoResumes() {
    assertEquals(
      ErrorDecision.WaitForNetwork,
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(hasInternetConnection = false),
      ),
    )
    assertEquals(
      ErrorDecision.StopTerminal(PlaybackRecoveryPolicy.ERROR_CONNECTION_LOST),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(wasTryingToPlay = false, hasInternetConnection = false),
      ),
    )
    assertEquals(
      ErrorDecision.StopTerminal("boom"),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(wasTryingToPlay = false, isNetworkFailureCode = false),
      ),
    )
  }

  @Test
  fun localParsingAndMissingFileSkipWithoutRetry() {
    assertEquals(
      ErrorDecision.SkipNext,
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isLocal = true, isLocalParsingError = true, isParsingError = true, isNetworkFailureCode = false),
      ),
    )
    assertEquals(
      ErrorDecision.SkipNext,
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isLocal = true, isMissingLocalFile = true, isNetworkFailureCode = false),
      ),
    )
  }

  @Test
  fun cacheMediaErrorsAndRetryLabelsAndDefaultCaps() {
    assertEquals(
      ErrorDecision.Retry(0, 400L, "", evictCache = true),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isCacheOrMediaError = true, isNetworkFailureCode = false, retryAttempt = 0),
      ),
    )
    assertEquals(
      ErrorDecision.Retry(1, 1_500L, PlaybackRecoveryPolicy.ERROR_RETRYING_PLAYBACK, evictCache = true),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isParsingError = true, isNetworkFailureCode = false, retryAttempt = 1),
      ),
    )
    assertEquals(
      ErrorDecision.Retry(1, 1_500L, PlaybackRecoveryPolicy.ERROR_RETRYING_PLAYBACK, evictCache = true),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isDecoderOrAudioError = true, isNetworkFailureCode = false, retryAttempt = 1),
      ),
    )
    assertEquals(
      ErrorDecision.Retry(1, 1_500L, PlaybackRecoveryPolicy.ERROR_RETRYING_PLAYBACK, evictCache = false),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isLocal = true, hasInternetConnection = false, isNetworkFailureCode = false, retryAttempt = 1),
      ),
    )
    assertEquals(
      ErrorDecision.SkipNext,
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isNetworkFailureCode = false, retryAttempt = 3),
      ),
    )
    assertEquals(
      ErrorDecision.StopTerminal("Playback not authorized"),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isPermanentHttpStatus = true, httpStatus = 403, isNetworkFailureCode = false, hasNextTrack = false),
      ),
    )
    assertEquals(
      ErrorDecision.StopTerminal("Stream unavailable"),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(httpStatus = 502, isNetworkFailureCode = false, retryAttempt = 1, hasNextTrack = false),
      ),
    )
    assertEquals(
      ErrorDecision.StopTerminal("Stream unavailable"),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(httpStatus = 504, isNetworkFailureCode = false, retryAttempt = 1, hasNextTrack = false),
      ),
    )
    assertEquals(
      ErrorDecision.StopTerminal(PlaybackRecoveryPolicy.ERROR_PLAYBACK_GENERIC),
      PlaybackRecoveryPolicy.decidePlayerError(
        baseErrorContext(isNetworkFailureCode = false, hasValidMediaItem = false, hasNextTrack = false, localizedMessage = null),
      ),
    )
  }

  @Test
  fun offloadEligibilityUsesEachCandidateFormatAndKeepsAacOptIn() {
    assertTrue(PlaybackRecoveryPolicy.isOffloadSafeMimeType("audio/mpeg", false))
    assertFalse(PlaybackRecoveryPolicy.isOffloadSafeMimeType("audio/mp4a-latm", false))
    assertTrue(PlaybackRecoveryPolicy.isOffloadSafeMimeType("audio/opus", false))
    assertTrue(PlaybackRecoveryPolicy.isOffloadSafeMimeType("audio/mp4a-latm", true))
    assertFalse(PlaybackRecoveryPolicy.isOffloadSafeMimeType("audio/aac", false))
    assertFalse(PlaybackRecoveryPolicy.isOffloadSafeMimeType("audio/flac", true))
    assertFalse(PlaybackRecoveryPolicy.isOffloadSafeMimeType(null, true))
  }

  @Test
  fun idleResumeKeepsThePausedOccurrenceAndNeverSeeksIntoAnUnrelatedTrack() {
    val ids = listOf("a", "b", "a")
    assertEquals(ResumePoint(2, 42_123L), PlaybackRecoveryPolicy.resumePoint(ids, "a", 2, 42_123L))
    assertEquals(ResumePoint(1, 42_123L), PlaybackRecoveryPolicy.resumePoint(ids, "b", 0, 42_123L))
    assertEquals(ResumePoint(0, 0L), PlaybackRecoveryPolicy.resumePoint(ids, "removed", 1, 42_123L))
    assertEquals(ResumePoint(0, 0L), PlaybackRecoveryPolicy.resumePoint(ids, "", 1, 42_123L))
  }

  @Test
  fun onlyFirstLocalStallGetsFastRecoveryWithoutCacheEviction() {
    val local = StallContext(
      playWhenReady = true,
      isBuffering = true,
      currentMediaItemIndex = 29,
      trackedIndex = 29,
      currentPositionMs = 13L,
      trackedPositionMs = 13L,
      stallRecoveryCount = 0,
      activeUri = "file:///song.mp3",
      isLocal = true,
    )
    assertEquals(2_000L, PlaybackRecoveryPolicy.stallTimeoutMs(local.isLocal, local.stallRecoveryCount))
    assertEquals(StallDecision.Recover(1, evictCache = false), PlaybackRecoveryPolicy.decideStallTimeout(local))
    assertEquals(10_000L, PlaybackRecoveryPolicy.stallTimeoutMs(isLocal = true, stallRecoveryCount = 1))
    assertEquals(10_000L, PlaybackRecoveryPolicy.stallTimeoutMs(isLocal = false, stallRecoveryCount = 0))
  }

  @Test
  fun stallWatchdogHandlesIgnoreRearmRecoverAndExhausted() {
    val base = StallContext(
      playWhenReady = true,
      isBuffering = true,
      currentMediaItemIndex = 2,
      trackedIndex = 2,
      currentPositionMs = 10_000L,
      trackedPositionMs = 10_000L,
      stallRecoveryCount = 0,
      activeUri = "https://grace.c-137.me/api/tracks/t1/stream",
      isLocal = false,
    )
    assertEquals(StallDecision.Ignore, PlaybackRecoveryPolicy.decideStallTimeout(base.copy(playWhenReady = false)))
    assertEquals(StallDecision.Ignore, PlaybackRecoveryPolicy.decideStallTimeout(base.copy(isBuffering = false)))
    assertEquals(StallDecision.Rearm, PlaybackRecoveryPolicy.decideStallTimeout(base.copy(currentMediaItemIndex = 3)))
    assertEquals(StallDecision.Rearm, PlaybackRecoveryPolicy.decideStallTimeout(base.copy(currentPositionMs = 10_600L)))
    assertEquals(
      StallDecision.Recover(1, evictCache = true),
      PlaybackRecoveryPolicy.decideStallTimeout(base.copy(currentPositionMs = 10_500L)),
    )
    assertEquals(StallDecision.Recover(1, evictCache = true), PlaybackRecoveryPolicy.decideStallTimeout(base))
    assertEquals(
      StallDecision.Recover(1, evictCache = false),
      PlaybackRecoveryPolicy.decideStallTimeout(base.copy(activeUri = "   ")),
    )
    assertEquals(
      StallDecision.Recover(2, evictCache = false),
      PlaybackRecoveryPolicy.decideStallTimeout(base.copy(stallRecoveryCount = 1, isLocal = true, activeUri = "file:///a.flac")),
    )
    assertEquals(
      StallDecision.Exhausted(isLocal = false),
      PlaybackRecoveryPolicy.decideStallTimeout(base.copy(stallRecoveryCount = 2)),
    )
    assertEquals(
      StallDecision.Exhausted(isLocal = true),
      PlaybackRecoveryPolicy.decideStallTimeout(base.copy(stallRecoveryCount = 2, isLocal = true)),
    )
  }

  @Test
  fun resolveLiveTrackIndexHandlesDuplicateIdsPrefixEditsAndRemoval() {
    assertEquals(
      2,
      PlaybackRecoveryPolicy.resolveLiveTrackIndex(
        mediaIds = listOf("trk_a", "trk_x", "trk_a"),
        currentIndex = 2,
        trackId = "trk_a",
        fallbackIndex = 1,
      ),
    )
    assertEquals(
      3,
      PlaybackRecoveryPolicy.resolveLiveTrackIndex(
        mediaIds = listOf("trk_new", "trk_a", "trk_b", "trk_c"),
        currentIndex = 0,
        trackId = "trk_c",
        fallbackIndex = 2,
      ),
    )
    assertEquals(
      2,
      PlaybackRecoveryPolicy.resolveLiveTrackIndex(
        mediaIds = listOf("trk_a", "trk_b", "trk_c"),
        currentIndex = 99,
        trackId = "trk_c",
        fallbackIndex = 0,
      ),
    )
    assertEquals(
      -1,
      PlaybackRecoveryPolicy.resolveLiveTrackIndex(
        mediaIds = listOf("trk_a", "trk_b"),
        currentIndex = 0,
        trackId = "trk_removed",
        fallbackIndex = 0,
      ),
    )
    assertEquals(
      1,
      PlaybackRecoveryPolicy.resolveLiveTrackIndex(
        mediaIds = listOf("trk_a", "trk_b"),
        currentIndex = 0,
        trackId = "",
        fallbackIndex = 1,
      ),
    )
    assertEquals(
      -1,
      PlaybackRecoveryPolicy.resolveLiveTrackIndex(
        mediaIds = listOf("trk_a", "trk_b"),
        currentIndex = 0,
        trackId = "",
        fallbackIndex = 5,
      ),
    )
  }

  @Test
  fun playWhenReadyFalseAndBusyAndBufferingHelpersMatchInvariants() {
    assertFalse(PlaybackRecoveryPolicy.shouldClearLastErrorOnPlayWhenReadyFalse(hadActiveRecovery = false))
    assertTrue(PlaybackRecoveryPolicy.shouldClearLastErrorOnPlayWhenReadyFalse(hadActiveRecovery = true))

    assertFalse(
      PlaybackRecoveryPolicy.isRecoveryBusy(
        isPlaying = false,
        playWhenReady = false,
        isBuffering = false,
        stallRecoveryInFlight = false,
        retryInFlight = false,
        retryEvictInFlight = false,
        retryPendingPlay = false,
        hasRetryRunnable = false,
        hasNetworkCallback = false,
        hasNetworkPollRunnable = false,
      ),
    )
    assertTrue(
      PlaybackRecoveryPolicy.isRecoveryBusy(
        isPlaying = false,
        playWhenReady = false,
        isBuffering = false,
        stallRecoveryInFlight = false,
        retryInFlight = false,
        retryEvictInFlight = false,
        retryPendingPlay = false,
        hasRetryRunnable = false,
        hasNetworkCallback = false,
        hasNetworkPollRunnable = true,
      ),
    )

    assertTrue(
      PlaybackRecoveryPolicy.shouldReportBuffering(
        isPlayerBuffering = false,
        stallRecoveryInFlight = false,
        retryInFlight = true,
        retryEvictInFlight = false,
        retryPendingPlay = false,
        hasRetryRunnable = false,
        lastError = "",
      ),
    )
    assertTrue(
      PlaybackRecoveryPolicy.shouldReportBuffering(
        isPlayerBuffering = false,
        stallRecoveryInFlight = false,
        retryInFlight = false,
        retryEvictInFlight = false,
        retryPendingPlay = true,
        hasRetryRunnable = true,
        lastError = "",
      ),
    )
    assertFalse(
      PlaybackRecoveryPolicy.shouldReportBuffering(
        isPlayerBuffering = false,
        stallRecoveryInFlight = false,
        retryInFlight = false,
        retryEvictInFlight = false,
        retryPendingPlay = true,
        hasRetryRunnable = true,
        lastError = PlaybackRecoveryPolicy.ERROR_RECONNECTING,
      ),
    )
  }

  @Test
  fun dozeAlarmAndRecoveryWakeLockThresholds() {
    assertFalse(PlaybackRecoveryPolicy.shouldUseDozeAlarm(400L))
    assertFalse(PlaybackRecoveryPolicy.shouldUseDozeAlarm(4_000L))
    assertTrue(PlaybackRecoveryPolicy.shouldUseDozeAlarm(8_000L))
    assertTrue(PlaybackRecoveryPolicy.shouldUseDozeAlarm(30_000L))
    assertEquals(108_000L, PlaybackRecoveryPolicy.computeRetryAlarmTriggerElapsedMs(100_000L, 8_000L))
    assertEquals(100_001L, PlaybackRecoveryPolicy.computeRetryAlarmTriggerElapsedMs(100_000L, 0L))

    assertFalse(
      PlaybackRecoveryPolicy.shouldHoldRecoveryWakeLock(
        hasRetryRunnable = false,
        retryEvictInFlight = false,
        stallRecoveryInFlight = false,
        retryInFlight = false,
      ),
    )
    assertTrue(
      PlaybackRecoveryPolicy.shouldHoldRecoveryWakeLock(
        hasRetryRunnable = true,
        retryEvictInFlight = false,
        stallRecoveryInFlight = false,
        retryInFlight = false,
      ),
    )
    assertTrue(
      PlaybackRecoveryPolicy.shouldHoldRecoveryWakeLock(
        hasRetryRunnable = false,
        retryEvictInFlight = true,
        stallRecoveryInFlight = false,
        retryInFlight = false,
      ),
    )
  }
}
