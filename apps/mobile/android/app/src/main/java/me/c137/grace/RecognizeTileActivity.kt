package me.c137.grace

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.widget.Toast
import androidx.core.content.ContextCompat

/**
 * Invisible launch surface used by both the Quick Settings tile and in-app top-bar action. Android
 * 14+ requires a visible activity before starting a microphone/mediaProjection foreground service,
 * and this is where runtime permissions and the optional MediaProjection grant are requested.
 */
class RecognizeTileActivity : Activity() {
  private var askedPermissions = false
  private var askedProjection = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isStatusBarContrastEnforced = false
      window.isNavigationBarContrastEnforced = false
    }
  }

  override fun onResume() {
    super.onResume()
    if (askedPermissions || askedProjection) return
    val missing = mutableListOf<String>()
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      missing.add(Manifest.permission.RECORD_AUDIO)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      missing.add(Manifest.permission.POST_NOTIFICATIONS)
    }
    if (missing.isEmpty()) {
      requestProjectionOrLaunch()
      return
    }
    askedPermissions = true
    requestPermissions(missing.toTypedArray(), PERMISSION_REQUEST)
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray,
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode != PERMISSION_REQUEST) return
    val micGranted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    if (micGranted) requestProjectionOrLaunch() else finish()
  }

  private fun requestProjectionOrLaunch() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || askedProjection) {
      launchRecognition(null, null)
      return
    }
    askedProjection = true
    val manager = getSystemService(MediaProjectionManager::class.java)
    if (manager == null) {
      launchRecognition(null, null)
      return
    }
    runCatching {
      @Suppress("DEPRECATION")
      startActivityForResult(manager.createScreenCaptureIntent(), MEDIA_PROJECTION_REQUEST)
    }.onFailure { err ->
      Log.w(TAG, "MediaProjection prompt unavailable; falling back to microphone", err)
      launchRecognition(null, null)
    }
  }

  @Deprecated("Deprecated in Java")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    @Suppress("DEPRECATION")
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode != MEDIA_PROJECTION_REQUEST) return
    if (resultCode == RESULT_OK && data != null) {
      launchRecognition(resultCode, data)
    } else {
      launchRecognition(null, null)
    }
  }

  private fun launchRecognition(projectionResultCode: Int?, projectionData: Intent?) {
    runCatching {
      ContextCompat.startForegroundService(
        this,
        RecognizeForegroundService.startIntent(this, projectionResultCode, projectionData),
      )
    }.onFailure { err ->
      Log.e(TAG, "Failed to start recognition service", err)
      Toast.makeText(this, R.string.recognize_error_launch, Toast.LENGTH_LONG).show()
    }
    finish()
  }

  companion object {
    private const val TAG = "GraceRecognize"
    private const val PERMISSION_REQUEST = 4931
    private const val MEDIA_PROJECTION_REQUEST = 4932

    fun intent(context: Context): Intent =
      Intent(context, RecognizeTileActivity::class.java).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
      }
  }
}
