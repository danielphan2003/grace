package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.TextView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs
import kotlin.math.roundToInt

class HybridPlayerNavBarView
private constructor(
  private val bar: PlayerNavBar,
  override val nativeState: ViewState,
) : HybridPlayerNavBarViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  override var items: Array<PlayerNavBarItemData> by bar::items
  override var selectedIndex: Double by bar::selectedIndex

  override fun setOnSelect(listener: Callback<(Double) -> Unit>?) {
    bar.onSelect = listener
  }

  override fun setOnReselect(listener: Callback<(Double) -> Unit>?) {
    bar.onReselect = listener
  }

  companion object : HybridPlayerNavBarViewSpec.Companion {
    override fun constructor(): HybridPlayerNavBarView {
      val bar = PlayerNavBar(AndroidHost.context)
      return HybridPlayerNavBarView(bar, ViewState(bar))
    }
  }
}

/**
 * Material 3 Expressive floating pill toolbar / navigation bar for Now Playing, Queue, and Lyrics.
 * Preserves T3 Code's drag-scrubbing, haptic slot ticks, live press indicator, and hold tooltips
 * inside a compact floating glass capsule that hovers cleanly above Queue and Lyrics content.
 */
private class PlayerNavBar(context: Context) : FrameLayout(context), ThemeRefreshable {
  private fun dp(value: Int) = GraceUIKitHelpers.dp(context, value.toFloat())
  private fun dpf(value: Float) = value * resources.displayMetrics.density

  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    typeface = GraceUIKitHelpers.iconTypeface(context)
    textAlign = Paint.Align.CENTER
  }
  private val containerFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
  }
  private val containerStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
  }
  private val slop = ViewConfiguration.get(context).scaledTouchSlop
  private val easing = PathInterpolator(0.2f, 0f, 0f, 1f)
  private var pitch = 0
  private var outgoing = -1
  private var progress = 1f
  private var animation: ValueAnimator? = null
  private var downX = 0f
  private var hovered = -1
  private var scrubbing = false
  private var pressCenter = 0f
  private var pressProgress = 0f
  private val corner get() = height / 2f + (dpf(16f) - height / 2f) * pressProgress
  private val press = GraceGlassPress(this, 0.028f) {
    pressProgress = it
    invalidateOutline()
  }
  private val glass = GraceGlassSurface(this) {
    val p = GraceUIKitHelpers.activePalette
    pill(0, width / 2f, height / 2f, width.toFloat(), height.toFloat(), corner,
      p?.surfaceContainerHigh ?: Color.DKGRAY, if (p?.dark == true) 0.80f else 0.76f)
  }
  private var tooltipHost: ViewGroup? = null
  private val tooltip = TextView(context).apply {
    setSingleLine()
    textSize = 13.5f
    typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    gravity = Gravity.CENTER
    setPadding(dp(14), dp(7), dp(14), dp(7))
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }
  private val showOnHold = Runnable {
    if (hovered in items.indices) {
      performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
      showTooltip()
    }
  }
  private val hideLabel = Runnable { hideTooltip() }

  private val pillOutline = object : ViewOutlineProvider() {
    override fun getOutline(view: View, outline: Outline) {
      if (view.width <= 0 || view.height <= 0) return
      outline.setRoundRect(0, 0, view.width, view.height, corner)
    }
  }

  var onSelect: Callback<(Double) -> Unit>? = null
  var onReselect: Callback<(Double) -> Unit>? = null
  var items: Array<PlayerNavBarItemData> = emptyArray()
    set(value) {
      if (field.contentEquals(value)) return
      if (field.size != value.size || field.indices.any { field[it].id != value[it].id }) {
        endPress()
        hideTooltip()
        removeAllViews()
        for (index in value.indices) {
          // Real, clickable slots expose individual bounds and actions to TalkBack.
          addView(View(context).apply {
            isFocusable = true
            importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
            setOnClickListener { select(index) }
          })
        }
      }
      field = value
      value.forEachIndexed { index, item ->
        val slot = getChildAt(index)
        slot.contentDescription = item.contentDescription.ifBlank { item.label }
        slot.isSelected = index == selected
      }
      invalidate()
    }

  private val selected get() = selectedIndex.toInt()
  var selectedIndex = -1.0
    set(value) {
      if (field == value) return
      outgoing = field.toInt()
      field = value
      for (index in items.indices) getChildAt(index).isSelected = index == selected
      animation?.cancel()
      if (!isLaidOut || !ValueAnimator.areAnimatorsEnabled()) {
        progress = 1f
        invalidate()
        return
      }
      animation = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = 220L
        interpolator = easing
        addUpdateListener {
          progress = it.animatedValue as Float
          invalidate()
        }
        start()
      }
    }

  init {
    setWillNotDraw(false)
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    outlineProvider = pillOutline
    clipToOutline = true
    elevation = dpf(8f)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    GraceUIKitHelpers.registerThemeListener(this)
    refreshTheme()
  }

  override fun onDetachedFromWindow() {
    GraceUIKitHelpers.unregisterThemeListener(this)
    endPress()
    hideTooltip()
    animation?.cancel()
    press.reset()
    progress = 1f
    super.onDetachedFromWindow()
  }

  override fun refreshTheme() {
    val palette = GraceUIKitHelpers.activePalette
    tooltip.setTextColor(palette?.surface ?: Color.WHITE)
    tooltip.background = GradientDrawable().apply {
      cornerRadius = dp(24).toFloat()
      setColor(palette?.onSurface ?: Color.DKGRAY)
      setStroke(dp(1), palette?.surface ?: Color.WHITE)
    }
    invalidate()
  }

  private val horizontalPad get() = dp(7)

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val w = MeasureSpec.getSize(widthMeasureSpec)
    val h = MeasureSpec.getSize(heightMeasureSpec)
    setMeasuredDimension(w, h)
    val count = childCount.coerceAtLeast(1)
    val innerW = (w - horizontalPad * 2).coerceAtLeast(1)
    pitch = minOf(dp(60), innerW / count)
    for (i in 0 until childCount) {
      getChildAt(i).measure(
        MeasureSpec.makeMeasureSpec(pitch, MeasureSpec.EXACTLY),
        MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY),
      )
    }
  }

  private val rowLeft get() = (width - pitch * childCount) / 2

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    for (i in 0 until childCount) {
      val x = rowLeft + i * pitch
      getChildAt(i).layout(x, 0, x + pitch, height)
    }
    invalidateOutline()
  }

  private fun center(index: Int) = rowLeft + pitch * (index + 0.5f)
  private fun indexAt(x: Float) = ((x - rowLeft) / pitch).toInt().coerceIn(items.indices)

  private fun pill(canvas: Canvas, x: Float, amount: Float, color: Int) {
    if (amount <= 0f) return
    val scale = 0.88f + 0.12f * amount
    val halfW = minOf(dp(50), pitch - dp(4)) * scale / 2f
    val halfH = dp(20) * scale
    val y = height / 2f
    paint.color = color
    paint.alpha = (paint.alpha * amount).roundToInt()
    canvas.drawRoundRect(x - halfW, y - halfH, x + halfW, y + halfH, halfH, halfH, paint)
  }

  private fun glyph(canvas: Canvas, text: String, x: Float, y: Float, size: Int, color: Int) {
    paint.color = color
    paint.textSize = dp(size).toFloat()
    canvas.drawText(text, x, y - (paint.ascent() + paint.descent()) / 2f, paint)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val p = GraceUIKitHelpers.activePalette ?: return
    if (!glass.draw(canvas)) drawFallback(canvas, p)

    val y = height / 2f
    val activeIndicatorColor = p.secondaryContainer

    // Smoothly glide the active capsule when switching directly between two active tabs.
    if (outgoing in items.indices && selected in items.indices && outgoing != selected) {
      val glideX = center(outgoing) + (center(selected) - center(outgoing)) * progress
      pill(canvas, glideX, 1f, activeIndicatorColor)
    } else {
      if (outgoing in items.indices) pill(canvas, center(outgoing), 1f - progress, activeIndicatorColor)
      if (selected in items.indices) pill(canvas, center(selected), progress, activeIndicatorColor)
    }
    if (pressProgress > 0.001f) {
      val pressTint = GraceUIKitHelpers.withAlpha(
        p.onSurface,
        if (p.dark) 0.14f else 0.10f,
      )
      pill(canvas, pressCenter, pressProgress, pressTint)
    }

    items.forEachIndexed { index, item ->
      val x = center(index)
      val active = index == selected
      val color = if (active || index == hovered) p.onSecondaryContainer else p.onSurfaceVariant
      glyph(canvas, item.glyph, x, y, 22, color)
      if (active && item.activeBadgeGlyph.isNotEmpty()) {
        val badgeX = x + dp(12)
        val badgeY = y - dp(8)
        paint.color = p.primary
        canvas.drawCircle(badgeX, badgeY, dp(7).toFloat(), paint)
        glyph(canvas, item.activeBadgeGlyph, badgeX, badgeY, 10, p.onPrimary)
      }
    }
  }

  private fun drawFallback(canvas: Canvas, p: ActivePalette) {
    val w = width.toFloat()
    val h = height.toFloat()
    val radius = corner
    // Floating M3E translucent pill container + delicate specular glass rim.
    containerFillPaint.color = GraceUIKitHelpers.withAlpha(
      p.surfaceContainerHigh,
      if (p.dark) 0.93f else 0.96f,
    )
    canvas.drawRoundRect(0f, 0f, w, h, radius, radius, containerFillPaint)

    val stroke = dpf(1f)
    containerStrokePaint.strokeWidth = stroke
    containerStrokePaint.color = GraceUIKitHelpers.withAlpha(
      if (p.dark) Color.WHITE else p.onSurface,
      if (p.dark) 0.14f else 0.10f,
    )
    val inset = stroke / 2f
    canvas.drawRoundRect(inset, inset, w - inset, h - inset, radius - inset, radius - inset, containerStrokePaint)
  }

  private fun select(index: Int) {
    if (index == selected) {
      performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
      onReselect?.callAndForget(index.toDouble())
    } else {
      onSelect?.callAndForget(index.toDouble())
    }
  }

  override fun onInterceptTouchEvent(event: MotionEvent) = true

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (items.isEmpty() || pitch <= 0) return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        if (event.x < 0f || event.x > width.toFloat()) return false
        hideTooltip()
        downX = event.x
        hovered = indexAt(downX)
        pressCenter = center(hovered)
        press.setPressed(true)
        parent?.requestDisallowInterceptTouchEvent(true)
        postDelayed(showOnHold, ViewConfiguration.getLongPressTimeout().toLong())
        invalidate()
      }
      MotionEvent.ACTION_MOVE -> {
        if (hovered < 0) return false
        if (!scrubbing && abs(event.x - downX) > slop) {
          scrubbing = true
          removeCallbacks(showOnHold)
        }
        if (scrubbing) {
          pressCenter = event.x.coerceIn(center(0), center(items.lastIndex))
          val next = indexAt(event.x)
          if (next != hovered) {
            hovered = next
            performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
          }
          showTooltip()
          invalidate()
        }
      }
      MotionEvent.ACTION_UP -> {
        val target = hovered
        if (tooltipHost != null) postDelayed(hideLabel, if (scrubbing) 250L else 900L)
        endPress(cancelled = false)
        getChildAt(target)?.performClick()
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> {
        endPress()
        hideTooltip()
      }
    }
    return true
  }

  private fun endPress(cancelled: Boolean = true) {
    removeCallbacks(showOnHold)
    if (hovered >= 0) {
      parent?.requestDisallowInterceptTouchEvent(false)
      press.setPressed(false, cancelled)
    }
    hovered = -1
    scrubbing = false
    invalidate()
  }

  // The window overlay lets the tooltip float above a clipped player without taking touches.
  private val barLocation = IntArray(2)
  private val hostLocation = IntArray(2)

  private fun showTooltip() {
    val host = rootView as? ViewGroup ?: return
    val label = items.getOrNull(hovered)?.label ?: return
    if (tooltipHost == null || tooltip.text != label) {
      tooltip.text = label
      tooltip.measure(MeasureSpec.UNSPECIFIED, MeasureSpec.UNSPECIFIED)
      tooltip.layout(0, 0, tooltip.measuredWidth, tooltip.measuredHeight)
    }
    if (tooltipHost == null) {
      tooltipHost = host
      host.overlay.add(tooltip)
      tooltip.alpha = 0f
      tooltip.animate().alpha(1f).setDuration(140L).setInterpolator(easing).start()
    }
    getLocationInWindow(barLocation)
    host.getLocationInWindow(hostLocation)
    val margin = dp(8).toFloat()
    val x = barLocation[0] - hostLocation[0] + pressCenter - tooltip.width / 2f
    tooltip.translationX = x.coerceIn(margin, (host.width - tooltip.width - margin).coerceAtLeast(margin))
    tooltip.translationY = (barLocation[1] - hostLocation[1] - dp(10) - tooltip.height).toFloat()
  }

  private fun hideTooltip() {
    removeCallbacks(hideLabel)
    tooltip.animate().cancel()
    tooltipHost?.overlay?.remove(tooltip)
    tooltipHost = null
  }
}
