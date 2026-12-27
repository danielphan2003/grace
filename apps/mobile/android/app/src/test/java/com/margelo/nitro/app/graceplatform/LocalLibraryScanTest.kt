package com.margelo.nitro.app.graceplatform

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LocalLibraryScanTest {
  private class FakeCacheStore : LocalScanCacheStore {
    var meta: LocalScanCacheMeta? = null
    var records: List<ScannedLocalTrackRecord>? = null
    var cacheBytes: Long = -1L
    var cacheValid: Boolean = true
    var writeRecordsCalls = 0
    var writeMetaCalls = 0
    var readRecordsCalls = 0

    override fun readMeta(): LocalScanCacheMeta? = meta

    override fun isCacheValid(meta: LocalScanCacheMeta): Boolean =
      cacheValid && cacheBytes >= 0L && meta.cacheBytes == cacheBytes

    override fun readRecords(): List<ScannedLocalTrackRecord>? {
      readRecordsCalls += 1
      return records
    }

    override fun writeRecords(records: List<ScannedLocalTrackRecord>): Long {
      writeRecordsCalls += 1
      this.records = records
      cacheBytes = 2L + records.size.toLong() * 200L
      return cacheBytes
    }

    override fun writeMeta(meta: LocalScanCacheMeta) {
      writeMetaCalls += 1
      this.meta = meta
    }
  }

  private class Harness(
    documents: List<LocalScanDocument>,
    folders: List<String> = listOf("content://tree/folder"),
  ) {
    val docs = documents.toMutableList()
    val folderList = folders.toMutableList()
    val cache = FakeCacheStore()
    val coverState = HashMap<String, Boolean>()
    val extractedIds = ArrayList<String>()
    var clock = 1_000L
    var metadataByUri: (LocalScanDocument) -> LocalScanExtractedMetadata? = { doc ->
      LocalScanExtractedMetadata(
        title = "Title ${doc.id}",
        artist = "Artist",
        album = "Album",
        durationMs = 120_000L,
        trackNumber = 1,
        coverUri = null,
      )
    }

    val engine = LocalLibraryScanEngine(
      cache = cache,
      loadCoverState = { { trackId -> coverState[trackId] == true } },
      extractMetadata = { doc ->
        extractedIds.add(doc.id)
        metadataByUri(doc)
      },
      isCoverUriValid = { uri ->
        val trackId = uri.substringAfterLast('/').removeSuffix(".cover")
        coverState[trackId] == true
      },
      nowMs = { clock },
    )

    fun scan(forceFull: Boolean = false): LocalScanResult =
      engine.scan(folderList, docs, forceFull)
  }

  private fun makeDoc(
    id: String = "local_track1",
    audioUri: String = "content://tree/folder/track1.flac",
    displayName: String = "track1.flac",
    codec: String = "flac",
    sizeBytes: Long = 1_000L,
    lastModified: Long = 1_700_000_000_000L,
  ): LocalScanDocument =
    LocalScanDocument(
      audioUri = audioUri,
      id = id,
      displayName = displayName,
      codec = codec,
      sizeBytes = sizeBytes,
      lastModified = lastModified,
    )

  private fun makeRecord(doc: LocalScanDocument, title: String = "Cached Title"): ScannedLocalTrackRecord =
    ScannedLocalTrackRecord(
      id = doc.id,
      title = title,
      artist = "Cached Artist",
      album = "Cached Album",
      trackNumber = 2,
      durationMs = 99_000L,
      codec = doc.codec,
      sizeBytes = doc.sizeBytes,
      audioUri = doc.audioUri,
      coverUri = null,
      updatedAtMs = doc.lastModified,
    )

  @Test
  fun unchangedScanReturnsSentinelAndSkipsCacheWritesAndRecords() {
    val h = Harness(
      listOf(
        makeDoc(id = "local_a", audioUri = "content://tree/folder/a.flac", displayName = "a.flac"),
        makeDoc(id = "local_b", audioUri = "content://tree/folder/b.flac", displayName = "b.flac"),
      ),
    )

    val first = h.scan()
    assertFalse(first.unchanged)
    assertNull(first.sentinelJson())
    assertEquals(2, first.records?.size)
    assertEquals(2, first.count)
    assertEquals(1, h.cache.writeRecordsCalls)
    assertEquals(1, h.cache.writeMetaCalls)
    assertEquals(1, h.cache.readRecordsCalls)
    assertEquals(listOf("local_a", "local_b"), h.extractedIds)
    val meta = h.cache.meta
    assertNotNull(meta)
    assertEquals(LocalScanRevision.SCHEMA_VERSION, meta?.schemaVersion)
    assertEquals(first.revision, meta?.revision)
    assertEquals(2, meta?.count)
    assertEquals(h.cache.cacheBytes, meta?.cacheBytes)

    val second = h.scan()
    assertTrue(second.unchanged)
    assertNull(second.records)
    assertEquals(2, second.count)
    assertEquals(first.revision, second.revision)
    assertEquals(
      "{\"unchanged\":true,\"revision\":\"${second.revision}\",\"count\":2}",
      second.sentinelJson(),
    )
    assertEquals(1, h.cache.writeRecordsCalls)
    assertEquals(1, h.cache.writeMetaCalls)
    assertEquals(1, h.cache.readRecordsCalls)
    assertEquals(2, h.extractedIds.size)

    val forced = h.scan(forceFull = true)
    assertFalse(forced.unchanged)
    assertNotNull(forced.records)
    assertEquals(2, forced.records?.size)
    assertEquals(2, h.cache.writeRecordsCalls)
    assertEquals(2, h.cache.writeMetaCalls)
  }

  @Test
  fun addUpdateDeleteAndMovedFileRunFullScanAndChangeRevision() {
    val firstDoc = makeDoc(
      id = "local_a",
      audioUri = "content://tree/folder/a.flac",
      displayName = "a.flac",
    )
    val secondDoc = makeDoc(
      id = "local_b",
      audioUri = "content://tree/folder/b.flac",
      displayName = "b.flac",
    )
    val h = Harness(listOf(firstDoc, secondDoc))
    val initial = h.scan()
    assertEquals(2, initial.records?.size)

    val addedDoc = makeDoc(
      id = "local_c",
      audioUri = "content://tree/folder/c.flac",
      displayName = "c.flac",
    )
    h.docs.add(addedDoc)
    val afterAdd = h.scan()
    assertFalse(afterAdd.unchanged)
    assertEquals(3, afterAdd.count)
    assertTrue(initial.revision != afterAdd.revision)
    assertEquals(listOf("local_c"), h.extractedIds.drop(2))
    assertEquals(2, h.cache.writeRecordsCalls)

    val updated = secondDoc.copy(sizeBytes = secondDoc.sizeBytes + 10L)
    h.docs[1] = updated
    h.metadataByUri = { doc ->
      LocalScanExtractedMetadata(
        title = if (doc.id == "local_b") "Updated B" else "Title ${doc.id}",
        artist = "Artist",
        album = "Album",
        durationMs = 120_000L,
        trackNumber = 1,
        coverUri = null,
      )
    }
    val afterUpdate = h.scan()
    assertFalse(afterUpdate.unchanged)
    assertEquals(3, afterUpdate.count)
    assertTrue(afterAdd.revision != afterUpdate.revision)
    assertEquals("Updated B", afterUpdate.records?.first { it.id == "local_b" }?.title)
    assertEquals("Title local_c", afterUpdate.records?.first { it.id == "local_c" }?.title)
    assertEquals(listOf("local_b"), h.extractedIds.drop(3))

    h.docs.removeAt(1)
    val afterDelete = h.scan()
    assertFalse(afterDelete.unchanged)
    assertEquals(2, afterDelete.count)
    assertTrue(afterUpdate.revision != afterDelete.revision)
    assertNull(afterDelete.records?.firstOrNull { it.id == "local_b" })
    assertEquals(4, h.extractedIds.size)

    val moved = addedDoc.copy(
      id = "local_moved",
      audioUri = "content://tree/folder/moved/c.flac",
      displayName = "c.flac",
    )
    h.docs[1] = moved
    val afterMove = h.scan()
    assertFalse(afterMove.unchanged)
    assertEquals(2, afterMove.count)
    assertTrue(afterDelete.revision != afterMove.revision)
    assertNull(afterMove.records?.firstOrNull { it.id == "local_c" })
    assertNotNull(afterMove.records?.firstOrNull { it.id == "local_moved" })
    assertEquals(listOf("local_moved"), h.extractedIds.drop(4))

    val unchanged = h.scan()
    assertTrue(unchanged.unchanged)
    assertNull(unchanged.records)
    assertEquals(afterMove.revision, unchanged.revision)
  }

  @Test
  fun missingOrZeroMtimeAlwaysRunsFullScanAndRefreshesUpdatedAt() {
    val noMtime = makeDoc(
      id = "local_zero",
      audioUri = "content://tree/folder/zero.mp3",
      displayName = "zero.mp3",
      codec = "mp3",
      lastModified = 0L,
    )
    val h = Harness(listOf(noMtime))

    val first = h.scan()
    assertFalse(first.unchanged)
    assertEquals(1_000L, first.records?.first()?.updatedAtMs)
    assertEquals(1, h.extractedIds.size)

    h.clock = 2_000L
    val second = h.scan()
    assertFalse(second.unchanged)
    assertNotNull(second.records)
    assertEquals(2_000L, second.records?.first()?.updatedAtMs)
    assertEquals(2, h.extractedIds.size)
    assertEquals(2, h.cache.writeRecordsCalls)
    assertNull(second.sentinelJson())

    val negativeMtime = noMtime.copy(id = "local_negative", audioUri = "content://tree/folder/neg.mp3", lastModified = -5L)
    val hNegative = Harness(listOf(negativeMtime))
    val firstNegative = hNegative.scan()
    assertFalse(firstNegative.unchanged)
    val secondNegative = hNegative.scan()
    assertFalse(secondNegative.unchanged)
    assertEquals(2, hNegative.extractedIds.size)
  }

  @Test
  fun missingCoverFileInvalidatesCacheAndReextractsMetadata() {
    val doc = makeDoc(
      id = "local_cover",
      audioUri = "content://tree/folder/cover.flac",
      displayName = "cover.flac",
    )
    val coverUri = "file:///cache/local_covers/local_cover.cover"
    val h = Harness(listOf(doc))
    h.metadataByUri = { current ->
      h.coverState[current.id] = true
      LocalScanExtractedMetadata(
        title = "Covered",
        artist = "Artist",
        album = "Album",
        durationMs = 120_000L,
        trackNumber = 1,
        coverUri = coverUri,
      )
    }

    val first = h.scan()
    assertEquals(coverUri, first.records?.first()?.coverUri)
    assertEquals(1, h.extractedIds.size)
    assertTrue(h.scan().unchanged)

    h.coverState["local_cover"] = false
    val afterDelete = h.scan()
    assertFalse(afterDelete.unchanged)
    assertEquals(2, h.extractedIds.size)
    assertEquals(coverUri, afterDelete.records?.first()?.coverUri)
    assertTrue(h.coverState["local_cover"] == true)
    assertEquals(2, h.cache.writeRecordsCalls)
    assertTrue(h.scan().unchanged)
  }

  @Test
  fun missingCoverFileWithoutRecoverableArtDropsCoverAndStaysStable() {
    val doc = makeDoc(
      id = "local_art",
      audioUri = "content://tree/folder/art.flac",
      displayName = "art.flac",
    )
    val coverUri = "file:///cache/local_covers/local_art.cover"
    val h = Harness(listOf(doc))
    h.metadataByUri = { current ->
      h.coverState[current.id] = true
      LocalScanExtractedMetadata("Art", "Artist", "Album", 10L, 1, coverUri)
    }
    val first = h.scan()
    assertEquals(coverUri, first.records?.first()?.coverUri)

    h.coverState["local_art"] = false
    h.metadataByUri = { LocalScanExtractedMetadata("Art", "Artist", "Album", 10L, 1, null) }
    val afterDelete = h.scan()
    assertFalse(afterDelete.unchanged)
    assertEquals(2, h.extractedIds.size)
    assertNull(afterDelete.records?.first()?.coverUri)
    val stable = h.scan()
    assertTrue(stable.unchanged)
    assertEquals(afterDelete.revision, stable.revision)
  }

  @Test
  fun legacyCacheWithoutMetaRebuildsAndReusesValidMetadata() {
    val doc = makeDoc(
      id = "local_legacy",
      audioUri = "content://tree/folder/legacy.flac",
      displayName = "legacy.flac",
    )
    val h = Harness(listOf(doc))
    val cachedRecord = makeRecord(doc, title = "Legacy Title")
    h.cache.meta = null
    h.cache.records = listOf(cachedRecord)

    val result = h.scan()
    assertFalse(result.unchanged)
    assertEquals("Legacy Title", result.records?.first()?.title)
    assertTrue(h.extractedIds.isEmpty())
    assertEquals(1, h.cache.writeRecordsCalls)
    assertEquals(1, h.cache.writeMetaCalls)
    assertNotNull(h.cache.meta)
    assertTrue(h.scan().unchanged)
  }

  @Test
  fun corruptedOrMismatchedCacheMetaRebuilds() {
    val doc = makeDoc(
      id = "local_corrupt",
      audioUri = "content://tree/folder/corrupt.flac",
      displayName = "corrupt.flac",
    )
    val h = Harness(listOf(doc))
    h.cache.meta = LocalScanCacheMeta(
      schemaVersion = LocalScanRevision.SCHEMA_VERSION,
      revision = "stale-revision",
      count = 1,
      cacheBytes = 10L,
    )
    h.cache.cacheBytes = 10L
    h.cache.records = null

    val result = h.scan()
    assertFalse(result.unchanged)
    assertEquals(1, h.extractedIds.size)
    assertEquals(1, h.cache.writeRecordsCalls)
    assertEquals(1, h.cache.writeMetaCalls)

    val meta = h.cache.meta!!
    h.cache.cacheValid = false
    h.cache.meta = meta.copy(schemaVersion = 1)
    val afterInvalidLength = h.scan()
    assertFalse(afterInvalidLength.unchanged)
    assertEquals(2, h.cache.writeRecordsCalls)
    assertEquals(2, h.cache.writeMetaCalls)

    h.cache.cacheValid = true
    h.cache.meta = h.cache.meta?.copy(revision = "tampered")
    val afterRevisionMismatch = h.scan()
    assertFalse(afterRevisionMismatch.unchanged)
    assertEquals(3, h.cache.writeRecordsCalls)
  }

  @Test
  fun multipleFoldersOrderDuplicatesAndFolderChangesAffectFingerprint() {
    val folderA = "content://tree/folderA"
    val folderB = "content://tree/folderB"
    val docA = makeDoc(id = "local_a", audioUri = "$folderA/a.flac", displayName = "a.flac")
    val docB = makeDoc(id = "local_b", audioUri = "$folderB/b.flac", displayName = "b.flac")
    val duplicateA = makeDoc(id = "local_a", audioUri = "$folderB/duplicate.flac", displayName = "duplicate.flac")
    val h = Harness(listOf(docA, docB, duplicateA), folders = listOf(folderA, folderB))

    val first = h.scan()
    assertEquals(2, first.count)
    assertEquals(listOf("local_a", "local_b"), first.records?.map { it.id })
    assertEquals(2, h.extractedIds.size)
    assertTrue(h.scan().unchanged)

    h.folderList.reverse()
    val reorderedFolders = h.scan()
    assertFalse(reorderedFolders.unchanged)
    assertTrue(first.revision != reorderedFolders.revision)
    assertTrue(h.cache.writeRecordsCalls == 2)

    h.folderList.add("content://tree/folderC")
    val addedFolder = h.scan()
    assertFalse(addedFolder.unchanged)
    assertTrue(reorderedFolders.revision != addedFolder.revision)
    assertTrue(h.cache.writeRecordsCalls == 3)

    h.folderList.removeAt(0)
    val removedFolder = h.scan()
    assertFalse(removedFolder.unchanged)
    assertTrue(addedFolder.revision != removedFolder.revision)
    assertTrue(h.cache.writeRecordsCalls == 4)
  }

  @Test
  fun everyDocumentAndCoverFieldChangesRevisionDeterministically() {
    val folder = listOf("content://tree/folder")
    val doc = makeDoc(
      id = "local_field",
      audioUri = "content://tree/folder/field.flac",
      displayName = "field.flac",
    )
    val baseRevision = LocalScanRevision.compute(folder, listOf(doc)) { false }
    assertEquals(baseRevision, LocalScanRevision.compute(folder, listOf(doc)) { false })
    assertEquals(32, baseRevision.length)

    val variants = listOf(
      doc.copy(id = "local_other"),
      doc.copy(audioUri = "content://tree/folder/other.flac"),
      doc.copy(displayName = "other.flac"),
      doc.copy(codec = "mp3"),
      doc.copy(sizeBytes = doc.sizeBytes + 1L),
      doc.copy(lastModified = doc.lastModified + 1L),
    )
    for (variant in variants) {
      assertTrue(
        "Expected revision change for $variant",
        baseRevision != LocalScanRevision.compute(folder, listOf(variant)) { false },
      )
    }
    assertTrue(baseRevision != LocalScanRevision.compute(listOf("content://tree/other"), listOf(doc)) { false })
    assertTrue(baseRevision != LocalScanRevision.compute(folder, listOf(doc)) { true })
    assertTrue(baseRevision != LocalScanRevision.compute(folder, listOf(doc, doc.copy(id = "local_second"))) { false })
  }

  @Test
  fun metadataFallbacksMatchFilenameSemantics() {
    val doc = makeDoc(
      id = "local_fallback",
      audioUri = "content://tree/folder/My Song.flac",
      displayName = "My Song.flac",
      codec = "flac",
    )
    val h = Harness(listOf(doc))
    h.metadataByUri = { null }
    val result = h.scan()
    val record = result.records?.first()
    assertEquals("My Song", record?.title)
    assertEquals("Unknown artist", record?.artist)
    assertEquals("Singles", record?.album)
    assertEquals(0L, record?.durationMs)
    assertNull(record?.trackNumber)
    assertNull(record?.coverUri)
    assertEquals("My Song", localTitleFromFilename("My Song.flac"))
    assertEquals("No Extension", localTitleFromFilename("No Extension"))
    assertEquals("Unknown track", localTitleFromFilename("   "))
  }
}
