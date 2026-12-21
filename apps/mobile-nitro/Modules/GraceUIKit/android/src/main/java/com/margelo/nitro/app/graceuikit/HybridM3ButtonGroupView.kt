package com.margelo.nitro.app.graceuikit

import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import com.google.android.material.R as MaterialR
import com.google.android.material.button.MaterialButton
import com.google.android.material.button.MaterialButtonToggleGroup
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.roundToInt

/**
 * Wraps stock Material 3 Expressive MaterialButtonToggleGroup for connected segmented controls.
 * Corner morphing, ripples, accessible touch targets, and M3E colors come directly from Material.
 */
class HybridM3ButtonGroupView
private constructor(
  override val nativeState: ViewState,
  private val host: FrameLayout,
) : HybridM3ButtonGroupViewSpec(), NativeView, ViewOperations by nativeState {

  private var group: MaterialButtonToggleGroup? = null
  private var buttonIds: List<Int> = emptyList()
  private var structureDirty = true
  private var selectionDirty = true
  private var suppressCallback = false
  private var onSelectionChange: Callback<(index: Double) -> Unit>? = null

  override var labels: Array<String> = emptyArray()
    set(value) {
      if (field.contentEquals(value)) return
      field = value
      structureDirty = true
    }

  override var icons: Array<String> = emptyArray()
    set(value) {
      if (field.contentEquals(value)) return
      field = value
      structureDirty = true
    }

  override var selectedIndex: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      selectionDirty = true
    }

  override var scrollable: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      structureDirty = true
    }

  init {
    nativeState.bind(this)
  }

  override fun setOnSelectionChange(listener: Callback<(index: Double) -> Unit>?) {
    onSelectionChange = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (structureDirty) {
      structureDirty = false
      selectionDirty = false
      rebuild()
      return
    }
    if (selectionDirty) {
      selectionDirty = false
      syncSelection()
    }
  }

  private fun rebuild() {
    host.removeAllViews()
    val ctx = GraceUIKitHelpers.themedContext()
    val toggleGroup = MaterialButtonToggleGroup(ctx).apply {
      isSingleSelection = true
      isSelectionRequired = true
    }
    val ids = ArrayList<Int>(labels.size)
    labels.forEachIndexed { index, label ->
      val btnId = View.generateViewId()
      ids += btnId
      val btn = MaterialButton(ctx, null, MaterialR.attr.materialButtonOutlinedStyle).apply {
        id = btnId
        text = label
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
        insetTop = 0
        insetBottom = 0
        val glyph = icons.getOrNull(index).orEmpty()
        if (glyph.isNotEmpty()) {
          icon = GraceUIKitHelpers.glyphDrawable(ctx, glyph, 18f)
          iconSize = GraceUIKitHelpers.dp(ctx, 18f)
        }
      }
      val lp = if (scrollable) {
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        )
      } else {
        LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f)
      }
      toggleGroup.addView(btn, lp)
    }

    toggleGroup.addOnButtonCheckedListener { _, checkedId, isChecked ->
      if (suppressCallback || !isChecked) return@addOnButtonCheckedListener
      val idx = ids.indexOf(checkedId)
      if (idx >= 0) {
        selectedIndex = idx.toDouble()
        onSelectionChange?.callAndForget(idx.toDouble())
      }
    }

    if (scrollable) {
      val scroller = HorizontalScrollView(ctx).apply {
        isHorizontalScrollBarEnabled = false
        overScrollMode = View.OVER_SCROLL_NEVER
        addView(
          toggleGroup,
          FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
            Gravity.CENTER_VERTICAL,
          ),
        )
      }
      host.addView(
        scroller,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        ),
      )
    } else {
      host.addView(
        toggleGroup,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
          Gravity.CENTER_VERTICAL,
        ),
      )
    }

    group = toggleGroup
    buttonIds = ids
    syncSelection()
  }

  private fun syncSelection() {
    val toggleGroup = group ?: return
    val targetIdx = selectedIndex.roundToInt()
    val targetId = buttonIds.getOrNull(targetIdx) ?: return
    if (toggleGroup.checkedButtonId == targetId) return
    suppressCallback = true
    toggleGroup.check(targetId)
    suppressCallback = false
  }

  companion object : HybridM3ButtonGroupViewSpec.Companion {
    override fun constructor(): HybridM3ButtonGroupView {
      val host = FrameLayout(GraceUIKitHelpers.themedContext())
      return HybridM3ButtonGroupView(ViewState(host), host)
    }
  }
}
