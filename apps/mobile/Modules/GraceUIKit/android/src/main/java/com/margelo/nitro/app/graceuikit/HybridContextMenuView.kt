package com.margelo.nitro.app.graceuikit

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.WindowInsets
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.core.callSync
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs

class HybridContextMenuView
private constructor(
  private val host: ContextMenuHostView,
  override val nativeState: ViewState,
) : HybridContextMenuViewSpec(), NativeView, ViewOperations by nativeState {
  override var items: Array<GraceMenuItem> = emptyArray()
  override var menuTitle: String = ""
  override var opensOnTap: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      host.opensOnTap = value
    }
  override var menuGravity: String = "start"

  private var itemProvider: Callback<() -> Array<GraceMenuItem>>? = null
  private var onSelectListener: Callback<(id: String) -> Unit>? = null

  override fun setItemProvider(provider: Callback<() -> Array<GraceMenuItem>>?) {
    itemProvider = provider
  }

  override fun setOnSelect(listener: Callback<(id: String) -> Unit>?) {
    onSelectListener = listener
  }

  private fun resolveItems(): Array<GraceMenuItem> {
    val provider = itemProvider
    return if (provider != null) {
      runCatching { provider.callSync() }.getOrDefault(emptyArray())
    } else {
      items
    }
  }

  private fun showContextMenu(hapticCode: Int): Boolean {
    val entries = resolveItems()
    if (entries.isEmpty()) return false
    val gravity = if (menuGravity == "end") Gravity.END else Gravity.START
    GraceMenu.show(
      anchor = host,
      items = entries.toList(),
      title = menuTitle,
      gravity = gravity,
    ) { id ->
      onSelectListener?.callAndForget(id)
    } ?: return false
    host.performHapticFeedback(hapticCode)
    return true
  }

  init {
    nativeState.bind(this)
    host.onLongPress = { showContextMenu(HapticFeedbackConstants.LONG_PRESS) }
    host.onTap = { showContextMenu(HapticFeedbackConstants.CONTEXT_CLICK) }
  }

  companion object : HybridContextMenuViewSpec.Companion {
    override fun constructor(): HybridContextMenuView {
      val host = ContextMenuHostView(AndroidHost.context)
      return HybridContextMenuView(host, ViewState(host))
    }
  }
}

private class ContextMenuHostView(context: Context) : NitroViewGroup(context) {
  var opensOnTap: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      mainHandler.removeCallbacks(triggerLongPress)
      longPressed = false
      movedBeyondSlop = false
    }
  var onLongPress: (() -> Boolean)? = null
  var onTap: (() -> Boolean)? = null

  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private val longPressTimeout = ViewConfiguration.getLongPressTimeout().toLong()
  private var downX = 0f
  private var downY = 0f
  private var longPressed = false
  private var movedBeyondSlop = false

  private val triggerLongPress = Runnable {
    if (!opensOnTap && onLongPress?.invoke() == true) {
      longPressed = true
      sendCancelToChildren()
    }
  }

  private fun sendCancelToChildren() {
    val now = SystemClock.uptimeMillis()
    val cancel = MotionEvent.obtain(now, now, MotionEvent.ACTION_CANCEL, downX, downY, 0)
    super.dispatchTouchEvent(cancel)
    cancel.recycle()
  }

  private fun isInSystemGestureEdge(event: MotionEvent): Boolean {
    val fallbackPx = 28f * resources.displayMetrics.density
    val screenWidth = (rootView?.width?.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels).toFloat()
    val insets = rootWindowInsets
    val leftEdge: Float
    val rightEdge: Float
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && insets != null) {
      val sys = insets.getInsets(WindowInsets.Type.systemGestures())
      leftEdge = maxOf(sys.left.toFloat(), fallbackPx)
      rightEdge = maxOf(sys.right.toFloat(), fallbackPx)
    } else {
      leftEdge = fallbackPx
      rightEdge = fallbackPx
    }
    return event.rawX <= leftEdge || event.rawX >= screenWidth - rightEdge
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (opensOnTap) {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          movedBeyondSlop = false
          downX = event.x
          downY = event.y
          super.dispatchTouchEvent(event)
          return true
        }
        MotionEvent.ACTION_MOVE -> {
          if (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop) {
            movedBeyondSlop = true
          }
          return super.dispatchTouchEvent(event)
        }
        MotionEvent.ACTION_UP -> {
          if (!movedBeyondSlop && onTap?.invoke() == true) {
            sendCancelToChildren()
            return true
          }
          return super.dispatchTouchEvent(event)
        }
        MotionEvent.ACTION_CANCEL -> {
          movedBeyondSlop = false
          return super.dispatchTouchEvent(event)
        }
      }
      return super.dispatchTouchEvent(event)
    }

    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        longPressed = false
        downX = event.x
        downY = event.y
        mainHandler.removeCallbacks(triggerLongPress)
        if (!isInSystemGestureEdge(event)) {
          mainHandler.postDelayed(triggerLongPress, longPressTimeout)
        }
      }
      MotionEvent.ACTION_MOVE -> {
        if (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop) {
          mainHandler.removeCallbacks(triggerLongPress)
        }
      }
      MotionEvent.ACTION_POINTER_DOWN -> {
        mainHandler.removeCallbacks(triggerLongPress)
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        mainHandler.removeCallbacks(triggerLongPress)
        if (longPressed) {
          longPressed = false
          return true
        }
      }
    }
    return super.dispatchTouchEvent(event)
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    if (!hasWindowFocus) {
      mainHandler.removeCallbacks(triggerLongPress)
    }
    super.onWindowFocusChanged(hasWindowFocus)
  }

  override fun onDetachedFromWindow() {
    mainHandler.removeCallbacks(triggerLongPress)
    super.onDetachedFromWindow()
  }

  private companion object {
    val mainHandler = Handler(Looper.getMainLooper())
  }
}
