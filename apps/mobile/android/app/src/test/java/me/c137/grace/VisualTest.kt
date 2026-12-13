package me.c137.grace

import android.app.Application
import android.graphics.Bitmap
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.graphics.Color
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
        Song("$i", title, artist, listOf("Grace", "Rose", "Ocean", "Gold", "Mist", "Glass")[i],
            "", 240000, 420000, "FLAC · 24 bit · 48 kHz", null, null, null, null, 1, i, 0)
    }
    private val verses = listOf(
        Verse(0, "夜の窓に灯る明かり", "yoru no mado ni tomoru akari", "Light in the midnight window", emptyList()),
        Verse(90000, "静かな針が音を紡ぐ", "shizuka na hari ga oto o tsumugu", "A quiet needle spins the melody",
            listOf(Word(90000, 120000, "静かな", ""), Word(130000, 160000, "針が音を紡ぐ", ""))),
        Verse(160000, "遠い星の余韻を聴く", "tooi hoshi no yoin o kiku", "An echo of distant stars", emptyList())
    )
    private var sought = -1L
    private val actions = Actions({}, {}, {}, {}, {}, { sought = it }, { _, _ -> }, { _, _ -> },
        {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {})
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
                val state = ScreenState(songs, if (variant == 2) songs.take(2) else songs,
                    index, variant == 0, setOf("1"), setOf("0"), listOf("1"), emptyMap(),
                    false, "", "", "https://music.example.org", "Track", 1f, 30)
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, if (variant == 3) 1.5f else 1f)) {
                    GraceTheme(variant % 2 == 0) {
                        Surface(Modifier.size(if (compact) 320.dp else 412.dp,
                            if (compact) 680.dp else 860.dp).testTag("screen")) {
                            ScreenContent(route, if (route in listOf("Album", "Artist")) songs.first() else null,
                                state, actions, { time }) {
                                LyricsContent(songs[index], verses, true, true, time, {}, {}, {}, {})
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
                if (input.text.text == "Grace") check(result.lineCount == 1) { label }
            }
        }
        for (node in ui.onAllNodes(hasClickAction()).fetchSemanticsNodes()) {
            val visible = node.touchBoundsInRoot
            if (visible.width <= 0f || visible.height <= 0f) continue
            val min = with(ui.density) { 48.dp.toPx() } - 1f
            val laidW = maxOf(visible.width, node.size.width.toFloat())
            val laidH = maxOf(visible.height, node.size.height.toFloat())
            check(laidW >= min && laidH >= min) {
                "$label target too small (${laidW}x${laidH} < $min): ${node.config}"
            }
        }
        if (route == "Listen" || route == "Now Playing") {
            val art = ui.onNodeWithTag("artwork").getUnclippedBoundsInRoot()
            val rail = ui.onNodeWithContentDescription("Playback position")
            val bounds = rail.getUnclippedBoundsInRoot()
            check(art.left == bounds.left && art.right == bounds.right && bounds.height >= 48.dp) { label }
            val title = ui.onNodeWithTag("title").getUnclippedBoundsInRoot()
            val control = if (route == "Listen") hasContentDescription("Play") or hasContentDescription("Pause")
                else hasContentDescription("Favorite") or hasContentDescription("Remove favorite")
            check(title.right <= ui.onNode(control).getUnclippedBoundsInRoot().left) { label }
            rail.performScrollTo().performTouchInput { click(percentOffset(.25f, .5f)) }
            check(sought in 59000L..61000L) { "$label: $sought" }
            ui.onNodeWithText("Queue").performScrollTo().assertIsDisplayed()
        }
        if (route == "Playback settings") {
            for (option in listOf("15", "30", "45", "60")) {
                ui.onNodeWithText(option).performScrollTo().assertIsDisplayed()
            }
            ui.onNodeWithText("Sign out").performScrollTo().assertIsDisplayed()
        }
        if (route == "Collection") ui.onNodeWithText("Recent").assertIsDisplayed()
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
        for ((mode, scheme) in listOf("dark" to darkScheme, "light" to lightScheme)) {
            check(ratio(scheme.onSurface, scheme.background) >= 12.0) { "$mode ink/ground" }
            check(ratio(scheme.onSurfaceVariant, scheme.background) >= 4.5) { "$mode quiet/ground" }
            check(ratio(scheme.onSurfaceVariant, scheme.surfaceVariant) >= 4.5) { "$mode quiet/surface" }
            check(ratio(scheme.primary, scheme.background) >= 4.5) { "$mode iris/ground" }
            check(ratio(scheme.onPrimary, scheme.primary) >= 4.5) { "$mode onPrimary/primary" }
            check(ratio(scheme.tertiary, scheme.background) >= 4.5) { "$mode pinned/ground" }
        }
    }
}
