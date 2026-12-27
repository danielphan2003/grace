package com.margelo.nitro.app.graceplatform

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflinePinIndexTest {
  @Test
  fun pinnedTrackIdsReturnsIndexKeysWithoutCheckingFiles() {
    val index = linkedMapOf(
      "trk_a" to "a.audio",
      "trk_b" to "b.audio",
      "trk_c" to "c.audio",
    )
    assertEquals(listOf("trk_a", "trk_b", "trk_c"), OfflinePinIndex.pinnedTrackIds(index))
  }

  @Test
  fun audioUriMatchesLegacyFileUriForPinnedTracksAndRejectsUnknownIds() {
    val dir = File(System.getProperty("java.io.tmpdir"), "grace-offline-audio-missing")
    val index = linkedMapOf("trk_pinned" to "abc.audio")
    assertEquals(
      "file://${File(dir, "abc.audio").absolutePath}",
      OfflinePinIndex.audioUri(index, "trk_pinned", dir),
    )
    assertNull(OfflinePinIndex.audioUri(index, "trk_unpinned", dir))
    assertNull(OfflinePinIndex.audioUri(emptyMap(), "trk_pinned", dir))
  }

  @Test
  fun coverUriMatchesLegacyFileUriOnlyForCachedCoverNames() {
    val dir = File(System.getProperty("java.io.tmpdir"), "grace-offline-covers-missing")
    val names = setOf("abc.cover")
    assertEquals("abc.cover", OfflinePinIndex.coverFileName("abc"))
    assertEquals(
      "file://${File(dir, "abc.cover").absolutePath}",
      OfflinePinIndex.coverUri(names, "abc", dir),
    )
    assertNull(OfflinePinIndex.coverUri(names, "other", dir))
    assertNull(OfflinePinIndex.coverUri(emptySet(), "abc", dir))
  }

  @Test
  fun staleEntriesReportsOnlyMissingFilesAndPreservesOrder() {
    val index = linkedMapOf(
      "keep" to "keep.audio",
      "gone" to "gone.audio",
      "zero" to "zero.audio",
      "also_keep" to "also_keep.audio",
    )
    val stale = OfflinePinIndex.staleEntries(index) { name ->
      name == "keep.audio" || name == "also_keep.audio"
    }
    assertEquals(
      listOf("gone" to "gone.audio", "zero" to "zero.audio"),
      stale,
    )
  }

  @Test
  fun removeIfUnchangedRemovesOnlyMatchingEntries() {
    val index = linkedMapOf("trk_a" to "a.audio", "trk_b" to "b.audio")
    assertFalse(OfflinePinIndex.removeIfUnchanged(index, "trk_a", "replacement.audio"))
    assertTrue(index.containsKey("trk_a"))
    assertTrue(OfflinePinIndex.removeIfUnchanged(index, "trk_a", "a.audio"))
    assertFalse(index.containsKey("trk_a"))
    assertFalse(OfflinePinIndex.removeIfUnchanged(index, "missing", "missing.audio"))
  }

  @Test
  fun largeLookupPathBuildsUrisWithoutStattingMissingFiles() {
    val missingDir = File(System.getProperty("java.io.tmpdir"), "grace-missing-${System.nanoTime()}")
    assertFalse(missingDir.exists())
    for (count in intArrayOf(50_000, 100_000)) {
      val index = LinkedHashMap<String, String>(count)
      for (i in 0 until count) {
        index["trk_$i"] = "hash_$i.audio"
      }
      val ids = OfflinePinIndex.pinnedTrackIds(index)
      assertEquals(count, ids.size)
      var uriCount = 0
      for (id in ids) {
        val uri = OfflinePinIndex.audioUri(index, id, missingDir)
        assertNotNull(uri)
        uriCount += 1
      }
      assertEquals(count, uriCount)
    }
  }
}
