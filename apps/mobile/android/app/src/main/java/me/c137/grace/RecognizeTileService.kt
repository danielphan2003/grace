package me.c137.grace

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log

/**
 * Quick Settings tile for continuous song recognition. Tapping while idle opens a transparent
 * permission surface that starts the microphone foreground service; tapping while listening turns
 * the session off, and tapping while paused resumes it.
 */
class RecognizeTileService : TileService() {
  override fun onStartListening() {
    super.onStartListening()
    updateTile()
  }

  private fun updateTile() {
    val tile = qsTile ?: return
    tile.label = getString(R.string.recognize_tile)
    when (RecognizeForegroundService.sessionState) {
      RecognizeForegroundService.SessionState.LISTENING -> {
        tile.state = Tile.STATE_ACTIVE
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          tile.subtitle = getString(R.string.recognize_tile_subtitle_listening)
        }
      }
      RecognizeForegroundService.SessionState.PAUSED -> {
        tile.state = Tile.STATE_INACTIVE
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          tile.subtitle = getString(R.string.recognize_tile_subtitle_paused)
        }
      }
      RecognizeForegroundService.SessionState.IDLE -> {
        tile.state = Tile.STATE_INACTIVE
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          tile.subtitle = null
        }
      }
    }
    tile.updateTile()
  }

  @SuppressLint("StartActivityAndCollapseDeprecated")
  override fun onClick() {
    super.onClick()
    when (RecognizeForegroundService.sessionState) {
      RecognizeForegroundService.SessionState.LISTENING -> {
        startService(RecognizeForegroundService.intent(this, RecognizeForegroundService.ACTION_STOP))
        updateTile()
      }
      RecognizeForegroundService.SessionState.PAUSED -> {
        startService(RecognizeForegroundService.intent(this, RecognizeForegroundService.ACTION_RESUME))
        updateTile()
      }
      RecognizeForegroundService.SessionState.IDLE -> {
        val intent = RecognizeTileActivity.intent(this)
        if (Build.VERSION.SDK_INT >= 34) {
          val pending = PendingIntent.getActivity(
            this,
            0,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
          )
          startActivityAndCollapse(pending)
        } else {
          @Suppress("DEPRECATION")
          startActivityAndCollapse(intent)
        }
      }
    }
  }

  companion object {
    private const val TAG = "GraceRecognize"

    fun requestUpdate(context: Context) {
      runCatching {
        TileService.requestListeningState(
          context,
          ComponentName(context, RecognizeTileService::class.java),
        )
      }.onFailure { err ->
        Log.w(TAG, "Failed to request tile listening state", err)
      }
    }
  }
}
