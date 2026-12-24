package com.margelo.nitro.app.graceuikit

import android.content.Context
import android.view.MotionEvent
import android.view.ViewConfiguration
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs

/**
 * Wraps pressable rows, cards, and custom buttons with a shared spring press-scale so every
 * custom touch target matches stock M3E motion. Watches touches without consuming them so the
 * renderer's gesture recognizers still handle taps and long presses.
 */
class HybridGracePressView private constructor(
  private val host: GracePressHost,
  override val nativeState: ViewState,
) : HybridGracePressViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  override var pressScale: Double = 0.98
    set(value) {
      field = value.coerceIn(0.8, 1.0)
      host.pressScale = field
    }

  companion object : HybridGracePressViewSpec.Companion {
    override fun constructor(): HybridGracePressView {
      val host = GracePressHost(AndroidHost.context)
      return HybridGracePressView(host, ViewState(host))
    }
  }
}

private class GracePressHost(context: Context) : NitroViewGroup(context) {
  private val press = GraceGlassPress(this, -0.02f) { }
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
  private var downX = 0f
  private var downY = 0f
  private var tracking = false

  var pressScale: Double = 0.98
    set(value) {
      field = value
      press.swell = (value - 1.0).toFloat()
    }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    val handled = super.dispatchTouchEvent(event)
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.rawX
        downY = event.rawY
        tracking = handled
        if (handled) press.setPressed(true)
      }
      MotionEvent.ACTION_MOVE -> {
        if (tracking && (abs(event.rawX - downX) > touchSlop || abs(event.rawY - downY) > touchSlop)) {
          tracking = false
          press.setPressed(false, cancelled = true)
        }
      }
      MotionEvent.ACTION_UP -> {
        tracking = false
        press.setPressed(false)
      }
      MotionEvent.ACTION_CANCEL -> {
        tracking = false
        press.setPressed(false, cancelled = true)
      }
    }
    return handled
  }

  override fun onDetachedFromWindow() {
    tracking = false
    press.reset()
    super.onDetachedFromWindow()
  }
}
