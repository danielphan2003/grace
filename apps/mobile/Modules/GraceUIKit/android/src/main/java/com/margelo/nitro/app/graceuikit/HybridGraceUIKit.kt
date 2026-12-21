package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Outline
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Choreographer
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.inputmethod.InputMethodManager
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.widget.NestedScrollView
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.AccessibilityDelegateCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.fragment.app.FragmentActivity
import com.google.android.material.R as MaterialR
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.color.MaterialColors
import com.google.android.material.shape.CornerFamily
import com.google.android.material.shape.MaterialShapeDrawable
import com.google.android.material.shape.ShapeAppearanceModel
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
  private var backGestureEnabled = false
  private var backGestureListener: Callback<(phase: String, progress: Double) -> Unit>? = null
  private var registeredBackActivityRef: WeakReference<ComponentActivity>? = null
  private val backCallback = object : OnBackPressedCallback(false) {
    override fun handleOnBackProgressed(backEvent: BackEventCompat) {
      backGestureListener?.callAndForget("progress", backEvent.progress.toDouble())
    }

    override fun handleOnBackPressed() {
      backGestureListener?.callAndForget("commit", 1.0)
    }

    override fun handleOnBackCancelled() {
      backGestureListener?.callAndForget("cancel", 0.0)
    }
  }

  private fun syncBackCallbackRegistration() {
    val activity = runCatching { AndroidHost.activity as? ComponentActivity }.getOrNull() ?: return
    if (activity.isDestroyed || activity.isFinishing) return
    val current = registeredBackActivityRef?.get()
    if (current !== activity) {
      backCallback.remove()
      activity.onBackPressedDispatcher.addCallback(activity, backCallback)
      registeredBackActivityRef = WeakReference(activity)
    }
    backCallback.isEnabled = backGestureEnabled && backGestureListener != null
  }

  override fun setAndroidNavigationStyle(configJson: String) {
    GraceUIKitHelpers.applyPaletteFromConfigJson(configJson)
    val activity = runCatching { AndroidHost.activity as? FragmentActivity }.getOrNull()
    AndroidNavigationChrome.applyNavigationConfig(configJson, activity)
  }

  override fun setAppearanceMode(mode: String) {
    GraceUIKitHelpers.setAppearanceOverride(mode)
  }

  override fun isSystemDark(): Boolean = GraceUIKitHelpers.isSystemDark()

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
    onEvent: Callback<(phase: String, progress: Double) -> Unit>?,
  ) {
    backGestureEnabled = enabled
    backGestureListener = onEvent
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
      if (activity.isFinishing || activity.isDestroyed) return@post
      val ctx = GraceUIKitHelpers.themedContext(activity)
      val sheetThemeId = ctx.resources.getIdentifier("GraceBottomSheetDialogTheme", "style", ctx.packageName)
      val dialog = if (sheetThemeId != 0) BottomSheetDialog(ctx, sheetThemeId) else BottomSheetDialog(ctx)
      var pendingSelect: Callback<(id: String) -> Unit>? = onSelect
      GraceUIKitHelpers.registerMenuDialog(dialog) {
        pendingSelect = null
      }
      dialog.setOnDismissListener {
        pendingSelect = null
        GraceUIKitHelpers.unregisterMenuDialog(dialog)
      }
      dialog.dismissWithAnimation = true
      dialog.window?.let { window ->
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          window.isNavigationBarContrastEnforced = false
        }
      }
      val palette = GraceUIKitHelpers.activePalette
      val onSurface = palette?.onSurface ?: MaterialColors.getColor(ctx, MaterialR.attr.colorOnSurface, Color.WHITE)
      val onSurfaceVariant = palette?.onSurfaceVariant ?: MaterialColors.getColor(ctx, MaterialR.attr.colorOnSurfaceVariant, Color.GRAY)
      val primary = palette?.primary ?: MaterialColors.getColor(ctx, androidx.appcompat.R.attr.colorPrimary, onSurface)
      val secondaryContainer = palette?.secondaryContainer ?: MaterialColors.getColor(ctx, MaterialR.attr.colorSecondaryContainer, Color.DKGRAY)
      val onSecondaryContainer = palette?.onSecondaryContainer ?: MaterialColors.getColor(ctx, MaterialR.attr.colorOnSecondaryContainer, onSurface)
      val errorColor = palette?.error ?: MaterialColors.getColor(ctx, androidx.appcompat.R.attr.colorError, Color.RED)
      val outlineVariant = palette?.outlineVariant ?: MaterialColors.getColor(ctx, MaterialR.attr.colorOutlineVariant, Color.GRAY)
      val surfaceContainerLow = palette?.surfaceContainerLow ?: MaterialColors.getColor(ctx, MaterialR.attr.colorSurfaceContainerLow, Color.DKGRAY)
      val rippleColor = (onSurface and 0x00FFFFFF) or (0x1F shl 24)

      val sheetCorner = GraceUIKitHelpers.dp(ctx, 28f).toFloat()
      val sheetBg = MaterialShapeDrawable(
        ShapeAppearanceModel.builder()
          .setTopLeftCorner(CornerFamily.ROUNDED, sheetCorner)
          .setTopRightCorner(CornerFamily.ROUNDED, sheetCorner)
          .setBottomLeftCorner(CornerFamily.ROUNDED, 0f)
          .setBottomRightCorner(CornerFamily.ROUNDED, 0f)
          .build(),
      ).apply {
        fillColor = ColorStateList.valueOf(surfaceContainerLow)
        elevation = 0f
      }
      val baseBottomPad = GraceUIKitHelpers.dp(ctx, 14f)
      // Keep root transparent so design_bottom_sheet owns the MaterialShapeDrawable surface;
      // this prevents a transparent gap below the scroll content during M3 predictive back.
      val root = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        background = null
        setPadding(
          GraceUIKitHelpers.dp(ctx, 16f),
          GraceUIKitHelpers.dp(ctx, 10f),
          GraceUIKitHelpers.dp(ctx, 16f),
          baseBottomPad,
        )
      }
      ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
        val navBottom = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
        v.setPadding(
          GraceUIKitHelpers.dp(ctx, 16f),
          GraceUIKitHelpers.dp(ctx, 10f),
          GraceUIKitHelpers.dp(ctx, 16f),
          baseBottomPad + navBottom,
        )
        insets
      }

      val pillColor = GraceUIKitHelpers.withAlpha(onSurfaceVariant, if (palette?.dark != false) 0.42f else 0.34f)
      val pill = View(ctx).apply {
        background = GradientDrawable().apply {
          shape = GradientDrawable.RECTANGLE
          cornerRadius = GraceUIKitHelpers.dp(ctx, 2f).toFloat()
          setColor(pillColor)
        }
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      }
      root.addView(
        pill,
        LinearLayout.LayoutParams(
          GraceUIKitHelpers.dp(ctx, 36f),
          GraceUIKitHelpers.dp(ctx, 4f),
        ).apply {
          gravity = Gravity.CENTER_HORIZONTAL
          bottomMargin = GraceUIKitHelpers.dp(ctx, 12f)
        },
      )

      if (title.isNotEmpty()) {
        root.addView(
          TextView(ctx).apply {
            text = title
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            setTextColor(onSurface)
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            setPadding(
              GraceUIKitHelpers.dp(ctx, 10f),
              0,
              GraceUIKitHelpers.dp(ctx, 10f),
              GraceUIKitHelpers.dp(ctx, 8f),
            )
          },
        )
      }

      val hasSelectableGroup = items.any { it.checked }
      val list = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
      var lastSection = ""
      items.forEachIndexed { idx, item ->
        if (item.section.isNotEmpty() && item.section != lastSection) {
          if (idx > 0) {
            list.addView(
              View(ctx).apply {
                setBackgroundColor(outlineVariant)
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
              },
              LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, GraceUIKitHelpers.dp(ctx, 1f).coerceAtLeast(1)).apply {
                setMargins(
                  GraceUIKitHelpers.dp(ctx, 12f),
                  GraceUIKitHelpers.dp(ctx, 8f),
                  GraceUIKitHelpers.dp(ctx, 12f),
                  GraceUIKitHelpers.dp(ctx, 8f),
                )
              },
            )
          }
          list.addView(
            TextView(ctx).apply {
              text = item.section
              setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
              setTextColor(onSurfaceVariant)
              setPadding(
                GraceUIKitHelpers.dp(ctx, 12f),
                GraceUIKitHelpers.dp(ctx, 4f),
                GraceUIKitHelpers.dp(ctx, 12f),
                GraceUIKitHelpers.dp(ctx, 4f),
              )
            },
          )
          lastSection = item.section
        }

        val radius = GraceUIKitHelpers.dp(ctx, 16f).toFloat()
        val fill = GradientDrawable().apply {
          cornerRadius = radius
          setColor(if (item.checked) secondaryContainer else Color.TRANSPARENT)
        }
        val mask = GradientDrawable().apply {
          cornerRadius = radius
          setColor(Color.WHITE)
        }
        val fg = when {
          item.destructive -> errorColor
          item.checked -> onSecondaryContainer
          else -> onSurface
        }
        val row = LinearLayout(ctx).apply {
          orientation = LinearLayout.HORIZONTAL
          gravity = Gravity.CENTER_VERTICAL
          minimumHeight = GraceUIKitHelpers.dp(ctx, 52f)
          setPadding(
            GraceUIKitHelpers.dp(ctx, 14f),
            GraceUIKitHelpers.dp(ctx, 10f),
            GraceUIKitHelpers.dp(ctx, 14f),
            GraceUIKitHelpers.dp(ctx, 10f),
          )
          background = RippleDrawable(ColorStateList.valueOf(rippleColor), fill, mask)
          isEnabled = !item.disabled
          isClickable = !item.disabled
          alpha = if (item.disabled) 0.38f else 1f
          if (!item.disabled) {
            setOnClickListener {
              val callback = pendingSelect
              pendingSelect = null
              dialog.dismiss()
              callback?.callAndForget(item.id)
            }
          }
        }

        ViewCompat.setAccessibilityDelegate(
          row,
          object : AccessibilityDelegateCompat() {
            override fun onInitializeAccessibilityNodeInfo(
              host: View,
              info: AccessibilityNodeInfoCompat,
            ) {
              super.onInitializeAccessibilityNodeInfo(host, info)
              if (hasSelectableGroup) {
                info.isCheckable = true
                info.isChecked = item.checked
              }
            }
          },
        )

        val iconGlyph = if (item.icon.isNotEmpty()) item.icon else if (item.checked) "\ue5ca" else ""
        if (iconGlyph.isNotEmpty()) {
          val drawable = GraceUIKitHelpers.glyphDrawable(ctx, iconGlyph, 22f)
          drawable?.setTint(if (item.destructive) errorColor else if (item.checked) primary else onSurfaceVariant)
          row.addView(
            ImageView(ctx).apply {
              setImageDrawable(drawable)
              importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            },
            LinearLayout.LayoutParams(GraceUIKitHelpers.dp(ctx, 22f), GraceUIKitHelpers.dp(ctx, 22f)).apply {
              marginEnd = GraceUIKitHelpers.dp(ctx, 14f)
            },
          )
        }

        val textCol = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        textCol.addView(
          TextView(ctx).apply {
            text = item.title
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTextColor(fg)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
          },
        )
        if (item.subtitle.isNotEmpty()) {
          textCol.addView(
            TextView(ctx).apply {
              text = item.subtitle
              setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
              setTextColor(onSurfaceVariant)
              maxLines = 1
              ellipsize = TextUtils.TruncateAt.END
            },
          )
        }
        row.addView(textCol, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))

        if (item.checked && item.icon.isNotEmpty()) {
          val checkDrawable = GraceUIKitHelpers.glyphDrawable(ctx, "\ue5ca", 20f)
          checkDrawable?.setTint(primary)
          row.addView(
            ImageView(ctx).apply {
              setImageDrawable(checkDrawable)
              importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            },
            LinearLayout.LayoutParams(GraceUIKitHelpers.dp(ctx, 20f), GraceUIKitHelpers.dp(ctx, 20f)).apply {
              marginStart = GraceUIKitHelpers.dp(ctx, 10f)
            },
          )
        }

        list.addView(
          row,
          LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            bottomMargin = GraceUIKitHelpers.dp(ctx, 2f)
          },
        )
      }

      root.addView(
        NestedScrollView(ctx).apply {
          isVerticalScrollBarEnabled = false
          isNestedScrollingEnabled = true
          addView(list)
        },
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT),
      )

      dialog.setContentView(root)
      dialog.setOnShowListener {
        val sheet = dialog.findViewById<View>(MaterialR.id.design_bottom_sheet)
        listOf(
          dialog.findViewById<View>(MaterialR.id.container),
          dialog.findViewById<View>(MaterialR.id.coordinator),
          sheet,
        ).forEach { v ->
          if (v != null) {
            v.fitsSystemWindows = false
            v.setPadding(0, 0, 0, 0)
            ViewCompat.setOnApplyWindowInsetsListener(v) { view, insets ->
              view.setPadding(0, 0, 0, 0)
              insets
            }
          }
        }
        sheet?.let { sheetView ->
          sheetView.background = sheetBg
          sheetView.elevation = 0f
          sheetView.outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(view: View, outline: Outline) {
              outline.setRoundRect(0, 0, view.width, view.height + sheetCorner.toInt(), sheetCorner)
            }
          }
          sheetView.clipToOutline = true
          sheetView.invalidateOutline()
        }
        dialog.window?.let { window ->
          val isDark = palette?.dark ?: true
          val controller = WindowCompat.getInsetsController(window, window.decorView)
          controller.isAppearanceLightNavigationBars = !isDark
        }
        dialog.behavior.isGestureInsetBottomIgnored = true
        dialog.behavior.setShouldRemoveExpandedCorners(false)
        dialog.behavior.skipCollapsed = true
        dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
        dialog.findViewById<View>(MaterialR.id.touch_outside)?.contentDescription = "Dismiss menu"
      }
      dialog.show()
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
