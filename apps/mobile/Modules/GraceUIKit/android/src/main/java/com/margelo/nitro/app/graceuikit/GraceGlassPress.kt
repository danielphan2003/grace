package com.margelo.nitro.app.graceuikit

import android.view.Choreographer
import android.view.View

/** One spring for the silhouette and the view transform, independent of touch routing. */
internal class GraceGlassPress(
  private val host: View,
  private val swell: Float,
  private val updateShape: (Float) -> Unit,
) : Choreographer.FrameCallback {
  private val spring = SpringScalar(0f, stiffness = 720f, dampingRatio = 0.72f)
  private val frames = Choreographer.getInstance()
  private var lastFrame = 0L
  private var scheduled = false
  private var releasePending = false

  fun setPressed(pressed: Boolean, cancelled: Boolean = false) {
    // Let even a short tap reach most of its travel.
    releasePending = !pressed && !cancelled && spring.target == 1f && spring.value < 0.72f
    if (!releasePending) spring.setTarget(if (pressed) 1f else 0f)
    if (!scheduled) {
      scheduled = true
      frames.postFrameCallback(this)
    }
  }

  override fun doFrame(frameTimeNanos: Long) {
    val dt = if (lastFrame == 0L) 0.008f else (frameTimeNanos - lastFrame) / 1e9f
    spring.step(dt)
    if (releasePending && spring.value >= 0.72f) {
      releasePending = false
      spring.setTarget(0f)
    }
    apply(spring.value.coerceAtLeast(0f))
    scheduled = !spring.isSettled
    lastFrame = if (scheduled) frameTimeNanos else 0L
    if (scheduled) frames.postFrameCallback(this)
  }

  private fun apply(amount: Float) {
    host.scaleX = 1f + swell * amount
    host.scaleY = host.scaleX
    updateShape(amount.coerceAtMost(1f))
    host.invalidate()
  }

  fun reset() {
    frames.removeFrameCallback(this)
    lastFrame = 0L
    releasePending = false
    scheduled = false
    spring.snapTo(0f)
    apply(0f)
  }
}
