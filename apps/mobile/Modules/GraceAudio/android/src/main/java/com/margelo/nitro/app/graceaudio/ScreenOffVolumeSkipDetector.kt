package com.margelo.nitro.app.graceaudio

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

/**
 * Pure state machine for detecting screen-off hardware volume button long-presses
 * from Android's STREAM_MUSIC volume step broadcasts without requiring root or
 * AccessibilityService.
 */
internal class VolumeHoldSkipMachine {
  enum class ActionKind {
    NONE,
    SKIP_NEXT,
    SKIP_PREVIOUS,
    SNAP_BACK_ONLY,
  }

  data class Decision(
    val action: ActionKind,
    val restoreVolume: Int? = null,
  )

  private var direction: Int = 0
  private var baselineVol: Int = -1
  private var firstStepUptimeMs: Long = 0L
  private var lastStepUptimeMs: Long = 0L
  private var stepCount: Int = 0

  private var suppressSelfUntilMs: Long = 0L
  private var trailingDirection: Int = 0
  private var trailingBaselineVol: Int = -1
  private var trailingLastUptimeMs: Long = 0L
  private var trailingUntilMs: Long = 0L

  fun reset() {
    direction = 0
    baselineVol = -1
    firstStepUptimeMs = 0L
    lastStepUptimeMs = 0L
    stepCount = 0
    suppressSelfUntilMs = 0L
    trailingDirection = 0
    trailingBaselineVol = -1
    trailingLastUptimeMs = 0L
    trailingUntilMs = 0L
  }

  fun onVolumeChanged(
    prevVol: Int,
    newVol: Int,
    maxVol: Int,
    uptimeMs: Long,
    enabled: Boolean,
    isPlaying: Boolean,
    isScreenInteractive: Boolean,
  ): Decision {
    if (!enabled || !isPlaying || isScreenInteractive || maxVol <= 0) {
      reset()
      return Decision(ActionKind.NONE)
    }

    if (uptimeMs < suppressSelfUntilMs) {
      return Decision(ActionKind.NONE)
    }

    val delta = newVol - prevVol
    if (delta == 0) {
      return Decision(ActionKind.NONE)
    }
    val dir = if (delta > 0) 1 else -1

    // Keep volume pinned to the pre-hold baseline while the user finishes lifting their finger
    // after a skip triggers so trailing key-repeat events do not drift volume or double-skip.
    if (
      trailingDirection != 0 &&
      dir == trailingDirection &&
      uptimeMs <= trailingUntilMs &&
      uptimeMs - trailingLastUptimeMs <= TRAILING_REPEAT_MAX_GAP_MS
    ) {
      trailingLastUptimeMs = uptimeMs
      suppressSelfUntilMs = uptimeMs + SELF_SNAP_SUPPRESS_MS
      return Decision(ActionKind.SNAP_BACK_ONLY, trailingBaselineVol)
    }
    if (trailingDirection != 0 && (dir != trailingDirection || uptimeMs > trailingUntilMs || uptimeMs - trailingLastUptimeMs > TRAILING_REPEAT_MAX_GAP_MS)) {
      trailingDirection = 0
      trailingBaselineVol = -1
      trailingLastUptimeMs = 0L
      trailingUntilMs = 0L
    }

    val gapMs = uptimeMs - lastStepUptimeMs
    val continuingHold =
      direction == dir &&
      stepCount > 0 &&
      gapMs in 0L..HOLD_STEP_MAX_GAP_MS

    if (!continuingHold) {
      direction = dir
      baselineVol = prevVol.coerceIn(0, maxVol)
      firstStepUptimeMs = uptimeMs
      lastStepUptimeMs = uptimeMs
      stepCount = 1
      return Decision(ActionKind.NONE)
    }

    stepCount += 1
    lastStepUptimeMs = uptimeMs
    val elapsedMs = uptimeMs - firstStepUptimeMs
    val hitBoundary = (dir > 0 && newVol >= maxVol) || (dir < 0 && newVol <= 0)

    val triggered =
      (stepCount >= 3 && elapsedMs >= HOLD_MIN_ELAPSED_MS && gapMs <= REPEAT_STEP_MAX_GAP_MS) ||
      (stepCount >= 4 && elapsedMs >= HOLD_MIN_ELAPSED_MS) ||
      (hitBoundary && stepCount >= 2 && elapsedMs >= BOUNDARY_MIN_ELAPSED_MS)

    if (!triggered) {
      return Decision(ActionKind.NONE)
    }

    val restore = baselineVol.coerceIn(0, maxVol)
    val action = if (dir > 0) ActionKind.SKIP_NEXT else ActionKind.SKIP_PREVIOUS
    direction = 0
    baselineVol = -1
    firstStepUptimeMs = 0L
    lastStepUptimeMs = 0L
    stepCount = 0

    suppressSelfUntilMs = uptimeMs + SELF_SNAP_SUPPRESS_MS
    trailingDirection = dir
    trailingBaselineVol = restore
    trailingLastUptimeMs = uptimeMs
    trailingUntilMs = uptimeMs + TRAILING_GUARD_MS
    return Decision(action, restore)
  }

