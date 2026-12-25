package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import kotlin.math.abs
import kotlin.math.sqrt

/**
 * Fixed 4-substep semi-implicit damped harmonic oscillator approximating Jetpack Compose's
 * `spring(dampingRatio, stiffness, visibilityThreshold)` motion. Stable for the stiffness and
 * damping values used here; extreme public `startSpring` inputs can still overshoot.
 */
internal class SpringScalar(
  initial: Float,
  var stiffness: Float = 420f,
  var dampingRatio: Float = 1.0f,
  var threshold: Float = 0.002f,
) {
  var value: Float = initial
  var target: Float = initial
  var velocity: Float = 0f

  val isSettled: Boolean
    get() = abs(value - target) <= threshold && abs(velocity) <= threshold * 10f

  fun snapTo(v: Float) {
    value = v
    target = v
    velocity = 0f
  }

  fun setTarget(
    nextTarget: Float,
    nextStiffness: Float = stiffness,
    nextDampingRatio: Float = dampingRatio,
  ) {
    stiffness = nextStiffness
    dampingRatio = nextDampingRatio
    target = nextTarget
    if (!ValueAnimator.areAnimatorsEnabled()) {
      snapTo(nextTarget)
    }
  }

  /** Advances the spring by [dtSec] seconds. Returns true if still animating. */
  fun step(dtSec: Float): Boolean {
    if (!ValueAnimator.areAnimatorsEnabled()) {
      snapTo(target)
      return false
    }
    if (isSettled) {
      value = target
      velocity = 0f
      return false
    }
    val clampedDt = dtSec.coerceIn(0.0005f, 0.032f)
    val substeps = 4
    val h = clampedDt / substeps
    val k = stiffness.coerceAtLeast(1f)
    val c = 2f * dampingRatio.coerceAtLeast(0.05f) * sqrt(k)
    var x = value
    var v = velocity
    for (i in 0 until substeps) {
      val accel = -k * (x - target) - c * v
      v += accel * h
      x += v * h
    }
    value = x
    velocity = v
    if (isSettled) {
      value = target
      velocity = 0f
      return false
    }
    return true
  }
}
