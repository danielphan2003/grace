package com.margelo.nitro.app.graceaudio

/**
 * Immutable comparison key for a queue entry. Includes every field used to build the
 * ExoPlayer MediaItem plus the auth header registered for its stream and cover origins.
 */
data class QueueTrackSnapshot(
  val id: String,
  val streamUrl: String,
  val coverUrl: String,
  val title: String,
  val artist: String,
  val album: String,
  val authHeader: String,
)

/**
 * A single splice range inside the queue: remove `[oldStart, oldEnd)` and insert
 * `newTracks[newStart, newEnd)` at `oldStart`.
 */
data class QueueRangeOp(
  val oldStart: Int = 0,
  val oldEnd: Int = 0,
  val newStart: Int = 0,
  val newEnd: Int = 0,
) {
  val isNoOp: Boolean
    get() = oldStart == oldEnd && newStart == newEnd
}

/**
 * Result of planning an incremental ExoPlayer queue update around the live active item.
 * Apply [afterActive] first (while the active item is still at `activeOldIndex`) and
 * [beforeActive] second so the currently playing MediaItem is never torn down or restarted.
 * When [incremental] is false the caller must fall back to a full queue rebuild.
 */
data class QueueDiffPlan(
  val incremental: Boolean,
  val afterActive: QueueRangeOp = QueueRangeOp(),
  val beforeActive: QueueRangeOp = QueueRangeOp(),
  val activeMetadataChanged: Boolean = false,
) {
  val isNoOp: Boolean
    get() = incremental && afterActive.isNoOp && beforeActive.isNoOp && !activeMetadataChanged
}

/**
 * Pure two-sided queue diff planner for [GraceAudioController.updateUpcomingQueue].
 * Diffs items strictly before and strictly after the active MediaItem independently so
 * background URL/pin updates or simultaneous prefix/suffix edits never interrupt playback.
 */
object QueueDiffPlanner {
  private fun diffSlice(
    oldTracks: List<QueueTrackSnapshot>,
    oldFrom: Int,
    oldTo: Int,
    newTracks: List<QueueTrackSnapshot>,
    newFrom: Int,
    newTo: Int,
  ): QueueRangeOp {
    val minLen = minOf(oldTo - oldFrom, newTo - newFrom)
    var prefix = 0
    while (prefix < minLen && oldTracks[oldFrom + prefix] == newTracks[newFrom + prefix]) {
      prefix += 1
    }
    var oldEnd = oldTo
    var newEnd = newTo
    while (
      oldEnd > oldFrom + prefix &&
      newEnd > newFrom + prefix &&
      oldTracks[oldEnd - 1] == newTracks[newEnd - 1]
    ) {
      oldEnd -= 1
      newEnd -= 1
    }
    return QueueRangeOp(
      oldStart = oldFrom + prefix,
      oldEnd = oldEnd,
      newStart = newFrom + prefix,
      newEnd = newEnd,
    )
  }

  fun plan(
    oldTracks: List<QueueTrackSnapshot>,
    newTracks: List<QueueTrackSnapshot>,
    playerItemCount: Int,
    activeOldIndex: Int,
    activeNewIndex: Int,
  ): QueueDiffPlan {
    val fallback = QueueDiffPlan(incremental = false)
    if (playerItemCount != oldTracks.size) return fallback
    if (oldTracks.isEmpty() && newTracks.isEmpty()) {
      return QueueDiffPlan(incremental = true)
    }
    if (oldTracks.isEmpty() || newTracks.isEmpty()) return fallback
    if (activeOldIndex !in oldTracks.indices || activeNewIndex !in newTracks.indices) {
      return fallback
    }
    val oldActive = oldTracks[activeOldIndex]
    val newActive = newTracks[activeNewIndex]
    if (oldActive.id != newActive.id) return fallback

    val activeMetadataChanged =
      oldActive.coverUrl != newActive.coverUrl ||
        oldActive.title != newActive.title ||
        oldActive.artist != newActive.artist ||
        oldActive.album != newActive.album ||
        oldActive.authHeader != newActive.authHeader

    val afterActive = diffSlice(
      oldTracks = oldTracks,
      oldFrom = activeOldIndex + 1,
      oldTo = oldTracks.size,
      newTracks = newTracks,
      newFrom = activeNewIndex + 1,
      newTo = newTracks.size,
    )
    val beforeActive = diffSlice(
      oldTracks = oldTracks,
      oldFrom = 0,
      oldTo = activeOldIndex,
      newTracks = newTracks,
      newFrom = 0,
      newTo = activeNewIndex,
    )

    return QueueDiffPlan(
      incremental = true,
      afterActive = afterActive,
      beforeActive = beforeActive,
      activeMetadataChanged = activeMetadataChanged,
    )
  }
}
