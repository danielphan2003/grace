package com.margelo.nitro.renderer

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Test

class ListItemPatchTest {
  private data class Row(
    val id: String,
    val version: Double,
    val stableId: Long,
    val viewType: Int,
    val anchor: String,
  )

  private data class Descriptor(val id: String, val version: Double)

  @Test
  fun appliesOnlyChangedRowsAndPreservesIdentityAndAnchor() {
    val rows = mutableListOf(
      Row("a", 1.0, 10, 0, "anchor"),
      Row("b", 2.0, 11, 1, "plain"),
      Row("c", 3.0, 12, 2, "plain"),
      Row("d", 4.0, 13, 1, "plain"),
    )
    val anchor = rows[0]
    val unchanged = rows[1]
    val changed = applyListItemPatch(
      rows,
      indices = doubleArrayOf(3.0, 1.0, 0.0, 2.0),
      descriptors = arrayOf(
        Descriptor("d", 5.0),
        Descriptor("b", 2.0),
        Descriptor("a", 1.0),
        Descriptor("c", 6.0),
      ),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor ->
        assertEquals("row identities stay in order", row.id, descriptor.id)
        row.copy(version = descriptor.version)
      },
    )
    assertArrayEquals(intArrayOf(2, 3), changed)
    assertEquals(listOf("a", "b", "c", "d"), rows.map { it.id })
    assertSame("anchor row object stays untouched", anchor, rows[0])
    assertSame("no-op row object stays untouched", unchanged, rows[1])
    assertEquals(listOf(10L, 11L, 12L, 13L), rows.map { it.stableId })
    assertEquals(listOf(0, 1, 2, 1), rows.map { it.viewType })
    assertEquals(listOf("anchor", "plain", "plain", "plain"), rows.map { it.anchor })
    assertNotSame(anchor, rows[2])
    assertEquals(6.0, rows[2].version, 0.0)
    assertEquals(5.0, rows[3].version, 0.0)
  }

  @Test
  fun groupsChangedPositionsIntoContiguousNotifyRanges() {
    val ranges = mutableListOf<Pair<Int, Int>>()
    forEachContiguousRange(intArrayOf(1, 2, 3, 7, 8, 12)) { start, count ->
      ranges.add(start to count)
    }
    assertEquals(listOf(1 to 3, 7 to 2, 12 to 1), ranges)

    val duplicateRanges = mutableListOf<Pair<Int, Int>>()
    forEachContiguousRange(intArrayOf(4, 4, 5)) { start, count ->
      duplicateRanges.add(start to count)
    }
    assertEquals(listOf(4 to 2), duplicateRanges)

    val emptyRanges = mutableListOf<Pair<Int, Int>>()
    forEachContiguousRange(IntArray(0)) { start, count ->
      emptyRanges.add(start to count)
    }
    assertEquals(emptyList<Pair<Int, Int>>(), emptyRanges)
  }

  @Test
  fun patchKeepsOrderAndAnchorPositionForSameOrderUpdates() {
    val rows = mutableListOf(
      Row("a", 1.0, 1, 0, "plain"),
      Row("b", 2.0, 2, 0, "anchor"),
      Row("c", 3.0, 3, 0, "plain"),
    )
    val anchor = rows[1]
    val changed = applyListItemPatch(
      rows,
      indices = doubleArrayOf(0.0, 2.0),
      descriptors = arrayOf(Descriptor("a", 4.0), Descriptor("c", 5.0)),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
    )
    assertArrayEquals(intArrayOf(0, 2), changed)
    assertEquals(1, rows.indexOfFirst { it.anchor == "anchor" })
    assertSame(anchor, rows[1])
    assertEquals(listOf(1L, 2L, 3L), rows.map { it.stableId })
  }
}
