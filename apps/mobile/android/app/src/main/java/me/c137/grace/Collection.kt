package me.c137.grace

import android.net.Uri
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.navigation.NavHostController
import kotlin.math.roundToInt

@Composable
fun Star(lib: Library, s: Song) {
    if (s.id in lib.favorites) Glyph(Icons.Rounded.Favorite, "Remove favorite", colors.primary) { lib.star(s.id) }
    else Glyph(Icons.Rounded.FavoriteBorder, "Favorite") { lib.star(s.id) }
}

@Composable
fun Pin(lib: Library, s: Song) {
    when {
        s.id in lib.pins -> Glyph(Icons.Rounded.CheckCircle, "Remove download", colors.tertiary) { lib.pin(s) }
        lib.transfers[s.id] == "Saving…" -> CircularProgressIndicator(Modifier.padding(12.dp).size(24.dp))
        s.id in lib.transfers -> Glyph(Icons.Rounded.Refresh, "Retry download", colors.error) { lib.pin(s) }
        else -> Glyph(Icons.Rounded.Download, "Pin offline") { lib.pin(s) }
    }
}

@Composable
private fun Choices(values: List<String>, selected: String, choose: (String) -> Unit) {
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        values.forEach { value -> FilterChip(selected == value, { choose(value) }, { Text(value) }) }
    }
}

@Composable
fun Collection(lib: Library, p: Playback, nav: NavHostController, route: String, detail: Song?) {
    var query by rememberSaveable { mutableStateOf("") }
    var tab by rememberSaveable { mutableStateOf("Songs") }
    val focus = LocalFocusManager.current
    val search = route == "Search"
    val offline = route == "Offline"
    val album = route.startsWith("Album")
    val artist = route.startsWith("Artist")
    val list = rememberLazyListState()
    val songs = remember(lib.songs, lib.pins, lib.favorites, lib.history, lib.transfers.size, query, tab, detail) {
        when {
            search -> {
                val terms = fold(query).split(' ').filter(String::isNotBlank)
                lib.songs.filter { s -> terms.all(s.key::contains) }
            }
            offline -> lib.songs.filter { it.id in lib.pins || it.id in lib.transfers }
            album -> lib.songs.filter { it.album == detail?.album && it.artist == detail.artist }
                .sortedWith(compareBy(Song::disc, Song::number))
            artist -> lib.songs.filter { it.artist == detail?.artist }.sortedBy { it.album }
            tab == "Albums" -> lib.songs.distinctBy { it.artist to it.album }.sortedBy { fold(it.album) }
            tab == "Artists" -> lib.songs.distinctBy { it.artist }.sortedBy { fold(it.artist) }
            tab == "Favorites" -> lib.songs.filter { it.id in lib.favorites }
            tab == "Recent" -> lib.history.mapNotNull(lib.index::get)
            else -> lib.songs
        }
    }
    val groups = tab == "Albums" || tab == "Artists"
    Column(Modifier.fillMaxSize().padding(horizontal = 18.dp)) {
        when {
            search -> OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth(),
                label = { Text("Songs, albums or artists") }, singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
                trailingIcon = { if (query.isNotEmpty()) Glyph(Icons.Rounded.Close, "Clear") { query = "" } })
            offline -> {
                val size = songs.filter { it.id in lib.pins }.sumOf { it.bytes } / 1048576
                Text("${lib.pins.size} saved  ·  $size MiB", color = colors.tertiary)
                Text("Downloads stay here when you clear the streaming cache.", Modifier.padding(vertical = 10.dp),
                    color = colors.onSurfaceVariant)
                TextButton({ nav.open("Collection") }) { Text("Find music to save") }
            }
            detail != null -> Row(Modifier.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Cover(lib, detail, Modifier.size(90.dp))
                Column(Modifier.padding(start = 16.dp)) {
                    if (album) TextButton({ nav.open("Artist/${Uri.encode(detail.id)}") }) { Text(detail.artist) }
                    Button({ p.load(songs, 0) }) { Text("Play ${songs.size} songs") }
                }
            }
            else -> Choices(listOf("Songs", "Albums", "Artists", "Favorites", "Recent"), tab) { tab = it }
        }
        LaunchedEffect(tab, query) { if (list.firstVisibleItemIndex >= songs.size) list.scrollToItem(0) }
        if (songs.isEmpty()) Text(if (lib.syncing) "Syncing…" else if (offline) "No downloads yet" else "No matches",
            Modifier.padding(vertical = 32.dp), color = colors.onSurfaceVariant)
        LazyColumn(state = list) {
            itemsIndexed(songs, key = { _, song -> song.id }) { index, song ->
                var expanded by rememberSaveable { mutableStateOf(false) }
                val id = Uri.encode(song.id)
                Column {
                    Row(Modifier.fillMaxWidth().clickable {
                        focus.clearFocus()
                        when (tab) {
                            "Albums" -> nav.open("Album/$id")
                            "Artists" -> nav.open("Artist/$id")
                            else -> p.load(if (offline) songs.filter { it.id in lib.pins } else songs,
                                if (offline) songs.filter { it.id in lib.pins }.indexOf(song) else index)
                        }
                    }.padding(vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
                        Cover(lib, song, Modifier.size(46.dp))
                        Spacer(Modifier.width(12.dp))
                        if (groups) {
                            Column(Modifier.weight(1f)) {
                                Text(if (tab == "Albums") song.album else song.artist, fontSize = 17.sp)
                                if (tab == "Albums") Text(song.artist, color = colors.onSurfaceVariant)
                            }
                            Icon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, null)
                        } else {
                            Titles(song, Modifier.weight(1f))
                            if (offline) Pin(lib, song) else Star(lib, song)
                            Glyph(if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.MoreHoriz, "Song actions") {
                                expanded = !expanded
                            }
                        }
                    }
                    lib.transfers[song.id]?.let { Text(it, color = colors.onSurfaceVariant) }
                    if (expanded) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                        Glyph(Icons.Rounded.Album, "Album") { nav.open("Album/$id") }
                        Glyph(Icons.Rounded.Person, "Artist") { nav.open("Artist/$id") }
                        Glyph(Icons.AutoMirrored.Rounded.PlaylistAdd, "Play next") { p.next(song); expanded = false }
                        if (offline) Star(lib, song) else Pin(lib, song)
                    }
                }
            }
        }
    }
}

