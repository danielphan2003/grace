package com.margelo.nitro.app.graceaudio

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.DeviceInfo
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Media3 ForwardingPlayer wrapper that temporarily switches the MediaSession to
 * PLAYBACK_TYPE_REMOTE (relative VolumeProvider) strictly while audio is active,
 * pocket volume-skip is enabled, and the screen is OFF. Restores PLAYBACK_TYPE_LOCAL
 * immediately when the screen turns on, playback pauses, or the feature is disabled.
 */
@OptIn(UnstableApi::class)
internal class ScreenOffVolumeForwardingPlayer(
  player: Player,
  private val onRemoteVolumeAdjust: (direction: Int) -> Unit,
  private val onRemoteMuteChange: (muted: Boolean) -> Unit,
) : ForwardingPlayer(player) {
  private val directListeners = CopyOnWriteArraySet<Player.Listener>()
  private var remoteVolumeArmed: Boolean = false

  fun setRemoteVolumeArmed(armed: Boolean) {
    if (remoteVolumeArmed == armed) return
    remoteVolumeArmed = armed
    val commands = availableCommands
    val info = deviceInfo
    for (listener in directListeners) {
      listener.onAvailableCommandsChanged(commands)
      listener.onDeviceInfoChanged(info)
    }
  }

  override fun addListener(listener: Player.Listener) {
    directListeners.add(listener)
    super.addListener(listener)
  }

  override fun removeListener(listener: Player.Listener) {
    directListeners.remove(listener)
    super.removeListener(listener)
  }

  override fun getMediaMetadata(): MediaMetadata {
    val base = super.getMediaMetadata()
    if (base.artworkUri != null && base.artworkData != null) {
      return base.buildUpon().setArtworkData(null, null).build()
    }
    return base
  }

  override fun getDeviceInfo(): DeviceInfo {
    if (!remoteVolumeArmed) return super.getDeviceInfo()
    return REMOTE_DEVICE_INFO
  }

  override fun getDeviceVolume(): Int {
    if (!remoteVolumeArmed) return super.getDeviceVolume()
    return VIRTUAL_VOLUME_MID
  }

  override fun isDeviceMuted(): Boolean {
    if (!remoteVolumeArmed) return super.isDeviceMuted()
    return false
  }

  override fun getAvailableCommands(): Player.Commands {
    val base = super.getAvailableCommands()
    if (!remoteVolumeArmed) return base
    return base.buildUpon()
      .add(Player.COMMAND_GET_DEVICE_VOLUME)
      .add(Player.COMMAND_ADJUST_DEVICE_VOLUME)
      .add(Player.COMMAND_ADJUST_DEVICE_VOLUME_WITH_FLAGS)
      .remove(Player.COMMAND_SET_DEVICE_VOLUME)
      .remove(Player.COMMAND_SET_DEVICE_VOLUME_WITH_FLAGS)
      .build()
  }

  override fun isCommandAvailable(command: Int): Boolean {
    if (remoteVolumeArmed) {
      when (command) {
        Player.COMMAND_GET_DEVICE_VOLUME,
        Player.COMMAND_ADJUST_DEVICE_VOLUME,
        Player.COMMAND_ADJUST_DEVICE_VOLUME_WITH_FLAGS,
        -> return true
        Player.COMMAND_SET_DEVICE_VOLUME,
        Player.COMMAND_SET_DEVICE_VOLUME_WITH_FLAGS,
        -> return false
      }
    }
    return super.isCommandAvailable(command)
  }

  @Deprecated("Deprecated in Player")
  override fun increaseDeviceVolume() {
    if (remoteVolumeArmed) {
      onRemoteVolumeAdjust(1)
    } else {
      super.increaseDeviceVolume()
    }
  }

  override fun increaseDeviceVolume(flags: Int) {
    if (remoteVolumeArmed) {
      onRemoteVolumeAdjust(1)
    } else {
      super.increaseDeviceVolume(flags)
    }
  }

  @Deprecated("Deprecated in Player")
  override fun decreaseDeviceVolume() {
    if (remoteVolumeArmed) {
      onRemoteVolumeAdjust(-1)
    } else {
      super.decreaseDeviceVolume()
    }
  }

  override fun decreaseDeviceVolume(flags: Int) {
    if (remoteVolumeArmed) {
      onRemoteVolumeAdjust(-1)
    } else {
      super.decreaseDeviceVolume(flags)
    }
  }

  @Deprecated("Deprecated in Player")
  override fun setDeviceMuted(muted: Boolean) {
    if (remoteVolumeArmed) {
      onRemoteMuteChange(muted)
    } else {
      super.setDeviceMuted(muted)
    }
  }

  override fun setDeviceMuted(muted: Boolean, flags: Int) {
    if (remoteVolumeArmed) {
      onRemoteMuteChange(muted)
    } else {
      super.setDeviceMuted(muted, flags)
    }
  }

  companion object {
    private const val VIRTUAL_VOLUME_MAX = 100
    private const val VIRTUAL_VOLUME_MID = 50
    private val REMOTE_DEVICE_INFO: DeviceInfo =
      DeviceInfo.Builder(DeviceInfo.PLAYBACK_TYPE_REMOTE)
        .setMinVolume(0)
        .setMaxVolume(VIRTUAL_VOLUME_MAX)
        .build()
  }
}

