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
 * Result of planning an incremental ExoPlayer queue update.
 * When [incremental] is false the caller must fall back to a full queue rebuild.
 */
data class QueueDiffPlan(
  val incremental: Boolean,
  val oldStart: Int = 0,
  val oldEnd: Int = 0,
  val newStart: Int = 0,
  val newEnd: Int = 0,
) {
  val isNoOp: Boolean
    get() = incremental && oldStart == oldEnd && newStart == newEnd
}

/**
 * Pure queue diff planner for [GraceAudioController.updateUpcomingQueue].
 * Keeps the active MediaItem untouched by only removing and inserting the changed middle
 * range when the active item is preserved inside the common prefix or suffix.
 */
object QueueDiffPlanner {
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
      return QueueDiffPlan(incremental = true, oldStart = 0, oldEnd = 0, newStart = 0, newEnd = 0)
    }
    if (oldTracks.isEmpty() || newTracks.isEmpty()) return fallback
    if (activeOldIndex !in oldTracks.indices || activeNewIndex !in newTracks.indices) {
      return fallback
    }

    var prefix = 0
    val minSize = minOf(oldTracks.size, newTracks.size)
    while (prefix < minSize && oldTracks[prefix] == newTracks[prefix]) {
      prefix += 1
    }
    var oldEnd = oldTracks.size
    var newEnd = newTracks.size
    while (oldEnd > prefix && newEnd > prefix && oldTracks[oldEnd - 1] == newTracks[newEnd - 1]) {
      oldEnd -= 1
      newEnd -= 1
    }

    val activeInChangedOld = activeOldIndex >= prefix && activeOldIndex < oldEnd
    val activeInChangedNew = activeNewIndex >= prefix && activeNewIndex < newEnd
    if (activeInChangedOld || activeInChangedNew) return fallback

    val expectedNewActive = if (activeOldIndex < prefix) {
      activeOldIndex
    } else {
      activeOldIndex + (newTracks.size - oldTracks.size)
    }
    if (activeNewIndex != expectedNewActive) return fallback
    if (oldTracks[activeOldIndex] != newTracks[activeNewIndex]) return fallback

    return QueueDiffPlan(
      incremental = true,
      oldStart = prefix,
      oldEnd = oldEnd,
      newStart = prefix,
      newEnd = newEnd,
    )
  }
}
