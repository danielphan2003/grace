package com.margelo.nitro.app.graceuikit

import android.app.Dialog
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.ContextThemeWrapper
import android.view.View
import android.view.Window
import android.view.WindowManager
import androidx.core.content.res.ResourcesCompat
import androidx.core.view.WindowCompat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.LayoutNode
import com.margelo.nitro.renderer.TextInputColors
import com.margelo.nitro.renderer.TextInputTheme
import java.lang.ref.WeakReference
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.math.ceil
import kotlin.math.roundToInt
import org.json.JSONObject

interface ThemeRefreshable {
  fun refreshTheme()
}

data class ActivePalette(
  val dark: Boolean,
  val primary: Int,
  val onPrimary: Int,
  val primaryContainer: Int,
  val onPrimaryContainer: Int,
  val secondaryContainer: Int,
  val onSecondaryContainer: Int,
  val surface: Int,
  val surfaceContainerLow: Int,
  val surfaceContainerHigh: Int,
  val onSurface: Int,
  val onSurfaceVariant: Int,
  val outline: Int,
  val outlineVariant: Int,
  val error: Int,
)

object GraceUIKitHelpers {
  private val mainHandler = Handler(Looper.getMainLooper())
  @Volatile private var appContext: Context? = null
  @Volatile private var cachedIconFont: Typeface? = null
  @Volatile private var appearanceOverride: String = "system"
  @Volatile private var systemNight: Boolean = false
  @Volatile private var systemNightInitialized: Boolean = false
  @Volatile var themeGeneration: Int = 1
    private set
  @Volatile var paletteGeneration: Int = 1
    private set
  @Volatile var activePalette: ActivePalette? = null
    private set

  private val listeners = CopyOnWriteArrayList<WeakReference<ThemeRefreshable>>()
  @Volatile private var jsAppearanceListener: Callback<(dark: Boolean) -> Unit>? = null
  @Volatile private var backGestureRegistrar: (() -> Unit)? = null
  @Volatile private var activeMenuDialog: WeakReference<Dialog>? = null
  @Volatile private var clearActiveMenuCallback: (() -> Unit)? = null

  fun initContext(context: Context) {
    appContext = context.applicationContext
  }

  fun setBackGestureRegistrar(registrar: (() -> Unit)?) {
    backGestureRegistrar = registrar
  }

  fun onActivityStarted() {
    mainHandler.post {
      backGestureRegistrar?.invoke()
    }
  }

  fun registerMenuDialog(dialog: Dialog, onClearCallback: () -> Unit) {
    val previous = activeMenuDialog?.get()
    clearActiveMenuCallback?.invoke()
    if (previous != null && previous !== dialog && previous.isShowing) {
      runCatching { previous.dismiss() }
    }
    activeMenuDialog = WeakReference(dialog)
    clearActiveMenuCallback = onClearCallback
  }

  fun unregisterMenuDialog(dialog: Dialog) {
    if (activeMenuDialog?.get() === dialog) {
      activeMenuDialog = null
      clearActiveMenuCallback = null
    }
  }

  fun clearStaleListeners() {
    listeners.clear()
    jsAppearanceListener = null
    backGestureRegistrar = null
    clearActiveMenuCallback?.invoke()
    clearActiveMenuCallback = null
    val dialog = activeMenuDialog?.get()
    activeMenuDialog = null
    if (dialog != null && dialog.isShowing) {
      mainHandler.post { runCatching { dialog.dismiss() } }
    }
  }

  private fun isHostAttached(): Boolean =
    runCatching {
      val activity = AndroidHost.activity
      !activity.isDestroyed && !activity.isFinishing
    }.getOrDefault(false)

  private fun dispatchThemeRefresh() {
    postThemeRefresh()
  }

  private fun postThemeRefresh(afterRefresh: (() -> Unit)? = null) {
    mainHandler.post {
      listeners.removeAll { it.get() == null }
      if (!isHostAttached()) return@post
      listeners.forEach { it.get()?.refreshTheme() }
      afterRefresh?.invoke()
    }
  }

  fun withAlpha(color: Int, fraction: Float): Int {
    val a = (fraction.coerceIn(0f, 1f) * 255f).roundToInt().coerceIn(0, 255)
    return (color and 0x00FFFFFF) or (a shl 24)
  }

  private fun parseColorOrNull(obj: JSONObject, key: String): Int? =
    parseCssColorOrNull(obj.optString(key, ""))

