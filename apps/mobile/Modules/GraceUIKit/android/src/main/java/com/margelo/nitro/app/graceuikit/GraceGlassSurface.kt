package com.margelo.nitro.app.graceuikit

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.util.Log
import android.view.View
import android.view.ViewTreeObserver
import androidx.annotation.RequiresApi

/** A filtered background only. The host draws its foreground on its original canvas. */
internal class GraceGlassSurface(
  private val host: View,
  private val configure: GlassGeometry.() -> Unit,
) : View.OnAttachStateChangeListener, ViewTreeObserver.OnPreDrawListener {
  private var renderer: GlassRenderer? = null
  private var ready = false

  init {
    if (Build.VERSION.SDK_INT >= 33) host.addOnAttachStateChangeListener(this)
  }

  override fun onViewAttachedToWindow(v: View) {
    if (v.isHardwareAccelerated) v.viewTreeObserver.addOnPreDrawListener(this)
  }

  override fun onViewDetachedFromWindow(v: View) {
    v.viewTreeObserver.removeOnPreDrawListener(this)
    if (Build.VERSION.SDK_INT >= 33) renderer?.release()
    renderer = null
    ready = false
  }

  // Property animations and ancestor scroll offsets can move a lens without
  // invalidating its display list. Check alignment only on frames already requested.
  override fun onPreDraw(): Boolean {
    if (Build.VERSION.SDK_INT < 33 || !host.isShown || host.width <= 0 || host.height <= 0) return true
    val wasReady = ready
    try {
      val gpu = renderer ?: GlassRenderer(host).also { renderer = it }
      gpu.geometry.configure()
      ready = gpu.prepare()
    } catch (error: RuntimeException) {
      // A device shader compiler or effect creation failure disables this lens.
      Log.w("GraceGlass", "Using the Material container for this surface", error)
      host.viewTreeObserver.removeOnPreDrawListener(this)
      renderer?.release()
      renderer = null
      ready = false
    }
    if (ready != wasReady) host.invalidate()
    return true
  }

  fun draw(canvas: Canvas): Boolean {
    if (Build.VERSION.SDK_INT < 33 || !ready || !canvas.isHardwareAccelerated) return false
    canvas.drawRenderNode(checkNotNull(renderer).lens)
    return true
  }
}

/** Fixed storage for a pill or a connected previous/play/next group. */
internal class GlassGeometry {
  val boxes = FloatArray(12)
  val corners = FloatArray(3)
  val tones = FloatArray(12)
  val joins = FloatArray(2)
  var count = 1
    private set
  var changed = true

  private fun put(values: FloatArray, index: Int, value: Float) {
    if (values[index] != value) {
      values[index] = value
      changed = true
    }
  }

  fun pill(
    index: Int, centerX: Float, centerY: Float, width: Float, height: Float,
    radius: Float, color: Int, strength: Float, mergeLeft: Float = 0f,
  ) {
    count = index + 1
    val i = index * 4
    put(boxes, i, centerX)
    put(boxes, i + 1, centerY)
    put(boxes, i + 2, width / 2f)
    put(boxes, i + 3, height / 2f)
    put(corners, index, radius.coerceIn(0f, minOf(width, height) / 2f))
    put(tones, i, Color.red(color) / 255f)
    put(tones, i + 1, Color.green(color) / 255f)
    put(tones, i + 2, Color.blue(color) / 255f)
    put(tones, i + 3, strength)
    if (index > 0) put(joins, index - 1, mergeLeft)
  }
}

@RequiresApi(33)
private class GlassRenderer(private val host: View) {
  val geometry = GlassGeometry()
  val lens = RenderNode("Grace glass lens")
  private val shader = RuntimeShader(GRACE_GLASS_SHADER)
  private val blur = (1.6f * host.resources.displayMetrics.density).let {
    RenderEffect.createBlurEffect(it, it, Shader.TileMode.CLAMP)
  }
  private val base = Layer()
  private val overlay = Layer()
  private val transform = Matrix()
  private var surfaceColor = Color.TRANSPARENT

  private class Layer {
    var node: RenderNode? = null
    val matrix = Matrix()

    fun update(scope: GraceGlassScope?, host: View, scratch: Matrix): Boolean {
      // GONE children skip drawChild. Never replay their last visible frame
      // (for example, the normal cover after switching to immersive artwork).
      val source = if (scope?.getChildAt(0)?.visibility == View.VISIBLE) scope.backdrop?.node else null
      scratch.reset()
      if (scope != null && source != null) {
        scope.transformMatrixToGlobal(scratch)
        host.transformMatrixToLocal(scratch)
      }
      if (node === source && matrix == scratch) return false
      node = source
      matrix.set(scratch)
      return true
    }

    fun draw(canvas: Canvas) {
      val source = node ?: return
      val save = canvas.save()
      canvas.concat(matrix)
      canvas.drawRenderNode(source)
      canvas.restoreToCount(save)
    }
  }

  // A lens inside a scope's first child can never read that scope, even when
  // nested in several other views. This also prevents display-list cycles.
  private fun source(view: View): GraceGlassScope? {
    var child = view
    while (true) {
      val parent = child.parent as? View ?: return null
      if (parent is GraceGlassScope && parent.getChildAt(0) !== child) return parent
      child = parent
    }
  }

  fun prepare(): Boolean {
    val scope = source(host) ?: return false
    val upper = if (scope.includeParent) scope else null
    val lower = if (upper == null) scope else source(upper)
    val moved = base.update(lower, host, transform) or overlay.update(upper, host, transform)
    val resized = lens.setPosition(0, 0, host.width, host.height)
    val background = GraceUIKitHelpers.activePalette?.surface ?: Color.BLACK
    if (moved || resized || surfaceColor != background || !lens.hasDisplayList()) {
      val canvas = lens.beginRecording()
      try {
        surfaceColor = background
        canvas.drawColor(background)
        base.draw(canvas)
        overlay.draw(canvas)
      } finally {
        lens.endRecording()
      }
    }
    if (geometry.changed || resized) {
      shader.setIntUniform("count", geometry.count)
      shader.setFloatUniform("boxes", geometry.boxes)
      shader.setFloatUniform("corners", geometry.corners)
      shader.setFloatUniform("tones", geometry.tones)
      shader.setFloatUniform("joins", geometry.joins)
      shader.setFloatUniform("bevel", host.height * 0.21f)
      // RenderEffect snapshots uniforms. Rebuild only when a shape or tint changes.
      lens.setRenderEffect(RenderEffect.createChainEffect(
        RenderEffect.createRuntimeShaderEffect(shader, "backdrop"), blur,
      ))
      geometry.changed = false
    }
    return true
  }

  fun release() = lens.discardDisplayList()
}
