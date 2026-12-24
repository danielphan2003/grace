package me.c137.grace

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import com.margelo.nitro.app.graceaudio.GraceAudioController
import com.margelo.nitro.app.graceplatform.HybridGracePlatform
import com.margelo.nitro.app.graceplatform.SongCapture
import com.margelo.nitro.app.graceuikit.GraceUIKitHelpers
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitroui.runtime.NitroActivity

class MainActivity : NitroActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    val launchedFromHistory = isLaunchedFromHistory(intent)
    if (savedInstanceState != null || launchedFromHistory) {
      clearNavigationIntent()
    }
    super.onCreate(savedInstanceState)
    GraceUIKitHelpers.initContext(applicationContext)
    GraceUIKitHelpers.syncSystemConfiguration(resources.configuration)
    GraceAudioController.initContext(applicationContext)
    HybridGracePlatform.initContext(this)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      window.decorView.importantForContentCapture =
        View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
    }
    WindowCompat.setDecorFitsSystemWindows(window, false)
    @Suppress("DEPRECATION")
    window.statusBarColor = Color.TRANSPARENT
    @Suppress("DEPRECATION")
    window.navigationBarColor = Color.TRANSPARENT
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
    val attrs = window.attributes
    attrs.layoutInDisplayCutoutMode =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
      } else {
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    window.attributes = attrs
    AndroidNavigationChrome.applyWindowChrome(this)
    requestNotificationsPermissionIfNeeded()

    if (savedInstanceState == null && !launchedFromHistory) {
      forwardIntent(intent)
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    GraceUIKitHelpers.syncSystemConfiguration(newConfig)
    AndroidNavigationChrome.applyWindowChrome(this)
  }

  override fun onStart() {
    super.onStart()
    GraceAudioController.setUiActive(true)
    HybridGracePlatform.handleVisibilityChanged(true)
    GraceUIKitHelpers.onActivityStarted()
  }

  override fun onStop() {
    SongCapture.cancel(this)
    GraceAudioController.setUiActive(false)
    HybridGracePlatform.handleVisibilityChanged(false)
    super.onStop()
  }

  override fun onDestroy() {
    if (!isChangingConfigurations) {
      GraceUIKitHelpers.clearStaleListeners()
      GraceAudioController.clearJsListeners()
      HybridGracePlatform.clearJsListeners()
    }
    super.onDestroy()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    HybridGracePlatform.initContext(this)
    if (isLaunchedFromHistory(intent)) {
      clearNavigationIntent()
      return
    }
    forwardIntent(intent)
  }

  @Suppress("OVERRIDE_DEPRECATION")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    @Suppress("DEPRECATION")
    super.onActivityResult(requestCode, resultCode, data)
    HybridGracePlatform.handleActivityResult(requestCode, resultCode, data)
  }

  override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == SongCapture.PERMISSION) SongCapture.permissionResult(this)
  }

  private fun requestNotificationsPermissionIfNeeded() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val granted = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.POST_NOTIFICATIONS,
    ) == PackageManager.PERMISSION_GRANTED
    if (!granted) {
      ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
    }
  }

  private fun isLaunchedFromHistory(intent: Intent?): Boolean =
    intent != null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0

  private fun clearNavigationIntent() {
    setIntent(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER))
  }

  private fun forwardIntent(intent: Intent?) {
    val url = intent?.dataString ?: return
    if (url.startsWith("grace://")) {
      HybridGracePlatform.handleOpenUrl(url)
      clearNavigationIntent()
    }
  }
}
