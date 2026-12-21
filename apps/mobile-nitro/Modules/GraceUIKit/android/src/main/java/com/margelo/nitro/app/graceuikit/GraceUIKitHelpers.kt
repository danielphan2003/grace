package com.margelo.nitro.app.graceuikit

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.util.TypedValue
import android.view.ContextThemeWrapper
import androidx.core.content.res.ResourcesCompat
import com.margelo.nitro.renderer.AndroidHost
import kotlin.math.roundToInt

internal object GraceUIKitHelpers {
  @Volatile private var cachedIconFont: Typeface? = null

  fun themedContext(): Context {
    runCatching { AndroidHost.activity }.getOrNull()?.let { return it }
    val app = AndroidHost.context
    val themeId = app.resources.getIdentifier("NitroUITheme", "style", app.packageName)
    return if (themeId != 0) ContextThemeWrapper(app, themeId) else app
  }

  fun dp(context: Context, value: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.resources.displayMetrics)
      .roundToInt()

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
    return MaterialGlyphDrawable(context, glyph, tf, dp(context, sizeDp))
  }
}

/**
 * Draws a single Material Icons Rounded glyph and responds to standard Drawable tinting so stock
 * MaterialButton / MaterialButtonToggleGroup color state lists tint icons natively across all states.
 */
internal class MaterialGlyphDrawable(
  context: Context,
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
  private var tintList: ColorStateList? = null
  private var currentAlpha = 255

  init {
    setBounds(0, 0, sizePx, sizePx)
  }

  override fun getIntrinsicWidth(): Int = sizePx
  override fun getIntrinsicHeight(): Int = sizePx

  override fun isStateful(): Boolean = tintList?.isStateful == true

  override fun onStateChange(state: IntArray): Boolean {
    val list = tintList ?: return false
    val next = list.getColorForState(state, list.defaultColor)
    if (paint.color != next) {
      paint.color = next
      invalidateSelf()
      return true
    }
    return false
  }

  override fun setTint(tintColor: Int) {
    tintList = ColorStateList.valueOf(tintColor)
    paint.color = tintColor
    invalidateSelf()
  }

  override fun setTintList(tint: ColorStateList?) {
    tintList = tint
    if (tint != null) {
      paint.color = tint.getColorForState(state, tint.defaultColor)
    }
    invalidateSelf()
  }

  override fun setAlpha(alpha: Int) {
    currentAlpha = alpha
    paint.alpha = alpha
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
    paint.alpha = currentAlpha
    val fm = paint.fontMetrics
    val cx = b.exactCenterX()
    val cy = b.exactCenterY() - (fm.ascent + fm.descent) / 2f
    canvas.drawText(glyph, cx, cy, paint)
  }
}
