package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.view.Gravity
import android.view.View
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
  private val host: FrameLayout,
) : HybridM3LoadingIndicatorViewSpec(), NativeView, ViewOperations by nativeState, ThemeRefreshable {

  private var indicator: LoadingIndicator? = null
  private var builtThemeGen: Int = -1
  private var appliedPaletteGen: Int = -1
  private var dirty = true

  override var indicatorSize: Double = 38.0
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var contentDescription: String = ""
    set(value) {
      if (field == value) return
      field = value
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

  override fun afterUpdate() {
    nativeState.afterUpdate()
    applyNow()
  }

  private fun applyNow() {
    val currentGen = GraceUIKitHelpers.themeGeneration
    val currentPaletteGen = GraceUIKitHelpers.paletteGeneration
    if (!dirty && indicator != null && builtThemeGen == currentGen && appliedPaletteGen == currentPaletteGen) return
    dirty = false
    val ind = ensureIndicator(currentGen)
    if (appliedPaletteGen != currentPaletteGen) {
      GraceUIKitHelpers.activePalette?.let { ind.setIndicatorColor(it.primary) }
      appliedPaletteGen = currentPaletteGen
    }
    if (indicatorSize > 0.0) {
      ind.setIndicatorSize(GraceUIKitHelpers.dp(ind.context, indicatorSize.toFloat()))
    }
    val animEnabled = runCatching { ValueAnimator.areAnimatorsEnabled() }.getOrDefault(true)
    ind.alpha = if (animEnabled) 1f else 0.72f
    if (contentDescription.isNotEmpty()) {
      ind.contentDescription = contentDescription
      ind.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
    } else {
      ind.contentDescription = "Loading"
      ind.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
    }
  }

  private fun ensureIndicator(themeGen: Int): LoadingIndicator {
    indicator?.let { if (builtThemeGen == themeGen) return it }
    host.removeAllViews()
    val ctx = GraceUIKitHelpers.themedContext()
    val created = LoadingIndicator(ctx)
    host.addView(
      created,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER,
      ),
    )
    indicator = created
    builtThemeGen = themeGen
    appliedPaletteGen = -1
    return created
  }

  companion object : HybridM3LoadingIndicatorViewSpec.Companion {
    override fun constructor(): HybridM3LoadingIndicatorView {
      val host = FrameLayout(GraceUIKitHelpers.themedContext())
      return HybridM3LoadingIndicatorView(ViewState(host), host)
    }
  }
}
