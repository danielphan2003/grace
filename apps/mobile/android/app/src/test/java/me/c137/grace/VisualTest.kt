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

    private val routes = listOf("Library", "Now Playing", "Queue", "Lyrics", "Albums", "Songs",
        "Offline", "Memories", "Playback settings", "Track actions", "Sort", "Search", "Album", "Artist")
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
    private var removed = -1
    private var started: List<Song> = emptyList()
    private var nextSong: Song? = null
    private var sought = -1L
    private var openedRoute = ""
    private var moved: Pair<Int, Int>? = null
    private val actions = Actions({ openedRoute = it }, {}, {}, {}, { wentTo = it }, { sought = it }, { tracks, _ -> started = tracks },
        { from, to -> moved = from to to },
        { removed = it }, { nextSong = it }, {}, {}, {}, {}, {}, {}, {}, {}, image = { _, _ -> })
    private data class Frame(val route: String, val variant: Int)

    private val sampleMemories = listOf(
        Memory("mem_1", "0", "Midnight Sun", "Aoi Takahashi", 1_733_900_000_000L, "Old quarter cafe", "Warm tube amp while it rained outside", "playback"),
        Memory("mem_2", "1", "Mùa hạ còn vương trên những mái nhà", "Nguyễn Minh Anh", 1_733_800_000_000L, "Da Nang night train", null, "playback")
    )

    private fun sample(index: Int = 0, playing: Boolean = false) = ScreenState(
        songs, songs, index, playing, setOf("0", "1", "2", "3"), setOf("0", "3"), listOf("1"), emptyMap(),
        false, "", "", "https://music.example.org", "Track", 1f, 30, activeGainDb = -6.2,
        memories = sampleMemories
    )

    private fun preferences(name: String = "library") = LibraryPreferences(ui.activity.getSharedPreferences(name, 0))

    @Composable
    private fun Render(route: String = "Library", state: ScreenState = sample(), time: Long = 120000L) {
        val prefs = remember { preferences(route).apply {
            LibraryFilter.entries.firstOrNull { it.name == route }?.let { select(it) }
        } }
        val page = when (route) {
            "Now Playing", "Track actions" -> PlayerPage.Cover
            "Lyrics" -> PlayerPage.Lyrics
            "Queue" -> PlayerPage.Queue
            else -> PlayerPage.Mini
        }
        val panel = when (route) {
            "Track actions" -> Panel.Track(state.song!!)
            "Playback settings" -> Panel.Playback
            "Sort" -> Panel.Sort
            else -> null
        }
        val dest = if (route in listOf("Search", "Album", "Artist")) route else "Library"
        ScreenContent(dest, if (dest == "Album" || dest == "Artist") songs.first() else null,
            state, actions, { time }, prefs, page, panel) {
            LyricsContent(state.song!!, verses, true, true, true, { time }, 0, {}, { sought = it }, {}, {}, {})
        }
    }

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
                val index = listOf(0, 0, 1, 2)[variant]
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, if (variant == 3) 1.5f else 1f)) {
                    val activeSong = songs[index]
                    GraceTheme(variant % 2 == 0, ArtworkPalette(coverArtHue(activeSong.album, activeSong.artist, activeSong.title))) {
                        Surface(Modifier.size(if (compact) 320.dp else 412.dp,
                            if (compact) 680.dp else 860.dp).testTag("screen")) {
                            Render(route, sample(index, variant == 0), listOf(120000L, 0L, 240000L, 120000L)[variant])
                        }
                    }
                }
            }
        }
        for (route in screens) for (variant in 0..3) {
            frame = Frame(route, variant)
            ui.waitForIdle()
            val label = route.lowercase().replace(' ', '-') + "-$variant"
            output?.let { capture(File(it, "$label.png")) }
            checkLayout(route, label)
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

    private fun checkLayout(route: String, label: String) {
        val text = SemanticsMatcher.keyIsDefined(SemanticsActions.GetTextLayoutResult)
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
                if (input.text.text in listOf("Library", "Lyrics", "Up next", "Playback", "Track actions", "Sort library")) {
                    check(!result.isLineEllipsized(result.lineCount - 1)) { "$label heading ellipsized: ${input.text}" }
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
        when (route) {
            "Now Playing" -> {
                val art = ui.onNodeWithTag("album-art").getUnclippedBoundsInRoot()
                check(art.width >= 150.dp && art.height == art.width) { "$label artwork: $art" }
                ui.onNodeWithContentDescription("Playback position").assertIsDisplayed()
                ui.onNodeWithText("Up next").assertIsDisplayed()
                ui.onNodeWithContentDescription("Lyrics").assertIsDisplayed()
                ui.onNodeWithContentDescription("Shuffle").assertIsDisplayed()
                ui.onNodeWithContentDescription("Repeat off").assertIsDisplayed()
                ui.onNodeWithContentDescription("Previous track").assertIsDisplayed()
                ui.onNodeWithContentDescription("Next track").assertIsDisplayed()
                ui.onNodeWithTag("mini").assertDoesNotExist()
            }
            "Lyrics", "Queue" -> {
                val page = ui.onNodeWithTag("player-page").fetchSemanticsNode().boundsInRoot
                check(page.height == screenRect.height) { "$label full-height page: $page" }
                ui.onNodeWithContentDescription("Playback position").assertDoesNotExist()
                ui.onNodeWithContentDescription("Back to cover").assertIsDisplayed()
                if (route == "Lyrics") {
                    ui.onNodeWithText("Translation").assertIsDisplayed()
                    ui.onNodeWithText("Rōmaji").assertIsDisplayed()
                }
            }
            "Playback settings", "Track actions", "Sort" -> {
                val menu = ui.onNodeWithTag("fab-menu").fetchSemanticsNode().boundsInRoot
                check(menu.top > screenRect.top && menu.bottom < screenRect.bottom) { "$label menu: $menu" }
            }
            else -> {
                ui.onNodeWithTag("mini").assertIsDisplayed()
                ui.onNodeWithContentDescription("Playback position").assertDoesNotExist()
                ui.onNodeWithContentDescription("Next track").assertIsDisplayed()
                when (route) {
                    "Library" -> ui.onNodeWithText("Shuffle favorites").assertIsDisplayed()
                    "Songs" -> ui.onNodeWithText("Shuffle songs").assertIsDisplayed()
                    "Offline" -> ui.onNodeWithText("Shuffle offline").assertIsDisplayed()
                    "Search" -> ui.onNodeWithTag("search-field").assertIsDisplayed()
                    "Album" -> ui.onNodeWithContentDescription("Shuffle album").assertIsDisplayed()
                }
            }
        }
    }

    @Test fun libraryControlsAndSortSurviveRecreation() {
        ui.setContent { GraceTheme(false) { Surface(Modifier.fillMaxSize()) { Render() } } }
        ui.onNodeWithText("Favorites").assertIsSelected()
        ui.onNodeWithText("Shuffle favorites").assertIsDisplayed()
        ui.onNodeWithText("4 songs · 16 min").assertIsDisplayed()
        ui.onNodeWithContentDescription("Sort library").performClick()
        ui.onNodeWithText("Artist").performClick()
        ui.onNodeWithText("Songs").performClick()
        check(preferences("Library").sort == LibrarySort.Artist)
        check(preferences("Library").filter == LibraryFilter.Songs)
        ui.onNodeWithText("Shuffle songs").performClick()
        ui.onNodeWithTag("cover").assertIsDisplayed()
        check(started.toSet() == songs.toSet())
    }

    @Test fun gesturesNavigateInPlaceAndPreserveQueueIndices() {
        ui.setContent { GraceTheme(true) { Surface(Modifier.fillMaxSize()) { Render() } } }
        ui.onNodeWithTag("mini").performTouchInput { swipe(center, center - Offset(0f, 540.dp.toPx())) }
        ui.onNodeWithContentDescription("Lyrics").performClick()
        ui.onNodeWithText("Translation").assertIsDisplayed()
        ui.onNodeWithText("夜の窓に灯る明かり").performClick()
        check(sought == 0L)
        ui.onNodeWithContentDescription("Back to cover").performClick()
        ui.onNodeWithTag("album-art").performTouchInput { swipeUp() }
        val handle = ui.onNodeWithContentDescription("Reorder ${songs[1].title}, item 1 of 5")
        handle.performClick()
        ui.onNodeWithContentDescription("Move up").assertIsNotEnabled()
        ui.onNodeWithContentDescription("Move down").performClick()
        check(moved == 1 to 2)
        ui.onNodeWithContentDescription("Remove ${songs[1].title} from queue").performClick()
        check(removed == 1)
        ui.onNodeWithContentDescription("Back to cover").performClick()
        ui.onNodeWithTag("album-art").performTouchInput { swipeDown() }
        ui.onNodeWithTag("mini").assertIsDisplayed()
        check(openedRoute.isEmpty())
    }

    @Test fun searchResetsOnlyOnCommittedEdits() {
        ui.setContent { GraceTheme(true) { Surface(Modifier.size(320.dp, 340.dp)) { Render("Search") } } }
        val field = ui.onNodeWithTag("search-field")
        field.performTextInput("a")
        val list = ui.onNodeWithTag("results")
        list.performScrollToIndex(4)
        val range = list.fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange]
        check(range.value() > 0)
        field.performTextReplacement("mua")
        ui.onNodeWithText(songs[1].title).assertIsDisplayed()
        check(range.value() == 0f)
        field.performTextReplacement("夜の")
        ui.onNodeWithText(songs[2].title).assertIsDisplayed()
        ui.onNodeWithContentDescription("Clear search").performClick()
        ui.onNodeWithText("Recently played").assertIsDisplayed()
        ui.onNodeWithText(songs[1].title).assertIsDisplayed()
    }

    @OptIn(ExperimentalComposeUiApi::class)
    @Test fun androidImeDoesNotFilterUntilCompositionFinishes() {
        lateinit var input: android.view.inputmethod.InputConnection
        ui.setContent {
            InterceptPlatformTextInput(interceptor = { request, _ ->
                input = request.createInputConnection(android.view.inputmethod.EditorInfo())
                kotlinx.coroutines.awaitCancellation()
            }) {
                GraceTheme(false) { Surface(Modifier.fillMaxSize()) { Render("Search") } }
            }
        }
        ui.onNodeWithTag("search-field").performClick()
        ui.runOnIdle { input.setComposingText("夜", 1) }
        ui.onNodeWithText("Recently played").assertIsDisplayed()
        ui.onNodeWithText(songs[2].title).assertDoesNotExist()
        ui.runOnIdle { input.finishComposingText() }
        ui.onNodeWithText(songs[2].title).assertIsDisplayed()
        ui.runOnIdle {
            input.setSelection(0, 1)
            input.setComposingText("Mua", 1)
            input.setComposingText("Mùa", 1)
        }
        ui.onNodeWithText(songs[2].title).assertIsDisplayed()
        ui.runOnIdle { input.commitText("Mùa", 1) }
        ui.onNodeWithText(songs[1].title).assertIsDisplayed()
        ui.onNodeWithText(songs[2].title).assertDoesNotExist()
    }

    @Config(application = Grace::class)
    @Test fun welcomeScreenUsesDeviceApprovalWithoutAutheliaBranding() {
        val output = System.getProperty("visual")?.let { File(it).apply { mkdirs() } }
        val graceApp = ui.activity.application as Grace
        var dark by mutableStateOf(true)
        ui.setContent {
            GraceTheme(dark, ArtworkPalette(232f)) {
                Surface(Modifier.size(412.dp, 860.dp).testTag("screen")) { Welcome(graceApp) }
            }
        }
        ui.onNodeWithText("Sign in to Grace").assertIsDisplayed()
        ui.onNodeWithText("Pairing code").assertIsDisplayed()
        ui.onNodeWithText("Pair this device").assertIsDisplayed()
        ui.onNodeWithText("Sign in with browser").assertIsDisplayed()
        check(ui.onAllNodesWithText("Authelia", substring = true, ignoreCase = true).fetchSemanticsNodes().isEmpty()) {
            "Welcome screen must not surface Authelia branding"
        }
        output?.let { capture(File(it, "welcome-dark.png")) }

        dark = false
        ui.waitForIdle()
        output?.let { capture(File(it, "welcome-light.png")) }

        dark = true
        ui.waitForIdle()
        ui.onNodeWithText("Other connection options").performClick()
        ui.waitForIdle()
        ui.onNodeWithText("Bearer token (optional)").assertIsDisplayed()
        ui.onNodeWithText("Connect").assertIsDisplayed()
        output?.let { capture(File(it, "welcome-advanced-dark.png")) }

        graceApp.handle(android.net.Uri.parse("grace://pair?server=https://music.example.org&code=ABCD1234"))
        ui.waitForIdle()
        ui.onNodeWithText("Pair this device").assertIsDisplayed()
        ui.onNodeWithText("https://music.example.org").assertIsDisplayed()
        ui.onNodeWithText("Approve pairing").assertIsDisplayed()
        check(ui.onAllNodesWithText("Authelia", substring = true, ignoreCase = true).fetchSemanticsNodes().isEmpty()) {
            "Pairing approval screen must not surface Authelia branding"
        }
        output?.let { capture(File(it, "welcome-pair-dark.png")) }
    }

    @Test fun playbackAndTrackMenusStayInsideSafeArea() {
        ui.setContent {
            GraceTheme(false) {
                Surface(Modifier.size(320.dp, 640.dp)) {
                    Box(Modifier.windowInsetsPadding(WindowInsets(left = 20.dp, top = 72.dp, right = 12.dp, bottom = 26.dp))
                        .testTag("safe-area")) { Render() }
                }
            }
        }
        ui.onNodeWithContentDescription("Playback settings").performClick()
        val safe = ui.onNodeWithTag("safe-area").fetchSemanticsNode().boundsInRoot
        val menu = ui.onNodeWithTag("fab-menu").fetchSemanticsNode().boundsInRoot
        check(menu.top > safe.top && menu.left > safe.left && menu.right < safe.right && menu.bottom < safe.bottom)
        ui.onNodeWithText("ReplayGain").performClick()
        ui.onNodeWithText("Track").assertIsDisplayed()
        ui.onNodeWithText("Pair a device").performScrollTo().assertIsDisplayed()
        ui.onNodeWithContentDescription("Close menu").performClick()
        ui.onAllNodesWithContentDescription("Song actions for ", substring = true).onFirst().performClick()
        ui.onNodeWithText("Play next").performClick()
        check(nextSong == songs.first())
    }

    @Test fun scrubberSupportsTouchAccessibilityAndKeyboard() {
        ui.setContent { GraceTheme(true) { Surface(Modifier.fillMaxSize()) { Render("Now Playing") } } }
        val rail = ui.onNodeWithContentDescription("Playback position")
        rail.performTouchInput { click(percentOffset(.25f, .5f)) }
        check(sought in 59000L..61000L)
        rail.performSemanticsAction(SemanticsActions.SetProgress) { it(90000f) }
        check(sought == 90000L)
        rail.requestFocus().performKeyInput { pressKey(Key.MoveEnd) }
        check(sought == 240000L)
        rail.performKeyInput { pressKey(Key.MoveHome) }
        check(sought == 0L)
    }

    @Test fun scrubberDoesNotBounceBackOnRelease() {
        var currentMs by mutableLongStateOf(60_000L)
        var committed: Long? = null
        val song = songs.first() // 240_000L (4:00)
        ui.setContent {
            GraceTheme(true) {
                Surface(Modifier.width(360.dp)) {
                    GraceSeekBar(song, time = { currentMs }, seek = { committed = it })
                }
            }
        }
        val rail = ui.onNodeWithContentDescription("Playback position")
        // Drag from 1:00 (25%) right to 3:00 (75%) and release while player clock still lags at 1:00.
        rail.performTouchInput {
            down(percentOffset(.25f, .5f))
            moveTo(percentOffset(.75f, .5f))
            up()
        }
        ui.waitForIdle()
        val seekTarget = checkNotNull(committed) { "Expected seek commit near 180s, got null" }
        check(seekTarget in 175_000L..185_000L) {
            "Expected seek commit near 180s, got $seekTarget"
        }
        val progressAfterRelease = rail.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current
        check(progressAfterRelease >= 175_000f) {
            "Scrubber bounced back to stale position ${progressAfterRelease.toLong()}ms after release (committed=${seekTarget}ms, current=${currentMs}ms)"
        }
        // Once player clock catches up and advances, scrubber follows live time again.
        currentMs = 181_000L
        ui.waitForIdle()
        currentMs = 185_000L
        ui.waitForIdle()
        val progressAfterCatchup = rail.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current
        check(progressAfterCatchup in 184_000f..186_000f) {
            "Expected scrubber to resume tracking live clock at 185s, got ${progressAfterCatchup.toLong()}ms"
        }
    }

    @Test fun scrubberHoldSuppressesTouchMicroJitter() {
        val song = songs.first() // 240_000L
        var committed: Long? = null
        ui.setContent {
            GraceTheme(true) {
                Surface(Modifier.width(360.dp)) {
                    GraceSeekBar(song, time = { 60_000L }, seek = { committed = it })
                }
            }
        }
        val rail = ui.onNodeWithContentDescription("Playback position")
        val observed = mutableListOf<Float>()
        val center = Offset(rail.fetchSemanticsNode().size.width * 0.5f, rail.fetchSemanticsNode().size.height * 0.5f)
        val jitterPx = with(ui.density) { 1.8.dp.toPx() }
        rail.performTouchInput {
            down(center)
            // Simulate 120Hz capacitive touchscreen micro-jitter while holding stationary.
            repeat(12) { step ->
                val dx = if (step % 2 == 0) jitterPx else -jitterPx
                moveTo(Offset(center.x + dx, center.y), delayMillis = 8L)
            }
        }
        ui.waitForIdle()
        // Measure max deviation from held center during stationary jitter.
        val initial = rail.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current
        observed += initial
        rail.performTouchInput {
            moveTo(Offset(center.x + jitterPx, center.y), delayMillis = 8L)
        }
        ui.waitForIdle()
        val afterPlus = rail.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current
        rail.performTouchInput {
            moveTo(Offset(center.x - jitterPx, center.y), delayMillis = 8L)
        }
        ui.waitForIdle()
        val afterMinus = rail.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current
        rail.performTouchInput { up() }
        ui.waitForIdle()
        val swingMs = kotlin.math.abs(afterPlus - afterMinus)
        check(swingMs < 1f) {
            "Held scrubber cursor vibrated by ${swingMs.toLong()}ms (plus=${afterPlus.toLong()}ms, minus=${afterMinus.toLong()}ms, committed=$committed)"
        }
        val released = checkNotNull(committed) { "Expected release commit near held center 120000ms, got null" }
        check(kotlin.math.abs(released - 120_000L) < 1_000L) {
            "Expected release commit near held center 120000ms, got $released"
        }
    }

    @Test fun lyricsWordTapSeeksToTappedWord() {
        val verse = Verse(
            start = 10_000L,
            text = "Hello wonderful world",
            roman = "",
            translation = "",
            words = listOf(
                Word(10_000L, 12_000L, "Hello", ""),
                Word(12_000L, 14_000L, "wonderful", ""),
                Word(14_000L, 16_000L, "world", "")
            )
        )
        val annotated = verse.lyricText(null, androidx.compose.ui.graphics.Color.White)
        check(annotated.wordStartAtOffset(0) == 10_000L)
        check(annotated.wordStartAtOffset(7) == 12_000L)
        check(annotated.wordStartAtOffset(18) == 14_000L)

        var soughtMs: Long? = null
        ui.setContent {
            GraceTheme(true) {
                Surface(Modifier.size(412.dp, 860.dp)) {
                    LyricsContent(
                        song = songs.first(),
                        verses = listOf(verse),
                        roman = false,
                        translation = false,
                        background = true,
                        timeProvider = { 10_500L },
                        offsetMs = 0,
                        retry = {},
                        seek = { soughtMs = it },
                        toggleRoman = {},
                        toggleTranslation = {},
                        toggleBackground = {}
                    )
                }
            }
        }
        val lineNode = ui.onNodeWithText("Hello wonderful world")
        // Tap near the right side ("world") and verify it seeks to 14_000L, not line start 10_000L.
        lineNode.performTouchInput { click(percentOffset(0.65f, 0.5f)) }
        ui.waitForIdle()
        check(soughtMs == 14_000L) {
            "Expected tapping word 'world' to seek to 14000ms, got $soughtMs"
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
                    Render("Queue", state)
                }
            }
        }
        ui.runOnIdle { inputMode.requestInputMode(androidx.compose.ui.input.InputMode.Keyboard) }
        ui.waitForIdle()
        val reorderHandle = ui.onNodeWithContentDescription("Reorder ${songs[1].title}, item 1 of ${songs.size - 1}")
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
        check(moved == (1 to 2)) { "Expected expanded reorder handle to move (1 to 2) on DirectionDown, got $moved" }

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
                    Render("Library", state, 0L)
                }
            }
        }
        ui.waitForIdle()
        ui.onNodeWithTag("mini").assertDoesNotExist()
        ui.onNodeWithText("Browse songs").performClick()
        ui.onNodeWithText("Shuffle songs").assertIsDisplayed()
        librarySongs = emptyList()
        ui.onNodeWithText("Your library is quiet").assertIsDisplayed()
        ui.onNodeWithText("Sync library").assertIsDisplayed()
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
        ui.onNodeWithTag("mini").performTouchInput { click(percentOffset(.2f, .5f)) }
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
        val art = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)
        art.eraseColor(android.graphics.Color.BLUE)
        check(artworkHue(art, 5f) in 240f..250f)
        art.eraseColor(android.graphics.Color.GRAY)
        check(artworkHue(art, 5f) == 5f)
        for (hue in 0..355 step 5) for (dark in listOf(true, false)) {
            val mode = "$hue/$dark"
            val scheme = trackColors(dark, hue.toFloat())
            check(ratio(scheme.onPrimaryContainer, scheme.primaryContainer) >= 4.5) { "$mode transport" }
            check(ratio(scheme.onSecondaryContainer, scheme.secondaryContainer) >= 4.5) { "$mode lens" }
            check(ratio(scheme.onSurface, scheme.background) >= 12.0) { "$mode ink/ground" }
            check(ratio(scheme.onSurfaceVariant, scheme.background) >= 4.5) { "$mode quiet/ground" }
            check(ratio(scheme.onSurfaceVariant, scheme.surfaceVariant) >= 4.5) { "$mode quiet/surface" }
            check(ratio(scheme.primary, scheme.background) >= 4.5) { "$mode iris/ground" }
            check(ratio(scheme.onPrimary, scheme.primary) >= 4.5) { "$mode onPrimary/primary (selected chip)" }
            check(ratio(scheme.onSurface, scheme.surfaceVariant) >= 4.5) { "$mode onSurface/surfaceVariant (unselected chip)" }
            check(ratio(scheme.tertiary, scheme.background) >= 4.5) { "$mode pinned/ground" }
            val inactiveLyric = scheme.onSurface.copy(alpha = 0.72f).compositeOver(scheme.background)
            check(ratio(inactiveLyric, scheme.background) >= 4.5) { "$mode inactive lyric/ground" }
            val activeLyricBg = scheme.primary.copy(alpha = 0.14f).compositeOver(scheme.background)
            val activeLyricFill = scheme.onSurface.compositeOver(activeLyricBg)
            val activeLyricUnsung = scheme.onSurface.copy(alpha = 0.5f).compositeOver(activeLyricBg)
            check(ratio(activeLyricFill, activeLyricBg) >= 4.5) { "$mode active lyric fill/ground" }
            check(ratio(activeLyricUnsung, activeLyricBg) >= 3.0) { "$mode upcoming lyric/ground" }
            check(ratio(activeLyricFill, activeLyricUnsung) >= 2.5) { "$mode sung/upcoming separation" }
            val trackAlpha = if (dark) 0.5f else 0.58f
            val trackOverBg = scheme.onSurface.copy(alpha = trackAlpha).compositeOver(scheme.background)
            check(ratio(trackOverBg, scheme.background) >= 3.0) { "$mode scrubber/ground" }
            val trackOverSurface = scheme.onSurface.copy(alpha = trackAlpha).compositeOver(scheme.surfaceVariant)
            check(ratio(trackOverSurface, scheme.surfaceVariant) >= 3.0) { "$mode scrubber/surface" }
        }
    }
}
