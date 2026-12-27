package com.margelo.nitro.renderer

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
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

  @Test
  fun validatesPatchIndicesAndRowIdentities() {
    val ids = arrayOf("a", "b", "c")
    fun error(
      indices: DoubleArray,
      descriptors: Array<String>,
    ): String? = listItemPatchError(ids.size, { ids[it] }, indices, descriptors)

    assertNull(error(doubleArrayOf(0.0, 2.0), arrayOf("a", "c")))
    assertNull(error(DoubleArray(0), emptyArray()))

    assertNotNull(error(doubleArrayOf(0.0), emptyArray()))
    assertNotNull(error(doubleArrayOf(Double.NaN), arrayOf("a")))
    assertNotNull(error(doubleArrayOf(Double.POSITIVE_INFINITY), arrayOf("a")))
    assertNotNull(error(doubleArrayOf(0.5), arrayOf("a")))
    assertNotNull(error(doubleArrayOf(-1.0), arrayOf("a")))
    assertNotNull(error(doubleArrayOf(3.0), arrayOf("a")))
    assertNotNull(error(doubleArrayOf(1.0, 1.0), arrayOf("b", "b")))
    assertNotNull(error(doubleArrayOf(0.0), arrayOf("b")))
    assertNotNull(error(DoubleArray(0), arrayOf("a")))
  }

  @Test
  fun ignoresInvalidPatchEntriesWithoutCorruptingRows() {
    val rows = mutableListOf(
      Row("a", 1.0, 1, 0, "anchor"),
      Row("b", 2.0, 2, 1, "plain"),
      Row("c", 3.0, 3, 2, "plain"),
    )
    val originalB = rows[1]
    val changed = applyListItemPatch(
      rows,
      indices = doubleArrayOf(
        Double.NaN,
        Double.POSITIVE_INFINITY,
        1.5,
        -1.0,
        3.0,
        1.0,
        2.0,
      ),
      descriptors = arrayOf(
        Row("a", 9.0, 9, 9, "bad"),
        Row("b", 9.0, 9, 9, "bad"),
        Row("c", 9.0, 9, 9, "bad"),
        Row("a", 9.0, 9, 9, "bad"),
        Row("c", 9.0, 9, 9, "bad"),
        Row("not-b", 4.0, 9, 9, "bad"),
        Row("c", 5.0, 9, 9, "bad"),
      ),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
      sameIdentity = { row, descriptor -> row.id == descriptor.id },
    )
    assertArrayEquals(intArrayOf(2), changed)
    assertEquals(listOf("a", "b", "c"), rows.map { it.id })
    assertSame(originalB, rows[1])
    assertEquals(listOf(1.0, 2.0, 5.0), rows.map { it.version })
    assertEquals(listOf(1L, 2L, 3L), rows.map { it.stableId })
    assertEquals(listOf(0, 1, 2), rows.map { it.viewType })
    assertEquals(listOf("anchor", "plain", "plain"), rows.map { it.anchor })
  }

  @Test
  fun ignoresDescriptorsBeyondShorterIndexOrDescriptorArrays() {
    val rows = mutableListOf(
      Row("a", 1.0, 1, 0, "plain"),
      Row("b", 2.0, 2, 0, "plain"),
    )
    val changed = applyListItemPatch(
      rows,
      indices = doubleArrayOf(0.0, 1.0, 0.0),
      descriptors = arrayOf(Row("a", 4.0, 9, 9, "bad")),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
      sameIdentity = { row, descriptor -> row.id == descriptor.id },
    )
    assertArrayEquals(intArrayOf(0), changed)
    assertEquals(listOf(4.0, 2.0), rows.map { it.version })
    assertEquals(listOf(1L, 2L), rows.map { it.stableId })

    val noCrash = applyListItemPatch(
      rows,
      indices = doubleArrayOf(0.0, 1.0),
      descriptors = arrayOf(Row("a", 7.0, 9, 9, "bad")),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
      sameIdentity = { row, descriptor -> row.id == descriptor.id },
    )
    assertArrayEquals(intArrayOf(0), noCrash)
  }

  @Test
  fun dispatchesContiguousRangesWithinItemBounds() {
    val ranges = mutableListOf<Pair<Int, Int>>()
    notifyContiguousRanges(15, intArrayOf(0, 2, 3, 7, 8, 8, 12)) { start, count ->
      ranges.add(start to count)
    }
    assertEquals(listOf(0 to 1, 2 to 2, 7 to 2, 12 to 1), ranges)

    val clamped = mutableListOf<Pair<Int, Int>>()
    notifyContiguousRanges(5, intArrayOf(-2, -1, 0, 3, 4, 5, 9)) { start, count ->
      clamped.add(start to count)
    }
    assertEquals(listOf(0 to 1, 3 to 2), clamped)

    val empty = mutableListOf<Pair<Int, Int>>()
    notifyContiguousRanges(0, intArrayOf(0, 1)) { start, count ->
      empty.add(start to count)
    }
    notifyContiguousRanges(5, IntArray(0)) { start, count ->
      empty.add(start to count)
    }
    assertTrue(empty.isEmpty())
  }

  @Test
  fun tracksOnePendingCompletionPerGeneration() {
    val lifecycle = ListSnapshotCompletion()
    var first = 0
    val firstGeneration = lifecycle.begin { first++ }
    assertTrue(lifecycle.isPending)
    assertEquals(firstGeneration, lifecycle.currentGeneration)
    assertFalse(lifecycle.complete(firstGeneration - 1))
    assertEquals(0, first)
    assertTrue(lifecycle.complete(firstGeneration))
    assertEquals(1, first)
    assertFalse(lifecycle.isPending)
    assertFalse(lifecycle.complete(firstGeneration))
    assertEquals(1, first)

    var superseded = 0
    val staleGeneration = lifecycle.begin { superseded += 10 }
    var current = 0
    val currentGeneration = lifecycle.begin { current++ }
    assertFalse(lifecycle.complete(staleGeneration))
    assertEquals(0, superseded)
    assertTrue(lifecycle.complete(currentGeneration))
    assertEquals(1, current)
    assertEquals(0, superseded)

    var failed = 0
    lifecycle.begin { failed++ }
    val beforeClear = lifecycle.currentGeneration
    lifecycle.clear()
    assertFalse(lifecycle.isPending)
    assertFalse(lifecycle.complete(beforeClear))
    assertEquals(0, failed)

    lifecycle.begin { failed++ }
    assertTrue(lifecycle.failCurrent())
    assertEquals(1, failed)
    assertFalse(lifecycle.failCurrent())

    var throwing = 0
    lifecycle.begin {
      throwing++
      throw IllegalStateException("callback failed")
    }
    try {
      lifecycle.failCurrent()
    } catch (_: IllegalStateException) {
      // The callback is cleared before invocation, so a failure cannot replay it.
    }
    assertFalse(lifecycle.isPending)
    assertFalse(lifecycle.complete(lifecycle.currentGeneration))
    assertEquals(1, throwing)
  }

  @Test
  fun preservesWrappersAndOrderAcrossReorderInsertRemoveWithStalePatches() {
    val rows = mutableListOf(
      Row("c", 3.0, 12, 2, "plain"),
      Row("a", 1.0, 10, 0, "anchor"),
      Row("d", 4.0, 13, 1, "plain"),
      Row("b", 2.0, 11, 1, "plain"),
    )
    val anchor = rows[1]
    val ids = rows.map { it.id }
    assertNotNull(listItemPatchError(rows.size, { ids[it] }, doubleArrayOf(1.0), arrayOf("b")))
    assertNotNull(listItemPatchError(rows.size, { ids[it] }, doubleArrayOf(4.0), arrayOf("x")))
    assertNull(listItemPatchError(rows.size, { ids[it] }, doubleArrayOf(2.0), arrayOf("d")))

    val staleChanged = applyListItemPatch(
      rows,
      indices = doubleArrayOf(0.0, 1.0, 2.0, 4.0),
      descriptors = arrayOf(
        Row("a", 8.0, 99, 9, "bad"),
        Row("b", 8.0, 99, 9, "bad"),
        Row("d", 8.0, 99, 9, "bad"),
        Row("x", 8.0, 99, 9, "bad"),
      ),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
      sameIdentity = { row, descriptor -> row.id == descriptor.id },
    )
    assertArrayEquals(intArrayOf(2), staleChanged)
    assertEquals(listOf("c", "a", "d", "b"), rows.map { it.id })
    assertSame(anchor, rows[1])
    assertEquals(listOf(10L, 11L, 12L, 13L), rows.sortedBy { it.id }.map { it.stableId })
    assertEquals(listOf(0, 1, 2, 1), rows.sortedBy { it.id }.map { it.viewType })
    assertEquals(listOf("plain", "anchor", "plain", "plain"), rows.map { it.anchor })

    rows.add(1, Row("x", 9.0, 19, 3, "plain"))
    val inserted = applyListItemPatch(
      rows,
      indices = doubleArrayOf(0.0, 2.0, 5.0),
      descriptors = arrayOf(
        Row("b", 10.0, 99, 9, "bad"),
        Row("a", 10.0, 99, 9, "bad"),
        Row("b", 10.0, 99, 9, "bad"),
      ),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
      sameIdentity = { row, descriptor -> row.id == descriptor.id },
    )
    assertArrayEquals(intArrayOf(2), inserted)
    assertEquals(listOf("c", "x", "a", "d", "b"), rows.map { it.id })
    assertNotSame(anchor, rows[2])
    assertEquals("anchor", rows[2].anchor)
    assertEquals(10, rows[2].stableId)
    assertEquals(0, rows[2].viewType)
    val currentAnchor = rows[2]

    rows.removeAt(1)
    val removed = applyListItemPatch(
      rows,
      indices = doubleArrayOf(3.0),
      descriptors = arrayOf(Row("b", 11.0, 99, 9, "bad")),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
      sameIdentity = { row, descriptor -> row.id == descriptor.id },
    )
    assertArrayEquals(intArrayOf(3), removed)
    assertEquals(listOf("c", "a", "d", "b"), rows.map { it.id })
    assertSame(currentAnchor, rows[1])
    assertEquals(11, rows[3].stableId)
    assertEquals(1, rows[3].viewType)
    assertEquals(11.0, rows[3].version, 0.0)
  }

  @Test
  fun matchesSharedDeterministicVectors() {
    // Mirrors nitroListPatchVectors.json and NativeListSnapshotTests.swift.
    val sameOrderRows = mutableListOf(
      Row("a", 1.0, 10, 0, "plain"),
      Row("b", 2.0, 11, 1, "anchor"),
      Row("c", 3.0, 12, 2, "plain"),
      Row("d", 4.0, 13, 1, "plain"),
    )
    val sameOrderChanged = applyListItemPatch(
      sameOrderRows,
      indices = doubleArrayOf(0.0, 2.0, 3.0),
      descriptors = arrayOf(Descriptor("a", 5.0), Descriptor("c", 6.0), Descriptor("d", 7.0)),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
      sameIdentity = { row, descriptor -> row.id == descriptor.id },
    )
    assertArrayEquals(intArrayOf(0, 2, 3), sameOrderChanged)
    val sameOrderRanges = mutableListOf<Pair<Int, Int>>()
    notifyContiguousRanges(sameOrderRows.size, sameOrderChanged) { start, count ->
      sameOrderRanges.add(start to count)
    }
    assertEquals(listOf(0 to 1, 2 to 2), sameOrderRanges)
    assertEquals(listOf(5.0, 2.0, 6.0, 7.0), sameOrderRows.map { it.version })
    assertEquals(listOf(10L, 11L, 12L, 13L), sameOrderRows.map { it.stableId })
    assertEquals(listOf(0, 1, 2, 1), sameOrderRows.map { it.viewType })
    assertEquals(listOf("plain", "anchor", "plain", "plain"), sameOrderRows.map { it.anchor })

    val reorderedRows = mutableListOf(
      Row("c", 3.0, 12, 2, "plain"),
      Row("a", 1.0, 10, 0, "anchor"),
      Row("d", 4.0, 13, 1, "plain"),
      Row("b", 2.0, 11, 1, "plain"),
    )
    val staleChanged = applyListItemPatch(
      reorderedRows,
      indices = doubleArrayOf(0.0, 1.0, 2.0, 4.0),
      descriptors = arrayOf(
        Descriptor("a", 5.0),
        Descriptor("b", 5.0),
        Descriptor("d", 5.0),
        Descriptor("x", 5.0),
      ),
      sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
      replace = { row, descriptor -> row.copy(version = descriptor.version) },
      sameIdentity = { row, descriptor -> row.id == descriptor.id },
    )
    assertArrayEquals(intArrayOf(2), staleChanged)
    val staleRanges = mutableListOf<Pair<Int, Int>>()
    notifyContiguousRanges(reorderedRows.size, staleChanged) { start, count ->
      staleRanges.add(start to count)
    }
    assertEquals(listOf(2 to 1), staleRanges)
    assertEquals(listOf("c", "a", "d", "b"), reorderedRows.map { it.id })
    assertEquals(listOf(3.0, 1.0, 5.0, 2.0), reorderedRows.map { it.version })
    assertEquals(listOf(12L, 10L, 13L, 11L), reorderedRows.map { it.stableId })
    assertEquals(listOf(2, 0, 1, 1), reorderedRows.map { it.viewType })
    assertEquals(listOf("plain", "anchor", "plain", "plain"), reorderedRows.map { it.anchor })

    val reorderedIds = reorderedRows.map { it.id }
    assertNotNull(listItemPatchError(4, { reorderedIds[it] }, doubleArrayOf(1.0), arrayOf("b")))
    assertNotNull(listItemPatchError(4, { reorderedIds[it] }, doubleArrayOf(4.0), arrayOf("x")))
    assertNull(listItemPatchError(4, { reorderedIds[it] }, doubleArrayOf(2.0), arrayOf("d")))
  }

  private class FakeListAdapter(initialRows: List<Row>) {
    val rows: MutableList<Row> = initialRows.toMutableList()
    val notifications: MutableList<Pair<Int, Int>> = mutableListOf()
    val lifecycle = ListSnapshotCompletion()
    private val pending: MutableList<() -> Unit> = mutableListOf()
    var appliedSnapshots = 0
    var appliedPatches = 0
    val anchorId: String? = initialRows.firstOrNull { it.anchor == "anchor" }?.id

    val anchorPosition: Int
      get() = anchorId?.let { id -> rows.indexOfFirst { it.id == id } } ?: -1

    fun applySnapshot(nextRows: List<Row>, onApplied: () -> Unit) {
      rows.clear()
      rows.addAll(nextRows)
      appliedSnapshots += 1
      val generation = lifecycle.begin(onApplied)
      pending.add { lifecycle.complete(generation) }
    }

    fun applyItemUpdates(
      indices: DoubleArray,
      descriptors: Array<Descriptor>,
      onApplied: () -> Unit,
    ): String? {
      if (lifecycle.isPending) return "List snapshots must be applied serially."
      val error = listItemPatchError(
        rows.size,
        { rows[it].id },
        indices,
        Array(descriptors.size) { descriptors[it].id },
      )
      if (error != null) return error
      val changed = applyListItemPatch(
        rows,
        indices,
        descriptors,
        sameDescriptor = { row, descriptor -> row.id == descriptor.id && row.version == descriptor.version },
        replace = { row, descriptor -> row.copy(version = descriptor.version) },
        sameIdentity = { row, descriptor -> row.id == descriptor.id },
      )
      notifyContiguousRanges(rows.size, changed) { start, count ->
        notifications.add(start to count)
      }
      appliedPatches += 1
      val generation = lifecycle.begin(onApplied)
      pending.add { lifecycle.complete(generation) }
      return null
    }

    fun drain() {
      while (pending.isNotEmpty()) {
        pending.removeAt(0).invoke()
      }
    }
  }

  @Test
  fun fakeAdapterTracksPendingCallbacksRangesAnchorAndStructuralFallbacks() {
    val initial = listOf(
      Row("a", 1.0, 10, 0, "plain"),
      Row("b", 2.0, 11, 1, "anchor"),
      Row("c", 3.0, 12, 2, "plain"),
      Row("d", 4.0, 13, 1, "plain"),
    )
    val adapter = FakeListAdapter(initial)
    var completed = 0
    assertNull(
      adapter.applyItemUpdates(
        doubleArrayOf(0.0, 2.0),
        arrayOf(Descriptor("a", 5.0), Descriptor("c", 6.0)),
      ) { completed++ },
    )
    assertEquals(1, adapter.appliedPatches)
    assertEquals(listOf(0 to 1, 2 to 1), adapter.notifications)
    assertEquals(0, completed)
    assertSame(initial[1], adapter.rows[1])
    assertEquals(1, adapter.anchorPosition)

    assertNotNull(
      adapter.applyItemUpdates(doubleArrayOf(1.0), arrayOf(Descriptor("b", 7.0))) {
        completed += 10
      },
    )
    assertEquals(1, adapter.appliedPatches)
    assertEquals(0, completed)
    adapter.drain()
    assertEquals(1, completed)
    assertEquals(5.0, adapter.rows[0].version, 0.0)
    assertEquals(6.0, adapter.rows[2].version, 0.0)
    assertFalse(adapter.lifecycle.complete(adapter.lifecycle.currentGeneration - 1))

    val beforeNotifications = adapter.notifications.toList()
    assertNotNull(
      adapter.applyItemUpdates(
        doubleArrayOf(1.0, 1.0),
        arrayOf(Descriptor("b", 8.0), Descriptor("b", 9.0)),
      ) { completed += 100 },
    )
    assertNotNull(
      adapter.applyItemUpdates(doubleArrayOf(1.0), arrayOf(Descriptor("not-b", 8.0))) {
        completed += 100
      },
    )
    assertNotNull(
      adapter.applyItemUpdates(doubleArrayOf(9.0), arrayOf(Descriptor("b", 8.0))) {
        completed += 100
      },
    )
    assertEquals(beforeNotifications, adapter.notifications)
    assertFalse(adapter.lifecycle.isPending)

    val reordered = listOf(adapter.rows[2], Row("x", 9.0, 19, 3, "plain"), adapter.rows[1], adapter.rows[3])
    adapter.applySnapshot(reordered) { completed++ }
    assertEquals(1, adapter.appliedSnapshots)
    assertEquals(2, adapter.anchorPosition)
    adapter.drain()
    assertEquals(2, completed)

    assertNotNull(
      adapter.applyItemUpdates(doubleArrayOf(1.0), arrayOf(Descriptor("a", 8.0))) {
        completed += 100
      },
    )
    val anchorRow = adapter.rows[2]
    assertNull(
      adapter.applyItemUpdates(doubleArrayOf(3.0), arrayOf(Descriptor("d", 8.0))) {
        completed++
      },
    )
    adapter.drain()
    assertEquals(3, completed)
    assertSame(anchorRow, adapter.rows[2])
    assertEquals(2, adapter.anchorPosition)
    assertEquals(listOf("c", "x", "b", "d"), adapter.rows.map { it.id })
    assertEquals(listOf(12L, 19L, 11L, 13L), adapter.rows.map { it.stableId })
    assertEquals(listOf(2, 3, 1, 1), adapter.rows.map { it.viewType })
    assertEquals(listOf(6.0, 9.0, 2.0, 8.0), adapter.rows.map { it.version })

    assertNull(
      adapter.applyItemUpdates(doubleArrayOf(0.0), arrayOf(Descriptor("c", 8.0))) {
        completed += 100
      },
    )
    adapter.lifecycle.clear()
    adapter.drain()
    assertEquals(3, completed)
    assertFalse(adapter.lifecycle.isPending)
  }
}
