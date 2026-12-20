package com.margelo.nitro.app.graceaudio

import com.margelo.nitro.core.Callback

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

  override fun play() = GraceAudioController.play()

  override fun pause() = GraceAudioController.pause()

  override fun seek(positionMs: Double) = GraceAudioController.seek(positionMs.toLong())

  override fun next() = GraceAudioController.next()

  override fun previous() = GraceAudioController.previous()

  override fun setReplayGainMode(mode: String) = GraceAudioController.setReplayGainMode(mode)

  override fun updateTrackFavorite(trackId: String, favorite: Boolean) =
    GraceAudioController.updateTrackFavorite(trackId, favorite)

  override fun getState(): GraceAudioState = GraceAudioController.currentState()

  override fun setStateListener(listener: Callback<(state: GraceAudioState) -> Unit>?) =
    GraceAudioController.setStateListener(listener)

  override fun setRemoteCommandListener(listener: Callback<(command: String) -> Unit>?) =
    GraceAudioController.setRemoteCommandListener(listener)

  companion object : HybridGraceAudioSpec.Companion {
    override fun constructor(): HybridGraceAudio = HybridGraceAudio()
  }
}
