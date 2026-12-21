package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import com.google.android.material.R as MaterialR
import com.google.android.material.progressindicator.LinearProgressIndicator
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.roundToInt

/** Stock Material 3 Expressive Wavy LinearProgressIndicator. */
class HybridM3WavyProgressView
private constructor(
  override val nativeState: ViewState,
  private val bar: LinearProgressIndicator,
  private val defaultWaveAmplitude: Int,
) : HybridM3WavyProgressViewSpec(), NativeView, ViewOperations by nativeState {

  private var dirty = true

  override var progress: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var indeterminate: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var animating: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  init {
    nativeState.bind(this)
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirty) return
    dirty = false
    val animEnabled = runCatching { ValueAnimator.areAnimatorsEnabled() }.getOrDefault(true)
    val shouldWave = animating && animEnabled
    val targetAmplitude = if (shouldWave) defaultWaveAmplitude else 0
    if (bar.waveAmplitude != targetAmplitude) {
      bar.waveAmplitude = targetAmplitude
    }
    if (bar.isIndeterminate != indeterminate) {
      bar.isIndeterminate = indeterminate
    }
    if (!indeterminate) {
      val clamped = (progress.coerceIn(0.0, 1.0) * 1000.0).roundToInt()
      bar.setProgressCompat(clamped, animEnabled)
    }
  }

  companion object : HybridM3WavyProgressViewSpec.Companion {
    override fun constructor(): HybridM3WavyProgressView {
      val baseCtx = GraceUIKitHelpers.themedContext()
      val wavyCtx = ContextThemeWrapper(
        baseCtx,
        MaterialR.style.Widget_Material3Expressive_LinearProgressIndicator_Wavy,
      )
      val host = FrameLayout(baseCtx)
      val bar = LinearProgressIndicator(wavyCtx).apply {
        max = 1000
        isIndeterminate = false
      }
      val amplitude = bar.waveAmplitude.takeIf { it > 0 } ?: GraceUIKitHelpers.dp(baseCtx, 3f)
      bar.waveAmplitude = amplitude
      host.addView(
        bar,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
          Gravity.CENTER_VERTICAL,
        ),
      )
      return HybridM3WavyProgressView(ViewState(host), bar, amplitude)
    }
  }
}
