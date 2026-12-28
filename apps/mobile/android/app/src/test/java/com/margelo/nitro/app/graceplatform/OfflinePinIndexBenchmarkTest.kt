package com.margelo.nitro.app.graceplatform

import java.io.File
import java.nio.file.Files
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

class OfflinePinIndexBenchmarkTest {
  @Test
  fun compareStatLoopWithIndexLookupAndCompactParse() {
    for (count in intArrayOf(50_000, 100_000)) {
      val dir = Files.createTempDirectory("grace-pin-bench-").toFile()
      try {
        val index = LinkedHashMap<String, String>(count)
        val oneByte = byteArrayOf(1)
        for (i in 0 until count) {
          val fileName = "track_$i.audio"
          File(dir, fileName).writeBytes(oneByte)
          index["trk_$i"] = fileName
        }

        val statStart = System.nanoTime()
        var valid = 0
        for ((_, fileName) in index) {
          val file = File(dir, fileName)
          if (file.isFile && file.length() > 0L) valid += 1
        }
        val statMs = (System.nanoTime() - statStart) / 1_000_000.0
        assertEquals(count, valid)

        val lookupStart = System.nanoTime()
        val ids = OfflinePinIndex.pinnedTrackIds(index)
        var uriCount = 0
        for (id in ids) {
          if (OfflinePinIndex.audioUri(index, id, dir) != null) uriCount += 1
        }
        val lookupMs = (System.nanoTime() - lookupStart) / 1_000_000.0
        assertEquals(count, uriCount)

        val compact = OfflinePinIndex.encodeCompactIndex(index)
        val compactStart = System.nanoTime()
        val decoded = OfflinePinIndex.decodeCompactIndex(compact)
        val compactMs = (System.nanoTime() - compactStart) / 1_000_000.0
        assertNotNull(decoded)
        assertEquals(count, decoded?.size)

        println(
          "OfflinePinIndex benchmark $count files: stat loop %.2f ms -> lookup %.2f ms, compact parse %.2f ms".format(
            Locale.ROOT,
            statMs,
            lookupMs,
            compactMs,
          ),
        )
      } finally {
        dir.deleteRecursively()
      }
    }
  }
}
