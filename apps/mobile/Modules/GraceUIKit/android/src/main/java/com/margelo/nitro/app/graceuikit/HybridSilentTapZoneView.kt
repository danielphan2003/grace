package com.margelo.nitro.app.graceuikit

import android.content.Context
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.hypot

class HybridSilentTapZoneView
private constructor(
  private val zone: SilentTapZone,
  override val nativeState: ViewState,
) : HybridSilentTapZoneViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  override var enabled: Boolean by zone::tapsEnabled
  override var sideFraction: Double by zone::sideFraction

  override fun setOnLeftTap(listener: Callback<() -> Unit>?) {
    zone.onLeftTap = listener
  }

  override fun setOnRightTap(listener: Callback<() -> Unit>?) {
    zone.onRightTap = listener
  }

  companion object : HybridSilentTapZoneViewSpec.Companion {
    override fun constructor(): HybridSilentTapZoneView {
      val zone = SilentTapZone(AndroidHost.context)
      return HybridSilentTapZoneView(zone, ViewState(zone))
    }
  }
}

private class SilentTapZone(context: Context) : View(context) {
  var tapsEnabled = true
    set(value) {
      field = value
      if (!value) resetGestureState()
    }
  var sideFraction = 0.35
  var onLeftTap: Callback<() -> Unit>? = null
  var onRightTap: Callback<() -> Unit>? = null
  private val viewConfig = ViewConfiguration.get(context)
  private val slop = viewConfig.scaledTouchSlop
  private val doubleTapSlop = viewConfig.scaledDoubleTapSlop.toFloat()
  private val doubleTapTimeoutMs = ViewConfiguration.getDoubleTapTimeout().toLong().coerceIn(250L, 400L)
  private val comboTimeoutMs = 650L
  private var downX = 0f
  private var downY = 0f
  private var leftSide: Boolean? = null
  private var lastTapTimeMs = -1L
  private var lastTapLeftSide: Boolean? = null
  private var lastTapX = 0f
  private var lastTapY = 0f
  private var seekComboActive = false

  init {
    background = null
    foreground = null
    isClickable = false
    isLongClickable = false
    isFocusable = false
    isFocusableInTouchMode = false
    defaultFocusHighlightEnabled = false
    setOnHoverListener { _, _ -> false }
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  private fun resetGestureState() {
    leftSide = null
    lastTapTimeMs = -1L
    lastTapLeftSide = null
    seekComboActive = false
  }

  // NitroViewGroup dispatches to its pan recognizers before the child. Leave interception
  // enabled and abandon this tap at the same radial slop as HybridPanGestureRecognizer.
  // Require a deliberate double-tap on the same side before seeking, then allow rapid
  // same-side follow-up taps to stack +/-10s until the combo window expires.
  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!tapsEnabled || !isEnabled) return false
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      downX = event.x
      downY = event.y
      val zoneWidth = width * sideFraction.coerceIn(0.0, 0.5).toFloat()
      leftSide = when {
        downX <= zoneWidth -> true
        downX >= width - zoneWidth -> false
        else -> null
      }
      if (leftSide == null) {
        lastTapTimeMs = -1L
        lastTapLeftSide = null
        seekComboActive = false
        return false
      }
      return true
    }
    val onLeft = leftSide ?: return false
    if (event.pointerCount != 1 || event.actionMasked == MotionEvent.ACTION_CANCEL ||
      event.eventTime - event.downTime >= 260L || hypot(event.x - downX, event.y - downY) >= slop
    ) {
      resetGestureState()
    } else if (event.actionMasked == MotionEvent.ACTION_UP) {
      leftSide = null
      val now = event.eventTime
      val sameSide = lastTapLeftSide == onLeft && lastTapTimeMs >= 0L
      val elapsed = now - lastTapTimeMs
      val withinDoubleTapSlop = hypot(event.x - lastTapX, event.y - lastTapY) <= doubleTapSlop
      val shouldFire = when {
        seekComboActive && sameSide && elapsed in 0L..comboTimeoutMs -> true
        !seekComboActive && sameSide && elapsed in 0L..doubleTapTimeoutMs && withinDoubleTapSlop -> {
          seekComboActive = true
          true
        }
        else -> {
          seekComboActive = false
          false
        }
      }
      lastTapTimeMs = now
      lastTapLeftSide = onLeft
      lastTapX = event.x
      lastTapY = event.y
      if (shouldFire) {
        (if (onLeft) onLeftTap else onRightTap)?.callAndForget()
      }
    }
    return true
  }
}
