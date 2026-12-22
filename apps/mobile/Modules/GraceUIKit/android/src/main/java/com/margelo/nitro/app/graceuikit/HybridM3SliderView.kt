package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.os.Bundle
import android.os.SystemClock
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.SeekBar
import androidx.core.view.AccessibilityDelegateCompat
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import com.google.android.material.R as MaterialR
import com.google.android.material.color.MaterialColors
import com.google.android.material.slider.LabelFormatter
import com.google.android.material.slider.Slider
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.round
import kotlin.math.sin

/**
 * Wraps either the native OG Grace Canvas waveform scrubber (when `valueFormat` starts with
 * `"waveform:"`) or stock Material 3 Expressive Slider, with live artwork palette tinting
 * and TalkBack SeekBar semantics with clock formatting.
 */
class HybridM3SliderView
private constructor(
  override val nativeState: ViewState,
  private val host: FrameLayout,
) : HybridM3SliderViewSpec(), NativeView, ViewOperations by nativeState, ThemeRefreshable {

  private var slider: Slider? = null
  private var waveform: GraceWaveformSeekView? = null
  private var styledSeekbar: GraceStyledSeekbarView? = null
  private var builtThemeGen: Int = -1
  private var appliedPaletteGen: Int = -1
  private var dragging = false
  private var dirty = true
  private var onValueChange: Callback<(value: Double) -> Unit>? = null
  private var onSlidingStart: Callback<() -> Unit>? = null
  private var onSlidingEnd: Callback<(value: Double) -> Unit>? = null

  override var value: Double = 0.0
    set(v) {
      if (field == v) return
      field = v
      dirty = true
    }

  override var valueFrom: Double = 0.0
    set(v) {
      if (field == v) return
      field = v
      dirty = true
    }

  override var valueTo: Double = 1.0
    set(v) {
      if (field == v) return
      field = v
      dirty = true
    }

  override var stepSize: Double = 0.0
    set(v) {
      if (field == v) return
      field = v
      dirty = true
    }

  override var enabled: Boolean = true
    set(v) {
      if (field == v) return
      field = v
      if (!v) dragging = false
      dirty = true
    }

  override var showLabel: Boolean = false
    set(v) {
      if (field == v) return
      field = v
      dirty = true
    }

  override var contentDescription: String = ""
    set(v) {
      if (field == v) return
      field = v
      dirty = true
    }

  override var valueFormat: String = "number"
    set(v) {
      if (field == v) return
      field = v
      dirty = true
    }

  init {
    nativeState.bind(this)
    GraceUIKitHelpers.registerThemeListener(this)
  }

  override fun refreshTheme() {
    dirty = true
    applyNow()
  }

  override fun setOnValueChange(listener: Callback<(value: Double) -> Unit>?) {
    onValueChange = listener
  }

  override fun setOnSlidingStart(listener: Callback<() -> Unit>?) {
    onSlidingStart = listener
  }

  override fun setOnSlidingEnd(listener: Callback<(value: Double) -> Unit>?) {
    onSlidingEnd = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    applyNow()
  }

  private fun isWaveformMode(): Boolean = valueFormat.startsWith("waveform:")

  private fun isStyledSeekbarMode(): Boolean = valueFormat.startsWith("seekbar:")

  private fun formatLabel(v: Float): String =
    if (valueFormat == "clock" || isWaveformMode() || isStyledSeekbarMode()) {
      GraceUIKitHelpers.formatClockMs(v)
    } else {
      v.toInt().toString()
    }

  private fun applyNow() {
    val currentGen = GraceUIKitHelpers.themeGeneration
    val currentPaletteGen = GraceUIKitHelpers.paletteGeneration
    if (isStyledSeekbarMode()) {
      if (!dirty && styledSeekbar != null && builtThemeGen == currentGen && appliedPaletteGen == currentPaletteGen) {
        return
      }
      dirty = false
      val sb = ensureStyledSeekbar(currentGen)
      if (appliedPaletteGen != currentPaletteGen) {
        sb.refreshPalette()
        appliedPaletteGen = currentPaletteGen
      }
      val parts = valueFormat.removePrefix("seekbar:").split(":")
      val style = GraceSeekbarStyle.parse(parts.getOrElse(0) { "wavy" })
      val playing = parts.getOrElse(1) { "paused" } == "playing"
      val from = valueFrom.toFloat()
      val to = if (valueTo > valueFrom) valueTo.toFloat() else from + 1f
      sb.configure(
        nextStyle = style,
        playing = playing,
        minVal = from,
        maxVal = to,
        currentVal = value.toFloat(),
        isEnabled = enabled,
        description = contentDescription.ifEmpty { "Playback position" },
      )
      return
    }
    if (isWaveformMode()) {
      if (!dirty && waveform != null && builtThemeGen == currentGen && appliedPaletteGen == currentPaletteGen) {
        return
      }
      dirty = false
      val wf = ensureWaveform(currentGen)
      if (appliedPaletteGen != currentPaletteGen) {
        wf.refreshPalette()
        appliedPaletteGen = currentPaletteGen
      }
      val seed = valueFormat.removePrefix("waveform:")
      val from = valueFrom.toFloat()
      val to = if (valueTo > valueFrom) valueTo.toFloat() else from + 1f
      wf.configure(
        seed = seed,
        minVal = from,
        maxVal = to,
        currentVal = value.toFloat(),
        isEnabled = enabled,
        description = contentDescription.ifEmpty { "Playback position" },
      )
      return
    }

    if (!dirty && slider != null && builtThemeGen == currentGen && appliedPaletteGen == currentPaletteGen) return
    dirty = false
    val s = ensureSlider(currentGen)
    if (appliedPaletteGen != currentPaletteGen) {
      applyPaletteColors(s)
      appliedPaletteGen = currentPaletteGen
    }
    s.isEnabled = enabled
    if (!enabled) dragging = false
    s.labelBehavior = if (showLabel) LabelFormatter.LABEL_FLOATING else LabelFormatter.LABEL_GONE
    s.contentDescription = contentDescription.ifEmpty { "Playback position" }
    val from = valueFrom.toFloat()
    val to = if (valueTo > valueFrom) valueTo.toFloat() else from + 1f
    val step = stepSize.toFloat().coerceAtLeast(0f)
    if (s.valueFrom != from || s.valueTo != to || s.stepSize != step) {
      s.stepSize = 0f
      s.valueFrom = from
      s.valueTo = to
      if (step > 0f && (to - from) >= step) {
        s.stepSize = step
      }
    }
    if (!dragging) {
      val clamped = value.toFloat().coerceIn(from, to)
      val snapped = if (s.stepSize > 0f) {
        val steps = round((clamped - from) / s.stepSize)
        (from + steps * s.stepSize).coerceIn(from, to)
      } else {
        clamped
      }
      if (s.value != snapped) {
        s.value = snapped
      }
    }
    ViewCompat.setStateDescription(
      s,
      if (valueFormat == "clock") {
        "${GraceUIKitHelpers.formatClockMs(s.value)} of ${GraceUIKitHelpers.formatClockMs(to)}"
      } else {
        "${s.value.toInt()}"
      },
    )
  }

  private fun ensureStyledSeekbar(themeGen: Int): GraceStyledSeekbarView {
    styledSeekbar?.let { if (builtThemeGen == themeGen) return it }
    slider = null
    waveform = null
    host.removeAllViews()
    val ctx = GraceUIKitHelpers.themedContext()
    val created = GraceStyledSeekbarView(
      context = ctx,
      onStart = {
        dragging = true
        onSlidingStart?.callAndForget()
      },
      onChange = { next ->
        this@HybridM3SliderView.value = next.toDouble()
        onValueChange?.callAndForget(next.toDouble())
      },
      onEnd = { finalVal ->
        dragging = false
        this@HybridM3SliderView.value = finalVal.toDouble()
        onSlidingEnd?.callAndForget(finalVal.toDouble())
      },
    )
    host.addView(
      created,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
        Gravity.CENTER_VERTICAL,
      ),
    )
    styledSeekbar = created
    builtThemeGen = themeGen
    appliedPaletteGen = -1
    return created
  }

  private fun ensureWaveform(themeGen: Int): GraceWaveformSeekView {
    waveform?.let { if (builtThemeGen == themeGen) return it }
    slider = null
    styledSeekbar = null
    host.removeAllViews()
    val ctx = GraceUIKitHelpers.themedContext()
    val created = GraceWaveformSeekView(
      context = ctx,
      onStart = {
        dragging = true
        onSlidingStart?.callAndForget()
      },
      onChange = { next ->
        this@HybridM3SliderView.value = next.toDouble()
        onValueChange?.callAndForget(next.toDouble())
      },
      onEnd = { finalVal ->
        dragging = false
        this@HybridM3SliderView.value = finalVal.toDouble()
        onSlidingEnd?.callAndForget(finalVal.toDouble())
      },
    )
    host.addView(
      created,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
        Gravity.CENTER_VERTICAL,
      ),
    )
    waveform = created
    builtThemeGen = themeGen
    appliedPaletteGen = -1
    return created
  }

  private fun ensureSlider(themeGen: Int): Slider {
    slider?.let { if (builtThemeGen == themeGen) return it }
    waveform = null
    styledSeekbar = null
    host.removeAllViews()
    val ctx = GraceUIKitHelpers.themedContext()
    val created = Slider(ctx).apply {
      valueFrom = 0f
      valueTo = 1f
      value = 0f
      labelBehavior = LabelFormatter.LABEL_GONE
      isFocusable = true
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
      setLabelFormatter { v -> formatLabel(v) }
      addOnChangeListener { _, current, fromUser ->
        if (fromUser) {
          this@HybridM3SliderView.value = current.toDouble()
          onValueChange?.callAndForget(current.toDouble())
        }
      }
      addOnSliderTouchListener(object : Slider.OnSliderTouchListener {
        override fun onStartTrackingTouch(s: Slider) {
          dragging = true
          onSlidingStart?.callAndForget()
        }

        override fun onStopTrackingTouch(s: Slider) {
          dragging = false
          this@HybridM3SliderView.value = s.value.toDouble()
          onSlidingEnd?.callAndForget(s.value.toDouble())
        }
      })
    }
    ViewCompat.setAccessibilityDelegate(
      created,
      object : AccessibilityDelegateCompat() {
        override fun onInitializeAccessibilityNodeInfo(
          hostView: View,
          info: AccessibilityNodeInfoCompat,
        ) {
          super.onInitializeAccessibilityNodeInfo(hostView, info)
          info.className = SeekBar::class.java.name
          info.contentDescription = contentDescription.ifEmpty { "Playback position" }
          info.stateDescription = if (valueFormat == "clock") {
            "${GraceUIKitHelpers.formatClockMs(created.value)} of ${GraceUIKitHelpers.formatClockMs(created.valueTo)}"
          } else {
            "${created.value.toInt()}"
          }
        }
      },
    )
    host.addView(
      created,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER_VERTICAL,
      ),
    )
    slider = created
    builtThemeGen = themeGen
    appliedPaletteGen = -1
    return created
  }

  private fun applyPaletteColors(s: Slider) {
    val p = GraceUIKitHelpers.activePalette ?: return
    val disabledActive = GraceUIKitHelpers.withAlpha(p.onSurface, 0.38f)
    val disabledInactive = GraceUIKitHelpers.withAlpha(p.onSurface, 0.12f)
    val stateDisabled = intArrayOf(-android.R.attr.state_enabled)
    val stateDefault = intArrayOf()
    s.thumbTintList = ColorStateList(arrayOf(stateDisabled, stateDefault), intArrayOf(disabledActive, p.primary))
    s.trackActiveTintList = ColorStateList(arrayOf(stateDisabled, stateDefault), intArrayOf(disabledActive, p.primary))
    s.trackInactiveTintList = ColorStateList(
      arrayOf(stateDisabled, stateDefault),
      intArrayOf(disabledInactive, GraceUIKitHelpers.withAlpha(p.onSurface, 0.24f)),
    )
    s.haloTintList = ColorStateList.valueOf(GraceUIKitHelpers.withAlpha(p.primary, 0.22f))
  }

  companion object : HybridM3SliderViewSpec.Companion {
    override fun constructor(): HybridM3SliderView {
      val host = FrameLayout(GraceUIKitHelpers.themedContext())
      return HybridM3SliderView(ViewState(host), host)
    }
  }
}

