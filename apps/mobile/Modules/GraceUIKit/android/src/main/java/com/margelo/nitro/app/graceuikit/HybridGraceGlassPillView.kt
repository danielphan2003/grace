package com.margelo.nitro.app.graceuikit

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.view.MotionEvent
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridGraceGlassPillView private constructor(
  private val pill: GraceGlassPill,
  override val nativeState: ViewState,
) : HybridGraceGlassPillViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  override var seekFeedback: Boolean by pill::seekFeedback

  companion object : HybridGraceGlassPillViewSpec.Companion {
    override fun constructor(): HybridGraceGlassPillView {
      val pill = GraceGlassPill(AndroidHost.context)
      return HybridGraceGlassPillView(pill, ViewState(pill))
    }
  }
}

private class GraceGlassPill(context: Context) : NitroViewGroup(context), ThemeRefreshable {
  private val density = resources.displayMetrics.density
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val clip = Path()
  private var radius = 0f
  private var pressAmount = 0f
  var seekFeedback = false
    set(value) {
      field = value
      updateClip()
      invalidate()
    }
  private val press = GraceGlassPress(this, 0.015f) {
    pressAmount = it
    updateClip()
  }
  private val glass = GraceGlassSurface(this) {
    val palette = GraceUIKitHelpers.activePalette
    val dark = palette?.dark ?: GraceUIKitHelpers.resolvedDark()
    val color = if (seekFeedback) Color.BLACK else palette?.secondaryContainer ?: Color.DKGRAY
    pill(0, width / 2f, height / 2f, width.toFloat(), height.toFloat(), radius,
      color, if (seekFeedback) 0.73f else if (dark) 0.84f else 0.80f)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    GraceUIKitHelpers.registerThemeListener(this)
  }

  override fun onDetachedFromWindow() {
    GraceUIKitHelpers.unregisterThemeListener(this)
    press.reset()
    super.onDetachedFromWindow()
  }

  override fun refreshTheme() = invalidate()

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    val handled = super.dispatchTouchEvent(event)
    if (!seekFeedback) {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> if (handled) press.setPressed(true)
        MotionEvent.ACTION_UP -> press.setPressed(false)
        MotionEvent.ACTION_CANCEL -> press.setPressed(false, cancelled = true)
      }
    }
    return handled
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    updateClip()
  }

  private fun updateClip() {
    val cornerDp = if (seekFeedback) 20f else 22f - 6f * pressAmount
    radius = minOf(height / 2f, density * cornerDp)
    clip.rewind()
    clip.addRoundRect(0f, 0f, width.toFloat(), height.toFloat(), radius, radius, Path.Direction.CW)
  }

  override fun dispatchDraw(canvas: Canvas) {
    if (!glass.draw(canvas)) drawFallback(canvas)
    val save = canvas.save()
    canvas.clipPath(clip)
    super.dispatchDraw(canvas)
    canvas.restoreToCount(save)
  }

  private fun drawFallback(canvas: Canvas) {
    val palette = GraceUIKitHelpers.activePalette
    val dark = palette?.dark ?: GraceUIKitHelpers.resolvedDark()
    paint.style = Paint.Style.FILL
    paint.color = if (seekFeedback) GraceUIKitHelpers.withAlpha(Color.BLACK, 0.72f)
    else GraceUIKitHelpers.withAlpha(palette?.secondaryContainer ?: Color.DKGRAY, if (dark) 0.94f else 0.96f)
    canvas.drawRoundRect(0f, 0f, width.toFloat(), height.toFloat(), radius, radius, paint)
    if (seekFeedback) return
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = density
    paint.color = GraceUIKitHelpers.withAlpha(Color.WHITE, if (dark) 0.22f else 0.72f)
    val inset = density / 2f
    canvas.drawRoundRect(inset, inset, width - inset, height - inset, radius - inset, radius - inset, paint)
  }
}
