package com.margelo.nitro.graceaudio

import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import java.lang.ref.WeakReference
import java.util.concurrent.CopyOnWriteArrayList

object GracePredictiveBackBridge {
  private val listeners = CopyOnWriteArrayList<(String, Double, Double) -> Unit>()

  @Volatile private var currentMode: String = "system"
  @Volatile private var attachedActivity: WeakReference<ComponentActivity>? = null
  @Volatile private var bridgeCallback: OnBackPressedCallback? = null

  fun attach(activity: ComponentActivity) {
    attachedActivity = WeakReference(activity)
    val callback = object : OnBackPressedCallback(currentMode != "system") {
      override fun handleOnBackStarted(backEvent: BackEventCompat) {
        if (currentMode == "card") {
          dispatch("start", 0.0, backEvent.swipeEdge.toDouble())
        }
      }

      override fun handleOnBackProgressed(backEvent: BackEventCompat) {
        if (currentMode == "card") {
          dispatch("progress", backEvent.progress.toDouble(), backEvent.swipeEdge.toDouble())
        }
      }

      override fun handleOnBackCancelled() {
        if (currentMode == "card") {
          dispatch("cancel", 0.0, 0.0)
        }
      }

      override fun handleOnBackPressed() {
        if (currentMode == "system") {
          isEnabled = false
          activity.onBackPressedDispatcher.onBackPressed()
          return
        }
        dispatch("commit", 1.0, 0.0)
      }
    }
    bridgeCallback = callback
    activity.onBackPressedDispatcher.addCallback(activity, callback)
    applyModeOnMain(activity, currentMode)
  }

  fun setMode(mode: String) {
    val normalized = when (mode) {
      "card", "none", "system" -> mode
      else -> "system"
    }
    currentMode = normalized
    val activity = attachedActivity?.get() ?: return
    activity.runOnUiThread {
      applyModeOnMain(activity, normalized)
    }
  }

  fun addListener(listener: (String, Double, Double) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  private fun dispatch(phase: String, progress: Double, edge: Double) {
    for (listener in listeners) {
      runCatching { listener(phase, progress, edge) }
    }
  }

  private fun applyModeOnMain(activity: ComponentActivity, mode: String) {
    val intercept = mode != "system"
    bridgeCallback?.isEnabled = intercept
    // On Android 16+ (targetSdk 36+), ReactActivity registers an always-enabled private
    // OnBackPressedCallback (`mBackPressedCallback`) that blocks the OS back-to-home
    // predictive animation unless disabled while on the root screen.
    setReactActivityBackCallbackEnabled(activity, intercept)
  }

  private fun setReactActivityBackCallbackEnabled(activity: ComponentActivity, enabled: Boolean) {
    var cls: Class<*>? = activity.javaClass
    while (cls != null) {
      val field = runCatching { cls.getDeclaredField("mBackPressedCallback") }.getOrNull()
      if (field != null) {
        runCatching {
          field.isAccessible = true
          val cb = field.get(activity) as? OnBackPressedCallback
          cb?.isEnabled = enabled
        }
        return
      }
      cls = cls.superclass
    }
  }
}
