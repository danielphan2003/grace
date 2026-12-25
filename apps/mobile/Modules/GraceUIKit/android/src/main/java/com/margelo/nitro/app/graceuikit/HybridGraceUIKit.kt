package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.os.Build
import android.os.Handler
import android.os.Looper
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
import org.json.JSONObject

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
    val current = registeredBackActivityRef?.get()
    if (enabled) {
      HybridNavigationBarItems.dismissAllActiveSearches()
      // Re-add on enable so Now Playing always sits above any stack or toolbar search callback (LIFO).
      backCallback.remove()
      activity.onBackPressedDispatcher.addCallback(activity, backCallback)
      registeredBackActivityRef = WeakReference(activity)
    } else if (current !== activity) {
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
      val clipboard = context.getSystemService(ClipboardManager::class.java) ?: return@post
      runCatching {
        clipboard.setPrimaryClip(ClipData.newPlainText("Grace", text))
        Toast.makeText(context, "Copied", Toast.LENGTH_SHORT).show()
      }
    }
  }

  override fun setOnAppearanceChange(listener: Callback<(dark: Boolean) -> Unit>?) {
    GraceUIKitHelpers.setJsAppearanceListener(listener)
  }

  override fun isSystemColorsAvailable(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

  override fun getSystemColorPalettesJson(): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return ""
    val ctx = AndroidHost.context
    fun hex(resId: Int): String = String.format("#%06X", 0xFFFFFF and ctx.getColor(resId))
    fun blend(c1: Int, c2: Int, ratio: Float): String {
      val inv = 1f - ratio
      val r = (Color.red(c1) * inv + Color.red(c2) * ratio).toInt().coerceIn(0, 255)
      val g = (Color.green(c1) * inv + Color.green(c2) * ratio).toInt().coerceIn(0, 255)
      val b = (Color.blue(c1) * inv + Color.blue(c2) * ratio).toInt().coerceIn(0, 255)
      return String.format("#%02X%02X%02X", r, g, b)
    }

    fun tone(dark: Boolean): JSONObject {
      val n900 = ctx.getColor(android.R.color.system_neutral1_900)
      val n800 = ctx.getColor(android.R.color.system_neutral1_800)
      val n700 = ctx.getColor(android.R.color.system_neutral1_700)
      val n1000 = ctx.getColor(android.R.color.system_neutral1_1000)
      val n0 = ctx.getColor(android.R.color.system_neutral1_0)
      val n10 = ctx.getColor(android.R.color.system_neutral1_10)
      val n50 = ctx.getColor(android.R.color.system_neutral1_50)
      val n100 = ctx.getColor(android.R.color.system_neutral1_100)
      val n200 = ctx.getColor(android.R.color.system_neutral1_200)

      val obj = JSONObject()
      obj.put("primary", hex(if (dark) android.R.color.system_accent1_200 else android.R.color.system_accent1_600))
      obj.put("onPrimary", hex(if (dark) android.R.color.system_accent1_800 else android.R.color.system_accent1_0))
      obj.put("primaryContainer", hex(if (dark) android.R.color.system_accent1_700 else android.R.color.system_accent1_100))
      obj.put("onPrimaryContainer", hex(if (dark) android.R.color.system_accent1_100 else android.R.color.system_accent1_900))
      obj.put("secondary", hex(if (dark) android.R.color.system_accent2_200 else android.R.color.system_accent2_600))
      obj.put("onSecondary", hex(if (dark) android.R.color.system_accent2_800 else android.R.color.system_accent2_0))
      obj.put("secondaryContainer", hex(if (dark) android.R.color.system_accent2_700 else android.R.color.system_accent2_100))
      obj.put("onSecondaryContainer", hex(if (dark) android.R.color.system_accent2_100 else android.R.color.system_accent2_900))
      obj.put("tertiary", hex(if (dark) android.R.color.system_accent3_200 else android.R.color.system_accent3_600))
      obj.put("tertiaryContainer", hex(if (dark) android.R.color.system_accent3_700 else android.R.color.system_accent3_100))
      obj.put("onTertiaryContainer", hex(if (dark) android.R.color.system_accent3_100 else android.R.color.system_accent3_900))
      // Distinct M3E tonal surface steps so grouped cards, mini-player, and inputs separate cleanly.
      obj.put("surface", if (dark) blend(n1000, n900, 0.52f) else hex(android.R.color.system_neutral1_10))
      obj.put("onSurface", hex(if (dark) android.R.color.system_neutral1_100 else android.R.color.system_neutral1_900))
      obj.put("onSurfaceVariant", hex(if (dark) android.R.color.system_neutral2_200 else android.R.color.system_neutral2_700))
      obj.put("surfaceContainerLowest", hex(if (dark) android.R.color.system_neutral1_1000 else android.R.color.system_neutral1_0))
      obj.put("surfaceContainerLow", if (dark) blend(n1000, n900, 0.84f) else blend(n0, n50, 0.72f))
      obj.put("surfaceContainer", if (dark) blend(n900, n800, 0.28f) else blend(n50, n100, 0.45f))
      obj.put("surfaceContainerHigh", if (dark) blend(n900, n800, 0.66f) else blend(n50, n100, 0.90f))
      obj.put("surfaceContainerHighest", if (dark) blend(n800, n700, 0.45f) else blend(n100, n200, 0.65f))
      obj.put("outline", hex(if (dark) android.R.color.system_neutral2_400 else android.R.color.system_neutral2_500))
      obj.put("outlineVariant", hex(if (dark) android.R.color.system_neutral2_700 else android.R.color.system_neutral2_200))
      obj.put("error", if (dark) "#FFB4AB" else "#BA1A1A")
      obj.put("errorContainer", if (dark) "#93000A" else "#FFDAD6")
      obj.put("onErrorContainer", if (dark) "#FFDAD6" else "#410002")
      return obj
    }
    return JSONObject().apply {
      put("light", tone(dark = false))
      put("dark", tone(dark = true))
    }.toString()
  }

  override fun areAnimatorsEnabled(): Boolean =
    runCatching { ValueAnimator.areAnimatorsEnabled() }.getOrDefault(true)

  override fun dismissKeyboard() {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      val focused = activity.currentFocus ?: activity.window?.decorView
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
