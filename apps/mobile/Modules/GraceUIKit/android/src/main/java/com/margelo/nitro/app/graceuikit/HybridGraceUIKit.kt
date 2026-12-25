package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Choreographer
import android.view.HapticFeedbackConstants
import android.view.inputmethod.InputMethodManager
import android.widget.Toast
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.AndroidHost
import java.lang.ref.WeakReference

class HybridGraceUIKit : HybridGraceUIKitSpec() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var nextSpringId = 1
  private val activeSprings = LinkedHashMap<Int, Choreographer.FrameCallback>()
  @Volatile private var backGestureListener: Callback<(String, Double, String, Double) -> Unit>? = null
  private var registeredBackActivityRef: WeakReference<ComponentActivity>? = null
  @Volatile private var backGestureInProgress: Boolean = false
  private val backCallback = object : OnBackPressedCallback(false) {
    private var initialTouchY: Float? = null
    private var lastSwipeEdge = "left"

    override fun handleOnBackStarted(backEvent: BackEventCompat) {
      backGestureInProgress = true
      initialTouchY = backEvent.touchY
      lastSwipeEdge = if (backEvent.swipeEdge == BackEventCompat.EDGE_RIGHT) "right" else "left"
      backGestureListener?.callAndForget("start", 0.0, lastSwipeEdge, 0.0)
    }

    override fun handleOnBackProgressed(backEvent: BackEventCompat) {
      backGestureInProgress = true
      lastSwipeEdge = if (backEvent.swipeEdge == BackEventCompat.EDGE_RIGHT) "right" else "left"
      val density = AndroidHost.context.resources.displayMetrics.density
      val offsetYDp = initialTouchY?.let { ((backEvent.touchY - it) / density).toDouble() } ?: 0.0
      backGestureListener?.callAndForget("progress", backEvent.progress.toDouble(), lastSwipeEdge, offsetYDp)
    }

    override fun handleOnBackPressed() {
      backGestureInProgress = false
      initialTouchY = null
      backGestureListener?.callAndForget("commit", 1.0, lastSwipeEdge, 0.0)
      syncBackCallbackRegistration()
    }

    override fun handleOnBackCancelled() {
      backGestureInProgress = false
      initialTouchY = null
      backGestureListener?.callAndForget("cancel", 0.0, lastSwipeEdge, 0.0)
      syncBackCallbackRegistration()
    }
  }

  private fun syncBackCallbackRegistration() {
    val activity = runCatching { AndroidHost.activity as? ComponentActivity }.getOrNull() ?: return
    if (activity.isDestroyed || activity.isFinishing) return
    val enabled = backGestureListener != null
    // Never toggle or re-order callback mid-gesture on a prolonged hold; wait until commit/cancel settles.
    if (backGestureInProgress) return
    if (enabled) {
      HybridNavigationBarItems.dismissAllActiveSearches()
      // Re-add on enable so Now Playing always sits above any stack or toolbar search callback (LIFO).
      backCallback.remove()
      activity.onBackPressedDispatcher.addCallback(activity, backCallback)
      registeredBackActivityRef = WeakReference(activity)
    }
    if (backCallback.isEnabled != enabled) {
      backCallback.isEnabled = enabled
    }
  }

  override fun setAndroidNavigationStyle(configJson: String) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull()
      AndroidNavigationChrome.applyNavigationConfig(configJson, activity)
      GraceUIKitHelpers.applyPaletteFromConfigJson(configJson)
    }
  }

  override fun setAppearanceMode(mode: String) {
    GraceUIKitHelpers.setAppearanceOverride(mode)
  }

  override fun isSystemDark(): Boolean = GraceUIKitHelpers.isSystemDark()

  override fun copyText(text: String) {
    mainHandler.post {
      val context = runCatching { AndroidHost.context }.getOrNull() ?: return@post
      val clipboard = context.getSystemService(ClipboardManager::class.java)
      if (clipboard == null) {
        Log.w("GraceUIKit", "Clipboard copy skipped: clipboard service unavailable")
        return@post
      }
      runCatching {
        clipboard.setPrimaryClip(ClipData.newPlainText("Grace", text))
        Toast.makeText(context, "Copied", Toast.LENGTH_SHORT).show()
      }.onFailure { Log.w("GraceUIKit", "Clipboard copy failed", it) }
    }
  }

  override fun setOnAppearanceChange(listener: Callback<(dark: Boolean) -> Unit>?) {
    GraceUIKitHelpers.setJsAppearanceListener(listener)
  }

  override fun areAnimatorsEnabled(): Boolean = ValueAnimator.areAnimatorsEnabled()

  override fun dismissKeyboard() {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      val focused =
        HybridModalScreen.activeDialogFocus()
          ?: activity.currentFocus
          ?: activity.window?.decorView
      val imm = activity.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
      if (focused != null) {
        imm?.hideSoftInputFromWindow(focused.windowToken, 0)
        focused.clearFocus()
      }
    }
  }

  override fun haptic(kind: String) {
    mainHandler.post {
      val root = runCatching { AndroidHost.activity.window?.decorView }.getOrNull() ?: return@post
      val code = when (kind) {
        "confirm" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY
        "longPress" -> HapticFeedbackConstants.LONG_PRESS
        "tick" -> HapticFeedbackConstants.CLOCK_TICK
        else -> HapticFeedbackConstants.CONTEXT_CLICK
      }
      root.performHapticFeedback(code)
    }
  }

  override fun setBackGestureHandler(
    enabled: Boolean,
    onEvent: Callback<(String, Double, String, Double) -> Unit>?,
  ) {
    backGestureListener = if (enabled) onEvent else null
    GraceUIKitHelpers.setBackGestureRegistrar(
      if (enabled && onEvent != null) {
        { syncBackCallbackRegistration() }
      } else {
        null
      },
    )
    mainHandler.post {
      syncBackCallbackRegistration()
    }
  }

  override fun showMenu(
    title: String,
    items: Array<GraceMenuItem>,
    onSelect: Callback<(id: String) -> Unit>,
  ) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      GraceMenu.showFloating(activity, items.toList(), title) { id ->
        onSelect.callAndForget(id)
      }
    }
  }

  override fun startSpring(
    from: Double,
    to: Double,
    initialVelocity: Double,
    stiffness: Double,
    dampingRatio: Double,
    onFrame: Callback<(value: Double) -> Unit>,
    onComplete: Callback<() -> Unit>?,
  ): Double {
    val id = nextSpringId++
    mainHandler.post {
      if (!areAnimatorsEnabled()) {
        onFrame.callAndForget(to)
        onComplete?.callAndForget()
        return@post
      }
      val spring = SpringScalar(
        initial = from.toFloat(),
        stiffness = stiffness.toFloat().coerceAtLeast(10f),
        dampingRatio = dampingRatio.toFloat().coerceAtLeast(0.1f),
        threshold = 0.001f,
      ).apply {
        target = to.toFloat()
        velocity = initialVelocity.toFloat()
      }
      var lastNanos = 0L
      val choreographer = Choreographer.getInstance()
      val cb = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
          if (!activeSprings.containsKey(id)) return
          val dt = if (lastNanos == 0L) 0.016f else ((frameTimeNanos - lastNanos) / 1_000_000_000f).coerceIn(0.001f, 0.05f)
          lastNanos = frameTimeNanos
          val running = spring.step(dt)
          onFrame.callAndForget(spring.value.toDouble())
          if (running && activeSprings.containsKey(id)) {
            choreographer.postFrameCallback(this)
          } else {
            activeSprings.remove(id)
            onComplete?.callAndForget()
          }
        }
      }
      activeSprings[id] = cb
      choreographer.postFrameCallback(cb)
    }
    return id.toDouble()
  }

  override fun stopSpring(id: Double) {
    val key = id.toInt()
    mainHandler.post {
      val cb = activeSprings.remove(key) ?: return@post
      Choreographer.getInstance().removeFrameCallback(cb)
    }
  }

  companion object : HybridGraceUIKitSpec.Companion {
    override fun constructor(): HybridGraceUIKit = HybridGraceUIKit()
  }
}
