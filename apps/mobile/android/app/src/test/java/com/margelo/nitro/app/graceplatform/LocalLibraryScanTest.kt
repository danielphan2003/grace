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
    var cacheBytes: ByteArray? = null
    var cacheValid: Boolean = true
    var writeRecordsCalls = 0
    var writeMetaCalls = 0
    var readRecordsCalls = 0

    override fun readMeta(): LocalScanCacheMeta? = meta

    override fun isCacheValid(meta: LocalScanCacheMeta): Boolean {
      val bytes = cacheBytes ?: return false
      if (!cacheValid) return false
      if (meta.schemaVersion != LocalScanRevision.SCHEMA_VERSION) return false
      if (meta.checksum.isEmpty()) return false
      return meta.cacheBytes == bytes.size.toLong() &&
        meta.checksum == LocalScanChecksum.crc32Hex(bytes)
    }

    override fun readRecords(): List<ScannedLocalTrackRecord>? {
      readRecordsCalls += 1
      return records
    }

    override fun writeRecords(records: List<ScannedLocalTrackRecord>): LocalScanCacheWrite? {
      writeRecordsCalls += 1
      this.records = records
      val payload = records.joinToString("|") { record ->
        "${record.id}\u0001${record.title}\u0001${record.audioUri}\u0001${record.updatedAtMs}"
      }.toByteArray(Charsets.UTF_8)
      cacheBytes = payload
      return LocalScanCacheWrite(payload.size.toLong(), LocalScanChecksum.crc32Hex(payload))
    }

    override fun writeMeta(meta: LocalScanCacheMeta) {
      writeMetaCalls += 1
      this.meta = meta
    }

    fun corruptCacheSameLength() {
      val bytes = cacheBytes ?: return
      bytes[0] = (bytes[0].toInt() xor 0x01).toByte()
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
    assertEquals(h.cache.cacheBytes?.size?.toLong(), meta?.cacheBytes)
    assertEquals(LocalScanChecksum.crc32Hex(h.cache.cacheBytes!!), meta?.checksum)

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
      checksum = "00000000",
    )
    h.cache.cacheBytes = ByteArray(10)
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
  fun sameLengthCacheCorruptionForcesFullRebuild() {
    val doc = makeDoc(
      id = "local_crc",
      audioUri = "content://tree/folder/crc.flac",
      displayName = "crc.flac",
    )
    val h = Harness(listOf(doc))
    val first = h.scan()
    assertFalse(first.unchanged)
    assertTrue(h.scan().unchanged)
    assertEquals(1, h.extractedIds.size)

    h.cache.corruptCacheSameLength()
    val rebuilt = h.scan()
    assertFalse(rebuilt.unchanged)
    assertNotNull(rebuilt.records)
    assertEquals(2, h.cache.writeRecordsCalls)
    assertEquals(2, h.cache.writeMetaCalls)
    assertEquals(2, h.extractedIds.size)
    assertTrue(h.scan().unchanged)
  }

  @Test
  fun missingOrEmptyChecksumInvalidatesUnchangedCache() {
    val doc = makeDoc(
      id = "local_nocrc",
      audioUri = "content://tree/folder/nocrc.flac",
      displayName = "nocrc.flac",
    )
    val h = Harness(listOf(doc))
    val first = h.scan()
    val meta = h.cache.meta!!
    h.cache.meta = meta.copy(checksum = "")
    val rebuilt = h.scan()
    assertFalse(rebuilt.unchanged)
    assertEquals(2, h.cache.writeRecordsCalls)
    assertEquals(2, h.extractedIds.size)
    assertTrue(h.cache.meta!!.checksum.isNotEmpty())
  }

  @Test
  fun checksumMatchesCrc32AndFullEnvelopeCarriesRevision() {
    assertEquals("cbf43926", LocalScanChecksum.crc32Hex("123456789".toByteArray()))
    assertEquals("00000000", LocalScanChecksum.format(0L))
    val envelope = localScanFullEnvelopeJson("abcdef0123456789", "[{\"id\":\"x\"}]")
    assertEquals("{\"revision\":\"abcdef0123456789\",\"records\":[{\"id\":\"x\"}]}", envelope)
  }

  @Test
  fun shuffledProviderOrderAndDuplicatesKeepSameFingerprintAndRecords() {
    val folder = "content://tree/folder"
    val docA = makeDoc(id = "local_a", audioUri = "$folder/a.flac", displayName = "a.flac")
    val docB = makeDoc(id = "local_b", audioUri = "$folder/b.flac", displayName = "b.flac")
    val docC = makeDoc(id = "local_c", audioUri = "$folder/c.flac", displayName = "c.flac")
    val duplicateA = makeDoc(
      id = "local_a",
      audioUri = "$folder/duplicate-a.flac",
      displayName = "duplicate-a.flac",
    )
    val h = Harness(listOf(docA, docB, docC, duplicateA))
    val first = h.scan()
    assertFalse(first.unchanged)
    assertEquals(listOf("local_a", "local_b", "local_c"), first.records?.map { it.id })
    assertEquals(folder + "/a.flac", first.records?.first()?.audioUri)
    assertEquals(3, h.extractedIds.size)

    h.docs.clear()
    h.docs.addAll(listOf(duplicateA, docC, docB, docA))
    val shuffled = h.scan()
    assertTrue(shuffled.unchanged)
    assertNull(shuffled.records)
    assertEquals(first.revision, shuffled.revision)
    assertEquals(3, h.extractedIds.size)

    val onlyDuplicates = Harness(listOf(duplicateA, docA.copy(), docA.copy()))
    val deduped = onlyDuplicates.scan()
    assertEquals(1, deduped.count)
    assertEquals(folder + "/a.flac", deduped.records?.first()?.audioUri)
    assertEquals(1, onlyDuplicates.extractedIds.size)

    val moved = docB.copy(
      id = "local_b",
      audioUri = "$folder/moved/b.flac",
      displayName = "b.flac",
    )
    h.docs.removeAll { it.id == "local_b" }
    h.docs.add(moved)
    val afterMove = h.scan()
    assertFalse(afterMove.unchanged)
    assertTrue(first.revision != afterMove.revision)
    assertEquals("$folder/moved/b.flac", afterMove.records?.first { it.id == "local_b" }?.audioUri)
    assertEquals(listOf("local_b"), h.extractedIds.drop(3))
  }

  @Test
  fun shuffledProviderOrderWithMissingMtimeStillForcesFullScan() {
    val docWithMtime = makeDoc(
      id = "local_ok",
      audioUri = "content://tree/folder/ok.flac",
      displayName = "ok.flac",
    )
    val docZeroMtime = makeDoc(
      id = "local_zero",
      audioUri = "content://tree/folder/zero.flac",
      displayName = "zero.flac",
      lastModified = 0L,
    )
    val h = Harness(listOf(docWithMtime, docZeroMtime))
    val first = h.scan()
    assertFalse(first.unchanged)
    assertEquals(listOf("local_ok", "local_zero"), first.records?.map { it.id })
    h.docs.reverse()
    val second = h.scan()
    assertFalse(second.unchanged)
    assertEquals(first.revision, second.revision)
    assertEquals(2, h.cache.writeRecordsCalls)
  }

  @Test
  fun forceFullKillSwitchBypassesSentinel() {
    val doc = makeDoc(
      id = "local_kill",
      audioUri = "content://tree/folder/kill.flac",
      displayName = "kill.flac",
    )
    val cache = FakeCacheStore()
    val extracted = ArrayList<String>()
    val engine = LocalLibraryScanEngine(
      cache = cache,
      loadCoverState = { { false } },
      extractMetadata = {
        extracted.add(it.id)
        LocalScanExtractedMetadata("Kill", "Artist", "Album", 1L, 1, null)
      },
      isCoverUriValid = { false },
      nowMs = { 1_000L },
      forceFullKillSwitch = { true },
    )
    val folders = listOf("content://tree/folder")
    val first = engine.scan(folders, listOf(doc))
    assertFalse(first.unchanged)
    assertNotNull(first.records)
    val second = engine.scan(folders, listOf(doc))
    assertFalse(second.unchanged)
    assertNotNull(second.records)
    assertNull(second.sentinelJson())
    assertEquals(2, cache.writeRecordsCalls)
    assertEquals(first.revision, second.revision)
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
