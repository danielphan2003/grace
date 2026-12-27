package com.margelo.nitro.app.graceplatform

import java.io.InputStream
import java.util.zip.CRC32

/**
 * Once a scan validates the local_covers listing, unchanged scans skip another directory listing
 * for this TTL so a large library does not pay O(covers) filesystem metadata work every refresh.
 * Cover deletions or additions inside the TTL are observed on the next validation: TTL expiry,
 * forceFull, or any document or cache meta change. Future or non-positive validation timestamps
 * are treated as stale. This trades bounded cover staleness for a flat unchanged scan.
 */
const val LOCAL_SCAN_COVER_VALIDATION_TTL_MS: Long = 15L * 60L * 1000L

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

data class LocalScanCoverState(
  val validCoverIds: Set<String> = emptySet(),
) {
  fun isValid(trackId: String): Boolean = validCoverIds.contains(trackId)
}

data class LocalScanCacheMeta(
  val schemaVersion: Int,
  val revision: String,
  val count: Int,
  val cacheBytes: Long,
  val checksum: String,
  val documentRevision: String = "",
  val coverValidatedAtMs: Long = 0L,
  val coverListFingerprint: String = "",
)

data class LocalScanCacheWrite(
  val bytes: Long,
  val checksum: String,
)

interface LocalScanCacheStore {
  fun readMeta(): LocalScanCacheMeta?
  fun isCacheValid(meta: LocalScanCacheMeta): Boolean
  fun readRecords(): List<ScannedLocalTrackRecord>?
  fun writeRecords(records: List<ScannedLocalTrackRecord>): LocalScanCacheWrite?
  fun writeMeta(meta: LocalScanCacheMeta)
}

/**
 * CRC32 detects accidental cache drift, not adversarial tampering. The cache lives in app-private
 * filesDir and meta also pins exact byte length; any mismatch rejects record reuse and forces a
 * full metadata rebuild. SHA-256 would add hundreds of milliseconds over a multi-megabyte cache
 * on every unchanged scan (Android MessageDigest has no hardware CRC-style throughput), so CRC32
 * plus length and the JS count/revision guard stay the accidental-drift boundary.
 */
object LocalScanChecksum {
  fun crc32Hex(bytes: ByteArray): String = format(CRC32().apply { update(bytes) }.value)

  fun crc32Hex(input: InputStream): String {
    val crc = CRC32()
    val buffer = ByteArray(8192)
    while (true) {
      val read = input.read(buffer)
      if (read < 0) break
      if (read == 0) continue
      crc.update(buffer, 0, read)
    }
    return format(crc.value)
  }

  fun format(crc32: Long): String = crc32.toString(16).padStart(8, '0')

  fun isValidCrc32Hex(value: String): Boolean = value.length == 8 && value.all(::isLowerHexChar)
}