private class WaveformScrubFilter(
  initialX: Float,
  initialUptimeMs: Long,
  private val holdSlopPx: Float,
  private val settleQuietMs: Long = 75L,
) {
  private var anchorX = initialX
  var outputX = initialX
    private set
  private var moving = false
  private var lastMoveUptimeMs = initialUptimeMs

  fun update(rawX: Float, uptimeMs: Long): Float {
    if (!moving) {
      if (abs(rawX - anchorX) < holdSlopPx) return outputX
      moving = true
      outputX = rawX
      anchorX = rawX
      lastMoveUptimeMs = uptimeMs
      return outputX
    }
    val delta = abs(rawX - outputX)
    if (delta >= holdSlopPx * 0.35f) {
      outputX += (rawX - outputX) * 0.72f
      anchorX = outputX
      lastMoveUptimeMs = uptimeMs
    } else if (uptimeMs - lastMoveUptimeMs >= settleQuietMs) {
      moving = false
      anchorX = outputX
    }
    return outputX
  }
}

/**
 * Native Canvas port of OG Grace's GraceSeekBar waveform scrubber: deterministic musical bar
 * envelope, mirrored lower reflection, ScrubFilter hold smoothing, Gaussian lift animation,
 * vertical scrub needle, and full TalkBack SeekBar semantics.
 */
