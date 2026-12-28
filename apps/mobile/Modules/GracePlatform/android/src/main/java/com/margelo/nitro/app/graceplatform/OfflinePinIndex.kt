package com.margelo.nitro.app.graceplatform

import java.io.File

/**
 * Pure helpers for the offline pin index and local audio/cover URI construction.
 *
 * Lookup paths trust index/cover-set membership and never touch the filesystem so
 * startup and queue construction avoid per-track stat syscalls. Stale entries are
 * detected separately on a background executor and removed with [removeIfUnchanged].
 * All mutating helpers operate on caller-owned collections and are not synchronized;
 * callers must hold their own locks when concurrent mutation is possible.
 */
object OfflinePinIndex {
  private const val COMPACT_HEADER = "grace-pin-index-v2"

  fun pinnedTrackIds(index: Map<String, String>): List<String> = index.keys.toList()

  fun audioUri(index: Map<String, String>, trackId: String, offlineDir: File): String? {
    val fileName = index[trackId] ?: return null
    return fileUri(offlineDir, fileName)
  }

  fun coverFileName(hashedBaseName: String): String = "$hashedBaseName.cover"

  fun coverUri(
    coverNames: Set<String>,
    hashedBaseName: String,
    offlineCoversDir: File,
  ): String? {
    val fileName = coverFileName(hashedBaseName)
    if (fileName !in coverNames) return null
    return fileUri(offlineCoversDir, fileName)
  }

  fun fileUri(dir: File, fileName: String): String = "file://${File(dir, fileName).absolutePath}"

  fun staleEntries(
    index: Map<String, String>,
    exists: (String) -> Boolean,
  ): List<Pair<String, String>> =
    index.entries.filter { !exists(it.value) }.map { it.key to it.value }

  fun staleCoverNames(
    coverNames: Set<String>,
    exists: (String) -> Boolean,
  ): List<String> = coverNames.filter { !exists(it) }

  fun removeIfUnchanged(
    index: MutableMap<String, String>,
    trackId: String,
    fileName: String,
  ): Boolean {
    if (index[trackId] != fileName) return false
    index.remove(trackId)
    return true
  }

  fun removeStaleEntries(
    index: MutableMap<String, String>,
    staleEntries: List<Pair<String, String>>,
  ): List<String> {
    val removed = ArrayList<String>(staleEntries.size)
    for ((trackId, fileName) in staleEntries) {
      if (removeIfUnchanged(index, trackId, fileName)) removed.add(trackId)
    }
    return removed
  }

  /**
   * Encodes the index as a compact length-prefixed blob that avoids JSON parser
   * allocations on startup. Track IDs and file names may contain any character.
   */
  fun encodeCompactIndex(index: Map<String, String>): String {
    var estimated = COMPACT_HEADER.length + 1
    for ((trackId, fileName) in index) {
      estimated += trackId.length + fileName.length + 12
    }
    val out = StringBuilder(estimated)
    out.append(COMPACT_HEADER).append('\n')
    for ((trackId, fileName) in index) {
      if (trackId.isEmpty() || fileName.isEmpty()) continue
      out.append(trackId.length).append(':').append(trackId)
      out.append(fileName.length).append(':').append(fileName)
    }
    return out.toString()
  }

  fun decodeCompactIndex(text: String): Map<String, String>? {
    if (!text.startsWith(COMPACT_HEADER)) return null
    var cursor = COMPACT_HEADER.length
    if (cursor < text.length && text[cursor] == '\n') cursor += 1
    val out = LinkedHashMap<String, String>()
    while (cursor < text.length) {
      val keyColon = text.indexOf(':', cursor)
      if (keyColon <= cursor) return null
      val keyLength = parsePositiveInt(text, cursor, keyColon) ?: return null
      val keyStart = keyColon + 1
      val keyEnd = keyStart + keyLength
      if (keyEnd > text.length) return null
      val trackId = text.substring(keyStart, keyEnd)
      cursor = keyEnd
      val valueColon = text.indexOf(':', cursor)
      if (valueColon <= cursor) return null
      val valueLength = parsePositiveInt(text, cursor, valueColon) ?: return null
      val valueStart = valueColon + 1
      val valueEnd = valueStart + valueLength
      if (valueEnd > text.length) return null
      out[trackId] = text.substring(valueStart, valueEnd)
      cursor = valueEnd
    }
    return out
  }

  private fun parsePositiveInt(text: String, start: Int, end: Int): Int? {
    if (start >= end) return null
    var value = 0
    for (i in start until end) {
      val digit = text[i] - '0'
      if (digit < 0 || digit > 9) return null
      if (value > (Int.MAX_VALUE - digit) / 10) return null
      value = value * 10 + digit
    }
    return if (value > 0) value else null
  }

  fun readCompactSidecar(compactFile: File): LinkedHashMap<String, String>? {
    if (!compactFile.isFile) return null
    val text = runCatching { compactFile.readText(Charsets.UTF_8) }.getOrNull() ?: return null
    val decoded = decodeCompactIndex(text) ?: return null
    return LinkedHashMap(decoded)
  }

