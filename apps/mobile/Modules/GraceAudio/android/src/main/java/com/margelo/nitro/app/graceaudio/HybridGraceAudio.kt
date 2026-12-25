package com.margelo.nitro.app.graceaudio

import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise

class HybridGraceAudio : HybridGraceAudioSpec() {
  override fun setQueue(
    tracks: Array<GraceAudioTrack>,
    startIndex: Double,
    startPositionMs: Double,
    autoPlay: Boolean,
  ) {
    GraceAudioController.setQueue(
      tracks = tracks,
      startIndex = startIndex.toInt(),
      startPositionMs = startPositionMs.toLong(),
      autoPlay = autoPlay,
    )
  }

  override fun updateUpcomingQueue(tracks: Array<GraceAudioTrack>, currentIndex: Double) =
    GraceAudioController.updateUpcomingQueue(tracks, currentIndex.toInt())

  override fun seekToIndex(index: Double, positionMs: Double, autoPlay: Boolean) =
    GraceAudioController.seekToIndex(index.toInt(), positionMs.toLong(), autoPlay)

  override fun play() = GraceAudioController.play()

  override fun pause() = GraceAudioController.pause()

  override fun seek(positionMs: Double) = GraceAudioController.seek(positionMs.toLong())

  override fun next() = GraceAudioController.next()

  override fun previous() = GraceAudioController.previous()

  override fun setReplayGainMode(mode: String) = GraceAudioController.setReplayGainMode(mode)

  override fun setRepeatMode(mode: String) = GraceAudioController.setRepeatMode(mode)

  override fun setPlaybackSpeed(speed: Double) = GraceAudioController.setPlaybackSpeed(speed.toFloat())

  override fun setAudioOffloadEnabled(enabled: Boolean) =
    GraceAudioController.setAudioOffloadEnabled(enabled)

  override fun setAacOffloadEnabled(enabled: Boolean) =
    GraceAudioController.setAacOffloadEnabled(enabled)

  override fun setIgnoreAudioFocus(ignore: Boolean) = GraceAudioController.setIgnoreAudioFocus(ignore)

  override fun setVolumeLongPressSkip(enabled: Boolean) =
    GraceAudioController.setVolumeLongPressSkip(enabled)

  override fun updateTrackFavorite(trackId: String, favorite: Boolean) =
    GraceAudioController.updateTrackFavorite(trackId, favorite)

  override fun clearAuth() = GraceAudioController.clearAuth()

  override fun prewarmUrl(url: String, authHeader: String) =
    GraceAudioController.prewarmUrl(url, authHeader)

  override fun clearStreamCache(): Promise<Unit> = GraceAudioController.clearStreamCache()

  override fun getState(): GraceAudioState = GraceAudioController.currentState()

  override fun getLiveQueue(): Array<GraceAudioTrack> = GraceAudioController.getLiveQueue()

  override fun setStateListener(listener: Callback<(state: GraceAudioState) -> Unit>?) =
    GraceAudioController.setStateListener(listener)

  override fun setRemoteCommandListener(listener: Callback<(command: String) -> Unit>?) =
    GraceAudioController.setRemoteCommandListener(listener)

  companion object : HybridGraceAudioSpec.Companion {
    override fun constructor(): HybridGraceAudio = HybridGraceAudio()
  }
}
