package com.margelo.nitro.app.graceuikit

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.WindowInsets
import android.widget.Button
import android.widget.ImageButton
import androidx.recyclerview.widget.RecyclerView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.core.callSync
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.hypot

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
      runCatching { provider.callSync() }
        .onFailure { Log.w("GraceUIKit", "Context menu item provider failed", it) }
        .getOrDefault(emptyArray())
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
      cancelPendingLongPress()
      longPressed = false
      movedBeyondSlop = false
    }
  var onLongPress: (() -> Boolean)? = null
  var onTap: (() -> Boolean)? = null

  private val density = resources.displayMetrics.density
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
  private val longPressSlop = touchSlop * 0.75f
  private val scrollShiftSlopPx = 3f * density
  private val longPressTimeout = maxOf(ViewConfiguration.getLongPressTimeout().toLong(), 450L)

  private var downX = 0f
  private var downY = 0f
  private var downRawX = 0f
  private var downRawY = 0f
  private var downWinX = 0
  private var downWinY = 0
  private val tempWinLoc = IntArray(2)
  private var activePointerId = MotionEvent.INVALID_POINTER_ID
  private var longPressArmed = false
  private var longPressed = false
  private var movedBeyondSlop = false
  private var scrollObserverAttached = false

  private val scrollChangedListener = ViewTreeObserver.OnScrollChangedListener {
    if (!longPressArmed) return@OnScrollChangedListener
    if (hasViewShiftedInWindow() || isAncestorScrolling()) {
      cancelPendingLongPress()
    }
  }

  private val triggerLongPress = Runnable {
    val wasArmed = longPressArmed
    cancelPendingLongPress()
    if (!wasArmed || opensOnTap) return@Runnable
    if (!isAttachedToWindow || !isShown || !hasWindowFocus()) return@Runnable
    if (hasViewShiftedInWindow() || isAncestorScrolling()) return@Runnable
    if (onLongPress?.invoke() == true) {
      longPressed = true
      sendCancelToChildren()
    }
  }

  private fun cancelPendingLongPress() {
    longPressArmed = false
    mainHandler.removeCallbacks(triggerLongPress)
    detachScrollObserver()
  }

  private fun attachScrollObserver() {
    if (scrollObserverAttached) return
    val vto = viewTreeObserver
    if (vto.isAlive) {
      vto.addOnScrollChangedListener(scrollChangedListener)
      scrollObserverAttached = true
    }
  }

  private fun detachScrollObserver() {
    if (!scrollObserverAttached) return
    val vto = viewTreeObserver
    if (vto.isAlive) {
      vto.removeOnScrollChangedListener(scrollChangedListener)
    }
    scrollObserverAttached = false
  }

  private fun hasViewShiftedInWindow(): Boolean {
    getLocationInWindow(tempWinLoc)
    val dx = (tempWinLoc[0] - downWinX).toFloat()
    val dy = (tempWinLoc[1] - downWinY).toFloat()
    return hypot(dx, dy) > scrollShiftSlopPx
  }

  private fun isAncestorScrolling(): Boolean {
    var current = parent
    while (current is View) {
      if (current is RecyclerView && current.scrollState != RecyclerView.SCROLL_STATE_IDLE) {
        return true
      }
      current = current.parent
    }
    return false
  }

  private fun isTouchInsideInteractiveButton(rawX: Float, rawY: Float): Boolean {
    fun hitButton(view: View): Boolean {
      if (view.visibility != View.VISIBLE || !view.isShown) return false
      view.getLocationOnScreen(tempWinLoc)
      val left = tempWinLoc[0].toFloat()
      val top = tempWinLoc[1].toFloat()
      if (rawX < left || rawX > left + view.width || rawY < top || rawY > top + view.height) {
        return false
      }
      if (view !== this && (view is Button || view is ImageButton)) {
        return true
      }
      if (view is ViewGroup) {
        for (i in view.childCount - 1 downTo 0) {
          if (hitButton(view.getChildAt(i))) return true
        }
      }
      return false
    }
    return hitButton(this)
  }

  private fun sendCancelToChildren() {
    val now = SystemClock.uptimeMillis()
    val cancel = MotionEvent.obtain(now, now, MotionEvent.ACTION_CANCEL, downX, downY, 0)
    super.dispatchTouchEvent(cancel)
    cancel.recycle()
  }

  private fun isInSystemGestureEdge(event: MotionEvent): Boolean {
    val fallbackPx = 28f * density
    val root = rootView
    val windowLeft: Float
    val windowWidth: Float
    if (root != null && root.width > 0) {
      root.getLocationOnScreen(tempWinLoc)
      windowLeft = tempWinLoc[0].toFloat()
      windowWidth = root.width.toFloat()
    } else {
      windowLeft = 0f
      windowWidth = resources.displayMetrics.widthPixels.toFloat()
    }
    val localX = event.rawX - windowLeft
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
    return localX <= leftEdge || localX >= windowWidth - rightEdge
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (opensOnTap) {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          movedBeyondSlop = false
          downX = event.x
          downY = event.y
          downRawX = event.rawX
          downRawY = event.rawY
          getLocationInWindow(tempWinLoc)
          downWinX = tempWinLoc[0]
          downWinY = tempWinLoc[1]
          super.dispatchTouchEvent(event)
          return true
        }
        MotionEvent.ACTION_MOVE -> {
          if (
            hypot(event.rawX - downRawX, event.rawY - downRawY) > touchSlop ||
            hasViewShiftedInWindow()
          ) {
            movedBeyondSlop = true
          }
          return super.dispatchTouchEvent(event)
        }
        MotionEvent.ACTION_UP -> {
          if (!movedBeyondSlop && !hasViewShiftedInWindow() && onTap?.invoke() == true) {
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
        cancelPendingLongPress()
        activePointerId = event.getPointerId(0)
        downX = event.x
        downY = event.y
        downRawX = event.rawX
        downRawY = event.rawY
        getLocationInWindow(tempWinLoc)
        downWinX = tempWinLoc[0]
        downWinY = tempWinLoc[1]
        if (
          !isInSystemGestureEdge(event) &&
          !isAncestorScrolling() &&
          !isTouchInsideInteractiveButton(event.rawX, event.rawY)
        ) {
          longPressArmed = true
          attachScrollObserver()
          mainHandler.postDelayed(triggerLongPress, longPressTimeout)
        }
      }
      MotionEvent.ACTION_MOVE -> {
        if (longPressArmed) {
          if (event.pointerCount > 1 || isAncestorScrolling() || hasViewShiftedInWindow()) {
            cancelPendingLongPress()
          } else {
            val idx = event.findPointerIndex(activePointerId)
            if (idx < 0 || hypot(event.rawX - downRawX, event.rawY - downRawY) > longPressSlop) {
              cancelPendingLongPress()
            }
          }
        }
      }
      MotionEvent.ACTION_POINTER_DOWN -> {
        cancelPendingLongPress()
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        activePointerId = MotionEvent.INVALID_POINTER_ID
        cancelPendingLongPress()
        if (longPressed) {
          longPressed = false
          return true
        }
      }
    }
    return super.dispatchTouchEvent(event)
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    if (visibility != View.VISIBLE) {
      cancelPendingLongPress()
    }
    super.onVisibilityChanged(changedView, visibility)
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    if (!hasWindowFocus) {
      cancelPendingLongPress()
    }
    super.onWindowFocusChanged(hasWindowFocus)
  }

  override fun onDetachedFromWindow() {
    cancelPendingLongPress()
    super.onDetachedFromWindow()
  }

  private companion object {
    val mainHandler = Handler(Looper.getMainLooper())
  }
}
