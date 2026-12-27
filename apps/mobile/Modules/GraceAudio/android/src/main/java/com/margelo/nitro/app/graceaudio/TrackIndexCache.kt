package com.margelo.nitro.app.graceaudio

/**
 * Lazily built track id -> queue index map. Queue edits invalidate the cache without
 * rebuilding it; the favorite updater materializes the index only when needed.
 */
class TrackIndexCache {
  private var indicesById: Map<String, IntArray> = emptyMap()
  private var dirty: Boolean = true

  val isDirty: Boolean
    get() = dirty

  fun onTracksReplaced(reuseIndices: Boolean = false) {
    if (!reuseIndices || (!dirty && indicesById.isEmpty())) invalidate()
  }

  fun onTracksCleared() {
    invalidate()
  }

  fun <T> indicesFor(
    trackId: String,
    tracks: List<T>,
    idOf: (T) -> String,
  ): IntArray? {
    ensureBuilt(tracks, idOf)
    return indicesById[trackId]
  }

  fun <T> updateFavorites(
    tracks: List<T>,
    trackId: String,
    favorite: Boolean,
    idOf: (T) -> String,
    isFavorite: (T) -> Boolean,
    copyWithFavorite: (T, Boolean) -> T,
    replace: (Int, T) -> Unit,
  ): Int {
    val indices = indicesFor(trackId, tracks, idOf) ?: return 0
    var updated = 0
    for (index in indices) {
      val track = tracks.getOrNull(index) ?: continue
      if (isFavorite(track) != favorite) {
        replace(index, copyWithFavorite(track, favorite))
        updated += 1
      }
    }
    return updated
  }

  private fun invalidate() {
    dirty = true
    indicesById = emptyMap()
  }

  private fun <T> ensureBuilt(tracks: List<T>, idOf: (T) -> String) {
    if (!dirty) return
    indicesById = buildTrackIndices(tracks, idOf)
    dirty = false
  }

  companion object {
    private const val TRACK_INDEX_PROMOTE_THRESHOLD = 64

    private class IntIndexBuilder(existing: IntArray) {
      var data: IntArray = IntArray(existing.size * 2)
      var size: Int = existing.size

      init {
        existing.copyInto(data)
      }

      fun add(value: Int) {
        if (size == data.size) {
          data = data.copyOf(data.size * 2)
        }
        data[size++] = value
      }

      fun toIntArray(): IntArray = if (size == data.size) data else data.copyOf(size)
    }

    private fun <T> buildTrackIndices(tracks: List<T>, idOf: (T) -> String): Map<String, IntArray> {
      if (tracks.isEmpty()) return emptyMap()
      val indices = HashMap<String, IntArray>(tracks.size * 2)
      var builders: HashMap<String, IntIndexBuilder>? = null
      for (i in tracks.indices) {
        val id = idOf(tracks[i])
        val builder = builders?.get(id)
        if (builder != null) {
          builder.add(i)
          continue
        }
        val existing = indices[id]
        if (existing == null) {
          indices[id] = intArrayOf(i)
        } else if (existing.size < TRACK_INDEX_PROMOTE_THRESHOLD) {
          val next = IntArray(existing.size + 1)
          existing.copyInto(next)
          next[existing.size] = i
          indices[id] = next
        } else {
          val nextBuilder = IntIndexBuilder(existing)
          nextBuilder.add(i)
          val map = builders ?: HashMap<String, IntIndexBuilder>().also { builders = it }
          map[id] = nextBuilder
        }
      }
      val promotedBuilders = builders
      if (promotedBuilders != null) {
        for ((id, builder) in promotedBuilders) {
          indices[id] = builder.toIntArray()
        }
      }
      return indices
    }
  }
}
