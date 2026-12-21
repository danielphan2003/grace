package com.margelo.nitro.app.graceuikit

import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import com.google.android.material.materialswitch.MaterialSwitch
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridM3SwitchView
private constructor(
  override val nativeState: ViewState,
  private val toggle: MaterialSwitch,
) : HybridM3SwitchViewSpec(), NativeView, ViewOperations by nativeState {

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

  init {
    nativeState.bind(this)
    toggle.setOnCheckedChangeListener { _, isChecked ->
      if (suppress) return@setOnCheckedChangeListener
      checked = isChecked
      onCheckedChange?.callAndForget(isChecked)
    }
  }

  override fun setOnCheckedChange(listener: Callback<(checked: Boolean) -> Unit>?) {
    onCheckedChange = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirty) return
    dirty = false
    toggle.isEnabled = enabled
    if (toggle.isChecked != checked) {
      suppress = true
      toggle.isChecked = checked
      suppress = false
    }
  }

  companion object : HybridM3SwitchViewSpec.Companion {
    override fun constructor(): HybridM3SwitchView {
      val ctx = GraceUIKitHelpers.themedContext()
      val host = FrameLayout(ctx)
      val toggle = MaterialSwitch(ctx)
      host.addView(
        toggle,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
          Gravity.CENTER,
        ),
      )
      return HybridM3SwitchView(ViewState(host), toggle)
    }
  }
}
