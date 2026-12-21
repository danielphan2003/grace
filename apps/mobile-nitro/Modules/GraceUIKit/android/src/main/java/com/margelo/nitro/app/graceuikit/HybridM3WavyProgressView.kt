package com.margelo.nitro.app.graceuikit

import android.animation.ValueAnimator
import android.content.Context
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import com.google.android.material.R as MaterialR
import com.google.android.material.progressindicator.LinearProgressIndicator
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.roundToInt

/**
 * Stock Material 3 Expressive Wavy LinearProgressIndicator with lifecycle-aware wave pausing
 * so hidden/detached/backgrounded views do not keep phase animators running.
 */
class HybridM3WavyProgressView
private constructor(
  override val nativeState: ViewState,
  private val host: WavyProgressHost,
) : HybridM3WavyProgressViewSpec(), NativeView, ViewOperations by nativeState, ThemeRefreshable {

  private var bar: LinearProgressIndicator? = null
  private var defaultWaveAmplitude: Int = 0
  private var builtThemeGen: Int = -1
  private var appliedPaletteGen: Int = -1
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
    host.onVisibilityChange = { syncWaveState() }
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

  private fun syncWaveState() {
    val current = bar ?: return
    val animEnabled = runCatching { ValueAnimator.areAnimatorsEnabled() }.getOrDefault(true)
    val shouldWave = animating && animEnabled && host.isEffectivelyVisible
    val targetAmplitude = if (shouldWave) defaultWaveAmplitude else 0
    if (current.waveAmplitude != targetAmplitude) {
      current.waveAmplitude = targetAmplitude
    }
  }

  private fun applyNow() {
    val currentGen = GraceUIKitHelpers.themeGeneration
    val currentPaletteGen = GraceUIKitHelpers.paletteGeneration
    if (!dirty && bar != null && builtThemeGen == currentGen && appliedPaletteGen == currentPaletteGen) return
    dirty = false
    val current = ensureBar(currentGen)
    if (appliedPaletteGen != currentPaletteGen) {
      applyPaletteColors(current)
      appliedPaletteGen = currentPaletteGen
    }
    val animEnabled = runCatching { ValueAnimator.areAnimatorsEnabled() }.getOrDefault(true)
    syncWaveState()
    if (current.isIndeterminate != indeterminate) {
      current.isIndeterminate = indeterminate
    }
    if (!indeterminate) {
      val clamped = (progress.coerceIn(0.0, 1.0) * 1000.0).roundToInt()
      current.setProgressCompat(clamped, animEnabled && host.isEffectivelyVisible)
    }
  }

  private fun applyPaletteColors(current: LinearProgressIndicator) {
    val p = GraceUIKitHelpers.activePalette ?: return
    current.setIndicatorColor(p.primary)
    current.trackColor = GraceUIKitHelpers.withAlpha(p.onSurface, 0.16f)
  }

  private fun ensureBar(themeGen: Int): LinearProgressIndicator {
    bar?.let { if (builtThemeGen == themeGen) return it }
    host.removeAllViews()
    val baseCtx = GraceUIKitHelpers.themedContext()
    val wavyCtx = ContextThemeWrapper(
      baseCtx,
      MaterialR.style.Widget_Material3Expressive_LinearProgressIndicator_Wavy,
    )
    val created = LinearProgressIndicator(wavyCtx).apply {
      max = 1000
      isIndeterminate = false
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }
    val amplitude = created.waveAmplitude.takeIf { it > 0 } ?: GraceUIKitHelpers.dp(baseCtx, 3f)
    defaultWaveAmplitude = amplitude
    host.addView(
      created,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER_VERTICAL,
      ),
    )
    bar = created
    builtThemeGen = themeGen
    appliedPaletteGen = -1
    return created
  }

  companion object : HybridM3WavyProgressViewSpec.Companion {
    override fun constructor(): HybridM3WavyProgressView {
      val host = WavyProgressHost(GraceUIKitHelpers.themedContext())
      return HybridM3WavyProgressView(ViewState(host), host)
    }
  }
}

private class WavyProgressHost(context: Context) : FrameLayout(context) {
  var onVisibilityChange: (() -> Unit)? = null
  private var attached = false
  private var windowVisible = true

  val isEffectivelyVisible: Boolean
    get() = attached && windowVisible && visibility == View.VISIBLE && isShown

  init {
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    windowVisible = windowVisibility == View.VISIBLE
    onVisibilityChange?.invoke()
  }

  override fun onDetachedFromWindow() {
    attached = false
    onVisibilityChange?.invoke()
    super.onDetachedFromWindow()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    windowVisible = visibility == View.VISIBLE
    onVisibilityChange?.invoke()
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    super.onVisibilityChanged(changedView, visibility)
    onVisibilityChange?.invoke()
  }
}
