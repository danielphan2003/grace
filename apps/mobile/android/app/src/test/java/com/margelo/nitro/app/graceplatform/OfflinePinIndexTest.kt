package com.margelo.nitro.app.graceplatform

import java.io.File
import java.nio.file.Files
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
  fun staleCoverNamesReportsOnlyMissingFiles() {
    val names = linkedSetOf("keep.cover", "gone.cover", "zero.cover")
    val stale = OfflinePinIndex.staleCoverNames(names) { name -> name == "keep.cover" }
    assertEquals(listOf("gone.cover", "zero.cover"), stale)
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
  fun removeStaleEntriesPreservesEntriesRepinnedConcurrently() {
    val index = linkedMapOf(
      "trk_replaced" to "old.media",
      "trk_gone" to "gone.media",
    )
    val stale = listOf(
      "trk_replaced" to "old.media",
      "trk_gone" to "gone.media",
      "trk_missing" to "missing.media",
    )
    index["trk_replaced"] = "new.media"
    val removed = OfflinePinIndex.removeStaleEntries(index, stale)
    assertEquals(listOf("trk_gone"), removed)
    assertEquals("new.media", index["trk_replaced"])
    assertFalse(index.containsKey("trk_gone"))
    assertFalse(index.containsKey("trk_missing"))
  }

  @Test
  fun externalDeletesAfterValidationAreDetectedForAudioAndCovers() {
    val dir = Files.createTempDirectory("grace-pin-stale-").toFile()
    try {
      val audioDir = File(dir, "offline_audio").apply { mkdirs() }
      val coverDir = File(dir, "offline_covers").apply { mkdirs() }
      File(audioDir, "keep.audio").writeBytes(byteArrayOf(1))
      File(audioDir, "gone.audio").writeBytes(byteArrayOf(1))
      File(coverDir, "keep.cover").writeBytes(byteArrayOf(1))
      File(coverDir, "gone.cover").writeBytes(byteArrayOf(1))
      val index = linkedMapOf("keep" to "keep.audio", "gone" to "gone.audio")
      val coverNames = linkedSetOf("keep.cover", "gone.cover")

      val audioExists: (String) -> Boolean = { name ->
        val file = File(audioDir, name)
        file.isFile && file.length() > 0L
      }
      val coverExists: (String) -> Boolean = { name ->
        val file = File(coverDir, name)
        file.isFile && file.length() > 0L
      }
      assertTrue(OfflinePinIndex.staleEntries(index, audioExists).isEmpty())
      assertTrue(OfflinePinIndex.staleCoverNames(coverNames, coverExists).isEmpty())

      File(audioDir, "gone.audio").delete()
      File(coverDir, "gone.cover").delete()

      val staleAudio = OfflinePinIndex.staleEntries(index, audioExists)
      val staleCovers = OfflinePinIndex.staleCoverNames(coverNames, coverExists)
      assertEquals(listOf("gone" to "gone.audio"), staleAudio)
      assertEquals(listOf("gone.cover"), staleCovers)
      assertEquals(listOf("gone"), OfflinePinIndex.removeStaleEntries(index, staleAudio))
      coverNames.removeAll(staleCovers.toSet())
      assertEquals(mapOf("keep" to "keep.audio"), index)
      assertEquals(setOf("keep.cover"), coverNames)
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun compactIndexRoundTripsAndRejectsMalformedInput() {
    val index = linkedMapOf(
      "trk_plain" to "hash.audio",
      "trk:colon" to "file:name.audio",
      "trk\nnewline" to "multi\nline",
      "unicode-✓" to "é.audio",
    )
    val encoded = OfflinePinIndex.encodeCompactIndex(index)
    assertTrue(encoded.startsWith("grace-pin-index-v2"))
    assertEquals(index, OfflinePinIndex.decodeCompactIndex(encoded))
    assertEquals(emptyMap<String, String>(), OfflinePinIndex.decodeCompactIndex(
      OfflinePinIndex.encodeCompactIndex(emptyMap()),
    ))
    assertNull(OfflinePinIndex.decodeCompactIndex("{\"trk\":\"file.audio\"}"))
    assertNull(OfflinePinIndex.decodeCompactIndex("grace-pin-index-v2\n5:trk"))
    assertNull(OfflinePinIndex.decodeCompactIndex("grace-pin-index-v2\n0:x"))
    assertNull(OfflinePinIndex.decodeCompactIndex("grace-pin-index-v2\nx:trk"))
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
