package me.c137.grace

import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.lifecycle.Lifecycle
import androidx.navigation.NavHostController

data class ScreenState(
    val songs: List<Song>, val queue: List<Song>, val current: Int, val playing: Boolean,
    val favorites: Set<String>, val pins: Set<String>, val history: List<String>,
    val transfers: Map<String, String>, val syncing: Boolean, val status: String, val problem: String,
    val server: String, val gain: String, val speed: Float, val sleep: Int,
    val appearance: String = "system", val cellularLossless: Boolean = false,
    val activeGainDb: Double? = null, val lyricsOffsetMs: Int = 0, val resolvedDurationMs: Long = 0L
) {
    val song get() = queue.getOrNull(current)?.let {
        if (it.duration > 0L || resolvedDurationMs <= 0L) it else it.copy(duration = resolvedDurationMs)
    }
}

class Actions(
    val open: (String) -> Unit, val back: () -> Unit,
    val toggle: () -> Unit, val previous: () -> Unit, val go: (Int) -> Unit,
    val seek: (Long) -> Unit, val load: (List<Song>, Int) -> Unit,
    val move: (Int, Int) -> Unit, val remove: (Int) -> Unit, val next: (Song) -> Unit,
    val star: (String) -> Unit, val pin: (Song) -> Unit, val refresh: () -> Unit,
    val changeGain: (String) -> Unit, val changeSpeed: (Float) -> Unit, val sleepAfter: (Int) -> Unit,
    val clearCache: () -> Unit, val signOut: () -> Unit,
    val clearQueue: () -> Unit = {},
    val changeAppearance: (String) -> Unit = {},
    val changeCellularLossless: (Boolean) -> Unit = {},
    val shiftLyricsOffset: (Int) -> Unit = {},
    val append: (Song) -> Unit = {},
    val image: @Composable (Song, Int) -> Unit
)

@Composable
fun Route(lib: Library, p: Playback, nav: NavHostController, route: String, detail: Song?, back: () -> Unit) {
    val state = ScreenState(
        songs = lib.songs, queue = p.queue, current = p.current, playing = p.playing,
        favorites = lib.favorites, pins = lib.pins, history = lib.history,
        transfers = lib.transfers.toMap(), syncing = lib.syncing, status = lib.status, problem = p.problem,
        server = lib.api.server, gain = p.gain, speed = p.speed, sleep = p.sleep,
        appearance = lib.appearance, cellularLossless = lib.cellularLossless,
        activeGainDb = p.activeGainDb(), lyricsOffsetMs = p.lyricsOffsetMs,
        resolvedDurationMs = p.resolvedDurationMs
    )
    val actions = remember(lib, p, nav, back) {
        Actions(
            open = nav::open,
            back = back,
            toggle = p::toggle,
            previous = { p.player.seekToPrevious() },
            go = p::go,
            seek = { p.player.seekTo(it) },
            load = { songs, index -> p.load(songs, index) },
            move = p::move,
            remove = p::remove,
            next = p::next,
            star = lib::star,
            pin = lib::pin,
            refresh = lib::refresh,
            changeGain = p::changeGain,
            changeSpeed = p::changeSpeed,
            sleepAfter = p::sleepAfter,
            clearCache = p::clearCache,
            signOut = { p.releasePlayer(); lib.app.disconnect() },
            clearQueue = p::clearQueue,
            changeAppearance = lib::setAppearance,
            changeCellularLossless = lib::setCellularLossless,
            shiftLyricsOffset = p::shiftLyricsOffset,
            append = { song ->
                if (p.queue.isEmpty()) {
                    p.next(song)
                } else {
                    p.queue = p.queue + song
                    p.player.addMediaItem(p.mediaItemFor(song))
                    p.checkpoint()
                }
            },
            image = { song, width -> CoverImage(lib, song, width) }
        )
    }
    val timeProvider = remember(p) {
        @Composable { rememberPositionState(p, 1000).value }
    }
    ScreenContent(route, detail, state, actions, timeProvider) { Lyrics(lib, p) }
}

@Composable
fun ScreenContent(route: String, detail: Song?, state: ScreenState, actions: Actions,
                  time: @Composable () -> Long, lyrics: @Composable () -> Unit) {
    if (route == "Listen" || route == "Now Playing") {
        PlayerContent(state, actions, route == "Now Playing", time)
        return
    }
    val name = when {
        route.startsWith("Album") -> detail?.album ?: "Album"
        route.startsWith("Artist") -> detail?.artist ?: "Artist"
        else -> route
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Glyph(Icons.AutoMirrored.Rounded.ArrowBack, "Back", click = actions.back)
            Text(name, Modifier.weight(1f).semantics { heading() }, fontFamily = FontFamily.Serif, fontSize = 25.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (route == "Collection") {
                Glyph(Icons.Rounded.OfflinePin, "Offline") { actions.open("Offline") }
                Glyph(Icons.Rounded.Search, "Search") { actions.open("Search") }
            } else if (route == "Queue" && state.queue.isNotEmpty()) {
                TextButton(actions.clearQueue, Modifier.heightIn(min = 48.dp)) { Text("Clear queue") }
            }
        }
        Box(Modifier.weight(1f)) {
            when (route) {
                "Lyrics" -> lyrics()
                "Queue" -> QueueContent(state, actions)
                "Playback settings" -> SettingsContent(state, actions)
                else -> CollectionContent(state, actions, route, detail)
            }
        }
        Mini(state, actions)
    }
}
