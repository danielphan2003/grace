package com.margelo.nitro.app.graceplatform

/**
 * Pure local-library scan logic shared by the Android platform bridge and JVM tests.
 * Keeps fingerprint, sentinel, and cache decisions independent of Android content resolvers.
 */
data class ScannedLocalTrackRecord(
  val id: String,
  val title: String,
  val artist: String,
  val album: String,
  val trackNumber: Int?,
  val durationMs: Long,
  val codec: String,
  val sizeBytes: Long,
  val audioUri: String,
  val coverUri: String?,
  val updatedAtMs: Long,
)

data class LocalScanDocument(
  val audioUri: String,
  val id: String,
  val displayName: String,
  val codec: String,
  val sizeBytes: Long,
  val lastModified: Long,
)

data class LocalScanExtractedMetadata(
  val title: String,
  val artist: String,
  val album: String,
  val durationMs: Long,
  val trackNumber: Int?,
  val coverUri: String?,
)

data class LocalScanCacheMeta(
  val schemaVersion: Int,
  val revision: String,
  val count: Int,
  val cacheBytes: Long,
)

interface LocalScanCacheStore {
  fun readMeta(): LocalScanCacheMeta?
  fun isCacheValid(meta: LocalScanCacheMeta): Boolean
  fun readRecords(): List<ScannedLocalTrackRecord>?
  fun writeRecords(records: List<ScannedLocalTrackRecord>): Long
  fun writeMeta(meta: LocalScanCacheMeta)
}

data class LocalScanResult(
  val unchanged: Boolean,
  val revision: String,
  val count: Int,
  val records: List<ScannedLocalTrackRecord>?,
) {
  fun sentinelJson(): String? =
    if (unchanged) localScanUnchangedSentinelJson(revision, count) else null
}

object LocalScanRevision {
  const val SCHEMA_VERSION = 2
  private const val OFFSET1 = -3750763034362895579L
  private const val PRIME1 = 1099511628211L
  private const val OFFSET2 = 0x517cc1b727220a95L
  private const val PRIME2 = 1469598103934665603L

  fun compute(
    folders: List<String>,
    documents: List<LocalScanDocument>,
    coverValid: (String) -> Boolean,
  ): String {
    var h1 = OFFSET1
    var h2 = OFFSET2

    fun mixLong(value: Long) {
      h1 = (h1 xor value) * PRIME1
      h2 = (h2 + value + 1L) * PRIME2
      h2 = h2 xor (h2 ushr 29)
    }

    fun mixInt(value: Int) {
      mixLong(value.toLong())
    }

    fun mixString(value: String) {
      mixInt(value.length)
      mixLong(value.hashCode().toLong())
    }

    mixString("local-scan-v$SCHEMA_VERSION")
    mixInt(folders.size)
    for (folder in folders) {
      mixString(folder)
    }
    mixInt(documents.size)
    for (doc in documents) {
      mixString(doc.id)
      mixString(doc.audioUri)
      mixString(doc.displayName)
      mixString(doc.codec)
      mixLong(doc.sizeBytes)
      mixLong(doc.lastModified)
      mixLong(if (coverValid(doc.id)) 1L else 0L)
    }
    h1 = h1 xor (h2 ushr 33)
    h2 = h2 xor (h1 ushr 29)
    return hex(h1) + hex(h2)
  }

  private fun hex(value: Long): String = value.toULong().toString(16).padStart(16, '0')
}

