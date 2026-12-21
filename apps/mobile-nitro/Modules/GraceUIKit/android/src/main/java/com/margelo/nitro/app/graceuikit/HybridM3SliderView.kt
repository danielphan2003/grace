package com.margelo.nitro.app.graceuikit

import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import com.google.android.material.slider.LabelFormatter
import com.google.android.material.slider.Slider
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

/**
 * Wraps stock Material 3 Expressive Slider with native thumb morphing, track stop indicator,
 * and touch handling.
 */
class HybridM3SliderView
private constructor(
  override val nativeState: ViewState,
  private val slider: Slider,
) : HybridM3SliderViewSpec(), NativeView, ViewOperations by nativeState {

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
      dirty = true
    }

  override var showLabel: Boolean = false
    set(v) {
      if (field == v) return
      field = v
      dirty = true
    }

  init {
    nativeState.bind(this)
    slider.addOnChangeListener { _, current, fromUser ->
      if (fromUser) {
        value = current.toDouble()
        onValueChange?.callAndForget(current.toDouble())
      }
    }
    slider.addOnSliderTouchListener(object : Slider.OnSliderTouchListener {
      override fun onStartTrackingTouch(s: Slider) {
        dragging = true
        onSlidingStart?.callAndForget()
      }

      override fun onStopTrackingTouch(s: Slider) {
        dragging = false
        value = s.value.toDouble()
        onSlidingEnd?.callAndForget(s.value.toDouble())
      }
    })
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
    if (!dirty) return
    dirty = false
    slider.isEnabled = enabled
    slider.labelBehavior = if (showLabel) LabelFormatter.LABEL_FLOATING else LabelFormatter.LABEL_GONE
    val from = valueFrom.toFloat()
    val to = if (valueTo > valueFrom) valueTo.toFloat() else from + 1f
    val step = stepSize.toFloat().coerceAtLeast(0f)
    if (slider.valueFrom != from || slider.valueTo != to || slider.stepSize != step) {
      slider.stepSize = 0f
      slider.valueFrom = from
      slider.valueTo = to
      if (step > 0f && (to - from) >= step) {
        slider.stepSize = step
      }
    }
    if (!dragging) {
      val clamped = value.toFloat().coerceIn(from, to)
      val snapped = if (slider.stepSize > 0f) {
        val steps = kotlin.math.round((clamped - from) / slider.stepSize)
        (from + steps * slider.stepSize).coerceIn(from, to)
      } else {
        clamped
      }
      if (slider.value != snapped) {
        slider.value = snapped
      }
    }
  }

  companion object : HybridM3SliderViewSpec.Companion {
    override fun constructor(): HybridM3SliderView {
      val ctx = GraceUIKitHelpers.themedContext()
      val host = FrameLayout(ctx)
      val slider = Slider(ctx).apply {
        valueFrom = 0f
        valueTo = 1f
        value = 0f
        labelBehavior = LabelFormatter.LABEL_GONE
      }
      host.addView(
        slider,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
          Gravity.CENTER_VERTICAL,
        ),
      )
      return HybridM3SliderView(ViewState(host), slider)
    }
  }
}
