package com.margelo.nitro.app.graceaudio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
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

  private fun applyPlan(
    old: List<QueueTrackSnapshot>,
    new: List<QueueTrackSnapshot>,
    plan: QueueDiffPlan,
  ): MutableList<QueueTrackSnapshot> {
    val simulated = old.toMutableList()
    if (plan.afterActive.oldStart < plan.afterActive.oldEnd) {
      simulated.subList(plan.afterActive.oldStart, plan.afterActive.oldEnd).clear()
    }
    if (plan.afterActive.newStart < plan.afterActive.newEnd) {
      simulated.addAll(
        plan.afterActive.oldStart,
        new.subList(plan.afterActive.newStart, plan.afterActive.newEnd),
      )
    }
    if (plan.beforeActive.oldStart < plan.beforeActive.oldEnd) {
      simulated.subList(plan.beforeActive.oldStart, plan.beforeActive.oldEnd).clear()
    }
    if (plan.beforeActive.newStart < plan.beforeActive.newEnd) {
      simulated.addAll(
        plan.beforeActive.oldStart,
        new.subList(plan.beforeActive.newStart, plan.beforeActive.newEnd),
      )
    }
    return simulated
  }

  @Test
  fun identicalQueueProducesZeroOps() {
    val old = tracks("a", "b", "c", "d")
    val plan = QueueDiffPlanner.plan(old, old, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertTrue(plan.isNoOp)
    assertTrue(plan.beforeActive.isNoOp)
    assertTrue(plan.afterActive.isNoOp)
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
    assertTrue(plan.beforeActive.isNoOp)
    assertEquals(QueueRangeOp(oldStart = 3, oldEnd = 3, newStart = 3, newEnd = 4), plan.afterActive)
    assertFalse(plan.isNoOp)
  }

  @Test
  fun playNextInsertInsertsOnlyMiddle() {
    val old = tracks("a", "b", "c")
    val new = tracks("a", "b", "x", "c")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertTrue(plan.beforeActive.isNoOp)
    assertEquals(QueueRangeOp(oldStart = 2, oldEnd = 2, newStart = 2, newEnd = 3), plan.afterActive)
  }

  @Test
  fun removeItemBeforeActivePreservesSuffixAndShiftsIndex() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("b", "c", "d")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 2, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertTrue(plan.afterActive.isNoOp)
    assertEquals(QueueRangeOp(oldStart = 0, oldEnd = 1, newStart = 0, newEnd = 0), plan.beforeActive)
  }

  @Test
  fun removeItemAfterActiveRemovesOnlyThatItem() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("a", "b", "d")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertTrue(plan.beforeActive.isNoOp)
    assertEquals(QueueRangeOp(oldStart = 2, oldEnd = 3, newStart = 2, newEnd = 2), plan.afterActive)
  }

  @Test
  fun shuffleUpcomingAfterActiveReplacesOnlyUpcomingTail() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("a", "d", "c", "b")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 0, activeNewIndex = 0)
    assertTrue(plan.incremental)
    assertTrue(plan.beforeActive.isNoOp)
    assertEquals(QueueRangeOp(oldStart = 1, oldEnd = 4, newStart = 1, newEnd = 4), plan.afterActive)
  }

  @Test
  fun simultaneousChangesBeforeAndAfterActivePreserveLiveItem() {
    val old = listOf(
      snap("a", streamUrl = "https://example.test/stream/a"),
      snap("b", streamUrl = "https://example.test/stream/b"),
      snap("c"),
    )
    val new = listOf(
      snap("a", streamUrl = "file:///offline/a.flac"),
      snap("b", streamUrl = "file:///offline/b.flac"),
      snap("x"),
      snap("c"),
    )
    val activeItem = old[1]
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertEquals(QueueRangeOp(oldStart = 0, oldEnd = 1, newStart = 0, newEnd = 1), plan.beforeActive)
    assertEquals(QueueRangeOp(oldStart = 2, oldEnd = 2, newStart = 2, newEnd = 3), plan.afterActive)

    val simulated = applyPlan(old, new, plan)
    assertEquals(listOf("a", "b", "x", "c"), simulated.map { it.id })
    assertEquals("file:///offline/a.flac", simulated[0].streamUrl)
    assertSame("Active MediaItem must remain untouched during playNext", activeItem, simulated[1])
  }

  @Test
  fun reorderAroundActivePreservesLiveItem() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("d", "b", "a", "c")
    val activeItem = old[1]
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    val simulated = applyPlan(old, new, plan)
    assertEquals(listOf("d", "b", "a", "c"), simulated.map { it.id })
    assertSame(activeItem, simulated[1])
  }

  @Test
  fun activeIndexShiftOnInsertBeforeActive() {
    val old = tracks("a", "b", "c", "d")
    val new = tracks("x", "a", "b", "c", "d")
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 4, activeOldIndex = 1, activeNewIndex = 2)
    assertTrue(plan.incremental)
    assertTrue(plan.afterActive.isNoOp)
    assertEquals(QueueRangeOp(oldStart = 0, oldEnd = 0, newStart = 0, newEnd = 1), plan.beforeActive)
  }

  @Test
  fun activeIdMismatchFallsBack() {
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
  fun changedMetadataOrAuthHeaderInUpcomingRangeTriggersAfterActiveDiff() {
    val old = tracks("a", "b", "c")
    val new = listOf(
      snap("a"),
      snap("b", authHeader = "Bearer rotated-token-b"),
      snap("c"),
    )
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 0, activeNewIndex = 0)
    assertTrue(plan.incremental)
    assertTrue(plan.beforeActive.isNoOp)
    assertEquals(QueueRangeOp(oldStart = 1, oldEnd = 2, newStart = 1, newEnd = 2), plan.afterActive)
  }

  @Test
  fun changedActiveStreamUrlAloneIsNoOpWithoutRebuildingQueue() {
    val old = tracks("a", "b", "c")
    val new = listOf(
      snap("a"),
      snap("b", streamUrl = "file:///offline/b.flac"),
      snap("c"),
    )
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertFalse(plan.activeMetadataChanged)
    assertTrue(plan.isNoOp)
  }

  @Test
  fun changedActiveMetadataOrCoverUrlFlagsInPlaceMetadataUpdate() {
    val old = tracks("a", "b", "c")
    val new = listOf(
      snap("a"),
      snap("b", coverUrl = "https://example.test/cover/b-refetched", title = "Refetched B"),
      snap("c"),
    )
    val plan = QueueDiffPlanner.plan(old, new, playerItemCount = 3, activeOldIndex = 1, activeNewIndex = 1)
    assertTrue(plan.incremental)
    assertTrue(plan.beforeActive.isNoOp)
    assertTrue(plan.afterActive.isNoOp)
    assertTrue(plan.activeMetadataChanged)
    assertFalse(plan.isNoOp)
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
  fun eachNonActiveMediaItemFieldChangeIsDetected() {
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
      assertTrue(plan.afterActive.isNoOp)
      assertEquals(QueueRangeOp(oldStart = 0, oldEnd = 1, newStart = 0, newEnd = 1), plan.beforeActive)
    }
  }

  @Test
  fun applyingPlanOperationsReconstructsNewQueueAndPreservesActiveItemIdentity() {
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
      Case(listOf("x", "a", "b", "c"), listOf("a", "b", "y", "c"), 1, 0),
      Case(listOf("a", "b", "c"), listOf("p", "q", "b", "r", "c"), 1, 2),
    )
    for (case in cases) {
      val old = case.oldIds.map(::snap)
      val new = case.newIds.map(::snap)
      val activeInstance = old[case.activeOld]
      val plan = QueueDiffPlanner.plan(
        old,
        new,
        playerItemCount = old.size,
        activeOldIndex = case.activeOld,
        activeNewIndex = case.activeNew,
      )
      assertTrue(plan.incremental)
      val simulated = applyPlan(old, new, plan)
      assertEquals(case.newIds, simulated.map { it.id })
      assertSame(activeInstance, simulated[case.activeNew])
    }
  }

  @Test
  fun genericPlanMatchesSnapshotPlanAcrossRandomizedCases() {
    data class RawTrack(
      val id: String,
      val streamUrl: String,
      val coverUrl: String,
      val title: String,
      val artist: String,
      val album: String,
      val authHeader: String,
      val extraTag: Int,
    )

    fun toSnapshot(t: RawTrack): QueueTrackSnapshot =
      QueueTrackSnapshot(
        id = t.id,
        streamUrl = t.streamUrl,
        coverUrl = t.coverUrl,
        title = t.title,
        artist = t.artist,
        album = t.album,
        authHeader = t.authHeader,
      )

    val rng = kotlin.random.Random(129)
    val pool = List(24) { i ->
      RawTrack(
        id = "t-$i",
        streamUrl = "https://example.test/stream/$i",
        coverUrl = "https://example.test/cover/$i",
        title = "Title $i",
        artist = "Artist $i",
        album = "Album ${i / 3}",
        authHeader = "Bearer tok-$i",
        extraTag = i,
      )
    }

    fun mutate(t: RawTrack): RawTrack =
      when (rng.nextInt(8)) {
        0 -> t.copy(id = "mut-${rng.nextInt(24)}")
        1 -> t.copy(streamUrl = "file:///offline/${t.id}.flac")
        2 -> t.copy(coverUrl = "https://example.test/cover/${t.id}-v2")
        3 -> t.copy(title = "${t.title} (edit)")
        4 -> t.copy(artist = "${t.artist} feat.")
        5 -> t.copy(album = "${t.album} Deluxe")
        6 -> t.copy(authHeader = "Bearer rotated-${rng.nextInt(100)}")
        else -> t.copy(extraTag = t.extraTag + 1000)
      }

    repeat(2_000) {
      val oldSize = rng.nextInt(0, 18)
      val oldRaw = List(oldSize) { pool[rng.nextInt(pool.size)] }
      val newRaw = when (rng.nextInt(5)) {
        0 -> oldRaw.toList()
        1 -> oldRaw.shuffled(rng)
        2 -> oldRaw.map { if (rng.nextInt(4) == 0) mutate(it) else it }
        3 -> (oldRaw + List(rng.nextInt(0, 5)) { pool[rng.nextInt(pool.size)] }).let { list ->
          if (list.isEmpty()) list else list.drop(rng.nextInt(0, minOf(3, list.size)))
        }
        else -> List(rng.nextInt(0, 18)) { pool[rng.nextInt(pool.size)] }
      }
      val playerItemCount = if (rng.nextInt(10) == 0) rng.nextInt(0, 20) else oldRaw.size
      val activeOldIndex = if (rng.nextInt(10) == 0) rng.nextInt(-1, oldRaw.size + 2) else if (oldRaw.isEmpty()) 0 else rng.nextInt(oldRaw.size)
      val activeNewIndex = if (rng.nextInt(10) == 0) rng.nextInt(-1, newRaw.size + 2) else if (newRaw.isEmpty()) 0 else rng.nextInt(newRaw.size)

      val expected = QueueDiffPlanner.plan(
        oldTracks = oldRaw.map(::toSnapshot),
        newTracks = newRaw.map(::toSnapshot),
        playerItemCount = playerItemCount,
        activeOldIndex = activeOldIndex,
        activeNewIndex = activeNewIndex,
      )
      val actual = QueueDiffPlanner.plan(
        oldTracks = oldRaw,
        newTracks = newRaw,
        playerItemCount = playerItemCount,
        activeOldIndex = activeOldIndex,
        activeNewIndex = activeNewIndex,
        trackId = RawTrack::id,
        sameItem = { a, b ->
          a === b ||
            (
              a.id == b.id &&
                a.streamUrl == b.streamUrl &&
                a.coverUrl == b.coverUrl &&
                a.title == b.title &&
                a.artist == b.artist &&
                a.album == b.album &&
                a.authHeader == b.authHeader
            )
        },
        sameActiveMetadata = { a, b ->
          a === b ||
            (
              a.coverUrl == b.coverUrl &&
                a.title == b.title &&
                a.artist == b.artist &&
                a.album == b.album &&
                a.authHeader == b.authHeader
            )
        },
      )
      assertEquals(expected, actual)
    }
  }
}