internal class GraceWaveformSeekView(
  context: Context,
  private val onStart: () -> Unit,
  private val onChange: (Float) -> Unit,
  private val onEnd: (Float) -> Unit,
) : View(context) {
  private enum class TouchState {
    IDLE,
    PENDING,
    SCRUBBING,
    YIELDED,
  }

  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
  private var touchState = TouchState.IDLE
  private var downX = 0f
  private var downY = 0f

  private var waveformSeed: String = ""
  private var minVal: Float = 0f
  private var maxVal: Float = 1f
  private var currentVal: Float = 0f
  private var dragVal: Float? = null
  private var needleVal: Float = 0f
  private var dragLift: Float = 0f
  private var liftAnimator: ValueAnimator? = null
  private var scrubFilter: WaveformScrubFilter? = null

  private var cachedSeed: String = ""
  private var cachedCount: Int = 0
  private var cachedBars: FloatArray = FloatArray(0)

  private var accentColor: Int = Color.WHITE
  private var unplayedBarColor: Int = Color.GRAY
  private var unplayedRefColor: Int = Color.DKGRAY
  private var playedRefColor: Int = Color.GRAY

  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val rect = RectF()
  private val density = context.resources.displayMetrics.density

  init {
    isFocusable = true
    isClickable = true
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    refreshPalette()
    ViewCompat.setAccessibilityDelegate(
      this,
      object : AccessibilityDelegateCompat() {
        override fun onInitializeAccessibilityNodeInfo(
          hostView: View,
          info: AccessibilityNodeInfoCompat,
        ) {
          super.onInitializeAccessibilityNodeInfo(hostView, info)
          val shown = shownValue()
          info.className = SeekBar::class.java.name
          info.contentDescription = this@GraceWaveformSeekView.contentDescription ?: "Playback position"
          info.stateDescription =
            "${GraceUIKitHelpers.formatClockMs(shown)} of ${GraceUIKitHelpers.formatClockMs(maxVal)}"
          info.isEnabled = isEnabled
          if (isEnabled && maxVal > minVal) {
            info.rangeInfo = AccessibilityNodeInfoCompat.RangeInfoCompat.obtain(
              AccessibilityNodeInfoCompat.RangeInfoCompat.RANGE_TYPE_FLOAT,
              minVal,
              maxVal,
              shown,
            )
            info.addAction(AccessibilityNodeInfoCompat.AccessibilityActionCompat.ACTION_SET_PROGRESS)
            if (shown < maxVal) {
              info.addAction(AccessibilityNodeInfoCompat.AccessibilityActionCompat.ACTION_SCROLL_FORWARD)
            }
            if (shown > minVal) {
              info.addAction(AccessibilityNodeInfoCompat.AccessibilityActionCompat.ACTION_SCROLL_BACKWARD)
            }
          }
        }

        override fun performAccessibilityAction(
          hostView: View,
          action: Int,
          args: Bundle?,
        ): Boolean {
          if (!isEnabled || maxVal <= minVal) return super.performAccessibilityAction(hostView, action, args)
          when (action) {
            AccessibilityNodeInfoCompat.AccessibilityActionCompat.ACTION_SET_PROGRESS.id -> {
              val target = args?.getFloat(
                AccessibilityNodeInfoCompat.ACTION_ARGUMENT_PROGRESS_VALUE,
                shownValue(),
              ) ?: return false
              commitDirectSeek(target)
              return true
            }
            AccessibilityNodeInfoCompat.ACTION_SCROLL_FORWARD -> {
              commitDirectSeek(shownValue() + 5_000f)
              return true
            }
            AccessibilityNodeInfoCompat.ACTION_SCROLL_BACKWARD -> {
              commitDirectSeek(shownValue() - 5_000f)
              return true
            }
          }
          return super.performAccessibilityAction(hostView, action, args)
        }
      },
    )
  }

  private fun dp(v: Float): Float = v * density

  private fun shownValue(): Float = (dragVal ?: currentVal).coerceIn(minVal, maxVal)

  private fun commitDirectSeek(target: Float) {
    val clamped = target.coerceIn(minVal, maxVal)
    currentVal = clamped
    needleVal = clamped
    updateStateDescription()
    invalidate()
    onChange(clamped)
    onEnd(clamped)
  }

  fun refreshPalette() {
    val p = GraceUIKitHelpers.activePalette
    val dark = p?.dark ?: GraceUIKitHelpers.resolvedDark()
    accentColor = p?.primary ?: MaterialColors.getColor(context, androidx.appcompat.R.attr.colorPrimary, Color.WHITE)
    val onSurface = p?.onSurface ?: MaterialColors.getColor(context, MaterialR.attr.colorOnSurface, Color.WHITE)
    unplayedBarColor = GraceUIKitHelpers.withAlpha(onSurface, if (dark) 0.30f else 0.32f)
    unplayedRefColor = GraceUIKitHelpers.withAlpha(onSurface, if (dark) 0.11f else 0.12f)
    playedRefColor = GraceUIKitHelpers.withAlpha(accentColor, if (dark) 0.36f else 0.34f)
    invalidate()
  }

  fun configure(
    seed: String,
    minVal: Float,
    maxVal: Float,
    currentVal: Float,
    isEnabled: Boolean,
    description: String,
  ) {
    val seedChanged = waveformSeed != seed
    waveformSeed = seed
    this.minVal = minVal
    this.maxVal = maxVal.coerceAtLeast(minVal + 1f)
    if (dragVal == null) {
      this.currentVal = currentVal.coerceIn(this.minVal, this.maxVal)
    }
    this.isEnabled = isEnabled
    if (!isEnabled && (dragVal != null || touchState != TouchState.IDLE)) {
      dragVal = null
      scrubFilter = null
      touchState = TouchState.IDLE
      animateLift(0f)
    }
    this.contentDescription = description
    if (seedChanged) {
      cachedSeed = ""
    }
    updateStateDescription()
    invalidate()
  }

  private fun updateStateDescription() {
    val shown = shownValue()
    ViewCompat.setStateDescription(
      this,
      "${GraceUIKitHelpers.formatClockMs(shown)} of ${GraceUIKitHelpers.formatClockMs(maxVal)}",
    )
  }

  private fun animateLift(target: Float) {
    liftAnimator?.cancel()
    if (!ValueAnimator.areAnimatorsEnabled()) {
      dragLift = target
      invalidate()
      return
    }
    liftAnimator = ValueAnimator.ofFloat(dragLift, target).apply {
      duration = if (target > dragLift) 160L else 220L
      interpolator = DecelerateInterpolator()
      addUpdateListener { anim ->
        dragLift = anim.animatedValue as Float
        invalidate()
      }
      start()
    }
  }

  private fun valueAtX(x: Float): Float {
    val w = width.toFloat().coerceAtLeast(1f)
    val frac = (x / w).coerceIn(0f, 1f)
    return minVal + frac * (maxVal - minVal)
  }

  override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
    if (!isEnabled || maxVal <= minVal) return super.onKeyDown(keyCode, event)
    val target = when (keyCode) {
      KeyEvent.KEYCODE_DPAD_LEFT -> shownValue() - 5_000f
      KeyEvent.KEYCODE_DPAD_RIGHT -> shownValue() + 5_000f
      KeyEvent.KEYCODE_MOVE_HOME -> minVal
      KeyEvent.KEYCODE_MOVE_END -> maxVal
      else -> return super.onKeyDown(keyCode, event)
    }
    commitDirectSeek(target)
    return true
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!isEnabled || maxVal <= minVal) return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        touchState = TouchState.PENDING
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        when (touchState) {
          TouchState.PENDING -> {
            val dx = event.x - downX
            val dy = event.y - downY
            if (abs(dy) > touchSlop && abs(dy) > abs(dx) * 1.1f) {
              touchState = TouchState.YIELDED
              parent?.requestDisallowInterceptTouchEvent(false)
              return false
            }
            if (abs(dx) >= touchSlop) {
              touchState = TouchState.SCRUBBING
              parent?.requestDisallowInterceptTouchEvent(true)
              val filter = WaveformScrubFilter(
                initialX = event.x,
                initialUptimeMs = event.eventTime.takeIf { it > 0L } ?: SystemClock.uptimeMillis(),
                holdSlopPx = dp(3f),
              )
              scrubFilter = filter
              val pos = valueAtX(filter.outputX)
              dragVal = pos
              needleVal = pos
              onStart()
              onChange(pos)
              animateLift(1f)
              updateStateDescription()
              invalidate()
            }
            return true
          }
          TouchState.SCRUBBING -> {
            val filter = scrubFilter ?: return true
            val uptime = event.eventTime.takeIf { it > 0L } ?: SystemClock.uptimeMillis()
            val filteredX = filter.update(event.x, uptime)
            val pos = valueAtX(filteredX)
            if (pos != dragVal) {
              dragVal = pos
              needleVal = pos
              onChange(pos)
              updateStateDescription()
              invalidate()
            }
            return true
          }
          TouchState.YIELDED, TouchState.IDLE -> return false
        }
      }
      MotionEvent.ACTION_UP -> {
        when (touchState) {
          TouchState.PENDING -> {
            val pos = valueAtX(event.x)
            currentVal = pos
            needleVal = pos
            touchState = TouchState.IDLE
            updateStateDescription()
            invalidate()
            onStart()
            onChange(pos)
            onEnd(pos)
            performClick()
            return true
          }
          TouchState.SCRUBBING -> {
            val filter = scrubFilter
            val finalPos = valueAtX(filter?.outputX ?: event.x)
            scrubFilter = null
            dragVal = null
            currentVal = finalPos
            needleVal = finalPos
            touchState = TouchState.IDLE
            animateLift(0f)
            updateStateDescription()
            invalidate()
            onEnd(finalPos)
            performClick()
            parent?.requestDisallowInterceptTouchEvent(false)
            return true
          }
          TouchState.YIELDED, TouchState.IDLE -> {
            touchState = TouchState.IDLE
            return false
          }
        }
      }
      MotionEvent.ACTION_CANCEL -> {
        when (touchState) {
          TouchState.SCRUBBING -> {
            scrubFilter = null
            val fallback = dragVal ?: currentVal
            dragVal = null
            touchState = TouchState.IDLE
            animateLift(0f)
            updateStateDescription()
            invalidate()
            onEnd(fallback)
            parent?.requestDisallowInterceptTouchEvent(false)
            return true
          }
          TouchState.PENDING, TouchState.YIELDED, TouchState.IDLE -> {
            touchState = TouchState.IDLE
            parent?.requestDisallowInterceptTouchEvent(false)
            return false
          }
        }
      }
    }
    return super.onTouchEvent(event)
  }

  override fun performClick(): Boolean {
    super.performClick()
    return true
  }

  private fun ensureBars(count: Int): FloatArray {
    if (cachedCount == count && cachedSeed == waveformSeed && cachedBars.size == count) {
      return cachedBars
    }
    cachedSeed = waveformSeed
    cachedCount = count
    cachedBars = generateWaveformBars(waveformSeed, count)
    return cachedBars
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val w = width.toFloat()
    val h = height.toFloat()
    if (w <= 1f || h <= 1f) return

    val barWidth = dp(2.75f)
    val minGap = dp(2.1f)
    val count = ((w + minGap) / (barWidth + minGap)).toInt().coerceIn(32, 84)
    val bars = ensureBars(count)
    val step = if (count > 1) (w - barWidth) / (count - 1) else 0f

    val span = (maxVal - minVal).coerceAtLeast(1f)
    val frac = ((shownValue() - minVal) / span).coerceIn(0f, 1f)
    val progressX = frac * w
    val needleFrac = ((needleVal - minVal) / span).coerceIn(0f, 1f)
    val needleCenterX = needleFrac * w

    val baselineY = h * 0.67f
    val maxUp = (baselineY - dp(4f)).coerceIn(dp(12f), dp(19f))
    val maxDown = (h - baselineY - dp(3f)).coerceIn(dp(4.5f), dp(7.5f))
    val minUp = dp(3.0f)
    val minDown = dp(1.6f)
    val radius = barWidth / 2f
    val mirrorGap = dp(0.9f)

    fun drawBarPass(topColor: Int, refColor: Int) {
      for (i in bars.indices) {
        val left = i * step
        val cx = left + barWidth / 2f
        val boost = if (dragLift > 0.01f && isEnabled) {
          val dist = (cx - needleCenterX) / (step * 3.6f).coerceAtLeast(1f)
          1f + dragLift * 0.24f * exp(-dist * dist)
        } else {
          1f
        }
        val amp = bars[i]
        val upH = (amp * maxUp * boost).coerceIn(minUp, maxUp * 1.16f)
        val downH = (amp * maxDown * (1f + dragLift * 0.12f)).coerceAtLeast(minDown)

        paint.color = topColor
        rect.set(left, baselineY - upH, left + barWidth, baselineY - mirrorGap / 2f)
        canvas.drawRoundRect(rect, radius, radius, paint)

        paint.color = refColor
        rect.set(left, baselineY + mirrorGap / 2f, left + barWidth, baselineY + mirrorGap / 2f + downH)
        canvas.drawRoundRect(rect, radius, radius, paint)
      }
    }

    drawBarPass(unplayedBarColor, unplayedRefColor)

    if (isEnabled && progressX > 0f) {
      val save = canvas.save()
      canvas.clipRect(0f, 0f, progressX, h)
      drawBarPass(accentColor, playedRefColor)
      canvas.restoreToCount(save)
    }

    if (isEnabled && dragLift > 0.02f) {
      val needleW = dp(2.6f + 0.6f * dragLift)
      val needleTop = (baselineY - maxUp - dp(2f)).coerceAtLeast(dp(1f))
      val needleBottom = (baselineY + maxDown + dp(2f)).coerceAtMost(h - dp(1f))
      val needleX = (needleCenterX - needleW / 2f).coerceIn(0f, (w - needleW).coerceAtLeast(0f))
      paint.color = GraceUIKitHelpers.withAlpha(accentColor, (0.95f * dragLift).coerceIn(0f, 1f))
      rect.set(needleX, needleTop, needleX + needleW, needleBottom)
      canvas.drawRoundRect(rect, needleW / 2f, needleW / 2f, paint)
    }
  }
}

