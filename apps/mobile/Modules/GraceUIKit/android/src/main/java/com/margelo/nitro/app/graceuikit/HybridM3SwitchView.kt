package com.margelo.nitro.app.graceuikit

import android.content.res.ColorStateList
import android.graphics.Color
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.core.graphics.ColorUtils
import com.google.android.material.materialswitch.MaterialSwitch
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridM3SwitchView
private constructor(
  override val nativeState: ViewState,
  private val host: FrameLayout,
) : HybridM3SwitchViewSpec(), NativeView, ViewOperations by nativeState, ThemeRefreshable {

  private var toggle: MaterialSwitch? = null
  private var builtThemeGen: Int = -1
  private var appliedPaletteGen: Int = -1
  private var suppress = false
  private var dirty = true
  private var onCheckedChange: Callback<(checked: Boolean) -> Unit>? = null

  override var checked: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var enabled: Boolean = true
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

  override fun setOnCheckedChange(listener: Callback<(checked: Boolean) -> Unit>?) {
    onCheckedChange = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    applyNow()
  }

  private fun applyNow() {
    val currentGen = GraceUIKitHelpers.themeGeneration
    val currentPaletteGen = GraceUIKitHelpers.paletteGeneration
    if (!dirty && toggle != null && builtThemeGen == currentGen && appliedPaletteGen == currentPaletteGen) return
    dirty = false
    val sw = ensureSwitch(currentGen)
    if (appliedPaletteGen != currentPaletteGen) {
      applyPaletteColors(sw)
      appliedPaletteGen = currentPaletteGen
    }
    sw.isEnabled = enabled
    sw.contentDescription = contentDescription.ifEmpty { null }
    if (sw.isChecked != checked) {
      suppress = true
      sw.isChecked = checked
      suppress = false
    }
  }

  private fun applyPaletteColors(sw: MaterialSwitch) {
    val p = GraceUIKitHelpers.activePalette ?: return
    val stateDisabledChecked = intArrayOf(-android.R.attr.state_enabled, android.R.attr.state_checked)
    val stateDisabled = intArrayOf(-android.R.attr.state_enabled)
    val stateChecked = intArrayOf(android.R.attr.state_checked)
    val stateDefault = intArrayOf()
    val onSurface12 = ColorUtils.setAlphaComponent(p.onSurface, 31)
    val onSurface38 = ColorUtils.setAlphaComponent(p.onSurface, 97)
    val states = arrayOf(stateDisabledChecked, stateDisabled, stateChecked, stateDefault)
    sw.thumbTintList = ColorStateList(
      states,
      intArrayOf(p.surface, onSurface38, p.onPrimary, p.outline),
    )
    sw.trackTintList = ColorStateList(
      states,
      intArrayOf(onSurface12, onSurface12, p.primary, p.surfaceContainerHigh),
    )
    sw.trackDecorationTintList = ColorStateList(
      states,
      intArrayOf(Color.TRANSPARENT, onSurface12, Color.TRANSPARENT, p.outline),
    )
  }

  private fun ensureSwitch(themeGen: Int): MaterialSwitch {
    toggle?.let { if (builtThemeGen == themeGen) return it }
    host.removeAllViews()
    val ctx = GraceUIKitHelpers.themedContext()
    val created = MaterialSwitch(ctx).apply {
      setOnCheckedChangeListener { _, isChecked ->
        if (suppress) return@setOnCheckedChangeListener
        checked = isChecked
        onCheckedChange?.callAndForget(isChecked)
      }
    }
    host.addView(
      created,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER,
      ),
    )
    toggle = created
    builtThemeGen = themeGen
    appliedPaletteGen = -1
    return created
  }

  companion object : HybridM3SwitchViewSpec.Companion {
    override fun constructor(): HybridM3SwitchView {
      val host = FrameLayout(GraceUIKitHelpers.themedContext())
      return HybridM3SwitchView(ViewState(host), host)
    }
  }
}
