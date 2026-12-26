package com.margelo.nitro.app.graceaudio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class QueueDiffPlannerTest {
  private fun snap(
    id: String,
    title: String = "Title $id",
    artist: String = "Artist $id",
    album: String = "Album $id",
    streamUrl: String = "https://example.test/stream/$id",
    coverUrl: String = "https://example.test/cover/$id",
    authHeader: String = "Bearer token-$id",
  ): QueueTrackSnapshot =
    QueueTrackSnapshot(
      id = id,
      streamUrl = streamUrl,
      coverUrl = coverUrl,
      title = title,
      artist = artist,
      album = album,
      authHeader = authHeader,
    )

  private fun tracks(vararg ids: String): List<QueueTrackSnapshot> = ids.map(::snap)

  @Test
  fun identicalQueueProducesZeroOps() {
    val old = tracks("a", "b", "c", "d")
    val plan = QueueDiffPlanner.plan(old, old, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertTrue(plan.isNoOp)
    assertEquals(4, plan.oldStart)
    assertEquals(4, plan.oldEnd)
    assertEquals(4, plan.newStart)
    assertEquals(4, plan.newEnd)
  }

  @Test
  fun emptyQueueProducesZeroOps() {
    val plan = QueueDiffPlanner.plan(emptyList(), emptyList(), playerItemCount = 0, activeOldIndex = 0, activeNewIndex = 0)
    assertTrue(plan.incremental)
    assertTrue(plan.isNoOp)
  }

  @Test
  fun emptyToNonEmptyOrNonEmptyToEmptyFallsBack() {
    val old = tracks("a", "b")
    val fromEmpty = QueueDiffPlanner.plan(emptyList(), old, playerItemCount = 0, activeOldIndex = 0, activeNewIndex = 0)
    assertFalse(fromEmpty.incremental)
    val toEmpty = QueueDiffPlanner.plan(old, emptyList(), playerItemCount = 2, activeOldIndex = 0, activeNewIndex = 0)
    assertFalse(toEmpty.incremental)
  }

  @Test
  fun appendOneItemInsertsOnlyTail() {
    val old = tracks("a", "b", "c")
    val new = tracks("a", "b", "c", "d")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertEquals(3, plan.oldStart)
    assertEquals(3, plan.oldEnd)
    assertEquals(3, plan.newStart)
    assertEquals(4, plan.newEnd)
    assertFalse(plan.isNoOp)
  }

  @Test
  fun playNextInsertInsertsOnlyMiddle() {
    val old = tracks("a", "b", "c")
    val new = tracks("a", "b", "x", "c")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertEquals(2, plan.oldStart)
    assertEquals(2, plan.oldEnd)
    assertEquals(2, plan.newStart)
    assertEquals(3, plan.newEnd)
  }

  @Test
  fun removeItemBeforeActivePreservesSuffixAndShiftsIndex() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("b", "c", "d")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 2, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertEquals(0, plan.oldStart)
    assertEquals(1, plan.oldEnd)
    assertEquals(0, plan.newStart)
    assertEquals(0, plan.newEnd)
  }

  @Test
  fun removeItemAfterActiveRemovesOnlyThatItem() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("a", "b", "d")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertEquals(2, plan.oldStart)
    assertEquals(3, plan.oldEnd)
    assertEquals(2, plan.newStart)
    assertEquals(2, plan.newEnd)
  }

  @Test
  fun shuffleUpcomingAfterActiveReplacesOnlyUpcomingTail() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("a", "d", "c", "b")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 0, activeNewIndex = 0)
    assertTrue(plan.incremental)
    assertEquals(1, plan.oldStart)
    assertEquals(4, plan.oldEnd)
    assertEquals(1, plan.newStart)
    assertEquals(4, plan.newEnd)
  }

  @Test
  fun shuffleWithActiveInsideChangedRangeFallsBack() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("d", "b", "a", "c")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 1)
    assertFalse(plan.incremental)
  }

  @Test
  fun activeIndexShiftOnInsertBeforeActive() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("x", "a", "b", "c", "d")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 2)
    assertTrue(plan.incremental)
    assertEquals(0, plan.oldStart)
    assertEquals(0, plan.oldEnd)
    assertEquals(0, plan.newStart)
    assertEquals(1, plan.newEnd)
  }

  @Test
  fun activeIndexShiftMismatchFallsBack() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("x", "a", "b", "c", "d")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 1)
    assertFalse(plan.incremental)
  }

  @Test
  fun countMismatchFallsBack() {
    val old = tracks("a", "b", "c")
    val new = tracks("a", "b", "c")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 2, activeOldIndex = 0, activeNewIndex = 0)
    assertFalse(plan.incremental)
  }

  @Test
  fun changedMetadataOrAuthHeaderInUpcomingRangeTriggersMiddleDiff() {
    val old = tracks("a", "b", "c")
    val new = listOf(
      snap("a"),
      snap("b", authHeader = "Bearer rotated-token-b"),
      snap("c"),
    )
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 0, activeNewIndex = 0)
    assertTrue(plan.incremental)
    assertEquals(1, plan.oldStart)
    assertEquals(2, plan.oldEnd)
    assertEquals(1, plan.newStart)
    assertEquals(2, plan.newEnd)
  }

  @Test
  fun changedActiveMetadataFallsBack() {
    val old = tracks("a", "b", "c")
    val new = listOf(snap("a"), snap("b", title = "Renamed"), snap("c"))
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 1, activeNewIndex = 1)
    assertFalse(plan.incremental)
  }

  @Test
  fun outOfRangeActiveIndicesFallBack() {
    val old = tracks("a", "b")
    val planOld = QueueDiffPlanner.plan(old, old, playerItemCount = 2, activeOldIndex = 2, activeNewIndex = 0)
    assertFalse(planOld.incremental)
    val planNew = QueueDiffPlanner.plan(old, old, playerItemCount = 2, activeOldIndex = 0, activeNewIndex = 5)
    assertFalse(planNew.incremental)
  }

  @Test
  fun eachMediaItemFieldChangeIsDetected() {
    val base = snap("a")
    val variants = listOf(
      base.copy(id = "other"),
      base.copy(streamUrl = "https://example.test/stream/other"),
      base.copy(coverUrl = "https://example.test/cover/other"),
      base.copy(title = "Other"),
      base.copy(artist = "Other"),
      base.copy(album = "Other"),
      base.copy(authHeader = "Bearer other"),
    )
    for (variant in variants) {
      val old = listOf(base, snap("b"))
      val new = listOf(variant, snap("b"))
      val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 2, activeOldIndex = 1, activeNewIndex = 1)
      assertTrue("Expected field change to trigger diff: $variant", plan.incremental)
      assertEquals(0, plan.oldStart)
      assertEquals(1, plan.oldEnd)
      assertEquals(0, plan.newStart)
      assertEquals(1, plan.newEnd)
    }
  }

  @Test
  fun applyingPlanOperationsReconstructsNewQueueAndPreservesActiveItem() {
    data class Case(
      val oldIds: List<String>,
      val newIds: List<String>,
      val activeOld: Int,
      val activeNew: Int,
    )
    val cases = listOf(
      Case(listOf("a", "b", "c"), listOf("a", "b", "c", "d"), 1, 1),
      Case(listOf("a", "b", "c"), listOf("a", "b", "x", "c"), 1, 1),
      Case(listOf("a", "b", "c", "d"), listOf("b", "c", "d"), 2, 1),
      Case(listOf("a", "b", "c", "d"), listOf("a", "b", "d"), 1, 1),
      Case(listOf("a", "b", "c", "d"), listOf("x", "a", "b", "c", "d"), 1, 2),
      Case(listOf("a", "b", "c", "d"), listOf("a", "d", "c", "b"), 0, 0),
    )
    for (case in cases) {
      val old = case.oldIds.map(::snap)
      val new = case.newIds.map(::snap)
      val plan = QueueDiffPlanner.plan(
        old,
        new,
        playerItemCount = old.size,
        activeOldIndex = case.activeOld,
        activeNewIndex = case.activeNew,
      )
      assertTrue(plan.incremental)
      val simulated = old.toMutableList()
      if (plan.oldStart < plan.oldEnd) {
        simulated.subList(plan.oldStart, plan.oldEnd).clear()
      }
      simulated.addAll(plan.newStart, new.subList(plan.newStart, plan.newEnd))
      assertEquals(case.newIds, simulated.map { it.id })
      assertEquals(case.newIds[case.activeNew], simulated[case.activeNew].id)
    }
  }
}
