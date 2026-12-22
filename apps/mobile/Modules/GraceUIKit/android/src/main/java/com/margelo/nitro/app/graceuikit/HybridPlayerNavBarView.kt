package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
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

private class PlayerNavBar(context: Context) : FrameLayout(context), ThemeRefreshable {
  private fun dp(value: Int) = GraceUIKitHelpers.dp(context, value.toFloat())

  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    typeface = GraceUIKitHelpers.iconTypeface(context)
    textAlign = Paint.Align.CENTER
  }
  private val slop = ViewConfiguration.get(context).scaledTouchSlop
  private val easing = DecelerateInterpolator()
  private var pitch = 0
  private var outgoing = -1
  private var progress = 1f
  private var animation: ValueAnimator? = null
  private var downX = 0f
  private var hovered = -1
  private var scrubbing = false
  private var pressCenter = 0f
  private var pressProgress = 0f
  private var pressAnimation: ValueAnimator? = null
  private var tooltipHost: ViewGroup? = null
  private val tooltip = TextView(context).apply {
    setSingleLine()
    textSize = 14f
    typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    gravity = Gravity.CENTER
    setPadding(dp(14), dp(8), dp(14), dp(8))
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }
  private val showOnHold = Runnable {
    if (hovered in items.indices) {
      performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
      showTooltip()
    }
  }
  private val hideLabel = Runnable { hideTooltip() }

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
        duration = 210L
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
    pressAnimation?.cancel()
    pressProgress = 0f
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

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val w = MeasureSpec.getSize(widthMeasureSpec)
    val h = MeasureSpec.getSize(heightMeasureSpec)
    setMeasuredDimension(w, h)
    pitch = minOf(dp(82), w / childCount.coerceAtLeast(1))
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
  }

  private fun center(index: Int) = rowLeft + pitch * (index + 0.5f)
  private fun indexAt(x: Float) = ((x - rowLeft) / pitch).toInt().coerceIn(items.indices)

  private fun pill(canvas: Canvas, x: Float, amount: Float, color: Int) {
    if (amount <= 0f) return
    val scale = 0.85f + 0.15f * amount
    val w = minOf(dp(64), pitch) * scale / 2f
    val h = dp(20) * scale
    val y = height / 2f
    paint.color = color
    paint.alpha = (paint.alpha * amount).roundToInt()
    canvas.drawRoundRect(x - w, y - h, x + w, y + h, h, h, paint)
  }

  private fun glyph(canvas: Canvas, text: String, x: Float, y: Float, size: Int, color: Int) {
    paint.color = color
    paint.textSize = dp(size).toFloat()
    canvas.drawText(text, x, y - (paint.ascent() + paint.descent()) / 2f, paint)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val p = GraceUIKitHelpers.activePalette ?: return
    val y = height / 2f
    if (outgoing in items.indices) pill(canvas, center(outgoing), 1f - progress, p.secondaryContainer)
    if (selected in items.indices) pill(canvas, center(selected), progress, p.secondaryContainer)
    pill(canvas, pressCenter, pressProgress, p.secondaryContainer)
    items.forEachIndexed { index, item ->
      val x = center(index)
      val active = index == selected
      val color = if (active || index == hovered) p.onSecondaryContainer else p.onSurfaceVariant
      glyph(canvas, item.glyph, x, y, 24, color)
      if (active && item.activeBadgeGlyph.isNotEmpty()) {
        val badgeX = x + dp(13)
        val badgeY = y - dp(9)
        paint.color = p.primary
        canvas.drawCircle(badgeX, badgeY, dp(8).toFloat(), paint)
        glyph(canvas, item.activeBadgeGlyph, badgeX, badgeY, 11, p.onPrimary)
      }
    }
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
        if (event.x < rowLeft || event.x >= rowLeft + pitch * childCount) return false
        hideTooltip()
        downX = event.x
        hovered = indexAt(downX)
        pressCenter = center(hovered)
        animatePress(1f)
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
        endPress()
        getChildAt(target)?.performClick()
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> {
        endPress()
        hideTooltip()
      }
    }
    return true
  }

  private fun animatePress(target: Float) {
    pressAnimation?.cancel()
    pressAnimation = ValueAnimator.ofFloat(pressProgress, target).apply {
      duration = 150L
      interpolator = easing
      addUpdateListener {
        pressProgress = it.animatedValue as Float
        invalidate()
      }
      start()
    }
  }

  private fun endPress() {
    removeCallbacks(showOnHold)
    if (hovered >= 0) {
      parent?.requestDisallowInterceptTouchEvent(false)
      animatePress(0f)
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
    tooltip.translationY = barLocation[1] - hostLocation[1] + height / 2f - dp(28) - tooltip.height
  }

  private fun hideTooltip() {
    removeCallbacks(hideLabel)
    tooltip.animate().cancel()
    tooltipHost?.overlay?.remove(tooltip)
    tooltipHost = null
  }
}