  fun applyPaletteFromConfigJson(configJson: String) {
    val parsed = runCatching {
      val obj = JSONObject(configJson)
      val primary = parseColorOrNull(obj, "primary") ?: return
      val onPrimary = parseColorOrNull(obj, "onPrimary") ?: return
      val primaryContainer = parseColorOrNull(obj, "primaryContainer") ?: primary
      val onPrimaryContainer = parseColorOrNull(obj, "onPrimaryContainer") ?: onPrimary
      val secondaryContainer = parseColorOrNull(obj, "secondaryContainer") ?: primaryContainer
      val onSecondaryContainer = parseColorOrNull(obj, "onSecondaryContainer") ?: onPrimaryContainer
      val surface = parseColorOrNull(obj, "surface") ?: return
      val surfaceContainerLow = parseColorOrNull(obj, "surfaceContainerLow") ?: surface
      val surfaceContainerHigh = parseColorOrNull(obj, "surfaceContainerHigh") ?: surfaceContainerLow
      val onSurface = parseColorOrNull(obj, "onSurface") ?: return
      val onSurfaceVariant = parseColorOrNull(obj, "onSurfaceVariant") ?: onSurface
      val outline = parseColorOrNull(obj, "outline") ?: onSurfaceVariant
      val outlineVariant = parseColorOrNull(obj, "outlineVariant") ?: outline
      val error = parseColorOrNull(obj, "error") ?: Color.RED
      ActivePalette(
        dark = obj.optBoolean("dark", resolvedDark()),
        primary = primary,
        onPrimary = onPrimary,
        primaryContainer = primaryContainer,
        onPrimaryContainer = onPrimaryContainer,
        secondaryContainer = secondaryContainer,
        onSecondaryContainer = onSecondaryContainer,
        surface = surface,
        surfaceContainerLow = surfaceContainerLow,
        surfaceContainerHigh = surfaceContainerHigh,
        onSurface = onSurface,
        onSurfaceVariant = onSurfaceVariant,
        outline = outline,
        outlineVariant = outlineVariant,
        error = error,
      )
    }.getOrNull() ?: return

    if (activePalette == parsed) return
    activePalette = parsed
    paletteGeneration += 1
    // The renderer also updates every attached EditText from this setter.
    mainHandler.post {
      TextInputTheme.colors = TextInputColors(
        text = parsed.onSurface,
        placeholder = parsed.onSurfaceVariant,
        cursor = parsed.primary,
        selection = withAlpha(parsed.primary, 0.28f),
      )
    }
    dispatchThemeRefresh()
  }

  fun registerThemeListener(target: ThemeRefreshable) {
    listeners.removeAll { it.get() == null || it.get() === target }
    listeners.add(WeakReference(target))
  }

  fun unregisterThemeListener(target: ThemeRefreshable) {
    listeners.removeAll { it.get() == null || it.get() === target }
  }

  fun setJsAppearanceListener(listener: Callback<(dark: Boolean) -> Unit>?) {
    jsAppearanceListener = listener
  }