  companion object {
    const val HOLD_STEP_MAX_GAP_MS = 600L
    const val REPEAT_STEP_MAX_GAP_MS = 240L
    const val HOLD_MIN_ELAPSED_MS = 350L
    const val BOUNDARY_MIN_ELAPSED_MS = 300L
    const val SELF_SNAP_SUPPRESS_MS = 220L
    const val TRAILING_REPEAT_MAX_GAP_MS = 240L
    const val TRAILING_GUARD_MS = 900L
  }
}

/**
 * Arms a lightweight STREAM_MUSIC volume broadcast observer strictly while music is playing
 * and pocket volume-hold skip is enabled. Unregisters immediately on pause or service stop.
 */
internal class ScreenOffVolumeSkipDetector(
  private val onSkipNext: () -> Unit,
  private val onSkipPrevious: () -> Unit,
) {
  private val lock = Any()
  private val machine = VolumeHoldSkipMachine()
  private var receiver: BroadcastReceiver? = null
  private var registeredContext: Context? = null

  @Volatile private var enabled: Boolean = true
  @Volatile private var playing: Boolean = false

  fun setEnabled(ctx: Context?, nextEnabled: Boolean) {
    enabled = nextEnabled
    syncRegistration(ctx)
  }

  fun setPlaying(ctx: Context?, isPlaying: Boolean) {
    playing = isPlaying
    syncRegistration(ctx)
  }

  fun release() {
    synchronized(lock) {
      unregisterLocked()
      machine.reset()
    }
  }

  private fun syncRegistration(ctx: Context?) {
    synchronized(lock) {
      if (!enabled || !playing) {
        unregisterLocked()
        machine.reset()
        return
      }
      if (receiver != null) return
      val appCtx = ctx?.applicationContext ?: return
      val br = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
          if (intent?.action != ACTION_VOLUME_CHANGED) return
          val stream = intent.getIntExtra(EXTRA_VOLUME_STREAM_TYPE, -1)
          if (stream != AudioManager.STREAM_MUSIC) return
          val newVol = intent.getIntExtra(EXTRA_VOLUME_STREAM_VALUE, -1)
          val prevVol = intent.getIntExtra(EXTRA_PREV_VOLUME_STREAM_VALUE, -1)
          if (newVol < 0 || prevVol < 0) return

          val targetCtx = context?.applicationContext ?: registeredContext ?: return
          val am = targetCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
          val pm = targetCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
          val maxVol = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
          val interactive = pm?.isInteractive == true
          val now = SystemClock.uptimeMillis()

          val decision = synchronized(lock) {
            machine.onVolumeChanged(
              prevVol = prevVol,
              newVol = newVol,
              maxVol = maxVol,
              uptimeMs = now,
              enabled = enabled,
              isPlaying = playing,
              isScreenInteractive = interactive,
            )
          }

          when (decision.action) {
            VolumeHoldSkipMachine.ActionKind.NONE -> return
            VolumeHoldSkipMachine.ActionKind.SNAP_BACK_ONLY -> {
              decision.restoreVolume?.let { restore ->
                runCatching { am.setStreamVolume(AudioManager.STREAM_MUSIC, restore, 0) }
              }
            }
            VolumeHoldSkipMachine.ActionKind.SKIP_NEXT -> {
              decision.restoreVolume?.let { restore ->
                runCatching { am.setStreamVolume(AudioManager.STREAM_MUSIC, restore, 0) }
              }
              pulsePocketHaptic(targetCtx)
              onSkipNext()
            }
            VolumeHoldSkipMachine.ActionKind.SKIP_PREVIOUS -> {
              decision.restoreVolume?.let { restore ->
                runCatching { am.setStreamVolume(AudioManager.STREAM_MUSIC, restore, 0) }
              }
              pulsePocketHaptic(targetCtx)
              onSkipPrevious()
            }
          }
        }
      }

      val filter = IntentFilter(ACTION_VOLUME_CHANGED)
      val registered = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          appCtx.registerReceiver(br, filter, Context.RECEIVER_EXPORTED)
        } else {
          appCtx.registerReceiver(br, filter)
        }
        true
      }.getOrDefault(false)

      if (registered) {
        receiver = br
        registeredContext = appCtx
      }
    }
  }

  private fun unregisterLocked() {
    val br = receiver ?: return
    receiver = null
    val ctx = registeredContext
    registeredContext = null
    if (ctx != null) {
      runCatching { ctx.unregisterReceiver(br) }
    }
  }

  private fun pulsePocketHaptic(ctx: Context) {
    runCatching {
      val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
      } ?: return
      if (!vibrator.hasVibrator()) return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        vibrator.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_HEAVY_CLICK))
      } else {
        vibrator.vibrate(VibrationEffect.createOneShot(35L, VibrationEffect.DEFAULT_AMPLITUDE))
      }
    }
  }

  companion object {
    private const val ACTION_VOLUME_CHANGED = "android.media.VOLUME_CHANGED_ACTION"
    private const val EXTRA_VOLUME_STREAM_TYPE = "android.media.EXTRA_VOLUME_STREAM_TYPE"
    private const val EXTRA_VOLUME_STREAM_VALUE = "android.media.EXTRA_VOLUME_STREAM_VALUE"
    private const val EXTRA_PREV_VOLUME_STREAM_VALUE = "android.media.EXTRA_PREV_VOLUME_STREAM_VALUE"
  }
}
