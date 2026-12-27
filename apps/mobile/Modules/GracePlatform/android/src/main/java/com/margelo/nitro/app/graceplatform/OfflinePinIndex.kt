package com.margelo.nitro.app.graceplatform

import java.io.File

/**
 * Pure helpers for the offline pin index and local audio/cover URI construction.
 *
 * Lookup paths trust index/cover-set membership and never touch the filesystem so
 * startup and queue construction avoid per-track stat syscalls. Stale entries are
 * detected separately on a background executor and removed with [removeIfUnchanged].
 */
object OfflinePinIndex {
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

  fun removeIfUnchanged(
    index: MutableMap<String, String>,
    trackId: String,
    fileName: String,
  ): Boolean {
    if (index[trackId] != fileName) return false
    index.remove(trackId)
    return true
  }
}
