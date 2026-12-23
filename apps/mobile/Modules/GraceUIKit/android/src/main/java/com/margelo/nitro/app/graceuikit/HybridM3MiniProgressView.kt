package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.SystemClock
import android.view.View
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

/**
 * High-refresh native progress overlay for the mini-player pill.
 * Interpolates smoothly on the Android render thread between player position anchors
 * and automatically stops invalidating when paused, hidden, expanded, or backgrounded.
 */
class HybridM3MiniProgressView
private constructor(
  override val nativeState: ViewState,
  private val canvasView: MiniProgressCanvasView,
) : HybridM3MiniProgressViewSpec(), NativeView, ViewOperations by nativeState {

  override var trackId: String = ""
    set(value) {
      if (field == value) return
      field = value
      canvasView.resetForTrack(positionMs)
    }

  override var positionMs: Double = 0.0
    set(value) {
      val clean = if (value.isFinite() && value >= 0.0) value else 0.0
      if (field == clean) return
      field = clean
      canvasView.updateAnchorPosition(clean)
    }

  override var durationMs: Double = 0.0
    set(value) {
      val clean = if (value.isFinite() && value >= 0.0) value else 0.0
      if (field == clean) return
      field = clean
      canvasView.durationMs = clean
      canvasView.invalidate()
    }

  override var isPlaying: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      canvasView.setPlaying(value, positionMs)
    }

  override var playbackSpeed: Double = 1.0
    set(value) {
      val clean = if (value.isFinite() && value > 0.0) value.coerceIn(0.25, 4.0) else 1.0
      if (field == clean) return
      field = clean
      canvasView.setSpeed(clean)
    }

  override var active: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      canvasView.setActive(value)
    }

  override var fillColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      canvasView.setFillColor(parseCssHexColor(value))
    }

  override var barColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      canvasView.setBarColor(parseCssHexColor(value))
    }

  init {
    nativeState.bind(this)
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    canvasView.syncAnimationLoop()
  }

  companion object : HybridM3MiniProgressViewSpec.Companion {
    override fun constructor(): HybridM3MiniProgressView {
      val view = MiniProgressCanvasView(GraceUIKitHelpers.themedContext())
      return HybridM3MiniProgressView(ViewState(view), view)
    }

    private fun parseCssHexColor(raw: String): Int {
      val trimmed = raw.trim()
      if (trimmed.isEmpty()) return Color.TRANSPARENT
      val hex = if (trimmed.startsWith("#")) trimmed.substring(1) else trimmed
      return runCatching {
        when (hex.length) {
          6 -> Color.parseColor("#$hex")
          8 -> {
            // CSS #RRGGBBAA -> Android #AARRGGBB
            val rrggbb = hex.substring(0, 6)
            val aa = hex.substring(6, 8)
            Color.parseColor("#$aa$rrggbb")
          }
          else -> Color.parseColor(trimmed)
        }
      }.getOrDefault(Color.TRANSPARENT)
    }
  }
}

