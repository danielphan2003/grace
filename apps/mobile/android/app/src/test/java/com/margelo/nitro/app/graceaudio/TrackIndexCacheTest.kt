package com.margelo.nitro.app.graceaudio

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackIndexCacheTest {
  private data class TestTrack(val id: String, val isFavorite: Boolean = false)

  private fun updateFavorites(
    cache: TrackIndexCache,
    tracks: MutableList<TestTrack>,
    trackId: String,
    favorite: Boolean,
  ): Int =
    cache.updateFavorites(
      tracks = tracks,
      trackId = trackId,
      favorite = favorite,
      idOf = { it.id },
      isFavorite = { it.isFavorite },
      copyWithFavorite = { track, value -> track.copy(isFavorite = value) },
      replace = { index, track -> tracks[index] = track },
    )

  @Test
  fun indexBuildsLazilyAndInvalidatesOnlyWhenQueueChanges() {
    val cache = TrackIndexCache()
    assertTrue(cache.isDirty)
    val tracks = listOf(TestTrack("a"), TestTrack("b"), TestTrack("a"))
    val indices = cache.indicesFor("a", tracks) { it.id }
    assertArrayEquals(intArrayOf(0, 2), indices)
    assertFalse(cache.isDirty)
    val cachedIndices = cache.indicesFor("a", tracks) { it.id }
    assertSame(indices, cachedIndices)

    cache.onTracksReplaced(reuseIndices = true)
    assertFalse(cache.isDirty)
    assertSame(indices, cache.indicesFor("a", tracks) { it.id })

    cache.onTracksReplaced()
    assertTrue(cache.isDirty)
    val edited = listOf(TestTrack("b"), TestTrack("a"), TestTrack("a"))
    assertArrayEquals(intArrayOf(1, 2), cache.indicesFor("a", edited) { it.id })
    assertArrayEquals(intArrayOf(0), cache.indicesFor("b", edited) { it.id })
    assertNull(cache.indicesFor("missing", edited) { it.id })

    cache.onTracksCleared()
    assertTrue(cache.isDirty)
    assertNull(cache.indicesFor("a", emptyList<TestTrack>()) { it.id })
  }

  @Test
  fun updateFavoritesUpdatesEveryDuplicateWithoutTouchingAlreadyMatchingEntries() {
    val cache = TrackIndexCache()
    val first = TestTrack("a", isFavorite = false)
    val second = TestTrack("b", isFavorite = true)
    val third = TestTrack("a", isFavorite = false)
    val alreadyFavorite = TestTrack("a", isFavorite = true)
    val tracks = mutableListOf(first, second, third, alreadyFavorite)

    val updated = updateFavorites(cache, tracks, "a", true)
    assertEquals(2, updated)
    assertTrue(tracks[0].isFavorite)
    assertTrue(tracks[1].isFavorite)
    assertTrue(tracks[2].isFavorite)
    assertSame(alreadyFavorite, tracks[3])

    val cleared = updateFavorites(cache, tracks, "a", false)
    assertEquals(3, cleared)
    assertFalse(tracks[0].isFavorite)
    assertFalse(tracks[2].isFavorite)
    assertFalse(tracks[3].isFavorite)
    assertTrue(tracks[1].isFavorite)

    assertEquals(0, updateFavorites(cache, tracks, "missing", true))
  }

  @Test
  fun favoriteUpdateRebuildsIndicesAfterQueueEditAndUsesNewDuplicatePositions() {
    val cache = TrackIndexCache()
    val oldTracks = mutableListOf(TestTrack("a"), TestTrack("b"), TestTrack("a"))
    assertArrayEquals(intArrayOf(0, 2), cache.indicesFor("a", oldTracks) { it.id })

    val newTracks = mutableListOf(TestTrack("a"), TestTrack("c"), TestTrack("a"))
    cache.onTracksReplaced()
    val updated = updateFavorites(cache, newTracks, "a", true)
    assertEquals(2, updated)
    assertTrue(newTracks[0].isFavorite)
    assertFalse(newTracks[1].isFavorite)
    assertTrue(newTracks[2].isFavorite)
  }

  @Test
  fun promotedDuplicateIndexPreservesAllPositions() {
    val cache = TrackIndexCache()
    val tracks = List(150) { TestTrack(if (it % 2 == 0) "dup" else "other-$it") }
    val expected = (0 until 150 step 2).toList().toIntArray()
    assertArrayEquals(expected, cache.indicesFor("dup", tracks) { it.id })
    assertArrayEquals(intArrayOf(1), cache.indicesFor("other-1", tracks) { it.id })
  }
}