private fun isLowerHexChar(char: Char): Boolean = char in '0'..'9' || char in 'a'..'f'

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

  private class Accumulator {
    private var h1 = OFFSET1
    private var h2 = OFFSET2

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
      mixLong(hashString(value))
    }

    fun finish(): String {
      h1 = h1 xor (h2 ushr 33)
      h2 = h2 xor (h1 ushr 29)
      return hex(h1) + hex(h2)
    }
  }

  private fun hashString(value: String): Long {
    var hash = OFFSET1
    var index = 0
    val length = value.length
    while (index + 2 <= length) {
      val pair = (value[index].code.toLong() shl 16) or value[index + 1].code.toLong()
      hash = (hash xor pair) * PRIME1
      index += 2
    }
    if (index < length) {
      hash = (hash xor value[index].code.toLong()) * PRIME1
    }
    return hash xor (hash ushr 33)
  }

  private fun mixFolders(accumulator: Accumulator, folders: List<String>) {
    accumulator.mixInt(folders.size)
    for (folder in folders) {
      accumulator.mixString(folder)
    }
  }

  private fun mixDocuments(
    accumulator: Accumulator,
    documents: List<LocalScanDocument>,
    coverValid: ((String) -> Boolean)? = null,
  ) {
    accumulator.mixInt(documents.size)
    for (doc in documents) {
      accumulator.mixString(doc.id)
      accumulator.mixString(doc.audioUri)
      accumulator.mixString(doc.displayName)
      accumulator.mixString(doc.codec)
      accumulator.mixLong(doc.sizeBytes)
      accumulator.mixLong(doc.lastModified)
      if (coverValid != null) {
        accumulator.mixLong(if (coverValid(doc.id)) 1L else 0L)
      }
    }
  }

  fun compute(
    folders: List<String>,
    documents: List<LocalScanDocument>,
    coverValid: (String) -> Boolean,
  ): String {
    val accumulator = Accumulator()
    accumulator.mixString("local-scan-v$SCHEMA_VERSION")
    mixFolders(accumulator, folders)
    mixDocuments(accumulator, documents, coverValid)
    return accumulator.finish()
  }

  fun compute(
    folders: List<String>,
    documents: List<LocalScanDocument>,
    coverState: LocalScanCoverState,
  ): String = compute(folders, documents) { trackId -> coverState.isValid(trackId) }

  fun computeDocuments(
    folders: List<String>,
    documents: List<LocalScanDocument>,
  ): String {
    val accumulator = Accumulator()
    accumulator.mixString("local-scan-documents-v$SCHEMA_VERSION")
    mixFolders(accumulator, folders)
    mixDocuments(accumulator, documents)
    return accumulator.finish()
  }

  fun computeCoverList(coverIds: Set<String>): String {
    val sorted = coverIds.sorted()
    val accumulator = Accumulator()
    accumulator.mixString("local-scan-covers-v$SCHEMA_VERSION")
    accumulator.mixInt(sorted.size)
    for (coverId in sorted) {
      accumulator.mixString(coverId)
    }
    return accumulator.finish()
  }

  fun isValidFingerprint(value: String): Boolean =
    value.length == 32 && value.all(::isLowerHexChar)

  private fun hex(value: Long): String = value.toULong().toString(16).padStart(16, '0')
}