  fun isSystemDark(): Boolean {
    if (!systemNightInitialized) {
      val cfg = runCatching { AndroidHost.activity.resources.configuration }.getOrNull()
        ?: runCatching { AndroidHost.context.resources.configuration }.getOrNull()
      if (cfg != null) {
        systemNight = (cfg.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        systemNightInitialized = true
      }
    }
    return systemNight
  }

  fun resolvedDark(): Boolean = when (appearanceOverride) {
    "dark" -> true
    "light" -> false
    else -> isSystemDark()
  }

  fun syncSystemConfiguration(config: Configuration) {
    val nextSystemNight =
      (config.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    val prevResolved = resolvedDark()
    systemNight = nextSystemNight
    systemNightInitialized = true
    val nextResolved = resolvedDark()
    if (prevResolved != nextResolved) {
      notifyThemeChanged()
    } else {
      // Even if dark/light didn't flip, wallpaper/dynamic colors or font scale may have changed.
      themeGeneration += 1
      dispatchThemeRefresh()
    }
  }

  fun setAppearanceOverride(mode: String) {
    val normalized = when (mode) {
      "dark", "light" -> mode
      else -> "system"
    }
    val prev = resolvedDark()
    appearanceOverride = normalized
    val next = resolvedDark()
    if (prev != next) {
      notifyThemeChanged()
    }
  }

  private fun notifyThemeChanged() {
    themeGeneration += 1
    val dark = resolvedDark()
    postThemeRefresh { jsAppearanceListener?.callAndForget(dark) }
  }

  fun themedContext(baseOverride: Context? = null): Context {
    val base = baseOverride
      ?: runCatching { AndroidHost.activity as Context }.getOrNull()
      ?: runCatching { AndroidHost.context }.getOrNull()
      ?: checkNotNull(appContext) { "GraceUIKitHelpers context not initialized." }
    val dark = resolvedDark()
    val desiredNight = if (dark) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
    val currentNight = base.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
    val themeId = base.resources.getIdentifier("NitroUITheme", "style", base.packageName)
    // Always wrap the Activity/base context via ContextThemeWrapper + applyOverrideConfiguration
    // instead of base.createConfigurationContext(cfg), which strips the Activity window token
    // and crashes BottomSheetDialog/Modal windows with BadTokenException when app Appearance
    // disagrees with the OS theme.
    val wrapper = ContextThemeWrapper(base, themeId)
    if (currentNight != desiredNight) {
      val cfg = Configuration(base.resources.configuration).apply {
        uiMode = (uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or desiredNight
      }
      wrapper.applyOverrideConfiguration(cfg)
    }
    return wrapper
  }

  fun dp(context: Context, value: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.resources.displayMetrics)
      .roundToInt()

  fun applyEdgeToEdgeWindow(window: Window) {
    WindowCompat.setDecorFitsSystemWindows(window, false)
    @Suppress("DEPRECATION") // Transparent system bars are required for edge-to-edge on API < 35.
    window.statusBarColor = Color.TRANSPARENT
    @Suppress("DEPRECATION") // Transparent navigation bar keeps content flush behind the gesture bar.
    window.navigationBarColor = Color.TRANSPARENT
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
    val attrs = window.attributes
    attrs.layoutInDisplayCutoutMode =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
      } else {
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    window.attributes = attrs
  }

  fun formatClockMs(ms: Float): String {
    val totalSec = (ms / 1000f).roundToInt().coerceAtLeast(0)
    val mins = totalSec / 60
    val secs = totalSec % 60
    return "$mins:${secs.toString().padStart(2, '0')}"
  }

  fun iconTypeface(context: Context): Typeface? {
    cachedIconFont?.let { return it }
    val resId = context.resources.getIdentifier("material_icons_round", "font", context.packageName)
    if (resId == 0) return null
    val loaded = runCatching { ResourcesCompat.getFont(context, resId) }.getOrNull()
    if (loaded != null) cachedIconFont = loaded
    return loaded
  }

  fun glyphDrawable(context: Context, glyph: String, sizeDp: Float = 24f): Drawable? {
    if (glyph.isEmpty()) return null
    val tf = iconTypeface(context) ?: return null
    return MaterialGlyphDrawable(glyph, tf, dp(context, sizeDp))
  }
}

internal fun toMeasureSpec(value: Float, mode: Int, density: Float): Int {
  val pixels =
    if (mode == LayoutNode.MEASURE_UNDEFINED || !value.isFinite()) 0
    else ceil((value * density).toDouble()).toInt().coerceAtLeast(0)
  val androidMode = when (mode) {
    LayoutNode.MEASURE_UNDEFINED -> View.MeasureSpec.UNSPECIFIED
    LayoutNode.MEASURE_EXACTLY -> View.MeasureSpec.EXACTLY
    else -> View.MeasureSpec.AT_MOST
  }
  return View.MeasureSpec.makeMeasureSpec(pixels, androidMode)
}

internal fun parseCssColorOrNull(raw: String?): Int? {
  if (raw == null) return null
  val trimmed = raw.trim()
  if (trimmed.isEmpty()) return null
  if (trimmed.startsWith("#")) {
    val hex = trimmed.substring(1)
    return try {
      when (hex.length) {
        3 -> {
          val r = "${hex[0]}${hex[0]}"
          val g = "${hex[1]}${hex[1]}"
          val b = "${hex[2]}${hex[2]}"
          Color.parseColor("#$r$g$b")
        }
        4 -> {
          val r = "${hex[0]}${hex[0]}"
          val g = "${hex[1]}${hex[1]}"
          val b = "${hex[2]}${hex[2]}"
          val a = "${hex[3]}${hex[3]}"
          Color.parseColor("#$a$r$g$b")
        }
        6 -> Color.parseColor("#$hex")
        8 -> {
          // CSS #RRGGBBAA -> Android #AARRGGBB
          val rrggbb = hex.substring(0, 6)
          val aa = hex.substring(6, 8)
          Color.parseColor("#$aa$rrggbb")
        }
        else -> Color.parseColor(trimmed)
      }
    } catch (_: IllegalArgumentException) {
      null
    }
  }
  if (trimmed.startsWith("rgb", ignoreCase = true)) {
    val open = trimmed.indexOf('(')
    val close = trimmed.lastIndexOf(')')
    if (open >= 0 && close > open) {
      val body = trimmed.substring(open + 1, close).replace("/", ",")
      val parts = body.split(",").mapNotNull { it.trim().takeIf(String::isNotEmpty) }
      if (parts.size >= 3) {
        val r = parts[0].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255)
        val g = parts[1].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255)
        val b = parts[2].toFloatOrNull()?.roundToInt()?.coerceIn(0, 255)
        if (r != null && g != null && b != null) {
          val a = if (parts.size >= 4) {
            val rawA = parts[3]
            val frac = if (rawA.endsWith("%")) {
              (rawA.dropLast(1).toFloatOrNull() ?: 100f) / 100f
            } else {
              rawA.toFloatOrNull() ?: 1f
            }
            (frac.coerceIn(0f, 1f) * 255f).roundToInt().coerceIn(0, 255)
          } else {
            255
          }
          return Color.argb(a, r, g, b)
        }
      }
    }
  }
  return try {
    Color.parseColor(trimmed)
  } catch (_: IllegalArgumentException) {
    null
  }
}

internal fun parseCssColor(raw: String, fallback: Int): Int {
  val trimmed = raw.trim()
  if (trimmed.isEmpty()) return fallback
  if (trimmed.equals("transparent", ignoreCase = true)) return Color.TRANSPARENT
  return parseCssColorOrNull(trimmed) ?: fallback
}

internal fun nonNegativeFinite(value: Double): Double =
  if (value.isFinite() && value >= 0.0) value else 0.0

/**
 * Draws a single Material Icons Rounded glyph and responds to standard Drawable tinting so stock
 * MaterialButton / MaterialButtonToggleGroup color state lists tint icons natively across all
 * states (including disabled alpha).
 */
internal class MaterialGlyphDrawable(
  private val glyph: String,
  typeface: Typeface,
  private val sizePx: Int,
) : Drawable() {
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    this.typeface = typeface
    textSize = sizePx.toFloat()
    textAlign = Paint.Align.CENTER
    color = Color.WHITE
  }
  private var baseColor: Int = Color.WHITE
  private var tintList: ColorStateList? = null
  private var currentAlpha = 255

