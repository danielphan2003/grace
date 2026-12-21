package com.margelo.nitro.app.graceuikit

import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

/**
 * Renders a Material Icons Rounded glyph cleanly into an ImageView without leaking raw
 * Private Use Area Unicode codepoints to Android TalkBack.
 */
class HybridM3IconView
private constructor(
  override val nativeState: ViewState,
  private val imageView: ImageView,
) : HybridM3IconViewSpec(), NativeView, ViewOperations by nativeState {

  private var dirty = true

  override var glyph: String = ""
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var iconSize: Double = 24.0
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var color: String = "#FFFFFF"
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
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirty) return
    dirty = false
    val ctx = imageView.context
    val sizeDp = if (iconSize > 0.0) iconSize.toFloat() else 24f
    val drawable = GraceUIKitHelpers.glyphDrawable(ctx, glyph, sizeDp)
    val parsedColor = runCatching { Color.parseColor(color) }.getOrDefault(Color.WHITE)
    drawable?.setTint(parsedColor)
    imageView.setImageDrawable(drawable)
    val sizePx = GraceUIKitHelpers.dp(ctx, sizeDp)
    val lp = imageView.layoutParams
    if (lp != null && (lp.width != sizePx || lp.height != sizePx)) {
      lp.width = sizePx
      lp.height = sizePx
      imageView.layoutParams = lp
    }
    if (contentDescription.isNotEmpty()) {
      imageView.contentDescription = contentDescription
      imageView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
      nativeState.view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    } else {
      imageView.contentDescription = null
      imageView.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      nativeState.view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    }
  }

  companion object : HybridM3IconViewSpec.Companion {
    override fun constructor(): HybridM3IconView {
      val ctx = GraceUIKitHelpers.themedContext()
      val host = FrameLayout(ctx).apply {
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
      }
      val imageView = ImageView(ctx).apply {
        scaleType = ImageView.ScaleType.FIT_CENTER
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      }
      host.addView(
        imageView,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
          Gravity.CENTER,
        ),
      )
      return HybridM3IconView(ViewState(host), imageView)
    }
  }
}
