package com.margelo.nitro.app.graceaudio

import com.margelo.nitro.app.graceaudio.VolumeHoldSkipMachine.ActionKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VolumeHoldSkipMachineTest {
  @Test
  fun singleVolumeUpTapCommitsOneStepOnFlushTimeout() {
    val m = VolumeHoldSkipMachine()
    val press = m.onVolumeAdjust(rawDirection = 1, uptimeMs = 1_000L, armed = true)
    assertEquals(ActionKind.NONE, press.action)
    assertEquals(VolumeHoldSkipMachine.INITIAL_HOLD_TIMEOUT_MS, press.scheduleFlushInMs)

    val flush = m.onFlushTimeout(uptimeMs = 1_520L)
    assertEquals(ActionKind.ADJUST_VOLUME, flush.action)
    assertEquals(1, flush.volumeDirection)
    assertEquals(1, flush.volumeSteps)
  }

  @Test
  fun singleVolumeDownTapCommitsOneStepOnFlushTimeout() {
    val m = VolumeHoldSkipMachine()
    val press = m.onVolumeAdjust(rawDirection = -1, uptimeMs = 2_000L, armed = true)
    assertEquals(ActionKind.NONE, press.action)

    val flush = m.onFlushTimeout(uptimeMs = 2_520L)
    assertEquals(ActionKind.ADJUST_VOLUME, flush.action)
    assertEquals(-1, flush.volumeDirection)
    assertEquals(1, flush.volumeSteps)
  }

  @Test
  fun standardAndroidHoldSkipsNextWithZeroVolumeAdjustmentsAndSuppressesTrailingRepeats() {
    val m = VolumeHoldSkipMachine()
    // Android KeyRepeatTimeout=400ms, KeyRepeatDelay=50ms.
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 10_000L, armed = true).action)
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 10_400L, armed = true).action)
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 10_450L, armed = true).action)

    val skip = m.onVolumeAdjust(1, 10_500L, armed = true)
    assertEquals(ActionKind.SKIP_NEXT, skip.action)
    assertTrue(skip.cancelFlushTimer)
    assertEquals(0, skip.volumeSteps)

    // Trailing repeats while the user keeps holding the button are swallowed.
    for (t in 10_550L..11_500L step 50L) {
      val trailing = m.onVolumeAdjust(1, t, armed = true)
      assertEquals(ActionKind.NONE, trailing.action)
      assertEquals(0, trailing.volumeSteps)
    }

    // After releasing (>240ms gap), a fresh tap works cleanly again.
    val nextTap = m.onVolumeAdjust(1, 11_800L, armed = true)
    assertEquals(ActionKind.NONE, nextTap.action)
    assertNotNull(nextTap.scheduleFlushInMs)
    val flush = m.onFlushTimeout(12_320L)
    assertEquals(ActionKind.ADJUST_VOLUME, flush.action)
    assertEquals(1, flush.volumeDirection)
    assertEquals(1, flush.volumeSteps)
  }

  @Test
  fun standardAndroidVolumeDownHoldSkipsPreviousWithZeroVolumeDrift() {
    val m = VolumeHoldSkipMachine()
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(-1, 5_000L, armed = true).action)
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(-1, 5_400L, armed = true).action)
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(-1, 5_450L, armed = true).action)

    val skip = m.onVolumeAdjust(-1, 5_500L, armed = true)
    assertEquals(ActionKind.SKIP_PREVIOUS, skip.action)
    assertTrue(skip.cancelFlushTimer)
  }

  @Test
  fun rapidHumanDoubleTapAndTripleTapAdjustVolumeWithoutFalseSkip() {
    val m = VolumeHoldSkipMachine()
    var totalVolumeDelta = 0

    // Three quick taps 180ms apart.
    val d1 = m.onVolumeAdjust(1, 1_000L, armed = true)
    assertEquals(ActionKind.NONE, d1.action)

    val d2 = m.onVolumeAdjust(1, 1_180L, armed = true)
    assertEquals(ActionKind.ADJUST_VOLUME, d2.action)
    totalVolumeDelta += d2.volumeDirection * d2.volumeSteps

    val d3 = m.onVolumeAdjust(1, 1_360L, armed = true)
    assertEquals(ActionKind.ADJUST_VOLUME, d3.action)
    totalVolumeDelta += d3.volumeDirection * d3.volumeSteps

    val d4 = m.onFlushTimeout(1_880L)
    assertEquals(ActionKind.ADJUST_VOLUME, d4.action)
    totalVolumeDelta += d4.volumeDirection * d4.volumeSteps

    assertEquals(3, totalVolumeDelta)
  }

  @Test
  fun slowDoubleTapAt400msDoesNotFalseSkip() {
    val m = VolumeHoldSkipMachine()
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 1_000L, armed = true).action)
    val second = m.onVolumeAdjust(1, 1_400L, armed = true)
    assertEquals(ActionKind.NONE, second.action)
    assertEquals(VolumeHoldSkipMachine.REPEAT_CONFIRM_TIMEOUT_MS, second.scheduleFlushInMs)

    val flush = m.onFlushTimeout(1_580L)
    assertEquals(ActionKind.ADJUST_VOLUME, flush.action)
    assertEquals(1, flush.volumeDirection)
    assertEquals(2, flush.volumeSteps)
  }

  @Test
  fun ultraFastDoubleTapDoesNotFalseSkip() {
    val m = VolumeHoldSkipMachine()
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 1_000L, armed = true).action)
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 1_120L, armed = true).action)

    val flush = m.onFlushTimeout(1_300L)
    assertEquals(ActionKind.ADJUST_VOLUME, flush.action)
    assertEquals(1, flush.volumeDirection)
    assertEquals(2, flush.volumeSteps)
  }

  @Test
  fun tapFollowedImmediatelyByHoldCommitsTapAndTriggersSkip() {
    val m = VolumeHoldSkipMachine()
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 1_000L, armed = true).action)

    // Second press 200ms later flushes tap #1 and starts a new hold candidate.
    val secondPress = m.onVolumeAdjust(1, 1_200L, armed = true)
    assertEquals(ActionKind.ADJUST_VOLUME, secondPress.action)
    assertEquals(1, secondPress.volumeSteps)

    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 1_600L, armed = true).action)
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 1_650L, armed = true).action)
    assertEquals(ActionKind.SKIP_NEXT, m.onVolumeAdjust(1, 1_700L, armed = true).action)
  }

  @Test
  fun continuousFastStreamWithoutInitialTimeoutStillTriggersSkip() {
    val m = VolumeHoldSkipMachine()
    var triggered = ActionKind.NONE
    for (i in 0..8) {
      val d = m.onVolumeAdjust(1, 2_000L + i * 60L, armed = true)
      if (d.action != ActionKind.NONE) {
        triggered = d.action
        break
      }
    }
    assertEquals(ActionKind.SKIP_NEXT, triggered)
  }

  @Test
  fun directionFlipMidGestureFlushesPreviousTap() {
    val m = VolumeHoldSkipMachine()
    assertEquals(ActionKind.NONE, m.onVolumeAdjust(1, 1_000L, armed = true).action)

    val flip = m.onVolumeAdjust(-1, 1_150L, armed = true)
    assertEquals(ActionKind.ADJUST_VOLUME, flip.action)
    assertEquals(1, flip.volumeDirection)
    assertEquals(1, flip.volumeSteps)

    val flush = m.onFlushTimeout(1_670L)
    assertEquals(ActionKind.ADJUST_VOLUME, flush.action)
    assertEquals(-1, flush.volumeDirection)
    assertEquals(1, flush.volumeSteps)
  }

  @Test
  fun flushAndResetCommitsPendingTapButDiscardsMidHold() {
    val tapMachine = VolumeHoldSkipMachine()
    tapMachine.onVolumeAdjust(1, 1_000L, armed = true)
    val tapDisarm = tapMachine.flushAndReset()
    assertEquals(ActionKind.ADJUST_VOLUME, tapDisarm.action)
    assertEquals(1, tapDisarm.volumeSteps)
    assertTrue(tapDisarm.cancelFlushTimer)

    val holdMachine = VolumeHoldSkipMachine()
    holdMachine.onVolumeAdjust(1, 1_000L, armed = true)
    holdMachine.onVolumeAdjust(1, 1_400L, armed = true)
    holdMachine.onVolumeAdjust(1, 1_450L, armed = true)
    val holdDisarm = holdMachine.flushAndReset()
    assertEquals(ActionKind.NONE, holdDisarm.action)
    assertTrue(holdDisarm.cancelFlushTimer)
  }
}
