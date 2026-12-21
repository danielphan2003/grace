package com.margelo.nitro.app.graceuikit

import android.content.Context
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

/**
 * Applies live IME bottom inset padding to its hosted scroll content so text inputs and submit
 * buttons stay reachable and scrollable above the software keyboard.
 */
class HybridKeyboardInsetView
private constructor(
  override val nativeState: ViewState,
) : HybridKeyboardInsetViewSpec(), NativeView, ViewOperations by nativeState {

  init {
    nativeState.bind(this)
  }

  companion object : HybridKeyboardInsetViewSpec.Companion {
    override fun constructor(): HybridKeyboardInsetView {
      val host = GraceKeyboardInsetHost(AndroidHost.context)
      return HybridKeyboardInsetView(ViewState(host))
    }
  }
}

private class GraceKeyboardInsetHost(context: Context) : NitroViewGroup(context) {
  private var imeBottomPx = 0

  init {
    clipToPadding = false
    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      applyIme(insets)
      insets
    }
    ViewCompat.setWindowInsetsAnimationCallback(
      this,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat {
          applyIme(insets)
          return insets
        }
      },
    )
  }

  private fun applyIme(insets: WindowInsetsCompat) {
    val bottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
    if (bottom != imeBottomPx) {
      imeBottomPx = bottom
      setPadding(0, 0, 0, imeBottomPx)
    }
  }
}
