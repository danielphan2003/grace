package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.os.Bundle
import android.os.SystemClock
import android.view.Choreographer
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.SeekBar
import androidx.core.graphics.ColorUtils
import androidx.core.view.AccessibilityDelegateCompat
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import com.google.android.material.R as MaterialR
import com.google.android.material.color.MaterialColors
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

internal enum class GraceSeekbarStyle {
  Normal,
  Standard,
  Wavy,
  Slim,
  Liquid;

  companion object {
    fun parse(raw: String): GraceSeekbarStyle = when (raw.lowercase()) {
      "normal" -> Normal
      "standard" -> Standard
      "wavy" -> Wavy
      "slim" -> Slim
      "liquid" -> Liquid
      else -> Wavy
    }
  }
}

private class StyledScrubFilter(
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
 * Native Canvas seekbar supporting all five mpvRx-inspired styles:
 * Normal, Standard, Wavy (SquigglySeekbar), Slim, and Liquid (damped glass capsule).
 *
 * All spring transitions and wave drift run natively on Android's Choreographer and
 * automatically pause when detached, hidden, or when the system disables animators.
 */
internal class GraceStyledSeekbarView(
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

  private var style: GraceSeekbarStyle = GraceSeekbarStyle.Wavy
  private var configuredOnce = false
  private var isPlaying: Boolean = false
  private var minVal: Float = 0f
  private var maxVal: Float = 1f
  private var currentVal: Float = 0f
  private var dragVal: Float? = null
  private var scrubFilter: StyledScrubFilter? = null
  private var touchState: TouchState = TouchState.IDLE
  private var downX: Float = 0f
  private var downY: Float = 0f

  private val density = context.resources.displayMetrics.density
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
  private fun dp(v: Float): Float = v * density

  private var primaryColor: Int = Color.WHITE
  private var unplayedColor: Int = Color.GRAY
  private var surfaceHighColor: Int = Color.DKGRAY
  private var isDarkTheme: Boolean = true

  // Reusable drawing objects
  private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
  }
  private val shadowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val rect = RectF()
  private val trackPath = Path()
  private val wavyPath = Path()
  private val radii = FloatArray(8)

  private var liquidGradient: LinearGradient? = null
  private var liquidGradientLeft = Float.NaN
  private var liquidGradientTop = Float.NaN
  private var liquidGradientBottom = Float.NaN
  private var liquidGradientTopColor = 0
  private var liquidGradientBottomColor = 0

  // Spring states matching mpvRx Seekbar.kt motion tokens
  private val trackHeightSpring = SpringScalar(dp(8f), stiffness = 380f, dampingRatio = 0.8f, threshold = 0.05f)
  private val thumbRadiusSpring = SpringScalar(dp(6.5f), stiffness = 380f, dampingRatio = 0.8f, threshold = 0.05f)
  private val standardThumbWidthSpring = SpringScalar(dp(6f), stiffness = 900f, dampingRatio = 0.9f, threshold = 0.05f)
  private val wavyHeightFracSpring = SpringScalar(0f, stiffness = 380f, dampingRatio = 0.8f, threshold = 0.002f)
  private val wavyThumbVisSpring = SpringScalar(1f, stiffness = 1600f, dampingRatio = 1.0f, threshold = 0.002f)

  private val liquidPressSpring = SpringScalar(0f, stiffness = 1000f, dampingRatio = 1.0f, threshold = 0.002f)
  private val liquidScaleXSpring = SpringScalar(1f, stiffness = 250f, dampingRatio = 0.6f, threshold = 0.002f)
  private val liquidScaleYSpring = SpringScalar(1f, stiffness = 250f, dampingRatio = 0.7f, threshold = 0.002f)
  private val liquidVelSpring = SpringScalar(0f, stiffness = 300f, dampingRatio = 0.5f, threshold = 0.02f)

  private var phaseOffsetPx: Float = 0f
  private var pendingWavyRestoreAtMs: Long = 0L
  private var lastDragX: Float = 0f
  private var lastDragTimeMs: Long = 0L

  private var attached = false
  private var windowVisible = true
  private var frameScheduled = false
  private var lastFrameNanos = 0L

  private val choreographer = Choreographer.getInstance()
  private val frameCallback = Choreographer.FrameCallback { frameTimeNanos ->
    frameScheduled = false
    onFrame(frameTimeNanos)
  }

  private val isEffectivelyVisible: Boolean
    get() = attached && windowVisible && visibility == VISIBLE && isShown && alpha > 0.001f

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
          info.contentDescription = this@GraceStyledSeekbarView.contentDescription ?: "Playback position"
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

  private fun shownValue(): Float = (dragVal ?: currentVal).coerceIn(minVal, maxVal)

  private fun commitDirectSeek(target: Float) {
    val clamped = target.coerceIn(minVal, maxVal)
    currentVal = clamped
    updateStateDescription()
    invalidate()
    onChange(clamped)
    onEnd(clamped)
  }

  fun refreshPalette() {
    val p = GraceUIKitHelpers.activePalette
    isDarkTheme = p?.dark ?: GraceUIKitHelpers.resolvedDark()
    primaryColor = p?.primary ?: MaterialColors.getColor(context, androidx.appcompat.R.attr.colorPrimary, Color.WHITE)
    surfaceHighColor = p?.surfaceContainerHigh
      ?: MaterialColors.getColor(context, MaterialR.attr.colorSurfaceContainerHigh, Color.DKGRAY)
    unplayedColor = GraceUIKitHelpers.withAlpha(primaryColor, 0.24f)
    invalidate()
  }

  fun configure(
    nextStyle: GraceSeekbarStyle,
    playing: Boolean,
    minVal: Float,
    maxVal: Float,
    currentVal: Float,
    isEnabled: Boolean,
    description: String,
  ) {
    val styleChanged = style != nextStyle
    val playingChanged = isPlaying != playing
    style = nextStyle
    isPlaying = playing
    this.minVal = minVal
    this.maxVal = maxVal.coerceAtLeast(minVal + 1f)
    if (dragVal == null) {
      this.currentVal = currentVal.coerceIn(this.minVal, this.maxVal)
    }
    this.isEnabled = isEnabled
    val interruptedScrub = if (!isEnabled && touchState == TouchState.SCRUBBING) {
      (dragVal ?: currentVal).coerceIn(this.minVal, this.maxVal)
    } else {
      null
    }
    if (!isEnabled) {
      dragVal = null
      scrubFilter = null
      touchState = TouchState.IDLE
    }
    if (interruptedScrub != null) {
      this.currentVal = interruptedScrub
    }
    this.contentDescription = description
    updateSpringTargets(snap = !configuredOnce || styleChanged, playingJustResumed = playingChanged && playing)
    configuredOnce = true
    updateStateDescription()
    invalidate()
    ensureFrameLoop()
    if (interruptedScrub != null) {
      onChange(interruptedScrub)
      onEnd(interruptedScrub)
    }
  }

  private fun updateSpringTargets(snap: Boolean = false, playingJustResumed: Boolean = false) {
    val scrubbing = dragVal != null
    val paused = !isPlaying

    val targetTrackH = when (style) {
      GraceSeekbarStyle.Normal -> if (scrubbing) dp(6f) else dp(4f)
      GraceSeekbarStyle.Standard -> if (paused || scrubbing) dp(5.6f) else dp(8f)
      GraceSeekbarStyle.Wavy -> dp(5f)
      GraceSeekbarStyle.Slim -> when {
        scrubbing -> dp(15f)
        paused -> dp(6f)
        else -> dp(8f)
      }
      GraceSeekbarStyle.Liquid -> if (paused) dp(8f) else dp(6f)
    }
    val trackStiffness = if (style == GraceSeekbarStyle.Slim && scrubbing) 500f else 380f
    val trackDamping = if (style == GraceSeekbarStyle.Slim && scrubbing) 0.75f else 0.8f

    val targetThumbR = if (scrubbing) dp(9f) else dp(6.5f)
    val targetStdThumbW = if (scrubbing) dp(3f) else dp(6f)
    val targetWavyThumbVis = if (scrubbing) 0f else 1f
    val shouldFlattenWave = paused || scrubbing
    val targetLiquidPress = if (scrubbing) 1f else 0f
    val targetLiquidScale = if (scrubbing) 1.48f else 1f

    if (snap) {
      trackHeightSpring.snapTo(targetTrackH)
      thumbRadiusSpring.snapTo(targetThumbR)
      standardThumbWidthSpring.snapTo(targetStdThumbW)
      wavyThumbVisSpring.snapTo(targetWavyThumbVis)
      wavyHeightFracSpring.snapTo(if (shouldFlattenWave) 0f else 1f)
      pendingWavyRestoreAtMs = 0L
      liquidPressSpring.snapTo(targetLiquidPress)
      liquidScaleXSpring.snapTo(targetLiquidScale)
      liquidScaleYSpring.snapTo(targetLiquidScale)
      liquidVelSpring.snapTo(0f)
      return
    }

    trackHeightSpring.setTarget(targetTrackH, trackStiffness, trackDamping)
    thumbRadiusSpring.setTarget(targetThumbR, 380f, 0.8f)
    standardThumbWidthSpring.setTarget(targetStdThumbW, 900f, 0.9f)
    wavyThumbVisSpring.setTarget(targetWavyThumbVis, 1600f, 1.0f)

    if (shouldFlattenWave) {
      pendingWavyRestoreAtMs = 0L
      wavyHeightFracSpring.setTarget(0f, 380f, 0.8f)
    } else if (playingJustResumed || wavyHeightFracSpring.target < 0.5f) {
      // Match mpvRx 60ms restore delay before lifting the wave back up.
      pendingWavyRestoreAtMs = SystemClock.uptimeMillis() + 60L
    }

    liquidPressSpring.setTarget(targetLiquidPress, 1000f, 1.0f)
    liquidScaleXSpring.setTarget(targetLiquidScale, 250f, 0.6f)
    liquidScaleYSpring.setTarget(targetLiquidScale, 250f, 0.7f)
    if (!scrubbing) {
      liquidVelSpring.setTarget(0f, 300f, 0.5f)
    }
  }

  private fun hasActiveSprings(): Boolean =
    pendingWavyRestoreAtMs > 0L ||
      !trackHeightSpring.isSettled ||
      !thumbRadiusSpring.isSettled ||
      !standardThumbWidthSpring.isSettled ||
      !wavyHeightFracSpring.isSettled ||
      !wavyThumbVisSpring.isSettled ||
      !liquidPressSpring.isSettled ||
      !liquidScaleXSpring.isSettled ||
      !liquidScaleYSpring.isSettled ||
      !liquidVelSpring.isSettled

  private fun needsAnimationFrame(): Boolean {
    if (!isEffectivelyVisible) return false
    val animEnabled = ValueAnimator.areAnimatorsEnabled()
    if (!animEnabled) return false
    if (style == GraceSeekbarStyle.Wavy && isPlaying && dragVal == null && wavyHeightFracSpring.value > 0.02f) {
      return true
    }
    return hasActiveSprings()
  }

  private fun ensureFrameLoop() {
    if (!frameScheduled && needsAnimationFrame()) {
      frameScheduled = true
      lastFrameNanos = 0L
      choreographer.postFrameCallback(frameCallback)
    }
  }

  private fun stopFrameLoop() {
    if (frameScheduled) {
      choreographer.removeFrameCallback(frameCallback)
      frameScheduled = false
    }
    lastFrameNanos = 0L
  }

  private fun onFrame(frameTimeNanos: Long) {
    if (!isEffectivelyVisible) {
      lastFrameNanos = 0L
      return
    }
    val springsActive = hasActiveSprings()
    // When all springs are settled and only the slow steady-state wave drift is running,
    // cap redraws to ~60fps (~16ms) instead of redrawing every 8.3ms on 120Hz displays.
    if (!springsActive && lastFrameNanos != 0L && (frameTimeNanos - lastFrameNanos) < 15_500_000L) {
      if (needsAnimationFrame()) {
        frameScheduled = true
        choreographer.postFrameCallback(frameCallback)
      }
      return
    }
    val dtSec = if (lastFrameNanos == 0L) 0.016f else ((frameTimeNanos - lastFrameNanos) / 1_000_000_000f).coerceIn(0.001f, 0.05f)
    lastFrameNanos = frameTimeNanos

    if (pendingWavyRestoreAtMs > 0L && SystemClock.uptimeMillis() >= pendingWavyRestoreAtMs) {
      pendingWavyRestoreAtMs = 0L
      if (isPlaying && dragVal == null) {
        wavyHeightFracSpring.setTarget(1f, 380f, 0.8f)
      }
    }

    trackHeightSpring.step(dtSec)
    thumbRadiusSpring.step(dtSec)
    standardThumbWidthSpring.step(dtSec)
    wavyHeightFracSpring.step(dtSec)
    wavyThumbVisSpring.step(dtSec)
    liquidPressSpring.step(dtSec)
    liquidScaleXSpring.step(dtSec)
    liquidScaleYSpring.step(dtSec)
    liquidVelSpring.step(dtSec)

    if (style == GraceSeekbarStyle.Wavy && isPlaying && dragVal == null && wavyHeightFracSpring.value > 0.02f) {
      val waveLengthPx = dp(28f)
      val phaseSpeedPx = dp(12f)
      phaseOffsetPx = (phaseOffsetPx + dtSec * phaseSpeedPx) % waveLengthPx
    }

    invalidate()
    if (needsAnimationFrame()) {
      frameScheduled = true
      choreographer.postFrameCallback(frameCallback)
    } else {
      lastFrameNanos = 0L
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    windowVisible = windowVisibility == VISIBLE
    ensureFrameLoop()
  }

  override fun onDetachedFromWindow() {
    attached = false
    stopFrameLoop()
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    windowVisible = visibility == VISIBLE
    if (windowVisible) ensureFrameLoop() else stopFrameLoop()
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    super.onVisibilityChanged(changedView, visibility)
    if (isEffectivelyVisible) ensureFrameLoop() else stopFrameLoop()
  }

  private fun updateStateDescription() {
    val shown = shownValue()
    ViewCompat.setStateDescription(
      this,
      "${GraceUIKitHelpers.formatClockMs(shown)} of ${GraceUIKitHelpers.formatClockMs(maxVal)}",
    )
  }

  private fun refreshAfterTouch() {
    updateSpringTargets()
    updateStateDescription()
    invalidate()
    ensureFrameLoop()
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
              val now = event.eventTime.takeIf { it > 0L } ?: SystemClock.uptimeMillis()
              val filter = StyledScrubFilter(
                initialX = event.x,
                initialUptimeMs = now,
                holdSlopPx = dp(2.5f),
              )
              scrubFilter = filter
              lastDragX = filter.outputX
              lastDragTimeMs = now
              val pos = valueAtX(filter.outputX)
              dragVal = pos
              updateSpringTargets()
              onStart()
              onChange(pos)
              updateStateDescription()
              invalidate()
              ensureFrameLoop()
            }
            return true
          }
          TouchState.SCRUBBING -> {
            val filter = scrubFilter ?: return true
            val now = event.eventTime.takeIf { it > 0L } ?: SystemClock.uptimeMillis()
            val filteredX = filter.update(event.x, now)
            val dtMs = (now - lastDragTimeMs).coerceAtLeast(8L)
            val velDpPerSec = ((filteredX - lastDragX) / density) / (dtMs / 1000f)
            if (style == GraceSeekbarStyle.Liquid) {
              val normalized = (velDpPerSec / 650f).coerceIn(-1.2f, 1.2f)
              liquidVelSpring.setTarget(normalized, 300f, 0.5f)
              ensureFrameLoop()
            }
            lastDragX = filteredX
            lastDragTimeMs = now
            val pos = valueAtX(filteredX)
            if (pos != dragVal) {
              dragVal = pos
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
            touchState = TouchState.IDLE
            refreshAfterTouch()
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
            touchState = TouchState.IDLE
            refreshAfterTouch()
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
            refreshAfterTouch()
            onEnd(fallback)
            parent?.requestDisallowInterceptTouchEvent(false)
            return true
          }
          TouchState.PENDING, TouchState.YIELDED -> {
            scrubFilter = null
            dragVal = null
            touchState = TouchState.IDLE
            parent?.requestDisallowInterceptTouchEvent(false)
            return true
          }
          TouchState.IDLE -> return false
        }
      }
    }
    return super.onTouchEvent(event)
  }

  override fun performClick(): Boolean {
    super.performClick()
    return true
  }

  private fun drawAsymmetricRoundRect(
    canvas: Canvas,
    left: Float,
    top: Float,
    right: Float,
    bottom: Float,
    leftRadius: Float,
    rightRadius: Float,
    color: Int,
  ) {
    if (right - left <= 0.5f || bottom - top <= 0.5f) return
    fillPaint.color = color
    if (abs(leftRadius - rightRadius) <= 0.25f) {
      rect.set(left, top, right, bottom)
      canvas.drawRoundRect(rect, leftRadius, leftRadius, fillPaint)
      return
    }
    radii[0] = leftRadius
    radii[1] = leftRadius
    radii[2] = rightRadius
    radii[3] = rightRadius
    radii[4] = rightRadius
    radii[5] = rightRadius
    radii[6] = leftRadius
    radii[7] = leftRadius
    trackPath.reset()
    rect.set(left, top, right, bottom)
    trackPath.addRoundRect(rect, radii, Path.Direction.CW)
    canvas.drawPath(trackPath, fillPaint)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val w = width.toFloat()
    val h = height.toFloat()
    if (w <= 1f || h <= 1f) return

    val span = (maxVal - minVal).coerceAtLeast(1f)
    val progress = ((shownValue() - minVal) / span).coerceIn(0f, 1f)
    val playedPx = (w * progress).coerceIn(0f, w)
    val centerY = h / 2f

    when (style) {
      GraceSeekbarStyle.Normal -> drawNormal(canvas, w, centerY, playedPx)
      GraceSeekbarStyle.Standard -> drawStandard(canvas, w, centerY, playedPx)
      GraceSeekbarStyle.Wavy -> drawWavy(canvas, w, h, centerY, progress, playedPx)
      GraceSeekbarStyle.Slim -> drawSlim(canvas, w, centerY, playedPx)
      GraceSeekbarStyle.Liquid -> drawLiquid(canvas, w, centerY, playedPx)
    }
  }

  private fun drawNormal(canvas: Canvas, w: Float, centerY: Float, playedPx: Float) {
    val trackH = trackHeightSpring.value.coerceAtLeast(dp(2f))
    val r = trackH / 2f
    val thumbR = thumbRadiusSpring.value.coerceAtLeast(dp(4f))

    fillPaint.color = unplayedColor
    rect.set(0f, centerY - r, w, centerY + r)
    canvas.drawRoundRect(rect, r, r, fillPaint)

    if (playedPx > 0.5f) {
      fillPaint.color = primaryColor
      rect.set(0f, centerY - r, playedPx, centerY + r)
      canvas.drawRoundRect(rect, r, r, fillPaint)
    }

    val thumbX = if (w > thumbR * 2f) playedPx.coerceIn(thumbR, w - thumbR) else w / 2f
    fillPaint.color = primaryColor
    canvas.drawCircle(thumbX, centerY, thumbR, fillPaint)
  }

  private fun drawStandard(canvas: Canvas, w: Float, centerY: Float, playedPx: Float) {
    val trackH = trackHeightSpring.value.coerceAtLeast(dp(3f))
    val outerR = trackH / 2f
    val innerR = min(dp(2f), outerR)
    val thumbW = standardThumbWidthSpring.value.coerceAtLeast(dp(2.5f))
    val thumbH = dp(24f)
    val gapHalf = (thumbW + dp(10f)) / 2f

    val leftEnd = (playedPx - gapHalf).coerceIn(0f, w)
    val rightStart = (playedPx + gapHalf).coerceIn(0f, w)

    if (leftEnd > 0.5f) {
      drawAsymmetricRoundRect(
        canvas,
        0f,
        centerY - outerR,
        leftEnd,
        centerY + outerR,
        outerR,
        innerR,
        primaryColor,
      )
    }

    if (w - rightStart > 0.5f) {
      drawAsymmetricRoundRect(
        canvas,
        rightStart,
        centerY - outerR,
        w,
        centerY + outerR,
        innerR,
        outerR,
        unplayedColor,
      )
    }

    val thumbLeft = (playedPx - thumbW / 2f).coerceIn(0f, max(0f, w - thumbW))
    fillPaint.color = primaryColor
    rect.set(thumbLeft, centerY - thumbH / 2f, thumbLeft + thumbW, centerY + thumbH / 2f)
    canvas.drawRoundRect(rect, thumbW / 2f, thumbW / 2f, fillPaint)
  }

  private fun drawWavy(
    canvas: Canvas,
    w: Float,
    h: Float,
    centerY: Float,
    progress: Float,
    playedPx: Float,
  ) {
    val strokeW = dp(5f)
    val halfStroke = strokeW / 2f
    val heightFrac = wavyHeightFracSpring.value.coerceIn(0f, 1f)
    val lineAmp = dp(2.4f)

    if (heightFrac <= 0.05f) {
      // Flattened straight pill track matching mpvRx
      fillPaint.color = unplayedColor
      rect.set(0f, centerY - halfStroke, w, centerY + halfStroke)
      canvas.drawRoundRect(rect, halfStroke, halfStroke, fillPaint)

      if (playedPx > 0.5f) {
        val rightR = if (playedPx >= w - 0.5f) halfStroke else 0f
        drawAsymmetricRoundRect(
          canvas,
          0f,
          centerY - halfStroke,
          playedPx,
          centerY + halfStroke,
          halfStroke,
          rightR,
          primaryColor,
        )
      }
    } else {
      val waveLength = dp(28f)
      val transitionLength = 1.5f * waveLength
      val waveProgressPx = w * progress

      fun computeAmp(x: Float, sign: Float): Float {
        val coeff = ((waveProgressPx + transitionLength / 2f - x) / transitionLength).coerceIn(0f, 1f)
        return sign * heightFrac * lineAmp * coeff
      }

      wavyPath.reset()
      val waveStart = -phaseOffsetPx - waveLength / 2f
      wavyPath.moveTo(waveStart, centerY)
      var currentX = waveStart
      var waveSign = 1f
      var currentAmp = computeAmp(currentX, waveSign)
      val halfWave = waveLength / 2f

      while (currentX < w + halfWave) {
        waveSign = -waveSign
        val nextX = currentX + halfWave
        val midX = currentX + halfWave / 2f
        val nextAmp = computeAmp(nextX, waveSign)
        wavyPath.cubicTo(
          midX,
          centerY + currentAmp,
          midX,
          centerY + nextAmp,
          nextX,
          centerY + nextAmp,
        )
        currentAmp = nextAmp
        currentX = nextX
      }

      fun wavyYAtX(targetX: Float): Float {
        val segFloat = (targetX - waveStart) / halfWave
        val seg = max(0, segFloat.toInt())
        val x0 = waveStart + seg * halfWave
        val x1 = x0 + halfWave
        val sign0 = if (seg % 2 == 0) 1f else -1f
        val y0 = centerY + computeAmp(x0, sign0)
        val y1 = centerY + computeAmp(x1, -sign0)
        val u = ((targetX - x0) / halfWave).coerceIn(0f, 1f)
        var t = u
        repeat(4) {
          val f = 1.5f * t - 1.5f * t * t + t * t * t - u
          val df = 1.5f - 3f * t + 3f * t * t
          t -= f / df
        }
        t = t.coerceIn(0f, 1f)
        val mt = 1f - t
        return y0 * mt * mt * (1f + 2f * t) + y1 * t * t * (3f - 2f * t)
      }

      fun drawWaveSegment(startX: Float, endX: Float, color: Int) {
        if (endX - startX <= 0.5f) return
        val thickness = min(strokeW, endX - startX)
        val r = thickness / 2f
        val bodyStart = startX + r
        val bodyEnd = endX - r
        fillPaint.color = color
        if (bodyEnd - bodyStart <= 0.5f) {
          canvas.drawCircle(bodyStart, wavyYAtX(bodyStart), r, fillPaint)
          return
        }
        strokePaint.color = color
        strokePaint.strokeWidth = thickness
        val save = canvas.save()
        canvas.clipRect(bodyStart, 0f, bodyEnd, h)
        canvas.drawPath(wavyPath, strokePaint)
        canvas.restoreToCount(save)
        canvas.drawCircle(bodyStart, wavyYAtX(bodyStart), r, fillPaint)
        canvas.drawCircle(bodyEnd, wavyYAtX(bodyEnd), r, fillPaint)
      }

      // Base unplayed wave (transitions smoothly to straight line past playhead)
      drawWaveSegment(0f, w, unplayedColor)
      // Played wavy overlay
      if (playedPx > 0.5f) {
        drawWaveSegment(0f, playedPx, primaryColor)
      }
    }

    // Vertical pill thumb (fades out while scrubbing)
    val thumbVis = wavyThumbVisSpring.value.coerceIn(0f, 1f)
    val barHalfH = (lineAmp + strokeW) * thumbVis
    val barW = dp(5f) * thumbVis
    if (barHalfH > 0.5f && thumbVis > 0.05f) {
      val halfW = barW / 2f
      val thumbX = if (w > barW) playedPx.coerceIn(halfW, w - halfW) else w / 2f
      fillPaint.color = GraceUIKitHelpers.withAlpha(primaryColor, thumbVis)
      rect.set(thumbX - halfW, centerY - barHalfH, thumbX + halfW, centerY + barHalfH)
      canvas.drawRoundRect(rect, halfW, halfW, fillPaint)
    }
  }

  private fun drawPillTrack(canvas: Canvas, w: Float, centerY: Float, r: Float, playedPx: Float) {
    fillPaint.color = unplayedColor
    rect.set(0f, centerY - r, w, centerY + r)
    canvas.drawRoundRect(rect, r, r, fillPaint)

    if (playedPx > 0.5f) {
      val save = canvas.save()
      trackPath.reset()
      trackPath.addRoundRect(rect, r, r, Path.Direction.CW)
      canvas.clipPath(trackPath)
      fillPaint.color = primaryColor
      canvas.drawRect(0f, centerY - r, playedPx, centerY + r, fillPaint)
      canvas.restoreToCount(save)
    }
  }

  private fun drawSlim(canvas: Canvas, w: Float, centerY: Float, playedPx: Float) {
    val trackH = trackHeightSpring.value.coerceAtLeast(dp(4f))
    drawPillTrack(canvas, w, centerY, trackH / 2f, playedPx)
  }

  private fun drawLiquid(canvas: Canvas, w: Float, centerY: Float, playedPx: Float) {
    val trackH = trackHeightSpring.value.coerceAtLeast(dp(4f))
    drawPillTrack(canvas, w, centerY, trackH / 2f, playedPx)

    val baseW = dp(40f)
    val baseH = dp(24f)
    val press = liquidPressSpring.value.coerceIn(0f, 1f)
    val vel = (liquidVelSpring.value * 0.25f).coerceIn(-0.2f, 0.2f)
    val sx = (liquidScaleXSpring.value / (1f - (vel * 0.75f).coerceIn(-0.18f, 0.18f))).coerceIn(0.85f, 1.75f)
    val sy = (liquidScaleYSpring.value * (1f - (vel * 0.25f).coerceIn(-0.14f, 0.14f))).coerceIn(0.85f, 1.75f)

    val thumbW = baseW * sx
    val thumbH = baseH * sy
    val halfBaseW = baseW / 2f
    val centerX = if (w > baseW) playedPx.coerceIn(halfBaseW, w - halfBaseW) else w / 2f
    val left = (centerX - thumbW / 2f).coerceIn(dp(1f), max(dp(1f), w - thumbW - dp(1f)))
    val top = centerY - thumbH / 2f
    val right = left + thumbW
    val bottom = centerY + thumbH / 2f
    val capR = thumbH / 2f

    shadowPaint.color = Color.argb((26 + (press * 24)).toInt(), 0, 0, 0)
    rect.set(left, top + dp(1.5f), right, bottom + dp(2.5f))
    canvas.drawRoundRect(rect, capR, capR, shadowPaint)

    if (press > 0.04f) {
      val save = canvas.save()
      trackPath.reset()
      rect.set(left, top, right, bottom)
      trackPath.addRoundRect(rect, capR, capR, Path.Direction.CW)
      canvas.clipPath(trackPath)
      val lensTrackH = trackH * (1f + 0.55f * press)
      val lensR = lensTrackH / 2f
      fillPaint.color = GraceUIKitHelpers.withAlpha(unplayedColor, 0.55f * press)
      canvas.drawRect(left, centerY - lensR, right, centerY + lensR, fillPaint)
      val splitX = playedPx.coerceIn(left, right)
      if (splitX > left) {
        fillPaint.color = GraceUIKitHelpers.withAlpha(primaryColor, 0.65f * press)
        canvas.drawRect(left, centerY - lensR, splitX, centerY + lensR, fillPaint)
      }
      canvas.restoreToCount(save)
    }

    val tintedSurface = ColorUtils.blendARGB(surfaceHighColor, primaryColor, 0.22f)
    val idleFill = if (isDarkTheme) ColorUtils.blendARGB(Color.WHITE, primaryColor, 0.14f) else Color.WHITE
    val bodyBase = ColorUtils.blendARGB(idleFill, tintedSurface, press)
    val bodyAlpha = (0.94f - 0.50f * press).coerceIn(0.35f, 0.96f)
    val gradientTopColor =
      GraceUIKitHelpers.withAlpha(ColorUtils.blendARGB(bodyBase, Color.WHITE, 0.35f), bodyAlpha)
    val gradientBottomColor =
      GraceUIKitHelpers.withAlpha(bodyBase, (bodyAlpha * 0.88f).coerceIn(0.28f, 0.95f))
    val cachedGradient = liquidGradient
    val gradient = if (
      cachedGradient != null &&
      liquidGradientLeft == left &&
      liquidGradientTop == top &&
      liquidGradientBottom == bottom &&
      liquidGradientTopColor == gradientTopColor &&
      liquidGradientBottomColor == gradientBottomColor
    ) {
      cachedGradient
    } else {
      LinearGradient(
        left,
        top,
        left,
        bottom,
        gradientTopColor,
        gradientBottomColor,
        Shader.TileMode.CLAMP,
      ).also {
        liquidGradient = it
        liquidGradientLeft = left
        liquidGradientTop = top
        liquidGradientBottom = bottom
        liquidGradientTopColor = gradientTopColor
        liquidGradientBottomColor = gradientBottomColor
      }
    }
    fillPaint.shader = gradient
    rect.set(left, top, right, bottom)
    canvas.drawRoundRect(rect, capR, capR, fillPaint)
    fillPaint.shader = null

    strokePaint.strokeWidth = dp(1.25f)
    strokePaint.color = GraceUIKitHelpers.withAlpha(
      Color.WHITE,
      if (isDarkTheme) (0.34f + 0.36f * press) else (0.55f + 0.30f * press),
    )
    rect.set(left + dp(0.75f), top + dp(0.75f), right - dp(0.75f), bottom - dp(0.75f))
    canvas.drawRoundRect(rect, (capR - dp(0.75f)).coerceAtLeast(1f), (capR - dp(0.75f)).coerceAtLeast(1f), strokePaint)
  }
}
