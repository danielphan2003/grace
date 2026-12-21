package com.margelo.nitro.app.graceuikit

import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import com.google.android.material.R as MaterialR
import com.google.android.material.button.MaterialButton
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

/**
 * Wraps stock Material 3 Expressive MaterialButton with zero custom ripple/touch/color hacks.
 * Touch targets (48dp), ripples, theme colors, and M3E spring corner morphing are owned by Material.
 */
class HybridM3ButtonView
private constructor(
  override val nativeState: ViewState,
  private val host: FrameLayout,
) : HybridM3ButtonViewSpec(), NativeView, ViewOperations by nativeState {

  private var button: MaterialButton? = null
  private var builtVariant: String = ""
  private var dirty = true
  private var onPressListener: Callback<() -> Unit>? = null

  override var variant: String = "filled"
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var label: String = ""
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var icon: String = ""
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var iconSize: Double = 22.0
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var checkable: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var checked: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var disabled: Boolean = false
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
    host.clipChildren = false
    host.clipToPadding = false
  }

  override fun setOnPress(listener: Callback<() -> Unit>?) {
    onPressListener = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirty && button != null && builtVariant == variant) return
    dirty = false
    val btn = ensureButton()
    btn.isEnabled = !disabled
    btn.isCheckable = checkable
    if (checkable && btn.isChecked != checked) {
      btn.isChecked = checked
    }
    btn.text = label
    val isIconOnly = variant.startsWith("icon") || label.isEmpty()
    val sizeDp = if (iconSize > 0.0) iconSize.toFloat() else 22f
    if (icon.isNotEmpty()) {
      val drawable = GraceUIKitHelpers.glyphDrawable(btn.context, icon, sizeDp)
      btn.icon = drawable
      btn.iconSize = GraceUIKitHelpers.dp(btn.context, sizeDp)
      btn.iconGravity = if (isIconOnly) MaterialButton.ICON_GRAVITY_TEXT_START else MaterialButton.ICON_GRAVITY_TEXT_START
      if (isIconOnly) btn.iconPadding = 0
    } else {
      btn.icon = null
    }
    btn.contentDescription = contentDescription.ifEmpty { label }
  }

  private fun defStyleAttrFor(v: String): Int = when (v) {
    "tonal" -> MaterialR.attr.materialButtonTonalStyle
    "outlined" -> MaterialR.attr.materialButtonOutlinedStyle
    "text" -> androidx.appcompat.R.attr.borderlessButtonStyle
    "icon" -> MaterialR.attr.materialIconButtonStyle
    "iconFilled" -> MaterialR.attr.materialIconButtonFilledStyle
    "iconTonal" -> MaterialR.attr.materialIconButtonFilledTonalStyle
    "iconOutlined" -> MaterialR.attr.materialIconButtonOutlinedStyle
    else -> MaterialR.attr.materialButtonStyle
  }

  private fun ensureButton(): MaterialButton {
    button?.let { if (builtVariant == variant) return it }
    host.removeAllViews()
    val ctx = GraceUIKitHelpers.themedContext()
    val created = MaterialButton(ctx, null, defStyleAttrFor(variant)).apply {
      insetTop = 0
      insetBottom = 0
      setOnClickListener {
        if (isCheckable) {
          // Keep visual checked state driven by React props while preserving press morph.
          isChecked = checked
        }
        onPressListener?.callAndForget()
      }
    }
    val params = FrameLayout.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      ViewGroup.LayoutParams.MATCH_PARENT,
      Gravity.CENTER,
    )
    host.addView(created, params)
    button = created
    builtVariant = variant
    return created
  }

  companion object : HybridM3ButtonViewSpec.Companion {
    override fun constructor(): HybridM3ButtonView {
      val host = FrameLayout(GraceUIKitHelpers.themedContext())
      return HybridM3ButtonView(ViewState(host), host)
    }
  }
}