/**
 * Coordinates screen state tracking (ACTION_SCREEN_OFF / ACTION_SCREEN_ON),
 * MediaSession VolumeProvider arming, single-tap volume passthrough, and
 * screen-off hold-to-skip with zero extra background services or permissions.
 */
@OptIn(UnstableApi::class)
internal class ScreenOffVolumeSkipDetector(
  private val onSkipNext: () -> Unit,
  private val onSkipPrevious: () -> Unit,
) {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val machine = VolumeHoldSkipMachine()

  private var forwardingPlayer: ScreenOffVolumeForwardingPlayer? = null
  private var screenReceiver: BroadcastReceiver? = null
  private var registeredContext: Context? = null
  private var flushRunnable: Runnable? = null

  private var enabled: Boolean = true
  private var playbackActive: Boolean = false
  private var screenInteractive: Boolean = true
  private var armed: Boolean = false

  fun attachPlayer(ctx: Context?, player: ScreenOffVolumeForwardingPlayer) {
    runOnMain {
      forwardingPlayer = player
      syncOnMain(ctx, reason = "attachPlayer")
    }
  }

  fun setEnabled(ctx: Context?, nextEnabled: Boolean) {
    runOnMain {
      enabled = nextEnabled
      syncOnMain(ctx, reason = "setEnabled($nextEnabled)")
    }
  }

  fun setPlaybackActive(ctx: Context?, active: Boolean) {
    runOnMain {
      playbackActive = active
      syncOnMain(ctx, reason = "setPlaybackActive($active)")
    }
  }

  fun sync(ctx: Context?) {
    runOnMain {
      syncOnMain(ctx, reason = "sync")
    }
  }

  fun onRemoteVolumeAdjust(ctx: Context?, direction: Int) {
    runOnMain {
      val targetCtx = ctx?.applicationContext ?: registeredContext
      val now = SystemClock.uptimeMillis()
      val pmInteractive = isScreenInteractive(targetCtx)
      if (pmInteractive && armed) {
        screenInteractive = true
        disarmOnMain(targetCtx, flushPending = true, reason = "interactiveOnAdjust")
        applyStreamVolumeSteps(targetCtx, direction, 1)
        return@runOnMain
      }
      Log.d(TAG, "onRemoteVolumeAdjust dir=$direction armed=$armed uptime=$now")
      val decision = machine.onVolumeAdjust(direction, now, armed)
      applyDecisionOnMain(targetCtx, decision)
    }
  }

  fun onRemoteMuteChange(ctx: Context?, muted: Boolean) {
    runOnMain {
      val targetCtx = ctx?.applicationContext ?: registeredContext ?: return@runOnMain
      val am = targetCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return@runOnMain
      val adjust = if (muted) AudioManager.ADJUST_MUTE else AudioManager.ADJUST_UNMUTE
      runCatching { am.adjustStreamVolume(AudioManager.STREAM_MUSIC, adjust, 0) }
    }
  }

  fun release() {
    runOnMain {
      disarmOnMain(registeredContext, flushPending = false, reason = "release")
      unregisterScreenReceiverOnMain()
      forwardingPlayer = null
      playbackActive = false
    }
  }

  private fun syncOnMain(ctx: Context?, reason: String) {
    val appCtx = ctx?.applicationContext ?: registeredContext
    val shouldListenScreen = enabled && playbackActive && forwardingPlayer != null
    if (!shouldListenScreen) {
      disarmOnMain(appCtx, flushPending = true, reason = reason)
      unregisterScreenReceiverOnMain()
      return
    }

    if (appCtx != null) {
      ensureScreenReceiverRegisteredOnMain(appCtx)
      screenInteractive = isScreenInteractive(appCtx)
    }

    val shouldArm = enabled && playbackActive && !screenInteractive && forwardingPlayer != null
    if (shouldArm) {
      if (!armed) {
        armed = true
        machine.reset()
        cancelFlushTimerOnMain()
        forwardingPlayer?.setRemoteVolumeArmed(true)
        Log.d(TAG, "armed=true reason=$reason")
      }
    } else {
      disarmOnMain(appCtx, flushPending = true, reason = reason)
    }
  }

  private fun disarmOnMain(ctx: Context?, flushPending: Boolean, reason: String) {
    val wasArmed = armed
    armed = false
    cancelFlushTimerOnMain()
    val pendingDecision = if (flushPending) {
      machine.flushAndReset()
    } else {
      machine.reset()
      VolumeHoldSkipMachine.Decision(VolumeHoldSkipMachine.ActionKind.NONE)
    }
    forwardingPlayer?.setRemoteVolumeArmed(false)
    if (pendingDecision.action == VolumeHoldSkipMachine.ActionKind.ADJUST_VOLUME) {
      applyStreamVolumeSteps(ctx, pendingDecision.volumeDirection, pendingDecision.volumeSteps)
    }
    if (wasArmed) {
      Log.d(TAG, "armed=false reason=$reason")
    }
  }

  private fun applyDecisionOnMain(ctx: Context?, decision: VolumeHoldSkipMachine.Decision) {
    if (decision.cancelFlushTimer) {
      cancelFlushTimerOnMain()
    }
    decision.scheduleFlushInMs?.let { delayMs ->
      scheduleFlushTimerOnMain(ctx, delayMs)
    }
    when (decision.action) {
      VolumeHoldSkipMachine.ActionKind.NONE -> Unit
      VolumeHoldSkipMachine.ActionKind.ADJUST_VOLUME -> {
        Log.d(TAG, "adjustVolume dir=${decision.volumeDirection} steps=${decision.volumeSteps}")
        applyStreamVolumeSteps(ctx, decision.volumeDirection, decision.volumeSteps)
      }
      VolumeHoldSkipMachine.ActionKind.SKIP_NEXT -> {
        Log.d(TAG, "skip action=SKIP_NEXT")
        ctx?.let { pulsePocketHaptic(it) }
        onSkipNext()
      }
      VolumeHoldSkipMachine.ActionKind.SKIP_PREVIOUS -> {
        Log.d(TAG, "skip action=SKIP_PREVIOUS")
        ctx?.let { pulsePocketHaptic(it) }
        onSkipPrevious()
      }
    }
  }

  private fun scheduleFlushTimerOnMain(ctx: Context?, delayMs: Long) {
    cancelFlushTimerOnMain()
    val runnable = Runnable {
      flushRunnable = null
      val decision = machine.onFlushTimeout(SystemClock.uptimeMillis())
      applyDecisionOnMain(ctx ?: registeredContext, decision)
    }
    flushRunnable = runnable
    mainHandler.postDelayed(runnable, delayMs)
  }

  private fun cancelFlushTimerOnMain() {
    flushRunnable?.let { mainHandler.removeCallbacks(it) }
    flushRunnable = null
  }

  private fun applyStreamVolumeSteps(ctx: Context?, direction: Int, steps: Int) {
    if (direction == 0 || steps <= 0) return
    val targetCtx = ctx?.applicationContext ?: registeredContext ?: return
    val am = targetCtx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    val adjustDir = if (direction > 0) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER
    repeat(steps) {
      runCatching { am.adjustStreamVolume(AudioManager.STREAM_MUSIC, adjustDir, 0) }
    }
  }

  private fun ensureScreenReceiverRegisteredOnMain(appCtx: Context) {
    if (screenReceiver != null) return
    val br = object : BroadcastReceiver() {
      override fun onReceive(context: Context?, intent: Intent?) {
        when (intent?.action) {
          Intent.ACTION_SCREEN_OFF -> {
            runOnMain {
              screenInteractive = false
              syncOnMain(context ?: registeredContext, reason = "ACTION_SCREEN_OFF")
            }
          }
          Intent.ACTION_SCREEN_ON -> {
            runOnMain {
              screenInteractive = true
              disarmOnMain(context ?: registeredContext, flushPending = true, reason = "ACTION_SCREEN_ON")
            }
          }
        }
      }
    }
    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_SCREEN_OFF)
      addAction(Intent.ACTION_SCREEN_ON)
    }
    val registered = runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        appCtx.registerReceiver(br, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        appCtx.registerReceiver(br, filter)
      }
      true
    }.getOrDefault(false)
    if (registered) {
      screenReceiver = br
      registeredContext = appCtx
    }
  }

  private fun unregisterScreenReceiverOnMain() {
    val br = screenReceiver ?: return
    screenReceiver = null
    val ctx = registeredContext
    registeredContext = null
    if (ctx != null) {
      runCatching { ctx.unregisterReceiver(br) }
    }
  }

  private fun isScreenInteractive(ctx: Context?): Boolean {
    val pm = ctx?.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
    return pm.isInteractive
  }

  private fun runOnMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      block()
    } else {
      mainHandler.post(block)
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
      if (!vibrator.hasVibrator()) {
        Log.d(TAG, "haptic=no_vibrator")
        return
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        val attrs = VibrationAttributes.Builder()
          .setUsage(VibrationAttributes.USAGE_HARDWARE_FEEDBACK)
          .build()
        vibrator.vibrate(
          VibrationEffect.createPredefined(VibrationEffect.EFFECT_HEAVY_CLICK),
          attrs,
        )
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        vibrator.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_HEAVY_CLICK))
      } else {
        vibrator.vibrate(VibrationEffect.createOneShot(35L, VibrationEffect.DEFAULT_AMPLITUDE))
      }
      Log.d(TAG, "haptic=dispatched")
    }
  }

  companion object {
    private const val TAG = "GraceVolumeSkip"
  }
}
