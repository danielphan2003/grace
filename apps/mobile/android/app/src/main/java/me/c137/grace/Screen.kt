package me.c137.grace

import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.lifecycle.Lifecycle
import androidx.navigation.NavHostController

data class ScreenState(
    val songs: List<Song>, val queue: List<Song>, val current: Int, val playing: Boolean,
    val favorites: Set<String>, val pins: Set<String>, val history: List<String>,
    val transfers: Map<String, String>, val syncing: Boolean, val status: String, val problem: String,
    val server: String, val gain: String, val speed: Float, val sleep: Int
) {
    val song get() = queue.getOrNull(current)
}

class Actions(
    val open: (String) -> Unit, val back: () -> Unit,
    val toggle: () -> Unit, val previous: () -> Unit, val go: (Int) -> Unit,
    val seek: (Long) -> Unit, val load: (List<Song>, Int) -> Unit,
    val move: (Int, Int) -> Unit, val remove: (Int) -> Unit, val next: (Song) -> Unit,
    val star: (String) -> Unit, val pin: (Song) -> Unit, val refresh: () -> Unit,
    val changeGain: (String) -> Unit, val changeSpeed: (Float) -> Unit, val sleepAfter: (Int) -> Unit,
    val clearCache: () -> Unit, val signOut: () -> Unit,
    val image: @Composable (Song) -> Unit
)

@Composable
fun Route(lib: Library, p: Playback, nav: NavHostController, route: String, detail: Song?, back: () -> Unit) {
    val state = ScreenState(lib.songs, p.queue, p.current, p.playing, lib.favorites, lib.pins,
        lib.history, lib.transfers.toMap(), lib.syncing, lib.status, p.problem, lib.api.server,
        p.gain, p.speed, p.sleep)
    val actions = Actions(nav::open, back, p::toggle, { p.player.seekToPrevious() }, p::go,
        { p.player.seekTo(it) }, { songs, index -> p.load(songs, index) }, p::move, p::remove,
        p::next, lib::star, lib::pin, lib::refresh, p::changeGain, p::changeSpeed, p::sleepAfter,
        p::clearCache, { p.releasePlayer(); lib.app.disconnect() }, { CoverImage(lib, it) })
    ScreenContent(route, detail, state, actions, { position(p, 250) }) { Lyrics(lib, p) }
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
            Text(name, Modifier.weight(1f), fontFamily = FontFamily.Serif, fontSize = 25.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (route == "Collection") {
                Glyph(Icons.Rounded.OfflinePin, "Offline") { actions.open("Offline") }
                Glyph(Icons.Rounded.Search, "Search") { actions.open("Search") }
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