  fun loadPinIndexFromFiles(
    compactFile: File,
    legacyBlobFile: File,
    readLegacyFallback: () -> String?,
    parseLegacyJson: (String) -> Map<String, String>,
  ): OfflinePinIndexLoad {
    readCompactSidecar(compactFile)?.let { compact ->
      return OfflinePinIndexLoad(
        compact,
        needsBlobMigration = false,
        needsCompactWrite = false,
        fromCompact = true,
      )
    }
    val fromBlob = legacyBlobFile.isFile
    val raw = if (fromBlob) {
      runCatching { legacyBlobFile.readText(Charsets.UTF_8) }.getOrNull()
    } else {
      runCatching { readLegacyFallback() }.getOrNull()
    }
    val out = LinkedHashMap<String, String>()
    if (raw != null) {
      runCatching { parseLegacyJson(raw) }.getOrNull()?.forEach { (trackId, fileName) ->
        if (trackId.isNotEmpty() && fileName.isNotEmpty()) out[trackId] = fileName
      }
    }
    return OfflinePinIndexLoad(
      out,
      needsBlobMigration = raw != null && !fromBlob && raw.isNotEmpty(),
      needsCompactWrite = raw != null && raw.isNotEmpty(),
      fromCompact = false,
    )
  }

  fun loadPinIndexAndPersistCompact(
    compactFile: File,
    legacyBlobFile: File,
    readLegacyFallback: () -> String?,
    parseLegacyJson: (String) -> Map<String, String>,
  ): OfflinePinIndexLoad {
    val loaded = loadPinIndexFromFiles(compactFile, legacyBlobFile, readLegacyFallback, parseLegacyJson)
    if ((loaded.needsCompactWrite || loaded.needsBlobMigration) && writeCompactSidecar(compactFile, loaded.index)) {
      return loaded.copy(needsCompactWrite = false)
    }
    return loaded
  }

  fun writeCompactSidecar(compactFile: File, index: Map<String, String>): Boolean {
    val payload = encodeCompactIndex(index)
    val dir = compactFile.parentFile ?: return false
    if (!dir.isDirectory && !dir.mkdirs()) return false
    val tmp = File(dir, "${compactFile.name}.${System.nanoTime()}.part")
    return try {
      tmp.writeText(payload, Charsets.UTF_8)
      tmp.renameTo(compactFile)
    } catch (_: Throwable) {
      false
    } finally {
      if (tmp.exists()) tmp.delete()
    }
  }

  fun activeValidationDelayMs(nowMs: Long, lastStartedMs: Long, minIntervalMs: Long): Long {
    if (minIntervalMs <= 0L || lastStartedMs == 0L) return 0L
    val elapsed = nowMs - lastStartedMs
    if (elapsed < 0L) return minIntervalMs
    if (elapsed >= minIntervalMs) return 0L
    return minIntervalMs - elapsed
  }

  fun <T> rollingSlice(items: List<T>, cursor: Int, limit: Int): RollingSlice<T> {
    if (items.isEmpty() || limit <= 0) return RollingSlice(emptyList(), 0)
    val size = items.size
    val start = ((cursor % size) + size) % size
    val count = minOf(limit, size)
    val out = ArrayList<T>(count)
    var index = start
    repeat(count) {
      out.add(items[index])
      index = (index + 1) % size
    }
    val nextCursor = if (count >= size) 0 else index
    return RollingSlice(out, nextCursor)
  }

  fun activeValidationSlice(
    indexKeys: List<String>,
    activeIds: List<String>,
    rollingCursor: Int,
    rollingLimit: Int,
  ): ActiveValidationSlice {
    val out = LinkedHashSet<String>()
    for (id in activeIds) out.add(id)
    if (indexKeys.isEmpty() || rollingLimit <= 0) {
      return ActiveValidationSlice(out.toList(), 0)
    }
    val rolling = rollingSlice(indexKeys, rollingCursor, rollingLimit)
    for (id in rolling.items) out.add(id)
    return ActiveValidationSlice(out.toList(), rolling.nextCursor)
  }
}

data class OfflinePinIndexLoad(
  val index: LinkedHashMap<String, String>,
  val needsBlobMigration: Boolean,
  val needsCompactWrite: Boolean,
  val fromCompact: Boolean,
)

data class RollingSlice<T>(
  val items: List<T>,
  val nextCursor: Int,
)

data class ActiveValidationSlice(
  val ids: List<String>,
  val nextCursor: Int,
)

/**
 * Bounded access-ordered tracker. Recording an existing id refreshes its recency and
 * overflow evicts only the least recently used id instead of clearing the whole set.
 */
class OfflineActiveTracker(private val limit: Int) {
  init {
    require(limit > 0) { "limit must be positive" }
  }

  private val entries = LinkedHashMap<String, Boolean>(16, 0.75f, true)

  @Synchronized
  fun record(id: String) {
    entries[id] = true
    while (entries.size > limit) {
      val iterator = entries.keys.iterator()
      if (!iterator.hasNext()) break
      iterator.next()
      iterator.remove()
    }
  }

  @Synchronized
  fun remove(id: String) {
    entries.remove(id)
  }

  @Synchronized
  fun contains(id: String): Boolean = entries.containsKey(id)

  @Synchronized
  fun snapshot(): List<String> = entries.keys.toList()

  @Synchronized
  fun clear() {
    entries.clear()
  }

  @Synchronized
  fun size(): Int = entries.size
}
