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
}
