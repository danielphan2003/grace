package com.margelo.nitro.app.graceuikit

import android.content.Context
import android.graphics.Canvas
import android.graphics.RenderNode
import android.os.Build
import android.view.View
import androidx.annotation.RequiresApi
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridGraceGlassScopeView private constructor(
  private val scope: GraceGlassScope,
  override val nativeState: ViewState,
) : HybridGraceGlassScopeViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  override var includeParent: Boolean by scope::includeParent

  companion object : HybridGraceGlassScopeViewSpec.Companion {
    override fun constructor(): HybridGraceGlassScopeView {
      val scope = GraceGlassScope(AndroidHost.context)
      return HybridGraceGlassScopeView(scope, ViewState(scope))
    }
  }
}

/**
 * Record only the first child, in its normal draw order. Both the window and the
 * lenses reference this same display list, so scrolling updates the child nodes
 * directly. No root.draw(), recursive invalidation or full-screen bitmap layer.
 */
internal class GraceGlassScope(context: Context) : NitroViewGroup(context) {
  var includeParent = false
  private var recording = false
  val backdrop = if (Build.VERSION.SDK_INT >= 33) Backdrop() else null

  override fun drawChild(canvas: Canvas, child: View, drawingTime: Long): Boolean {
    if (Build.VERSION.SDK_INT < 33 || !canvas.isHardwareAccelerated ||
      child !== getChildAt(0) || width <= 0 || height <= 0
    ) return super.drawChild(canvas, child, drawingTime)
    if (recording) return false

    val node = checkNotNull(backdrop).node
    node.setPosition(0, 0, width, height)
    val target = node.beginRecording()
    recording = true
    val more = try {
      super.drawChild(target, child, drawingTime)
    } finally {
      recording = false
      node.endRecording()
    }
    canvas.drawRenderNode(node)
    return more
  }

  override fun onDetachedFromWindow() {
    if (Build.VERSION.SDK_INT >= 33) backdrop?.node?.discardDisplayList()
    super.onDetachedFromWindow()
  }

  @RequiresApi(33)
  class Backdrop {
    val node = RenderNode("Grace glass backdrop")
  }
}
