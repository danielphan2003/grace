package me.c137.grace

import android.app.Application
import android.graphics.Bitmap
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.*
import androidx.compose.ui.test.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.unit.*
import java.io.File
import org.junit.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-xhdpi", application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class VisualTest {
    @get:Rule val ui = createAndroidComposeRule<androidx.activity.ComponentActivity>()

    private val routes = listOf("Listen", "Now Playing", "Collection", "Queue", "Lyrics",
        "Offline", "Playback settings", "Search", "Album", "Artist")
    private val songs = listOf(
        "Midnight Sun" to "Aoi Takahashi",
        "Mùa hạ còn vương trên những mái nhà" to "Nguyễn Minh Anh",
        "夜の窓に灯る明かりと遠い星の余韻" to "高橋 葵",
        "Velvet Static" to "Mirei Sato",
        "Glass Meridian" to "Project Hail",
        "Paper Lanterns" to "Orchid"
    ).mapIndexed { i, (title, artist) ->
        json(
            "id" to "$i",
            "title" to title,
            "artist" to artist,
            "album" to listOf("Grace", "Rose", "Ocean", "Gold", "Mist", "Glass")[i],
            "coverHash" to "",
            "durationMs" to 240_000L,
            "sizeBytes" to 420_000L,
            "codec" to "flac",
            "bitDepth" to 24,
            "sampleRateHz" to 48000,
            "replayGainTrackDb" to -6.2,
            "discNumber" to 1,
            "trackNumber" to i,
            "updatedAtMs" to 0L
        ).song()
    }
    private val verses = listOf(
        Verse(0, "夜の窓に灯る明かり", "yoru no mado ni tomoru akari", "Light in the midnight window", emptyList()),
        Verse(90000, "静かな針が音を紡ぐ", "shizuka na hari ga oto o tsumugu", "A quiet needle spins the melody",
            listOf(Word(90000, 120000, "静かな", ""), Word(130000, 160000, "針が音を紡ぐ", ""))),
        Verse(160000, "遠い星の余韻を聴く", "tooi hoshi no yoin o kiku", "An echo of distant stars", emptyList(), "duet"),
        Verse(200000, "(softly drifting)", "", "", emptyList(), "background")
    )
    private var wentTo = -1
    private var sought = -1L
    private var openedRoute = ""
    private var moved: Pair<Int, Int>? = null
    private val actions = Actions({ openedRoute = it }, {}, {}, {}, { wentTo = it }, { sought = it }, { _, _ -> },
        { from, to -> moved = from to to },
        {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, image = { _, _ -> })
    private data class Frame(val route: String, val variant: Int)

    @Test fun layouts() {
        val output = System.getProperty("visual")?.let { File(it).apply { mkdirs() } }
        val focus = System.getProperty("screen").orEmpty()
        val screens = routes.filter { focus.isEmpty() || it.lowercase().replace(' ', '-') == focus }
        require(screens.isNotEmpty()) { "Unknown screen: $focus" }
        var frame by mutableStateOf(Frame(screens.first(), 0))
        ui.setContent {
            key(frame) {
                val (route, variant) = frame
                val compact = variant >= 2
                val time = listOf(120000L, 0L, 240000L, 120000L)[variant]
                val index = listOf(0, 0, 1, 2)[variant]
                val queue = if (variant == 2 && route != "Queue") songs.take(2) else songs
                val dark = variant % 2 == 0
                val state = ScreenState(songs, queue,
                    index, variant == 0, setOf("1"), setOf("0"), listOf("1"), emptyMap(),
                    false, "", "", "https://music.example.org", "Track", 1f, 30,
                    appearance = if (dark) "dark" else "light", cellularLossless = false,
                    activeGainDb = -6.2, lyricsOffsetMs = if (variant == 3) -1200 else 0)
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, if (variant == 3) 1.5f else 1f)) {
                    GraceTheme(dark) {
                        Surface(Modifier.size(if (compact) 320.dp else 412.dp,
                            if (compact) 680.dp else 860.dp).testTag("screen")) {
                            ScreenContent(route, if (route in listOf("Album", "Artist")) songs.first() else null,
                                state, actions, { time }) {
                                LyricsContent(songs[index], verses, true, true, true, { time }, 0, {}, {}, {}, {}, {})
                            }
                        }
                    }
                }
            }
        }
        for (route in screens) for (variant in 0..3) {
            frame = Frame(route, variant)
            ui.waitForIdle()
            val label = route.lowercase().replace(' ', '-') + "-$variant"
            if (route == "Playback settings" && variant >= 2) {
                ui.onNodeWithTag("sleep-options").performScrollTo()
                ui.waitForIdle()
            }
            output?.let { capture(File(it, "$label.png")) }
            val index = listOf(0, 0, 1, 2)[variant]
            val queue = if (variant == 2 && route != "Queue") songs.take(2) else songs
            checkLayout(route, label, variant, index, queue.getOrNull(index + 1), index + 1, index >= queue.lastIndex)
        }
    }

    private fun capture(file: File) {
        val bounds = ui.onNodeWithTag("screen").fetchSemanticsNode().boundsInRoot
        val view = ui.activity.findViewById<android.view.View>(android.R.id.content)
        val bitmap = Bitmap.createBitmap(bounds.width.toInt(), bounds.height.toInt(), Bitmap.Config.ARGB_8888)
        ui.runOnIdle {
            val canvas = android.graphics.Canvas(bitmap)
            canvas.translate(-bounds.left, -bounds.top)
            view.draw(canvas)
        }
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
    }

    private fun checkLayout(
        route: String,
        label: String,
        variant: Int,
        currentIndex: Int,
        nextSong: Song? = null,
        expectedNextIndex: Int = -1,
        isLastInQueue: Boolean = false
    ) {
        val text = SemanticsMatcher.keyIsDefined(SemanticsActions.GetTextLayoutResult)
        val songTitles = songs.map { it.title }.toSet()
        val miniNode = ui.onAllNodesWithTag("mini").fetchSemanticsNodes().firstOrNull()
        val headings = ui.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)).fetchSemanticsNodes()
        check(headings.isNotEmpty()) { "$label missing heading() semantics" }
        for (node in ui.onAllNodes(text, useUnmergedTree = true).fetchSemanticsNodes()) {
            val results = mutableListOf<TextLayoutResult>()
            node.config[SemanticsActions.GetTextLayoutResult].action?.invoke(results)
            for (result in results) {
                val input = result.layoutInput
                val intentional = input.overflow == TextOverflow.Ellipsis && result.isLineEllipsized(result.lineCount - 1)
                val maxLine = (0 until result.lineCount).maxOf { result.getLineRight(it) - result.getLineLeft(it) }
                val clippedW = result.didOverflowWidth && maxLine - result.size.width > 1.5f
                val clippedH = result.didOverflowHeight && result.getLineBottom(result.lineCount - 1) - result.size.height > 1.5f
                check((!clippedW && !clippedH) || intentional) {
                    "$label overflow(w=${result.size.width}/$maxLine,h=${result.size.height},lines=${result.lineCount}): ${input.text}"
                }
                val headers = setOf("Grace", "Now Playing", "Collection", "Queue", "Lyrics", "Offline", "Playback settings")
                if (input.text.text in headers) {
                    check(!result.isLineEllipsized(result.lineCount - 1)) { "$label header ellipsized: ${input.text}" }
                    if (input.text.text == "Grace") check(result.lineCount == 1) { label }
                }
                if ((route == "Collection" || route == "Queue") && input.text.text in songTitles &&
                    (miniNode == null || node.boundsInRoot.bottom <= miniNode.boundsInRoot.top + 1f)) {
                    val last = result.lineCount - 1
                    val visibleChars = if (!result.isLineEllipsized(last)) {
                        input.text.length
                    } else {
                        val y = (result.getLineTop(last) + result.getLineBottom(last)) / 2f
                        val x = (result.getLineRight(last) - 1f).coerceAtLeast(0f)
                        result.getOffsetForPosition(Offset(x, y))
                    }
                    check(visibleChars >= 12) {
                        "$label severe title truncation ($visibleChars visible chars): ${input.text}"
                    }
                }
            }
        }
        val screenRect = ui.onNodeWithTag("screen").fetchSemanticsNode().boundsInRoot
        fun hasVerticalScrollAncestor(node: SemanticsNode): SemanticsNode? {
            var cur = node.parent
            while (cur != null) {
                if (SemanticsProperties.VerticalScrollAxisRange in cur.config) return cur
                cur = cur.parent
            }
            return null
        }
        fun hasHorizontalScrollAncestor(node: SemanticsNode): SemanticsNode? {
            var cur = node.parent
            while (cur != null) {
                if (SemanticsProperties.HorizontalScrollAxisRange in cur.config) return cur
                cur = cur.parent
            }
            return null
        }
        for (node in ui.onAllNodes(hasClickAction()).fetchSemanticsNodes()) {
            val exposed = node.touchBoundsInRoot.intersect(screenRect)
            if (exposed.width <= 0f || exposed.height <= 0f) continue
            val min = with(ui.density) { 48.dp.toPx() } - 1f
            val vScroll = hasVerticalScrollAncestor(node)
            val hScroll = hasHorizontalScrollAncestor(node)
            val vEdgeClipped = vScroll != null && node.size.height.toFloat() >= min &&
                (node.boundsInRoot.top <= vScroll.boundsInRoot.top + 1f ||
                    node.boundsInRoot.bottom >= vScroll.boundsInRoot.bottom - 1f)
            val hEdgeClipped = hScroll != null && node.size.width.toFloat() >= min &&
                (node.boundsInRoot.left <= hScroll.boundsInRoot.left + 1f ||
                    node.boundsInRoot.right >= hScroll.boundsInRoot.right - 1f)
            check((hEdgeClipped || exposed.width >= min) && (vEdgeClipped || exposed.height >= min)) {
                "$label target too small (${exposed.width}x${exposed.height} < $min): ${node.config}"
            }
        }
        if (route == "Listen" || route == "Now Playing") {
            val screen = ui.onNodeWithTag("screen").getUnclippedBoundsInRoot()
            fun assertInViewport(node: SemanticsNodeInteraction, desc: String) {
                val b = node.getUnclippedBoundsInRoot()
                check(b.top >= screen.top && b.bottom <= screen.bottom && b.left >= screen.left && b.right <= screen.right) {
                    "$label $desc outside initial viewport ($b not in $screen)"
                }
            }
            val art = ui.onNodeWithTag("artwork").getUnclippedBoundsInRoot()
            val rail = ui.onNodeWithContentDescription("Playback position")
            val bounds = rail.getUnclippedBoundsInRoot()
            check(art.left == bounds.left && art.right == bounds.right && bounds.height >= 48.dp) { label }
            val title = ui.onNodeWithTag("title").getUnclippedBoundsInRoot()
            val control = if (route == "Listen") hasContentDescription("Play") or hasContentDescription("Pause")
                else hasContentDescription("Favorite") or hasContentDescription("Remove favorite")
            check(title.right <= ui.onNode(control).getUnclippedBoundsInRoot().left) { label }
            assertInViewport(ui.onNode(hasContentDescription("Play") or hasContentDescription("Pause")), "play")
            assertInViewport(rail, "seekbar")
            if (route == "Now Playing") {
                val titleTextNode = ui.onNode(
                    hasAnyAncestor(hasTestTag("title")) and
                        SemanticsMatcher.keyIsDefined(SemanticsActions.GetTextLayoutResult),
                    useUnmergedTree = true
                ).fetchSemanticsNode()
                val titleResults = mutableListOf<TextLayoutResult>()
                titleTextNode.config[SemanticsActions.GetTextLayoutResult].action?.invoke(titleResults)
                val titleResult = titleResults.first()
                check(titleResult.layoutInput.text.text == songs[currentIndex].title) {
                    "$label Now Playing title mismatch: ${titleResult.layoutInput.text.text}"
                }
                val titleMaxLine = (0 until titleResult.lineCount).maxOf {
                    titleResult.getLineRight(it) - titleResult.getLineLeft(it)
                }
                val titleClippedW = titleResult.didOverflowWidth && titleMaxLine - titleResult.size.width > 1.5f
                val titleClippedH = titleResult.didOverflowHeight &&
                    titleResult.getLineBottom(titleResult.lineCount - 1) - titleResult.size.height > 1.5f
                check(!titleResult.isLineEllipsized(titleResult.lineCount - 1) &&
                    !titleClippedW && !titleClippedH) {
                    "$label Now Playing title truncated or overflowed (w=${titleResult.size.width}/$titleMaxLine,h=${titleResult.size.height}): ${titleResult.layoutInput.text}"
                }
                assertInViewport(ui.onNode(hasContentDescription("Pin offline") or hasContentDescription("Remove download")), "pin")
                assertInViewport(ui.onNodeWithContentDescription("Previous"), "previous")
                val nextButton = ui.onNodeWithContentDescription("Next")
                assertInViewport(nextButton, "next")
                if (isLastInQueue) nextButton.assertIsNotEnabled() else nextButton.assertIsEnabled()
                val settingsNodes = ui.onAllNodesWithContentDescription("Playback settings").fetchSemanticsNodes()
                check(settingsNodes.size == 1) { "$label expected 1 Playback settings button, got ${settingsNodes.size}" }
                assertInViewport(ui.onNodeWithContentDescription("Playback settings"), "playback settings")
                val queueNodes = ui.onAllNodesWithContentDescription("Queue").fetchSemanticsNodes()
                check(queueNodes.size == 1) { "$label expected 1 Queue transport button, got ${queueNodes.size}" }
                assertInViewport(ui.onNodeWithContentDescription("Queue"), "queue transport")
            }
            sought = -1L
            rail.performTouchInput { click(percentOffset(.25f, .5f)) }
            check(sought in 59000L..61000L) { "$label: $sought" }
            rail.performSemanticsAction(SemanticsActions.SetProgress) { it(90000f) }
            check(sought == 90000L) { "$label accessibility seek: $sought" }
            rail.requestFocus().performKeyInput { pressKey(Key.MoveEnd) }
            check(sought == 240000L) { "$label keyboard end: $sought" }
            rail.performKeyInput { pressKey(Key.MoveHome) }
            check(sought == 0L) { "$label keyboard home: $sought" }
            ui.onNodeWithText("Queue").performScrollTo().assertIsDisplayed()
            if (route == "Listen" && nextSong != null) {
                val nextSleeve = ui.onNodeWithContentDescription("Play next: ${nextSong.title}")
                nextSleeve.assertIsDisplayed()
                val nextExposed = nextSleeve.fetchSemanticsNode().boundsInRoot.intersect(screenRect)
                val min = with(ui.density) { 48.dp.toPx() } - 1f
                check(nextExposed.width >= min && nextExposed.height >= min) {
                    "$label next sleeve exposed bounds too small (${nextExposed.width}x${nextExposed.height} < $min)"
                }
                check(nextSleeve.fetchSemanticsNode().config.getOrNull(SemanticsActions.OnClick)?.label == "Play next: ${nextSong.title}") {
                    "$label next sleeve missing Play next click label"
                }
                wentTo = -1
                nextSleeve.performTouchInput { click() }
                ui.waitForIdle()
                check(wentTo == expectedNextIndex) {
                    "$label tapping next sleeve went to $wentTo, expected $expectedNextIndex"
                }
            }
        }
        if (miniNode != null) {
            val miniNext = ui.onNodeWithContentDescription("Next")
            if (isLastInQueue) miniNext.assertIsNotEnabled() else miniNext.assertIsEnabled()
        }
        if (route == "Playback settings") {
            ui.onNodeWithText("Sleep timer (min)").assertExists()
            ui.onNodeWithTag("sleep-options").performScrollTo()
            val viewport = ui.onNodeWithTag("settings-scroll").getUnclippedBoundsInRoot()
            for (option in listOf("Off", "15", "30", "45", "60", "End")) {
                val button = ui.onNode(hasText(option) and hasAnyAncestor(hasTestTag("sleep-options")))
                button.assertIsDisplayed()
                val bounds = button.getUnclippedBoundsInRoot()
                check(bounds.left >= viewport.left && bounds.right <= viewport.right &&
                    bounds.top >= viewport.top && bounds.bottom <= viewport.bottom) {
                    "$label sleep option $option clipped ($bounds outside $viewport)"
                }
            }
            if (variant == 3) {
                val offsetPill = ui.onNodeWithText("-1200 ms")
                offsetPill.performScrollTo().assertIsDisplayed()
                val offsetBounds = offsetPill.getUnclippedBoundsInRoot()
                check(offsetBounds.left >= viewport.left && offsetBounds.right <= viewport.right &&
                    offsetBounds.top >= viewport.top && offsetBounds.bottom <= viewport.bottom) {
                    "$label lyrics offset pill '-1200 ms' clipped ($offsetBounds outside $viewport)"
                }
                ui.onNodeWithContentDescription("Shift lyrics earlier 100 ms").assertExists()
                ui.onNodeWithContentDescription("Reset lyrics timing offset, currently -1200 ms").assertExists()
                ui.onNodeWithContentDescription("Shift lyrics later 100 ms").assertExists()
            }
            if (miniNode != null) {
                val settingsBounds = ui.onNodeWithTag("settings-scroll").fetchSemanticsNode().boundsInRoot
                check(settingsBounds.bottom <= miniNode.boundsInRoot.top + 1f) {
                    "$label Mini overlaps Settings viewport (${settingsBounds.bottom} > ${miniNode.boundsInRoot.top})"
                }
            }
            ui.onNodeWithText("Sign out").performScrollTo().assertIsDisplayed()
            if (miniNode != null) {
                val signOutBounds = ui.onNodeWithText("Sign out").fetchSemanticsNode().boundsInRoot
                check(signOutBounds.bottom <= miniNode.boundsInRoot.top + 1f) {
                    "$label Sign out obscured by Mini (${signOutBounds.bottom} > ${miniNode.boundsInRoot.top})"
                }
            }
        }
        fun assertWrappedChipVerticalGap(nodes: List<SemanticsNode>, minGapDp: Dp, groupName: String) {
            check(nodes.isNotEmpty()) { "$label $groupName missing chip pill nodes" }
            val sorted = nodes.sortedWith(compareBy({ it.boundsInRoot.top }, { it.boundsInRoot.left }))
            val rows = mutableListOf<MutableList<SemanticsNode>>()
            for (node in sorted) {
                val lastRow = rows.lastOrNull()
                if (lastRow == null || node.boundsInRoot.top >= lastRow.maxOf { it.boundsInRoot.bottom } - 1f) {
                    rows += mutableListOf(node)
                } else {
                    lastRow += node
                }
            }
            check(rows.size >= 2) { "$label $groupName expected wrapped rows at 150% font scale, got ${rows.size}" }
            val minGapPx = with(ui.density) { minGapDp.toPx() }
            for (r in 0 until rows.lastIndex) {
                val prevBottom = rows[r].maxOf { it.boundsInRoot.bottom }
                val nextTop = rows[r + 1].minOf { it.boundsInRoot.top }
                val gap = nextTop - prevBottom
                check(gap >= minGapPx) {
                    "$label $groupName row $r->$ {r + 1} painted gap $gap px < $minGapPx px ($minGapDp)"
                }
            }
        }
        if (route == "Lyrics") {
            val screen = ui.onNodeWithTag("screen").getUnclippedBoundsInRoot()
            for (chipLabel in listOf("Romanization", "Translation", "Background")) {
                val chip = ui.onNodeWithText(chipLabel)
                chip.assertIsDisplayed()
                val b = chip.getUnclippedBoundsInRoot()
                check(b.left >= screen.left && b.right <= screen.right && b.top >= screen.top && b.bottom <= screen.bottom) {
                    "$label chip '$chipLabel' clipped outside viewport ($b not in $screen)"
                }
            }
            if (variant == 3) {
                assertWrappedChipVerticalGap(
                    ui.onAllNodesWithTag("lyrics-chip-pill", useUnmergedTree = true).fetchSemanticsNodes(),
                    4.dp,
                    "Lyrics chips"
                )
            }
        }
        if (route == "Collection") {
            if (variant == 3) {
                assertWrappedChipVerticalGap(
                    ui.onAllNodesWithTag("tab-chip-pill", useUnmergedTree = true).fetchSemanticsNodes(),
                    4.dp,
                    "Collection tabs"
                )
            }
            ui.onNodeWithText("Recent").assertIsDisplayed()
            val activeRows = ui.onAllNodes(
                SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Now playing")
            ).fetchSemanticsNodes()
            check(activeRows.size == 1) { "$label expected 1 Now playing row, got ${activeRows.size}" }
            val favNodes = ui.onAllNodes(
                hasContentDescription("Favorite") or hasContentDescription("Remove favorite")
            ).fetchSemanticsNodes()
            check(favNodes.isEmpty()) { "$label expected zero inline Favorite buttons, got ${favNodes.size}" }
            val durations = ui.onAllNodesWithText("4:00").fetchSemanticsNodes()
            check(durations.isNotEmpty()) { "$label expected visible duration text '4:00'" }
            val firstSong = songs.first()
            ui.onNodeWithContentDescription("Song actions for ${firstSong.title}, ${firstSong.artist}").assertIsDisplayed()
            ui.onAllNodesWithContentDescription("Song actions for ", substring = true).onFirst().performClick()
            ui.waitForIdle()
            for (actionLabel in listOf("Play next", "Add to queue", "Go to album", "Go to artist")) {
                ui.onNodeWithText(actionLabel).assertIsDisplayed()
            }
            ui.onNodeWithText("Play next").performClick()
            ui.waitForIdle()
        }
        if (route == "Queue") {
            val activePlayRow = ui.onNode(
                hasClickAction() and
                    SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Now playing") and
                    SemanticsMatcher.keyIsDefined(SemanticsActions.CustomActions)
            )
            activePlayRow.assertIsDisplayed()
            val customActions = activePlayRow.fetchSemanticsNode().config[SemanticsActions.CustomActions]
            val labels = customActions.map { it.label }
            check(labels.any { it.startsWith("Move ") && (it.endsWith(" up") || it.endsWith(" down")) }) {
                "$label active queue item missing Move <title> up/down customActions: $labels"
            }
            val activeSong = songs[currentIndex]
            val reorderHandle = ui.onNodeWithContentDescription("Reorder ${activeSong.title}, item ${currentIndex + 1} of ${songs.size}")
            reorderHandle.assertIsDisplayed()
            check(reorderHandle.fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription) == "Collapsed") {
                "$label reorder handle should start Collapsed"
            }
            // Keyboard focus & escape gating are verified in queueReorderKeyboardNavigation()
            reorderHandle.performClick()
            ui.waitForIdle()
            check(reorderHandle.fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription) == "Expanded") {
                "$label reorder handle should report Expanded after click"
            }
            if (currentIndex == 0) ui.onNodeWithText("Move up").assertIsDisplayed().assertIsNotEnabled()
            else ui.onNodeWithText("Move up").assertIsDisplayed().assertIsEnabled()
            ui.onNodeWithText("Move down").assertIsDisplayed().assertIsEnabled()
            reorderHandle.performClick()
            ui.waitForIdle()
        }
    }

    @Test
    fun queueReorderKeyboardNavigation() {
        androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        moved = null
        val state = ScreenState(
            songs = songs,
            queue = songs,
            current = 0,
            playing = false,
            favorites = emptySet(),
            pins = emptySet(),
            history = emptyList(),
            transfers = emptyMap(),
            syncing = false,
            status = "",
            problem = "",
            server = "https://music.example.org",
            gain = "Track",
            speed = 1f,
            sleep = 0
        )
        lateinit var inputMode: androidx.compose.ui.input.InputModeManager
        ui.setContent {
            inputMode = LocalInputModeManager.current
            GraceTheme(false) {
                Surface(Modifier.size(412.dp, 860.dp)) {
                    ScreenContent("Queue", null, state, actions, { 0L }) {}
                }
            }
        }
        ui.runOnIdle { inputMode.requestInputMode(androidx.compose.ui.input.InputMode.Keyboard) }
        ui.waitForIdle()
        val reorderHandle = ui.onNodeWithContentDescription("Reorder ${songs[0].title}, item 1 of ${songs.size}")
        reorderHandle.assertIsDisplayed()
        reorderHandle.requestFocus()
        ui.waitForIdle()
        reorderHandle.assertIsFocused()
        moved = null
        reorderHandle.performKeyInput { pressKey(Key.DirectionDown) }
        ui.waitForIdle()
        check(moved == null) { "Collapsed reorder handle must not intercept DirectionDown, moved=$moved" }
        reorderHandle.assertIsNotFocused()

        reorderHandle.requestFocus()
        ui.waitForIdle()
        reorderHandle.assertIsFocused()
        reorderHandle.performKeyInput { pressKey(Key.Enter) }
        ui.waitForIdle()
        check(reorderHandle.fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription) == "Expanded") {
            "Expected reorder handle to expand on Enter"
        }
        reorderHandle.requestFocus()
        ui.waitForIdle()
        reorderHandle.assertIsFocused()
        moved = null
        reorderHandle.performKeyInput { pressKey(Key.DirectionDown) }
        ui.waitForIdle()
        check(moved == (0 to 1)) { "Expected expanded reorder handle to move (0 to 1) on DirectionDown, got $moved" }

        reorderHandle.performKeyInput { pressKey(Key.Escape) }
        ui.waitForIdle()
        check(reorderHandle.fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription) == "Collapsed") {
            "Expected Escape to collapse reorder handle"
        }
    }

    @Test
    fun emptyQueueAndUnknownDuration() {
        var librarySongs by mutableStateOf(songs)
        var queueSongs by mutableStateOf(emptyList<Song>())
        var currentIndex by mutableIntStateOf(-1)
        openedRoute = ""
        sought = -1L
        ui.setContent {
            val state = ScreenState(
                songs = librarySongs,
                queue = queueSongs,
                current = currentIndex,
                playing = false,
                favorites = emptySet(),
                pins = emptySet(),
                history = emptyList(),
                transfers = emptyMap(),
                syncing = false,
                status = "",
                problem = "",
                server = "https://music.example.org",
                gain = "Track",
                speed = 1f,
                sleep = 0
            )
            GraceTheme(false) {
                Surface(Modifier.size(412.dp, 860.dp)) {
                    ScreenContent("Listen", null, state, actions, { 0L }) {}
                }
            }
        }
        ui.waitForIdle()
        ui.onNodeWithText("Queue is empty").assertIsDisplayed()
        ui.onNodeWithText("Browse collection").performClick()
        check(openedRoute == "Collection") { "Expected Browse collection to open Collection, got $openedRoute" }

        check(durationLabel(0L) == "--:--") { "Expected durationLabel(0L) == '--:--'" }
        check(durationLabel(-500L) == "--:--") { "Expected durationLabel(-500L) == '--:--'" }
        check(durationLabel(240_000L) == "4:00") { "Expected durationLabel(240_000L) == '4:00'" }
        check(clock(0L) == "0:00") { "Expected clock(0L) == '0:00'" }

        librarySongs = emptyList()
        ui.waitForIdle()
        ui.onNodeWithText("Your library is quiet").assertIsDisplayed()
        ui.onNodeWithText("Sync library").assertIsDisplayed()
        openedRoute = ""
        ui.onNodeWithText("Playback settings").assertIsDisplayed().assertHasClickAction().performClick()
        check(openedRoute == "Playback settings") {
            "Expected empty library Playback settings button to open 'Playback settings', got '$openedRoute'"
        }
        openedRoute = ""
        ui.onNodeWithContentDescription("Playback settings").assertIsDisplayed().assertHasClickAction().performClick()
        check(openedRoute == "Playback settings") {
            "Expected empty library Playback settings glyph to open 'Playback settings', got '$openedRoute'"
        }

        val unknownDurationSong = json(
            "id" to "u0",
            "title" to "Live Stream",
            "artist" to "Unknown Artist",
            "album" to "Live",
            "coverHash" to "",
            "durationMs" to 0L,
            "sizeBytes" to 0L,
            "codec" to "flac",
            "bitDepth" to 16,
            "sampleRateHz" to 44100,
            "discNumber" to 1,
            "trackNumber" to 1,
            "updatedAtMs" to 0L
        ).song()
        librarySongs = listOf(unknownDurationSong)
        queueSongs = listOf(unknownDurationSong)
        currentIndex = 0
        ui.waitForIdle()
        check(ui.onAllNodesWithText("--:--").fetchSemanticsNodes().size == 2) {
            "Expected '--:--' placeholders for unknown duration"
        }
        val rail = ui.onNodeWithContentDescription("Playback position")
        rail.assertIsNotEnabled()
        rail.performTouchInput { click(percentOffset(0.5f, 0.5f)) }
        check(sought == -1L) { "Expected seek to stay disabled for unknown duration, got $sought" }
    }

    @Test
    fun contrastInvariants() {
        fun lum(c: Color): Double {
            fun ch(v: Float) = if (v <= 0.03928f) v / 12.92 else Math.pow((v + 0.055) / 1.055, 2.4)
            return 0.2126 * ch(c.red) + 0.7152 * ch(c.green) + 0.0722 * ch(c.blue)
        }
        fun ratio(a: Color, b: Color): Double {
            val la = lum(a)
            val lb = lum(b)
            return (maxOf(la, lb) + 0.05) / (minOf(la, lb) + 0.05)
        }
        lateinit var darkScheme: androidx.compose.material3.ColorScheme
        lateinit var lightScheme: androidx.compose.material3.ColorScheme
        ui.setContent {
            GraceTheme(true) { darkScheme = colors }
            GraceTheme(false) { lightScheme = colors }
        }
        ui.waitForIdle()
        check(darkScheme.background == Color(0xFF000000)) { "dark background" }
        check(darkScheme.surfaceVariant == Color(0xFF191A21)) { "dark surfaceVariant" }
        check(darkScheme.onSurface == Color(0xFFF5F3FA)) { "dark onSurface" }
        check(darkScheme.onSurfaceVariant == Color(0xFFABAAB8)) { "dark onSurfaceVariant" }
        check(darkScheme.primary == Color(0xFFB4C3FF)) { "dark primary" }
        check(darkScheme.tertiary == Color(0xFF89D9C5)) { "dark tertiary" }
        check(darkScheme.secondaryContainer == Color(0xFF191A21)) { "dark secondaryContainer" }
        check(darkScheme.onSecondaryContainer == Color(0xFFF5F3FA)) { "dark onSecondaryContainer" }
        check(lightScheme.background == Color(0xFFF7F8FF)) { "light background" }
        check(lightScheme.surfaceVariant == Color(0xFFE8EAF4)) { "light surfaceVariant" }
        check(lightScheme.onSurface == Color(0xFF151622)) { "light onSurface" }
        check(lightScheme.onSurfaceVariant == Color(0xFF606176)) { "light onSurfaceVariant" }
        check(lightScheme.primary == Color(0xFF384FAD)) { "light primary" }
        check(lightScheme.tertiary == Color(0xFF176E60)) { "light tertiary" }
        check(lightScheme.secondaryContainer == Color(0xFFE8EAF4)) { "light secondaryContainer" }
        check(lightScheme.onSecondaryContainer == Color(0xFF151622)) { "light onSecondaryContainer" }
        for ((mode, scheme) in listOf("dark" to darkScheme, "light" to lightScheme)) {
            check(ratio(scheme.onSurface, scheme.background) >= 12.0) { "$mode ink/ground" }
            check(ratio(scheme.onSurfaceVariant, scheme.background) >= 4.5) { "$mode quiet/ground" }
            check(ratio(scheme.onSurfaceVariant, scheme.surfaceVariant) >= 4.5) { "$mode quiet/surface" }
            check(ratio(scheme.primary, scheme.background) >= 4.5) { "$mode iris/ground" }
            check(ratio(scheme.onPrimary, scheme.primary) >= 4.5) { "$mode onPrimary/primary (selected chip)" }
            check(ratio(scheme.onSurface, scheme.surfaceVariant) >= 4.5) { "$mode onSurface/surfaceVariant (unselected chip)" }
            check(ratio(scheme.tertiary, scheme.background) >= 4.5) { "$mode pinned/ground" }
            val inactiveLyric = scheme.onSurface.copy(alpha = 0.72f).compositeOver(scheme.background)
            check(ratio(inactiveLyric, scheme.background) >= 4.5) { "$mode inactive lyric/ground" }
            val trackAlpha = if (mode == "dark") 0.38f else 0.48f
            val trackOverBg = scheme.onSurface.copy(alpha = trackAlpha).compositeOver(scheme.background)
            check(ratio(trackOverBg, scheme.background) >= 3.0) { "$mode scrubber/ground" }
            val trackOverSurface = scheme.onSurface.copy(alpha = trackAlpha).compositeOver(scheme.surfaceVariant)
            check(ratio(trackOverSurface, scheme.surfaceVariant) >= 3.0) { "$mode scrubber/surface" }
        }
    }
}