private fun generateWaveformBars(seed: String, count: Int): FloatArray {
  if (count <= 0) return FloatArray(0)
  var h = 0x811c9dc5.toInt()
  for (ch in seed) {
    h = (h xor ch.code) * 0x01000193
  }
  var state = if (h == 0) 0x9e3779b9.toInt() else h
  fun nextFloat(): Float {
    state = state xor (state shl 13)
    state = state xor (state ushr 17)
    state = state xor (state shl 5)
    return ((state ushr 1) and 0x7fffffff).toFloat() / 0x7fffffff.toFloat()
  }
  val phase1 = nextFloat() * 6.2831855f
  val phase2 = nextFloat() * 6.2831855f
  val phase3 = nextFloat() * 6.2831855f
  val peakCenter = 0.56f + nextFloat() * 0.18f
  val raw = FloatArray(count) { nextFloat() }
  val smooth = FloatArray(count) { i ->
    val a = raw[(i - 1).coerceAtLeast(0)]
    val b = raw[i]
    val c = raw[(i + 1).coerceAtMost(count - 1)]
    a * 0.25f + b * 0.50f + c * 0.25f
  }
  fun smoothstep(edge0: Float, edge1: Float, x: Float): Float {
    val t = ((x - edge0) / (edge1 - edge0)).coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
  }
  return FloatArray(count) { i ->
    val t = if (count == 1) 0.5f else i.toFloat() / (count - 1).toFloat()
    val intro = 0.34f + 0.66f * smoothstep(0f, 0.09f, t)
    val outro = 0.30f + 0.70f * smoothstep(1f, 0.89f, t)
    val phrase = 0.54f +
      0.20f * sin(t * 13.2f + phase1) +
      0.13f * sin(t * 27.6f + phase2) +
      0.07f * cos(t * 43.0f + phase3)
    val d = (t - peakCenter) / 0.22f
    val climax = 0.15f * exp(-d * d)
    val detail = (smooth[i] - 0.5f) * 0.42f
    ((phrase + climax + detail) * intro * outro).coerceIn(0.16f, 1f)
  }
}