class LocalLibraryScanEngine(
  private val cache: LocalScanCacheStore,
  private val loadCoverState: () -> LocalScanCoverState,
  private val extractMetadata: (LocalScanDocument) -> LocalScanExtractedMetadata?,
  private val isCoverUriValid: (String) -> Boolean,
  private val nowMs: () -> Long = { System.currentTimeMillis() },
  private val forceFullKillSwitch: () -> Boolean = { false },
  private val coverValidationTtlMs: Long = LOCAL_SCAN_COVER_VALIDATION_TTL_MS,
) {
  fun scan(
    folders: List<String>,
    documents: List<LocalScanDocument>,
    forceFull: Boolean = false,
  ): LocalScanResult {
    val effectiveForceFull = forceFull || forceFullKillSwitch()
    val uniqueDocuments = canonicalizeDocuments(documents)
    val documentRevision = LocalScanRevision.computeDocuments(folders, uniqueDocuments)
    val rawMeta = cache.readMeta()
    val previousMeta = if (effectiveForceFull) null else rawMeta
    val cacheIntegrityValid = rawMeta == null || cache.isCacheValid(rawMeta)
    val hasStableTimestamps = uniqueDocuments.all { it.lastModified > 0L }
    val now = nowMs()
    val matchingMeta = previousMeta?.takeIf { meta ->
      meta.schemaVersion == LocalScanRevision.SCHEMA_VERSION &&
        LocalScanRevision.isValidFingerprint(meta.revision) &&
        LocalScanChecksum.isValidCrc32Hex(meta.checksum) &&
        meta.count == uniqueDocuments.size &&
        cacheIntegrityValid &&
        hasStableTimestamps
    }

    if (
      !effectiveForceFull &&
      matchingMeta != null &&
      LocalScanRevision.isValidFingerprint(matchingMeta.documentRevision) &&
      matchingMeta.documentRevision == documentRevision &&
      isCoverValidationFresh(matchingMeta, now)
    ) {
      return LocalScanResult(
        unchanged = true,
        revision = matchingMeta.revision,
        count = uniqueDocuments.size,
        records = null,
      )
    }

    val initialCoverState = loadCoverState()
    val initialRevision = LocalScanRevision.compute(folders, uniqueDocuments, initialCoverState)

    if (
      !effectiveForceFull &&
      matchingMeta != null &&
      matchingMeta.revision == initialRevision &&
      (matchingMeta.documentRevision.isEmpty() || matchingMeta.documentRevision == documentRevision)
    ) {
      cache.writeMeta(
        matchingMeta.copy(
          documentRevision = documentRevision,
          coverValidatedAtMs = now.coerceAtLeast(0L),
          coverListFingerprint = LocalScanRevision.computeCoverList(initialCoverState.validCoverIds),
        ),
      )
      return LocalScanResult(
        unchanged = true,
        revision = initialRevision,
        count = uniqueDocuments.size,
        records = null,
      )
    }

    val previousByUri = if (cacheIntegrityValid) {
      cache.readRecords()
        ?.let { records ->
          val byUri = HashMap<String, ScannedLocalTrackRecord>(records.size * 2)
          for (record in records) {
            if (record.audioUri.isNotEmpty()) byUri[record.audioUri] = record
          }
          byUri
        }
        ?: emptyMap()
    } else {
      emptyMap()
    }

    val records = ArrayList<ScannedLocalTrackRecord>(uniqueDocuments.size)
    for (doc in uniqueDocuments) {
      val cached = if (doc.lastModified > 0L) previousByUri[doc.audioUri] else null
      if (
        cached != null &&
        cached.id == doc.id &&
        cached.sizeBytes == doc.sizeBytes &&
        cached.updatedAtMs == doc.lastModified &&
        cached.codec == doc.codec &&
        cachedCoverValid(cached, isCoverUriValid) &&
        (cached.coverUri != null || !initialCoverState.isValid(doc.id))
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
    val written = cache.writeRecords(records)
    if (written != null && written.bytes >= 0L) {
      cache.writeMeta(
        LocalScanCacheMeta(
          schemaVersion = LocalScanRevision.SCHEMA_VERSION,
          revision = revision,
          count = records.size,
          cacheBytes = written.bytes,
          checksum = written.checksum,
          documentRevision = documentRevision,
          coverValidatedAtMs = nowMs().coerceAtLeast(0L),
          coverListFingerprint = LocalScanRevision.computeCoverList(finalCoverState.validCoverIds),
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

  private fun isCoverValidationFresh(meta: LocalScanCacheMeta, now: Long): Boolean {
    val validatedAt = meta.coverValidatedAtMs
    if (validatedAt <= 0L || now < validatedAt) return false
    if (!LocalScanRevision.isValidFingerprint(meta.coverListFingerprint)) return false
    val elapsed = now - validatedAt
    return elapsed < coverValidationTtlMs
  }

  private fun cachedCoverValid(
    record: ScannedLocalTrackRecord,
    isCoverUriValid: (String) -> Boolean,
  ): Boolean {
    val coverUri = record.coverUri ?: return true
    if (!coverUri.startsWith("file://")) return true
    return isCoverUriValid(coverUri)
  }

  private fun canonicalizeDocuments(documents: List<LocalScanDocument>): List<LocalScanDocument> {
    if (documents.isEmpty()) return documents
    var alreadyCanonical = true
    for (index in 1 until documents.size) {
      if (compareDocuments(documents[index - 1], documents[index]) >= 0) {
        alreadyCanonical = false
        break
      }
    }
    if (alreadyCanonical) return documents
    val sorted = documents.sortedWith(Comparator { a, b -> compareDocuments(a, b) })
    val seen = HashSet<String>(sorted.size * 2)
    val out = ArrayList<LocalScanDocument>(sorted.size)
    for (doc in sorted) {
      if (seen.add(doc.id)) out.add(doc)
    }
    return out
  }

  private fun compareDocuments(a: LocalScanDocument, b: LocalScanDocument): Int {
    var result = a.id.compareTo(b.id)
    if (result != 0) return result
    result = a.audioUri.compareTo(b.audioUri)
    if (result != 0) return result
    result = a.displayName.compareTo(b.displayName)
    if (result != 0) return result
    result = a.codec.compareTo(b.codec)
    if (result != 0) return result
    result = a.sizeBytes.compareTo(b.sizeBytes)
    if (result != 0) return result
    return a.lastModified.compareTo(b.lastModified)
  }
}

fun localTitleFromFilename(displayName: String): String {
  val stem = displayName.substringBeforeLast('.').trim()
  return if (stem.isNotEmpty()) stem else displayName.trim().ifEmpty { "Unknown track" }
}

fun localScanUnchangedSentinelJson(revision: String, count: Int): String =
  "{\"unchanged\":true,\"revision\":\"$revision\",\"count\":$count}"

fun localScanFullEnvelopeJson(revision: String, recordsJson: String): String =
  "{\"revision\":\"$revision\",\"records\":$recordsJson}"
