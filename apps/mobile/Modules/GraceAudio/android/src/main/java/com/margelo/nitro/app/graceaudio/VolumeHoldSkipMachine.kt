package com.margelo.nitro.app.graceaudio

/**
 * Pure state machine that distinguishes screen-off hardware volume key holds from
 * single taps and rapid multi-taps using the Binder IPC adjust-volume event cadence
 * delivered to a MediaSession VolumeProvider.
 *
 * Android's InputDispatcher generates key repeats after KeyRepeatTimeout (~400ms)
 * followed by KeyRepeatDelay (~50ms). Holding back single-tap STREAM_MUSIC dispatch
 * briefly lets true holds trigger track skips with zero volume drift and works
 * identically at volume 0 and max volume.
 */
class VolumeHoldSkipMachine {
  enum class ActionKind {
    NONE,
    ADJUST_VOLUME,
    SKIP_NEXT,
    SKIP_PREVIOUS,
  }

  data class Decision(
    val action: ActionKind,
    val volumeDirection: Int = 0,
    val volumeSteps: Int = 0,
    val scheduleFlushInMs: Long? = null,
    val cancelFlushTimer: Boolean = false,
  )

  private enum class Phase {
    IDLE,
    AWAITING_FIRST_REPEAT,
    AWAITING_FAST_REPEAT,
    IN_FAST_REPEAT,
    FAST_STREAM,
  }

  private var phase: Phase = Phase.IDLE
  private var direction: Int = 0
  private var firstEventUptimeMs: Long = 0L
  private var lastEventUptimeMs: Long = 0L
  private var pendingSteps: Int = 0
  private var fastRepeatCount: Int = 0

  private var trailingDirection: Int = 0
  private var trailingLastUptimeMs: Long = 0L

  fun reset() {
    clearActiveGesture()
    trailingDirection = 0
    trailingLastUptimeMs = 0L
  }

  fun flushAndReset(): Decision {
    val decision = if (pendingSteps > 0 && direction != 0 && phase != Phase.IN_FAST_REPEAT) {
      Decision(
        action = ActionKind.ADJUST_VOLUME,
        volumeDirection = direction,
        volumeSteps = pendingSteps,
        cancelFlushTimer = true,
      )
    } else {
      Decision(
        action = ActionKind.NONE,
        cancelFlushTimer = true,
      )
    }
    reset()
    return decision
  }

  fun onFlushTimeout(uptimeMs: Long): Decision {
    if (pendingSteps <= 0 || direction == 0) {
      clearActiveGesture()
      return Decision(ActionKind.NONE)
    }
    val dir = direction
    val steps = pendingSteps
    clearActiveGesture()
    return Decision(
      action = ActionKind.ADJUST_VOLUME,
      volumeDirection = dir,
      volumeSteps = steps,
    )
  }

