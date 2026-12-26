package com.margelo.nitro.app.graceuikit

import android.content.res.ColorStateList
import android.graphics.Color
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import com.google.android.material.R as MaterialR
import com.google.android.material.button.MaterialButton
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.LayoutNode
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

/**
 * Wraps stock Material 3 Expressive MaterialButton with artwork-harmonized ColorStateLists.
 * Touch targets (48dp), ripples, and M3E spring corner morphing are owned by Material.
 */
class HybridM3ButtonView
private constructor(
  override val nativeState: ViewState,
  private val host: FrameLayout,
) : HybridM3ButtonViewSpec(), NativeView, ViewOperations by nativeState, ThemeRefreshable {

  private var button: MaterialButton? = null
  private var builtVariant: String = ""
  private var builtThemeGen: Int = -1
  private var appliedPaletteGen: Int = -1
  private var defaultIconPaddingPx: Int = 0
  private var visualDirty = true
  private var layoutDirty = true
  private var lastIcon: String = NO_ICON
  private var lastIconSize: Float = -1f
  private var lastAppliedVariant: String = NO_VARIANT
  private var onPressListener: Callback<() -> Unit>? = null
  private var onLongPressListener: Callback<() -> Unit>? = null

  override var variant: String = "filled"
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
      layoutDirty = true
    }

  override var label: String = ""
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
      layoutDirty = true
    }

  override var icon: String = ""
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
      layoutDirty = true
    }

  override var iconSize: Double = 22.0
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
      layoutDirty = true
    }

  override var checkable: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
      layoutDirty = true
    }

  override var checked: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  override var disabled: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  override var contentDescription: String = ""
    set(value) {
      if (field == value) return
      field = value
      visualDirty = true
    }

  init {
    nativeState.bind(this)
    host.clipChildren = false
    host.clipToPadding = false
    GraceUIKitHelpers.registerThemeListener(this)
  }

  override fun refreshTheme() {
    visualDirty = true
    applyNow()
  }

  override fun setOnPress(listener: Callback<() -> Unit>?) {
    onPressListener = listener
  }

  override fun setOnLongPress(listener: Callback<() -> Unit>?) {
    onLongPressListener = listener
    button?.isLongClickable = listener != null
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    applyNow()
  }

  private fun applyNow() {
    val currentGen = GraceUIKitHelpers.themeGeneration
    val currentPaletteGen = GraceUIKitHelpers.paletteGeneration
    if (
      !visualDirty &&
      !layoutDirty &&
      button != null &&
      builtVariant == variant &&
      builtThemeGen == currentGen &&
      appliedPaletteGen == currentPaletteGen &&
      lastAppliedVariant == variant
    ) {
      return
    }
    val needsLayout = layoutDirty || button == null
    visualDirty = false
    layoutDirty = false
    val btn = ensureButton(currentGen)
    if (appliedPaletteGen != currentPaletteGen || lastAppliedVariant != variant) {
      applyPaletteColors(btn, variant)
      appliedPaletteGen = currentPaletteGen
      lastAppliedVariant = variant
    }
    if (btn.isEnabled != !disabled) btn.isEnabled = !disabled
    if (btn.isCheckable != checkable) btn.isCheckable = checkable
    if (checkable && btn.isChecked != checked) {
      btn.isChecked = checked
    }
    if (btn.text?.toString() != label) btn.text = label
    val isIconOnly = variant.startsWith("icon") || label.isEmpty()
    val sizeDp = if (iconSize > 0.0) iconSize.toFloat() else 22f
    if (icon != lastIcon || sizeDp != lastIconSize) {
      lastIcon = icon
      lastIconSize = sizeDp
      if (icon.isNotEmpty()) {
        btn.icon = GraceUIKitHelpers.glyphDrawable(btn.context, icon, sizeDp)
        btn.iconSize = GraceUIKitHelpers.dp(btn.context, sizeDp)
        btn.iconGravity = MaterialButton.ICON_GRAVITY_TEXT_START
      } else {
        btn.icon = null
      }
    }
    val iconPadding = if (isIconOnly) 0 else defaultIconPaddingPx
    if (btn.iconPadding != iconPadding) {
      btn.iconPadding = iconPadding
    }
    val desiredContentDescription = contentDescription.ifEmpty { label.ifEmpty { null } }
    if (btn.contentDescription?.toString() != desiredContentDescription) {
      btn.contentDescription = desiredContentDescription
    }
    if (needsLayout) {
      nativeState.layoutNode.markDirty()
    }
  }

  private fun applyPaletteColors(btn: MaterialButton, v: String) {
    val p = GraceUIKitHelpers.activePalette ?: return
    val disabledBg = GraceUIKitHelpers.withAlpha(p.onSurface, 0.12f)
    val disabledFg = GraceUIKitHelpers.withAlpha(p.onSurface, 0.38f)
    val stateDisabled = intArrayOf(-android.R.attr.state_enabled)
    val stateChecked = intArrayOf(android.R.attr.state_checked)
    val stateDefault = intArrayOf()

    when (v) {
      "filled", "iconFilled" -> {
        btn.backgroundTintList = ColorStateList(
          arrayOf(stateDisabled, stateDefault),
          intArrayOf(disabledBg, p.primary),
        )
        val fg = ColorStateList(
          arrayOf(stateDisabled, stateDefault),
          intArrayOf(disabledFg, p.onPrimary),
        )
        btn.setTextColor(fg)
        btn.iconTint = fg
        btn.rippleColor = ColorStateList.valueOf(GraceUIKitHelpers.withAlpha(p.onPrimary, 0.18f))
      }
      "tonal", "iconTonal" -> {
        btn.backgroundTintList = ColorStateList(
          arrayOf(stateDisabled, stateChecked, stateDefault),
          intArrayOf(disabledBg, p.primaryContainer, p.secondaryContainer),
        )
        val fg = ColorStateList(
          arrayOf(stateDisabled, stateChecked, stateDefault),
          intArrayOf(disabledFg, p.onPrimaryContainer, p.onSecondaryContainer),
        )
        btn.setTextColor(fg)
        btn.iconTint = fg
        btn.rippleColor = ColorStateList.valueOf(GraceUIKitHelpers.withAlpha(p.onSecondaryContainer, 0.16f))
      }
      "outlined", "iconOutlined" -> {
        btn.backgroundTintList = ColorStateList(
          arrayOf(stateChecked, stateDefault),
          intArrayOf(p.secondaryContainer, Color.TRANSPARENT),
        )
        val fg = ColorStateList(
          arrayOf(stateDisabled, stateChecked, stateDefault),
          intArrayOf(disabledFg, p.onSecondaryContainer, p.onSurface),
        )
        btn.setTextColor(fg)
        btn.iconTint = fg
        btn.strokeColor = ColorStateList.valueOf(p.outlineVariant)
        btn.rippleColor = ColorStateList.valueOf(GraceUIKitHelpers.withAlpha(p.onSurface, 0.14f))
      }
      "text" -> {
        btn.backgroundTintList = ColorStateList.valueOf(Color.TRANSPARENT)
        val fg = ColorStateList(
          arrayOf(stateDisabled, stateDefault),
          intArrayOf(disabledFg, p.primary),
        )
        btn.setTextColor(fg)
        btn.iconTint = fg
        btn.rippleColor = ColorStateList.valueOf(GraceUIKitHelpers.withAlpha(p.primary, 0.14f))
      }
      "icon" -> {
        btn.backgroundTintList = ColorStateList.valueOf(Color.TRANSPARENT)
        val fg = ColorStateList(
          arrayOf(stateDisabled, stateChecked, stateDefault),
          intArrayOf(disabledFg, p.primary, p.onSurface),
        )
        btn.setTextColor(fg)
        btn.iconTint = fg
        btn.rippleColor = ColorStateList.valueOf(GraceUIKitHelpers.withAlpha(p.onSurface, 0.16f))
      }
    }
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

  private fun ensureButton(themeGen: Int): MaterialButton {
    button?.let { if (builtVariant == variant && builtThemeGen == themeGen) return it }
    host.removeAllViews()
    val ctx = GraceUIKitHelpers.themedContext()
    val created = MaterialButton(ctx, null, defStyleAttrFor(variant)).apply {
      insetTop = 0
      insetBottom = 0
      setOnClickListener {
        onPressListener?.callAndForget()
      }
      isLongClickable = onLongPressListener != null
      setOnLongClickListener {
        val cb = onLongPressListener ?: return@setOnLongClickListener false
        performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
        cb.callAndForget()
        true
      }
    }
    defaultIconPaddingPx = created.iconPadding.takeIf { it > 0 } ?: GraceUIKitHelpers.dp(ctx, 8f)
    val params = FrameLayout.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      ViewGroup.LayoutParams.MATCH_PARENT,
      Gravity.CENTER,
    )
    host.addView(created, params)
    button = created
    builtVariant = variant
    builtThemeGen = themeGen
    appliedPaletteGen = -1
    lastIcon = NO_ICON
    lastIconSize = -1f
    lastAppliedVariant = NO_VARIANT
    return created
  }

  companion object : HybridM3ButtonViewSpec.Companion {
    private const val NO_ICON = "\u0000NO_ICON"
    private const val NO_VARIANT = "\u0000NO_VARIANT"

    override fun constructor(): HybridM3ButtonView {
      val host = FrameLayout(GraceUIKitHelpers.themedContext())
      val measure = LayoutNode.Measure { width, widthMode, height, heightMode ->
        val child = if (host.childCount > 0) host.getChildAt(0) else null
        if (child == null) {
          return@Measure LayoutNode.measuredSize(0f, 0f)
        }
        val density = host.resources.displayMetrics.density
        child.measure(
          toMeasureSpec(width, widthMode, density),
          toMeasureSpec(height, heightMode, density),
        )
        val rawWidth = child.measuredWidth
        val paddedWidth =
          if (widthMode != LayoutNode.MEASURE_EXACTLY && rawWidth > 0) rawWidth + 2
          else rawWidth
        var measuredWidth = paddedWidth / density
        if (widthMode == LayoutNode.MEASURE_AT_MOST && measuredWidth > width) {
          measuredWidth = width
        }
        val measuredHeight = child.measuredHeight / density
        LayoutNode.measuredSize(measuredWidth, measuredHeight)
      }
      return HybridM3ButtonView(ViewState(host, measure), host)
    }
  }
}