@Composable
fun Queue(lib: Library, p: Playback) {
    val list = rememberLazyListState(p.current.coerceAtLeast(0))
    val haptic = LocalHapticFeedback.current
    val rowHeight = with(LocalDensity.current) { 70.dp.toPx() }
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp), state = list) {
        itemsIndexed(p.queue) { i, s ->
            var offset by remember { mutableFloatStateOf(0f) }
            val active = i == p.current
            val end = p.queue.lastIndex
            Row(Modifier.fillMaxWidth().height(70.dp).zIndex(if (offset == 0f) 0f else 1f)
                .graphicsLayer { translationY = offset }
                .background(if (active || offset != 0f) colors.surfaceVariant else colors.surface)
                .semantics {
                    customActions = buildList {
                        if (i > 0) add(CustomAccessibilityAction("Move up") { p.move(i, i - 1); true })
                        if (i < end) add(CustomAccessibilityAction("Move down") { p.move(i, i + 1); true })
                    }
                }, verticalAlignment = Alignment.CenterVertically) {
                Row(Modifier.weight(1f).clickable { p.go(i) }.padding(6.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Cover(lib, s, Modifier.size(46.dp))
                    Titles(s, Modifier.weight(1f))
                }
                if (active) Icon(Icons.Rounded.GraphicEq, "Now playing", tint = colors.primary)
                else Glyph(Icons.Rounded.Close, "Remove from queue") { p.remove(i) }
                Box(Modifier.size(48.dp).draggable(rememberDraggableState {
                    offset = (offset + it).coerceIn(-i * rowHeight, (end - i) * rowHeight)
                }, Orientation.Vertical, onDragStopped = {
                    val to = i + (offset / rowHeight).roundToInt()
                    offset = 0f
                    if (to != i) {
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        p.move(i, to)
                    }
                }), contentAlignment = Alignment.Center) { Icon(Icons.Rounded.DragHandle, "Drag to reorder") }
            }
        }
    }
}

@Composable
fun Settings(lib: Library, p: Playback) {
    var cleared by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("ReplayGain", fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("Off", "Track", "Album"), p.gain, p::changeGain)
        Text("Playback speed", fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("0.75", "1.0", "1.25", "1.5", "2.0"), p.speed.toString()) { p.changeSpeed(it.toFloat()) }
        Text("Sleep timer", fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("Off", "15 min", "30 min", "45 min", "60 min"),
            if (p.sleep == 0) "Off" else "${p.sleep} min") { p.sleepAfter(it.substringBefore(' ').toIntOrNull() ?: 0) }
        HorizontalDivider()
        Text("Streaming cache", fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Text("128 MiB maximum. Saved downloads are kept separately.", color = colors.onSurfaceVariant)
        OutlinedButton({ p.clearCache(); cleared = true }) { Text(if (cleared) "Cache cleared" else "Clear cache") }
        HorizontalDivider()
        Text(lib.api.server, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text("${lib.songs.size} songs", color = colors.onSurfaceVariant)
        OutlinedButton(lib::refresh, enabled = !lib.syncing) { Text(if (lib.syncing) "Syncing…" else "Sync now") }
        TextButton({ p.releasePlayer(); lib.app.disconnect() }) { Text("Sign out") }
    }
}