private class MiniProgressCanvasView(context: Context) : View(context) {
  private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
    color = Color.TRANSPARENT
  }
  private val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
    color = Color.TRANSPARENT
  }
  private val barHeightPx = GraceUIKitHelpers.dp(context, 2f).toFloat().coerceAtLeast(2f)

  var durationMs: Double = 0.0
  private var anchorPositionMs: Double = 0.0
  private var anchorUptimeMs: Long = SystemClock.uptimeMillis()
  private var playing: Boolean = false
  private var speed: Double = 1.0
  private var active: Boolean = true
  private var attached: Boolean = false
  private var windowVisible: Boolean = true
  private var tickScheduled: Boolean = false
  private val tickRunnable = Runnable {
    tickScheduled = false
    if (shouldAnimate()) {
      invalidate()
    }
  }

  init {
    isClickable = false
    isFocusable = false
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  private fun currentInterpolatedPositionMs(nowUptimeMs: Long): Double {
    if (durationMs <= 0.0) return 0.0
    if (!playing || !active || !animatorsEnabled()) {
      return anchorPositionMs.coerceIn(0.0, durationMs)
    }
    val elapsed = (nowUptimeMs - anchorUptimeMs).coerceAtLeast(0L).toDouble() * speed
    return (anchorPositionMs + elapsed).coerceIn(0.0, durationMs)
  }

  private fun animatorsEnabled(): Boolean =
    runCatching { ValueAnimator.areAnimatorsEnabled() }.getOrDefault(true)

  private fun shouldAnimate(): Boolean =
    playing &&
      active &&
      durationMs > 0.0 &&
      attached &&
      windowVisible &&
      visibility == VISIBLE &&
      isShown &&
      animatorsEnabled()

  fun resetForTrack(initialPositionMs: Double) {
    val now = SystemClock.uptimeMillis()
    anchorPositionMs = initialPositionMs.coerceAtLeast(0.0)
    anchorUptimeMs = now
    invalidate()
    syncAnimationLoop()
  }

  fun updateAnchorPosition(newPositionMs: Double) {
    val now = SystemClock.uptimeMillis()
    if (playing && active && animatorsEnabled()) {
      val rendered = currentInterpolatedPositionMs(now)
      val delta = newPositionMs - rendered
      if (delta >= -150.0 && delta <= 450.0) {
        // Blend small forward or backward clock drift smoothly so render time converges
        // with ExoPlayer without snapping, while still snapping immediately on real seeks.
        anchorPositionMs = (rendered + delta * 0.35).coerceAtLeast(0.0)
      } else {
        // Immediate snap on seeks, restarts, or track switches.
        anchorPositionMs = newPositionMs
      }
    } else {
      anchorPositionMs = newPositionMs
    }
    anchorUptimeMs = now
    invalidate()
  }

  fun setPlaying(nextPlaying: Boolean, latestPositionMs: Double) {
    val now = SystemClock.uptimeMillis()
    anchorPositionMs = if (nextPlaying) latestPositionMs else currentInterpolatedPositionMs(now)
    anchorUptimeMs = now
    playing = nextPlaying
    invalidate()
    syncAnimationLoop()
  }

  fun setSpeed(nextSpeed: Double) {
    val now = SystemClock.uptimeMillis()
    anchorPositionMs = currentInterpolatedPositionMs(now)
    anchorUptimeMs = now
    speed = nextSpeed
    invalidate()
  }

  fun setActive(nextActive: Boolean) {
    val now = SystemClock.uptimeMillis()
    if (!nextActive && playing) {
      anchorPositionMs = currentInterpolatedPositionMs(now)
      anchorUptimeMs = now
    }
    active = nextActive
    invalidate()
    syncAnimationLoop()
  }

  fun setFillColor(color: Int) {
    if (fillPaint.color == color) return
    fillPaint.color = color
    invalidate()
  }

  fun setBarColor(color: Int) {
    if (barPaint.color == color) return
    barPaint.color = color
    invalidate()
  }

  private fun nextInvalidateDelayMs(): Long {
    val w = width.toDouble()
    if (w <= 1.0 || durationMs <= 0.0) return 250L
    // Repaint roughly once per 1px of horizontal bar progress so LTPO displays can drop
    // out of 120Hz while keeping progress movement pixel-smooth (~4-12fps instead of 120fps).
    val msPerPx = durationMs / (w * speed.coerceAtLeast(0.25))
    return msPerPx.toLong().coerceIn(80L, 500L)
  }

  private fun cancelScheduledTick() {
    if (tickScheduled) {
      removeCallbacks(tickRunnable)
      tickScheduled = false
    }
  }

  private fun scheduleNextTick() {
    if (!tickScheduled && shouldAnimate()) {
      tickScheduled = true
      postDelayed(tickRunnable, nextInvalidateDelayMs())
    }
  }

  fun syncAnimationLoop() {
    if (shouldAnimate()) {
      scheduleNextTick()
    } else {
      cancelScheduledTick()
    }
  }

  override fun onDraw(canvas: Canvas) {
    val w = width.toFloat()
    val h = height.toFloat()
    if (w <= 0f || h <= 0f || durationMs <= 0.0) return

    val now = SystemClock.uptimeMillis()
    val pos = currentInterpolatedPositionMs(now)
    val fraction = (pos / durationMs).coerceIn(0.0, 1.0).toFloat()
    if (fraction > 0f) {
      val right = w * fraction
      if (Color.alpha(fillPaint.color) > 0) {
        canvas.drawRect(0f, 0f, right, h, fillPaint)
      }
      if (Color.alpha(barPaint.color) > 0) {
        canvas.drawRect(0f, (h - barHeightPx).coerceAtLeast(0f), right, h, barPaint)
      }
    }

    if (shouldAnimate() && fraction < 1f) {
      scheduleNextTick()
    } else {
      cancelScheduledTick()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    windowVisible = windowVisibility == VISIBLE
    syncAnimationLoop()
  }

  override fun onDetachedFromWindow() {
    attached = false
    cancelScheduledTick()
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    val now = SystemClock.uptimeMillis()
    val nextVisible = visibility == VISIBLE
    if (windowVisible && !nextVisible) {
      // Freeze the anchor while backgrounded so returning to foreground never overshoots
      // using stale background elapsed time before ExoPlayer publishes fresh position state.
      anchorPositionMs = currentInterpolatedPositionMs(now)
      anchorUptimeMs = now
    } else if (!windowVisible && nextVisible) {
      anchorUptimeMs = now
    }
    windowVisible = nextVisible
    invalidate()
    syncAnimationLoop()
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    super.onVisibilityChanged(changedView, visibility)
    syncAnimationLoop()
  }
}