class LocalLibraryScanEngine(
  private val cache: LocalScanCacheStore,
  private val loadCoverState: () -> (String) -> Boolean,
  private val extractMetadata: (LocalScanDocument) -> LocalScanExtractedMetadata?,
  private val isCoverUriValid: (String) -> Boolean,
  private val nowMs: () -> Long = { System.currentTimeMillis() },
) {
  fun scan(
    folders: List<String>,
    documents: List<LocalScanDocument>,
    forceFull: Boolean = false,
  ): LocalScanResult {
    val uniqueDocuments = dedupeDocuments(documents)
    val initialCoverState = loadCoverState()
    val initialRevision = LocalScanRevision.compute(folders, uniqueDocuments, initialCoverState)
    val previousMeta = if (forceFull) null else cache.readMeta()
    val hasStableTimestamps = uniqueDocuments.all { it.lastModified > 0L }

    if (
      !forceFull &&
      hasStableTimestamps &&
      previousMeta != null &&
      previousMeta.schemaVersion == LocalScanRevision.SCHEMA_VERSION &&
      previousMeta.revision == initialRevision &&
      previousMeta.count == uniqueDocuments.size &&
      cache.isCacheValid(previousMeta)
    ) {
      return LocalScanResult(
        unchanged = true,
        revision = initialRevision,
        count = uniqueDocuments.size,
        records = null,
      )
    }

    val previousByUri = cache.readRecords()
      ?.let { records ->
        val byUri = HashMap<String, ScannedLocalTrackRecord>(records.size * 2)
        for (record in records) {
          if (record.audioUri.isNotEmpty()) byUri[record.audioUri] = record
        }
        byUri
      }
      ?: emptyMap()

    val records = ArrayList<ScannedLocalTrackRecord>(uniqueDocuments.size)
    for (doc in uniqueDocuments) {
      val cached = if (doc.lastModified > 0L) previousByUri[doc.audioUri] else null
      if (
        cached != null &&
        cached.id == doc.id &&
        cached.sizeBytes == doc.sizeBytes &&
        cached.updatedAtMs == doc.lastModified &&
        cached.codec == doc.codec &&
        cachedCoverValid(cached, isCoverUriValid)
      ) {
        records.add(cached)
        continue
      }

      val extracted = extractMetadata(doc)
      val title = (extracted?.title.orEmpty()).trim().ifEmpty { localTitleFromFilename(doc.displayName) }
      val artist = (extracted?.artist.orEmpty()).trim().ifEmpty { "Unknown artist" }
      val album = (extracted?.album.orEmpty()).trim().ifEmpty { "Singles" }
      val durationMs = (extracted?.durationMs ?: 0L).coerceAtLeast(0L)
      val trackNumber = extracted?.trackNumber?.takeIf { it > 0 }
      val updatedAtMs = if (doc.lastModified > 0L) doc.lastModified else nowMs()
      records.add(
        ScannedLocalTrackRecord(
          id = doc.id,
          title = title,
          artist = artist,
          album = album,
          trackNumber = trackNumber,
          durationMs = durationMs,
          codec = doc.codec,
          sizeBytes = doc.sizeBytes,
          audioUri = doc.audioUri,
          coverUri = extracted?.coverUri?.takeIf { it.isNotEmpty() },
          updatedAtMs = updatedAtMs,
        ),
      )
    }

    val finalCoverState = loadCoverState()
    val revision = LocalScanRevision.compute(folders, uniqueDocuments, finalCoverState)
    val cacheBytes = cache.writeRecords(records)
    if (cacheBytes >= 0L) {
      cache.writeMeta(
        LocalScanCacheMeta(
          schemaVersion = LocalScanRevision.SCHEMA_VERSION,
          revision = revision,
          count = records.size,
          cacheBytes = cacheBytes,
        ),
      )
    }
    return LocalScanResult(
      unchanged = false,
      revision = revision,
      count = records.size,
      records = records,
    )
  }

  private fun cachedCoverValid(
    record: ScannedLocalTrackRecord,
    isCoverUriValid: (String) -> Boolean,
  ): Boolean {
    val coverUri = record.coverUri ?: return true
    if (!coverUri.startsWith("file://")) return true
    return isCoverUriValid(coverUri)
  }

  private fun dedupeDocuments(documents: List<LocalScanDocument>): List<LocalScanDocument> {
    if (documents.size <= 1) return documents
    val seen = HashSet<String>(documents.size * 2)
    val out = ArrayList<LocalScanDocument>(documents.size)
    for (doc in documents) {
      if (seen.add(doc.id)) out.add(doc)
    }
    return out
  }
}

fun localTitleFromFilename(displayName: String): String {
  val stem = displayName.substringBeforeLast('.').trim()
  return if (stem.isNotEmpty()) stem else displayName.trim().ifEmpty { "Unknown track" }
}

fun localScanUnchangedSentinelJson(revision: String, count: Int): String =
  "{\"unchanged\":true,\"revision\":\"$revision\",\"count\":$count}"
