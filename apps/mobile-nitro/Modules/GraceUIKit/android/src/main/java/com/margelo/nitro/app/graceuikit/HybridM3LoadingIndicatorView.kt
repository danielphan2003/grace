package com.margelo.nitro.app.graceuikit

import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import com.google.android.material.loadingindicator.LoadingIndicator
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

/** Stock Material 3 Expressive morphing LoadingIndicator. */
class HybridM3LoadingIndicatorView
private constructor(
  override val nativeState: ViewState,
  private val indicator: LoadingIndicator,
) : HybridM3LoadingIndicatorViewSpec(), NativeView, ViewOperations by nativeState {

  private var dirty = true

  override var indicatorSize: Double = 38.0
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
    if (indicatorSize > 0.0) {
      indicator.setIndicatorSize(GraceUIKitHelpers.dp(indicator.context, indicatorSize.toFloat()))
    }
  }

  companion object : HybridM3LoadingIndicatorViewSpec.Companion {
    override fun constructor(): HybridM3LoadingIndicatorView {
      val ctx = GraceUIKitHelpers.themedContext()
      val host = FrameLayout(ctx)
      val indicator = LoadingIndicator(ctx)
      host.addView(
        indicator,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
          Gravity.CENTER,
        ),
      )
      return HybridM3LoadingIndicatorView(ViewState(host), indicator)
    }
  }
}