  init {
    setBounds(0, 0, sizePx, sizePx)
  }

  private fun applyColorAndAlpha() {
    val combinedAlpha = (Color.alpha(baseColor) * currentAlpha) / 255
    paint.color = (baseColor and 0x00FFFFFF) or (combinedAlpha shl 24)
  }

  override fun getIntrinsicWidth(): Int = sizePx
  override fun getIntrinsicHeight(): Int = sizePx

  override fun isStateful(): Boolean = tintList?.isStateful == true

  override fun onStateChange(state: IntArray): Boolean {
    val list = tintList ?: return false
    val next = list.getColorForState(state, list.defaultColor)
    if (baseColor != next) {
      baseColor = next
      applyColorAndAlpha()
      invalidateSelf()
      return true
    }
    return false
  }

  override fun setTint(tintColor: Int) {
    tintList = ColorStateList.valueOf(tintColor)
    baseColor = tintColor
    applyColorAndAlpha()
    invalidateSelf()
  }

  override fun setTintList(tint: ColorStateList?) {
    tintList = tint
    if (tint != null) {
      baseColor = tint.getColorForState(state, tint.defaultColor)
      applyColorAndAlpha()
    }
    invalidateSelf()
  }

  override fun setAlpha(alpha: Int) {
    currentAlpha = alpha.coerceIn(0, 255)
    applyColorAndAlpha()
    invalidateSelf()
  }

  override fun setColorFilter(colorFilter: ColorFilter?) {
    paint.colorFilter = colorFilter
    invalidateSelf()
  }

  @Deprecated("Deprecated in Java")
  override fun getOpacity(): Int = PixelFormat.TRANSLUCENT

  override fun draw(canvas: Canvas) {
    val b = bounds
    if (b.isEmpty) return
    val targetSize = minOf(b.width(), b.height()).toFloat()
    if (paint.textSize != targetSize) paint.textSize = targetSize
    applyColorAndAlpha()
    val fm = paint.fontMetrics
    val cx = b.exactCenterX()
    val cy = b.exactCenterY() - (fm.ascent + fm.descent) / 2f
    canvas.drawText(glyph, cx, cy, paint)
  }
}
