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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import kotlin.math.roundToInt

@Composable
fun Star(state: ScreenState, actions: Actions, s: Song) {
    if (s.id in state.favorites) Glyph(Icons.Rounded.Favorite, "Remove favorite", colors.primary) { actions.star(s.id) }
    else Glyph(Icons.Rounded.FavoriteBorder, "Favorite") { actions.star(s.id) }
}

@Composable
fun Pin(state: ScreenState, actions: Actions, s: Song) {
    when {
        s.id in state.pins -> Glyph(Icons.Rounded.CheckCircle, "Remove download", colors.tertiary) { actions.pin(s) }
        state.transfers[s.id] == "Saving…" -> CircularProgressIndicator(Modifier.padding(12.dp).size(24.dp))
        s.id in state.transfers -> Glyph(Icons.Rounded.Refresh, "Retry download", colors.error) { actions.pin(s) }
        else -> Glyph(Icons.Rounded.Download, "Pin offline") { actions.pin(s) }
    }
}

@Composable
private fun Choices(values: List<String>, selected: String, choose: (String) -> Unit) {
    val measure = rememberTextMeasurer()
    val style = LocalTextStyle.current.copy(fontSize = 14.sp)
    val density = LocalDensity.current
    val widths = values.map { value ->
        with(density) { maxOf(48.dp, measure.measure(value, style, softWrap = false, maxLines = 1).size.width.toDp() + 20.dp) }
    }
    BoxWithConstraints(Modifier.fillMaxWidth().selectableGroup()) {
        val gap = 4.dp
        val total = widths.fold(0.dp, Dp::plus) + gap * (values.size - 1)
        val columns = if (total <= maxWidth) values.size else
            minOf((values.size + 1) / 2, ((maxWidth + gap) / (widths.max() + gap)).toInt().coerceAtLeast(1))
        Column(verticalArrangement = Arrangement.spacedBy(gap)) {
            values.chunked(columns).forEach { row ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
                    row.forEach { value ->
                        val active = value == selected
                        val weight = if (columns == values.size) widths[values.indexOf(value)].value else 1f
                        Box(Modifier.weight(weight).heightIn(min = 48.dp)
                            .clip(androidx.compose.foundation.shape.RoundedCornerShape(12.dp))
                            .background(if (active) colors.primary else colors.surfaceVariant)
                            .selectable(active, role = Role.RadioButton) { choose(value) }
                            .padding(horizontal = 6.dp, vertical = 4.dp), contentAlignment = Alignment.Center) {
                            Text(value, color = if (active) colors.onPrimary else colors.onSurface, style = style,
                                maxLines = 1, softWrap = false)
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun CollectionContent(state: ScreenState, actions: Actions, route: String, detail: Song?) {
    var query by rememberSaveable { mutableStateOf("") }
    var tab by rememberSaveable { mutableStateOf("Songs") }
    val focus = LocalFocusManager.current
    val search = route == "Search"
    val offline = route == "Offline"
    val album = route.startsWith("Album")
    val artist = route.startsWith("Artist")
    val list = rememberLazyListState()
    val songs = remember(state.songs, state.pins, state.favorites, state.history, state.transfers.size, query, tab, detail) {
        when {
            search -> {
                val terms = fold(query).split(' ').filter(String::isNotBlank)
                state.songs.filter { s -> terms.all(s.key::contains) }
            }
            offline -> state.songs.filter { it.id in state.pins || it.id in state.transfers }
            album -> state.songs.filter { it.album == detail?.album && it.artist == detail.artist }
                .sortedWith(compareBy(Song::disc, Song::number))
            artist -> state.songs.filter { it.artist == detail?.artist }.sortedBy { it.album }
            tab == "Albums" -> state.songs.distinctBy { it.artist to it.album }.sortedBy { fold(it.album) }
            tab == "Artists" -> state.songs.distinctBy { it.artist }.sortedBy { fold(it.artist) }
            tab == "Favorites" -> state.songs.filter { it.id in state.favorites }
            tab == "Recent" -> state.history.mapNotNull(state.songs.associateBy { it.id }::get)
            else -> state.songs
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
                val size = songs.filter { it.id in state.pins }.sumOf { it.bytes }
                Text("${state.pins.size} saved  ·  ${if (size in 1..1048575L) "< 1" else size / 1048576} MiB", color = colors.tertiary)
                Text("Downloads stay here when you clear the streaming cache.", Modifier.padding(vertical = 10.dp),
                    color = colors.onSurfaceVariant)
                TextButton({ actions.open("Collection") }) { Text("Find music to save") }
            }
            detail != null -> Row(Modifier.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Cover(actions, detail, Modifier.size(90.dp))
                Column(Modifier.padding(start = 16.dp)) {
                    if (album) TextButton({ actions.open("Artist/${Uri.encode(detail.id)}") }) { Text(detail.artist) }
                    Button({ actions.load(songs, 0) }) { Text("Play ${songs.size} songs") }
                }
            }
            else -> Choices(listOf("Songs", "Albums", "Artists", "Favorites", "Recent"), tab) { tab = it }
        }
        LaunchedEffect(tab, query) { if (list.firstVisibleItemIndex >= songs.size) list.scrollToItem(0) }
        if (songs.isEmpty()) Text(if (state.syncing) "Syncing…" else if (offline) "No downloads yet" else "No matches",
            Modifier.padding(vertical = 32.dp), color = colors.onSurfaceVariant)
        LazyColumn(state = list, contentPadding = PaddingValues(bottom = 24.dp)) {
            itemsIndexed(songs, key = { _, song -> song.id }) { index, song ->
                var expanded by rememberSaveable { mutableStateOf(false) }
                val id = Uri.encode(song.id)
                Column {
                    Row(Modifier.fillMaxWidth().clickable {
                        focus.clearFocus()
                        when (tab) {
                            "Albums" -> actions.open("Album/$id")
                            "Artists" -> actions.open("Artist/$id")
                            else -> actions.load(if (offline) songs.filter { it.id in state.pins } else songs,
                                if (offline) songs.filter { it.id in state.pins }.indexOf(song) else index)
                        }
                    }.padding(vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
                        Cover(actions, song, Modifier.size(46.dp))
                        Spacer(Modifier.width(12.dp))
                        if (groups) {
                            Column(Modifier.weight(1f)) {
                                Text(if (tab == "Albums") song.album else song.artist, fontSize = 17.sp)
                                if (tab == "Albums") Text(song.artist, color = colors.onSurfaceVariant)
                            }
                            Icon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, null)
                        } else {
                            Titles(song, Modifier.weight(1f))
                            if (offline) Pin(state, actions, song) else Star(state, actions, song)
                            Glyph(if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.MoreHoriz, "Song actions") {
                                expanded = !expanded
                            }
                        }
                    }
                    state.transfers[song.id]?.let { Text(it, color = colors.onSurfaceVariant) }
                    if (expanded) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                        Glyph(Icons.Rounded.Album, "Album") { actions.open("Album/$id") }
                        Glyph(Icons.Rounded.Person, "Artist") { actions.open("Artist/$id") }
                        Glyph(Icons.AutoMirrored.Rounded.PlaylistAdd, "Play next") { actions.next(song); expanded = false }
                        if (offline) Star(state, actions, song) else Pin(state, actions, song)
                    }
                }
            }
        }
    }
}

@Composable
fun QueueContent(state: ScreenState, actions: Actions) {
    val list = rememberLazyListState((state.current - 1).coerceAtLeast(0))
    val haptic = LocalHapticFeedback.current
    val height = maxOf(70.dp, 50.dp * LocalDensity.current.fontScale + 16.dp)
    val rowHeight = with(LocalDensity.current) { height.toPx() }
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp), state = list,
        contentPadding = PaddingValues(top = 6.dp, bottom = 24.dp)) {
        itemsIndexed(state.queue) { i, s ->
            var offset by remember { mutableFloatStateOf(0f) }
            val active = i == state.current
            val end = state.queue.lastIndex
            Row(Modifier.fillMaxWidth().height(height).zIndex(if (offset == 0f) 0f else 1f)
                .graphicsLayer { translationY = offset }
                .background(if (active || offset != 0f) colors.surfaceVariant else colors.surface)
                .semantics {
                    customActions = buildList {
                        if (i > 0) add(CustomAccessibilityAction("Move up") { actions.move(i, i - 1); true })
                        if (i < end) add(CustomAccessibilityAction("Move down") { actions.move(i, i + 1); true })
                    }
                }, verticalAlignment = Alignment.CenterVertically) {
                Row(Modifier.weight(1f).clickable { actions.go(i) }.padding(6.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Cover(actions, s, Modifier.size(46.dp))
                    Titles(s, Modifier.weight(1f))
                }
                if (active) Icon(Icons.Rounded.GraphicEq, "Now playing", tint = colors.primary)
                else Glyph(Icons.Rounded.Close, "Remove from queue") { actions.remove(i) }
                Box(Modifier.size(48.dp).draggable(rememberDraggableState {
                    offset = (offset + it).coerceIn(-i * rowHeight, (end - i) * rowHeight)
                }, Orientation.Vertical, onDragStopped = {
                    val to = i + (offset / rowHeight).roundToInt()
                    offset = 0f
                    if (to != i) {
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        actions.move(i, to)
                    }
                }), contentAlignment = Alignment.Center) { Icon(Icons.Rounded.DragHandle, "Drag to reorder") }
            }
        }
    }
}

@Composable
fun SettingsContent(state: ScreenState, actions: Actions) {
    var cleared by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())
        .padding(start = 24.dp, end = 24.dp, top = 16.dp, bottom = 36.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("ReplayGain", fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("Off", "Track", "Album"), state.gain, actions.changeGain)
        Text("Playback speed", fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("0.75", "1.0", "1.25", "1.5", "2.0"), state.speed.toString()) { actions.changeSpeed(it.toFloat()) }
        Text("Sleep timer (min)", fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("Off", "15", "30", "45", "60"),
            if (state.sleep == 0) "Off" else state.sleep.toString()) { actions.sleepAfter(it.toIntOrNull() ?: 0) }
        HorizontalDivider()
        Text("Streaming cache", fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Text("128 MiB maximum. Saved downloads are kept separately.", color = colors.onSurfaceVariant)
        OutlinedButton({ actions.clearCache(); cleared = true }) { Text(if (cleared) "Cache cleared" else "Clear cache") }
        HorizontalDivider()
        Text(state.server, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text("${state.songs.size} songs", color = colors.onSurfaceVariant)
        OutlinedButton(actions.refresh, enabled = !state.syncing) { Text(if (state.syncing) "Syncing…" else "Sync now") }
        TextButton({ actions.signOut() }) { Text("Sign out") }
    }
}