  fun onVolumeAdjust(rawDirection: Int, uptimeMs: Long, armed: Boolean): Decision {
    if (!armed) {
      return flushAndReset()
    }
    if (rawDirection == 0) {
      return Decision(ActionKind.NONE)
    }
    val dir = if (rawDirection > 0) 1 else -1

    // Swallow trailing repeats from the same continuous button hold until released.
    if (trailingDirection != 0) {
      val trailingGap = uptimeMs - trailingLastUptimeMs
      if (dir == trailingDirection && trailingGap in 0L..TRAILING_REPEAT_MAX_GAP_MS) {
        trailingLastUptimeMs = uptimeMs
        return Decision(ActionKind.NONE)
      }
      trailingDirection = 0
      trailingLastUptimeMs = 0L
    }

    if (phase != Phase.IDLE && dir != direction) {
      val prevDir = direction
      val prevSteps = if (phase == Phase.IN_FAST_REPEAT) 0 else pendingSteps
      startGesture(dir, uptimeMs)
      return if (prevSteps > 0) {
        Decision(
          action = ActionKind.ADJUST_VOLUME,
          volumeDirection = prevDir,
          volumeSteps = prevSteps,
          scheduleFlushInMs = INITIAL_HOLD_TIMEOUT_MS,
        )
      } else {
        Decision(
          action = ActionKind.NONE,
          scheduleFlushInMs = INITIAL_HOLD_TIMEOUT_MS,
        )
      }
    }

    val gapMs = (uptimeMs - lastEventUptimeMs).coerceAtLeast(0L)
    return when (phase) {
      Phase.IDLE -> {
        startGesture(dir, uptimeMs)
        Decision(ActionKind.NONE, scheduleFlushInMs = INITIAL_HOLD_TIMEOUT_MS)
      }
      Phase.AWAITING_FIRST_REPEAT -> {
        when {
          gapMs in FIRST_REPEAT_MIN_GAP_MS..FIRST_REPEAT_MAX_GAP_MS -> {
            // Matches Android KeyRepeatTimeout (~400ms): wait briefly for fast ~50ms repeats.
            phase = Phase.AWAITING_FAST_REPEAT
            pendingSteps += 1
            lastEventUptimeMs = uptimeMs
            fastRepeatCount = 0
            Decision(ActionKind.NONE, scheduleFlushInMs = REPEAT_CONFIRM_TIMEOUT_MS)
          }
          gapMs <= FAST_REPEAT_MAX_GAP_MS -> {
            // Fast consecutive event without a 400ms pause (ultra-fast double-tap or fast controller).
            phase = Phase.FAST_STREAM
            pendingSteps += 1
            lastEventUptimeMs = uptimeMs
            fastRepeatCount = 1
            Decision(ActionKind.NONE, scheduleFlushInMs = REPEAT_CONFIRM_TIMEOUT_MS)
          }
          else -> {
            // Typical human multi-tap gap (141..259ms) or stale prior press: flush prior tap and restart.
            flushPendingAndRestart(dir, uptimeMs)
          }
        }
      }
      Phase.AWAITING_FAST_REPEAT -> {
        if (gapMs <= FAST_REPEAT_MAX_GAP_MS) {
          phase = Phase.IN_FAST_REPEAT
          fastRepeatCount = 1
          pendingSteps += 1
          lastEventUptimeMs = uptimeMs
          Decision(ActionKind.NONE, scheduleFlushInMs = REPEAT_CONFIRM_TIMEOUT_MS)
        } else {
          // Slow double-tap followed by another tap, not a hardware key repeat.
          flushPendingAndRestart(dir, uptimeMs)
        }
      }
      Phase.IN_FAST_REPEAT -> {
        if (gapMs <= FAST_REPEAT_MAX_GAP_MS) {
          fastRepeatCount += 1
          pendingSteps += 1
          lastEventUptimeMs = uptimeMs
          if (fastRepeatCount >= REQUIRED_FAST_REPEATS_AFTER_TIMEOUT) {
            triggerSkip(dir, uptimeMs)
          } else {
            Decision(ActionKind.NONE, scheduleFlushInMs = REPEAT_CONFIRM_TIMEOUT_MS)
          }
        } else {
          flushPendingAndRestart(dir, uptimeMs)
        }
      }
      Phase.FAST_STREAM -> {
        if (gapMs <= FAST_REPEAT_MAX_GAP_MS) {
          fastRepeatCount += 1
          pendingSteps += 1
          lastEventUptimeMs = uptimeMs
          val elapsedMs = uptimeMs - firstEventUptimeMs
          if (fastRepeatCount >= FAST_STREAM_MIN_REPEATS && elapsedMs >= FAST_STREAM_MIN_ELAPSED_MS) {
            triggerSkip(dir, uptimeMs)
          } else {
            Decision(ActionKind.NONE, scheduleFlushInMs = REPEAT_CONFIRM_TIMEOUT_MS)
          }
        } else {
          flushPendingAndRestart(dir, uptimeMs)
        }
      }
    }
  }

  private fun flushPendingAndRestart(dir: Int, uptimeMs: Long): Decision {
    val prevSteps = pendingSteps
    startGesture(dir, uptimeMs)
    return Decision(
      action = ActionKind.ADJUST_VOLUME,
      volumeDirection = dir,
      volumeSteps = prevSteps,
      scheduleFlushInMs = INITIAL_HOLD_TIMEOUT_MS,
    )
  }

  private fun startGesture(dir: Int, uptimeMs: Long) {
    phase = Phase.AWAITING_FIRST_REPEAT
    direction = dir
    firstEventUptimeMs = uptimeMs
    lastEventUptimeMs = uptimeMs
    pendingSteps = 1
    fastRepeatCount = 0
  }

  private fun triggerSkip(dir: Int, uptimeMs: Long): Decision {
    clearActiveGesture()
    trailingDirection = dir
    trailingLastUptimeMs = uptimeMs
    return Decision(
      action = if (dir > 0) ActionKind.SKIP_NEXT else ActionKind.SKIP_PREVIOUS,
      cancelFlushTimer = true,
    )
  }

  private fun clearActiveGesture() {
    phase = Phase.IDLE
    direction = 0
    firstEventUptimeMs = 0L
    lastEventUptimeMs = 0L
    pendingSteps = 0
    fastRepeatCount = 0
  }

  companion object {
    const val INITIAL_HOLD_TIMEOUT_MS = 520L
    const val REPEAT_CONFIRM_TIMEOUT_MS = 180L
    const val FIRST_REPEAT_MIN_GAP_MS = 260L
    const val FIRST_REPEAT_MAX_GAP_MS = 520L
    const val FAST_REPEAT_MAX_GAP_MS = 140L
    const val REQUIRED_FAST_REPEATS_AFTER_TIMEOUT = 2
    const val FAST_STREAM_MIN_REPEATS = 3
    const val FAST_STREAM_MIN_ELAPSED_MS = 320L
    const val TRAILING_REPEAT_MAX_GAP_MS = 240L
  }
}
