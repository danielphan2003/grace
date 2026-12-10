package com.margelo.nitro.graceaudio

import android.content.Intent
import androidx.annotation.OptIn
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService

internal object GraceMediaSessionRegistry {
  @Volatile
  var session: MediaSession? = null
    private set

  @Volatile
  private var activeService: GraceMediaSessionService? = null

  fun setSession(mediaSession: MediaSession?) {
    session = mediaSession
    if (mediaSession != null) {
      activeService?.addSession(mediaSession)
    }
  }

  fun registerService(service: GraceMediaSessionService) {
    activeService = service
    session?.let { service.addSession(it) }
  }

  fun unregisterService(service: GraceMediaSessionService) {
    if (activeService === service) {
      activeService = null
    }
  }
}

@OptIn(UnstableApi::class)
class GraceMediaSessionService : MediaSessionService() {
  override fun onCreate() {
    super.onCreate()
    GraceMediaSessionRegistry.registerService(this)
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? {
    return GraceMediaSessionRegistry.session
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    val player = GraceMediaSessionRegistry.session?.player
    if (
      player == null ||
      !player.playWhenReady ||
      player.mediaItemCount == 0 ||
      player.playbackState == Player.STATE_ENDED
    ) {
      stopSelf()
    }
  }

  override fun onDestroy() {
    GraceMediaSessionRegistry.unregisterService(this)
    super.onDestroy()
  }
}
