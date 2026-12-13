package me.c137.grace

import android.net.Uri
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.*
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.*
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import java.util.Locale
import kotlin.math.roundToInt

@Composable
fun Star(state: ScreenState, actions: Actions, s: Song) {
    if (s.id in state.favorites) Glyph(Icons.Rounded.Favorite, "Remove favorite", colors.primary) { actions.star(s.id) }
    else Glyph(Icons.Rounded.FavoriteBorder, "Favorite") { actions.star(s.id) }
}

@Composable
fun Pin(state: ScreenState, actions: Actions, s: Song, detailed: Boolean = false) {
    val suffix = if (detailed) " for ${s.title}, ${s.artist}" else ""
    when {
        s.id in state.pins -> Glyph(Icons.Rounded.CheckCircle, "Remove download$suffix", colors.tertiary) { actions.pin(s) }
        state.transfers[s.id] == "Saving…" -> CircularProgressIndicator(
            Modifier.padding(12.dp).size(24.dp).semantics {
                contentDescription = if (detailed) "Downloading ${s.title}, ${s.artist}" else "Downloading"
            }
        )
        s.id in state.transfers -> Glyph(Icons.Rounded.Refresh, "Retry download$suffix", colors.error) { actions.pin(s) }
        else -> Glyph(
            Icons.Rounded.Download,
            if (detailed) "Pin ${s.title}, ${s.artist} offline" else "Pin offline"
        ) { actions.pin(s) }
    }
}

@Composable
private fun Choices(values: List<String>, selected: String, modifier: Modifier = Modifier, choose: (String) -> Unit) {
    val measure = rememberTextMeasurer()
    val style = LocalTextStyle.current.copy(fontSize = 14.sp)
    val density = LocalDensity.current
    val widths = remember(values, style, density) {
        values.map { value ->
            with(density) { maxOf(48.dp, measure.measure(value, style, softWrap = false, maxLines = 1).size.width.toDp() + 20.dp) }
        }
    }
    BoxWithConstraints(modifier.fillMaxWidth().selectableGroup()) {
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
                            .clip(RoundedCornerShape(12.dp))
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
private fun SettingsPill(
    label: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    accent: Boolean = false,
    horizontalPadding: Dp = 16.dp,
    description: String? = null,
    onClick: () -> Unit
) {
    val bg = if (accent) colors.primary else colors.surfaceVariant
    val fg = when {
        !enabled -> colors.onSurfaceVariant.copy(alpha = 0.6f)
        accent -> colors.onPrimary
        else -> colors.onSurface
    }
    Box(
        modifier
            .widthIn(min = 48.dp)
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(bg)
            .then(if (description != null) Modifier.semantics { contentDescription = description } else Modifier)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = horizontalPadding, vertical = 10.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(label, color = fg, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, softWrap = false)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Tabs(tabs: List<String>, selected: String, narrow: Boolean, scaled: Boolean, choose: (String) -> Unit) {
    val accent = colors.primary
    val measure = rememberTextMeasurer()
    val style = LocalTextStyle.current.copy(fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
    val density = LocalDensity.current
    val tabWidths = remember(tabs, style, density) {
        tabs.map { label ->
            with(density) { maxOf(48.dp, measure.measure(label, style, softWrap = false, maxLines = 1).size.width.toDp() + 8.dp) }
        }
    }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val total = tabWidths.fold(0.dp, Dp::plus) + 14.dp * (tabs.size - 1)
        val wrapped = narrow || scaled || total > maxWidth
        Column(Modifier.fillMaxWidth()) {
            if (wrapped) {
                FlowRow(
                    Modifier.fillMaxWidth().padding(bottom = 6.dp).selectableGroup(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    tabs.forEach { value ->
                        val active = value == selected
                        Box(
                            Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp)
                                .selectable(active, role = Role.Tab) { choose(value) },
                            contentAlignment = Alignment.Center
                        ) {
                            Box(
                                Modifier.testTag("tab-chip-pill")
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(if (active) accent else colors.surfaceVariant)
                                    .padding(horizontal = 10.dp, vertical = 6.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    value,
                                    color = if (active) colors.onPrimary else colors.onSurface,
                                    fontSize = 14.sp,
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                    maxLines = 1,
                                    softWrap = false
                                )
                            }
                        }
                    }
                }
            } else {
                Row(
                    Modifier.fillMaxWidth().selectableGroup(),
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    tabs.forEach { value ->
                        val active = value == selected
                        Box(
                            Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp)
                                .selectable(active, role = Role.Tab) { choose(value) }
                                .drawBehind {
                                    if (active) {
                                        val stroke = 2.dp.toPx()
                                        drawRect(accent, Offset(0f, size.height - stroke), Size(size.width, stroke))
                                    }
                                }
                                .padding(horizontal = 4.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                value,
                                color = if (active) accent else colors.onSurfaceVariant,
                                fontSize = 14.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                maxLines = 1,
                                softWrap = false
                            )
                        }
                    }
                }
            }
            HorizontalDivider(color = colors.onSurface.copy(alpha = 0.12f))
        }
    }
}

@Composable
private fun SheetActionRow(
    icon: ImageVector,
    label: String,
    tint: Color = colors.onSurface,
    onClick: () -> Unit
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(icon, null, Modifier.size(22.dp), tint = tint)
        Spacer(Modifier.width(16.dp))
        Text(label, fontSize = 16.sp, color = colors.onSurface)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SongActionsSheet(
    song: Song,
    state: ScreenState,
    actions: Actions,
    onDismiss: () -> Unit
) {
    val pinned = song.id in state.pins
    val favorited = song.id in state.favorites
    val id = Uri.encode(song.id)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surfaceVariant,
        contentColor = colors.onSurface
    ) {
        Column(Modifier.fillMaxWidth().padding(bottom = 20.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Cover(actions, song, Modifier.size(44.dp))
                Titles(song, Modifier.weight(1f), titleMaxLines = 2, artistMaxLines = 1)
            }
            HorizontalDivider(Modifier.padding(vertical = 8.dp), color = colors.onSurface.copy(alpha = 0.12f))
            SheetActionRow(Icons.AutoMirrored.Rounded.PlaylistPlay, "Play next") {
                actions.next(song)
                onDismiss()
            }
            SheetActionRow(Icons.AutoMirrored.Rounded.PlaylistAdd, "Add to queue") {
                actions.append(song)
                onDismiss()
            }
            SheetActionRow(
                icon = if (pinned) Icons.Rounded.CheckCircle else Icons.Rounded.Download,
                label = if (pinned) "Remove offline pin" else "Pin offline",
                tint = if (pinned) colors.tertiary else colors.onSurface
            ) {
                actions.pin(song)
                onDismiss()
            }
            SheetActionRow(
                icon = if (favorited) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                label = if (favorited) "Remove from favorites" else "Add to favorites",
                tint = if (favorited) colors.primary else colors.onSurface
            ) {
                actions.star(song.id)
                onDismiss()
            }
            SheetActionRow(Icons.Rounded.Album, "Go to album") {
                onDismiss()
                actions.open("Album/$id")
            }
            SheetActionRow(Icons.Rounded.Person, "Go to artist") {
                onDismiss()
                actions.open("Artist/$id")
            }
        }
    }
}

@Composable
fun CollectionContent(state: ScreenState, actions: Actions, route: String, detail: Song?) {
    var query by rememberSaveable { mutableStateOf("") }
    var tab by rememberSaveable { mutableStateOf("Songs") }
    var cleared by remember { mutableStateOf(false) }
    var actionSong by remember { mutableStateOf<Song?>(null) }
    val focus = LocalFocusManager.current
    val search = route == "Search"
    val offline = route == "Offline"
    val album = route.startsWith("Album")
    val artist = route.startsWith("Artist")
    val list = rememberLazyListState()
    val songs = remember(state.songs, state.pins, state.favorites, state.history, state.transfers, query, tab, detail) {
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
    val groups = !search && !offline && !album && !artist && (tab == "Albums" || tab == "Artists")
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val narrow = maxWidth < 360.dp
        val scaled = LocalDensity.current.fontScale > 1.15f
        val multiLine = narrow || scaled
        val compactRow = narrow && scaled
        val titleMaxLines = if (multiLine) 2 else 1
        val artistMaxLines = if (multiLine) 2 else 1
        val coverSize = if (compactRow) 38.dp else 46.dp
        val coverGap = if (compactRow) 10.dp else 12.dp
        Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
            when {
                search -> OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth(),
                    label = { Text("Songs, albums or artists") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
                    trailingIcon = { if (query.isNotEmpty()) Glyph(Icons.Rounded.Close, "Clear") { query = "" } })
                offline -> Unit
                detail != null -> Row(Modifier.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    Cover(actions, detail, Modifier.size(90.dp), width = 512)
                    Column(Modifier.padding(start = 16.dp)) {
                        if (album) TextButton(
                            onClick = { actions.open("Artist/${Uri.encode(detail.id)}") },
                            modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp),
                            colors = ButtonDefaults.textButtonColors(contentColor = colors.primary),
                            contentPadding = PaddingValues(horizontal = 0.dp)
                        ) { Text(detail.artist, color = colors.primary) }
                        Button({ actions.load(songs, 0) }, Modifier.heightIn(min = 48.dp)) {
                            Text("Play ${songs.size} ${if (songs.size == 1) "song" else "songs"}")
                        }
                    }
                }
                else -> Tabs(listOf("Songs", "Albums", "Artists", "Favorites", "Recent"), tab, narrow, scaled) { tab = it }
            }
            LaunchedEffect(tab, query) { if (list.firstVisibleItemIndex >= songs.size) list.scrollToItem(0) }
            if (!offline && songs.isEmpty()) Text(if (state.syncing) "Syncing…" else "No matches",
                Modifier.padding(vertical = 32.dp), color = colors.onSurfaceVariant)
            LazyColumn(state = list, contentPadding = PaddingValues(bottom = 24.dp)) {
                if (offline) {
                    item(key = "offline-header") {
                        val size = songs.filter { it.id in state.pins }.sumOf { it.bytes }
                        Column(Modifier.padding(top = 12.dp, bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text("Streaming cache", Modifier.semantics { heading() }, fontSize = 20.sp, fontFamily = FontFamily.Serif)
                            Text("128 MiB maximum. Saved downloads are kept separately.", color = colors.onSurfaceVariant)
                            SettingsPill(if (cleared) "Cache cleared" else "Clear cache") {
                                actions.clearCache()
                                cleared = true
                            }
                            HorizontalDivider(Modifier.padding(vertical = 4.dp))
                            Text("Pinned songs", Modifier.semantics { heading() }, fontSize = 20.sp, fontFamily = FontFamily.Serif)
                            Text("${state.pins.size} saved  ·  ${if (size in 1..1048575L) "< 1" else size / 1048576} MiB",
                                color = colors.tertiary)
                            TextButton(
                                onClick = { actions.open("Collection") },
                                modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp),
                                colors = ButtonDefaults.textButtonColors(contentColor = colors.primary),
                                contentPadding = PaddingValues(horizontal = 0.dp)
                            ) { Text("Find music to save", color = colors.primary) }
                            if (songs.isEmpty()) {
                                Text(if (state.syncing) "Syncing…" else "No downloads yet",
                                    Modifier.padding(vertical = 12.dp), color = colors.onSurfaceVariant)
                            }
                        }
                    }
                }
                itemsIndexed(songs, key = { _, song -> song.id }) { index, song ->
                    val id = Uri.encode(song.id)
                    val active = !groups && state.song?.id == song.id
                    val clickLabel = when {
                        groups && tab == "Albums" -> "Open ${song.album}"
                        groups && tab == "Artists" -> "Open ${song.artist}"
                        else -> "Play ${song.title}"
                    }
                    Column {
                        Row(Modifier.fillMaxWidth().semantics {
                            if (!groups) stateDescription = if (active) "Now playing" else ""
                        }.clickable(role = Role.Button, onClickLabel = clickLabel) {
                            focus.clearFocus()
                            when {
                                groups && tab == "Albums" -> actions.open("Album/$id")
                                groups && tab == "Artists" -> actions.open("Artist/$id")
                                else -> actions.load(if (offline) songs.filter { it.id in state.pins } else songs,
                                    if (offline) songs.filter { it.id in state.pins }.indexOf(song) else index)
                            }
                        }.padding(vertical = 9.dp), verticalAlignment = if (multiLine) Alignment.Top else Alignment.CenterVertically) {
                            Cover(actions, song, Modifier.padding(top = if (multiLine) 2.dp else 0.dp).size(coverSize))
                            Spacer(Modifier.width(coverGap))
                            if (groups) {
                                Column(Modifier.weight(1f)) {
                                    Text(if (tab == "Albums") song.album else song.artist, fontSize = 17.sp,
                                        maxLines = titleMaxLines, overflow = TextOverflow.Ellipsis)
                                    if (tab == "Albums") Text(song.artist, color = colors.onSurfaceVariant,
                                        maxLines = artistMaxLines, overflow = TextOverflow.Ellipsis)
                                }
                                Icon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, null,
                                    Modifier.padding(top = if (multiLine) 4.dp else 0.dp))
                            } else {
                                Titles(
                                    song,
                                    Modifier.weight(1f),
                                    active = active,
                                    titleMaxLines = titleMaxLines,
                                    artistMaxLines = artistMaxLines
                                )
                                if (song.id in state.pins) {
                                    Icon(Icons.Outlined.CheckCircle, "Pinned offline",
                                        Modifier.padding(start = 6.dp, top = if (multiLine) 4.dp else 0.dp).size(16.dp), tint = colors.tertiary)
                                }
                                Text(durationLabel(song.duration), Modifier.padding(start = 6.dp, top = if (multiLine) 2.dp else 0.dp),
                                    style = TextStyle(fontSize = 13.sp, fontFeatureSettings = "tnum", color = colors.onSurfaceVariant))
                                if (offline && song.id in state.transfers) Pin(state, actions, song, detailed = true)
                                Glyph(Icons.Rounded.MoreHoriz, "Song actions for ${song.title}, ${song.artist}") {
                                    actionSong = song
                                }
                            }
                        }
                        state.transfers[song.id]?.let { Text(it, color = colors.onSurfaceVariant) }
                    }
                }
            }
        }
        actionSong?.let { selectedSong ->
            SongActionsSheet(selectedSong, state, actions) { actionSong = null }
        }
    }
}

@Composable
fun QueueContent(state: ScreenState, actions: Actions) {
    if (state.queue.isEmpty()) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Text("Your queue is empty.", color = colors.onSurfaceVariant)
        }
        return
    }
    val list = rememberLazyListState((state.current - 1).coerceAtLeast(0))
    val haptic = LocalHapticFeedback.current
    var reorderKey by rememberSaveable { mutableStateOf<String?>(null) }
    val keys = remember(state.queue) {
        val counts = HashMap<String, Int>(state.queue.size)
        state.queue.map { s ->
            val n = counts.getOrDefault(s.id, 0)
            counts[s.id] = n + 1
            "${s.id}:$n"
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val narrow = maxWidth < 360.dp
        val density = LocalDensity.current
        val scaled = density.fontScale > 1.15f
        val multiLine = narrow || scaled
        val titleMaxLines = if (multiLine) 2 else 1
        val artistMaxLines = if (multiLine) 2 else 1
        val coverSize = if (narrow && scaled) 38.dp else 46.dp
        val height = if (multiLine) {
            maxOf(86.dp, 80.dp * density.fontScale + 18.dp)
        } else {
            maxOf(70.dp, 50.dp * density.fontScale + 16.dp)
        }
        val rowHeight = with(density) { height.toPx() }
        LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp), state = list,
            contentPadding = PaddingValues(top = 6.dp, bottom = 24.dp)) {
            itemsIndexed(state.queue, key = { i, _ -> keys[i] }) { i, s ->
                val itemKey = keys[i]
                val reorderOpen = reorderKey == itemKey
                var offset by remember { mutableFloatStateOf(0f) }
                val active = i == state.current
                val end = state.queue.lastIndex
                val reorderActions = buildList {
                    if (i > 0) add(CustomAccessibilityAction("Move ${s.title} up") { actions.move(i, i - 1); true })
                    if (i < end) add(CustomAccessibilityAction("Move ${s.title} down") { actions.move(i, i + 1); true })
                }
                Column(Modifier.fillMaxWidth().zIndex(if (offset == 0f) 0f else 1f)
                    .graphicsLayer { translationY = offset }) {
                    Row(Modifier.fillMaxWidth().heightIn(min = height)
                        .background(if (active || offset != 0f) colors.surfaceVariant else colors.surface),
                        verticalAlignment = if (multiLine) Alignment.Top else Alignment.CenterVertically) {
                        Row(Modifier.weight(1f).heightIn(min = height)
                            .semantics {
                                stateDescription = if (active) "Now playing" else ""
                                customActions = reorderActions
                            }
                            .clickable(role = Role.Button, onClickLabel = "Play ${s.title}") { actions.go(i) }
                            .padding(horizontal = 6.dp, vertical = if (multiLine) 8.dp else 6.dp),
                            verticalAlignment = if (multiLine) Alignment.Top else Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Cover(actions, s, Modifier.padding(top = if (multiLine) 2.dp else 0.dp).size(coverSize))
                            Titles(
                                s,
                                Modifier.weight(1f),
                                active = active,
                                titleMaxLines = titleMaxLines,
                                artistMaxLines = artistMaxLines
                            )
                        }
                        if (active) Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                            Icon(Icons.Rounded.GraphicEq, null, tint = colors.primary)
                        } else Glyph(Icons.Rounded.Close, "Remove ${s.title} from queue") { actions.remove(i) }
                        var handleFocused by remember { mutableStateOf(false) }
                        val reorderLabel = "Reorder ${s.title}, item ${i + 1} of ${state.queue.size}"
                        Box(
                            Modifier.size(48.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .then(
                                    if (handleFocused) Modifier.border(2.dp, colors.primary, RoundedCornerShape(10.dp))
                                    else Modifier
                                )
                                .semantics {
                                    stateDescription = if (reorderOpen) "Expanded" else "Collapsed"
                                    customActions = reorderActions
                                }
                                .onFocusChanged { handleFocused = it.isFocused }
                                .onKeyEvent {
                                    if (!reorderOpen || it.type != KeyEventType.KeyDown) return@onKeyEvent false
                                    when (it.key) {
                                        Key.DirectionUp -> if (i > 0) { actions.move(i, i - 1); true } else false
                                        Key.DirectionDown -> if (i < end) { actions.move(i, i + 1); true } else false
                                        Key.Escape -> {
                                            reorderKey = null
                                            true
                                        }
                                        else -> false
                                    }
                                }
                                .clickable(role = Role.Button, onClickLabel = reorderLabel) {
                                    reorderKey = if (reorderOpen) null else itemKey
                                }
                                .draggable(rememberDraggableState {
                                    offset = (offset + it).coerceIn(-i * rowHeight, (end - i) * rowHeight)
                                }, Orientation.Vertical, onDragStopped = {
                                    val to = i + (offset / rowHeight).roundToInt()
                                    offset = 0f
                                    if (to != i) {
                                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                        actions.move(i, to)
                                    }
                                }),
                            contentAlignment = Alignment.Center
                        ) { Icon(Icons.Rounded.DragIndicator, reorderLabel, tint = colors.onSurfaceVariant) }
                    }
                    if (reorderOpen) {
                        Row(
                            Modifier.fillMaxWidth()
                                .background(colors.surfaceVariant.copy(alpha = 0.6f))
                                .padding(horizontal = 12.dp, vertical = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            SettingsPill("Move up", enabled = i > 0) { actions.move(i, i - 1) }
                            SettingsPill("Move down", enabled = i < end) { actions.move(i, i + 1) }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsContent(state: ScreenState, actions: Actions) {
    var cleared by remember { mutableStateOf(false) }
    val bottomPad = if (state.song != null) 104.dp else 36.dp
    Column(Modifier.testTag("settings-scroll").fillMaxSize().verticalScroll(rememberScrollState())
        .padding(start = 24.dp, end = 24.dp, top = 16.dp, bottom = bottomPad),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Appearance", Modifier.semantics { heading() }, fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("System", "Light", "Dark"),
            state.appearance.replaceFirstChar { it.uppercase() }) { actions.changeAppearance(it.lowercase()) }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Text("ReplayGain", Modifier.semantics { heading() }, fontSize = 22.sp, fontFamily = FontFamily.Serif)
            state.activeGainDb?.let {
                Text("%.1f dB".format(Locale.ROOT, it), color = colors.onSurfaceVariant,
                    style = LocalTextStyle.current.copy(fontSize = 14.sp, fontFeatureSettings = "tnum"))
            }
        }
        Choices(listOf("Off", "Track", "Album"), state.gain, choose = actions.changeGain)
        Text("Playback speed", Modifier.semantics { heading() }, fontSize = 22.sp, fontFamily = FontFamily.Serif)
        val speedLabel = when (state.speed) {
            0.75f -> "0.75×"
            1f -> "1×"
            1.25f -> "1.25×"
            1.5f -> "1.5×"
            2f -> "2×"
            else -> "${state.speed}×"
        }
        Choices(listOf("0.75×", "1×", "1.25×", "1.5×", "2×"), speedLabel) {
            actions.changeSpeed(it.removeSuffix("×").toFloat())
        }
        Text("Cellular streaming", Modifier.semantics { heading() }, fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("Opus 160", "Lossless"), if (state.cellularLossless) "Lossless" else "Opus 160") {
            actions.changeCellularLossless(it == "Lossless")
        }
        Text("Sleep timer (min)", Modifier.semantics { heading() }, fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Choices(listOf("Off", "15", "30", "45", "60", "End"),
            when (state.sleep) {
                0 -> "Off"
                -1 -> "End"
                else -> state.sleep.toString()
            }, Modifier.testTag("sleep-options")) {
            actions.sleepAfter(when (it) {
                "Off" -> 0
                "End" -> -1
                else -> it.toIntOrNull() ?: 0
            })
        }
        Text("Lyrics", Modifier.semantics { heading() }, fontSize = 22.sp, fontFamily = FontFamily.Serif)
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            SettingsPill(
                "-100 ms",
                horizontalPadding = 12.dp,
                description = "Shift lyrics earlier 100 ms"
            ) { actions.shiftLyricsOffset(-100) }
            SettingsPill(
                "${state.lyricsOffsetMs} ms",
                horizontalPadding = 12.dp,
                description = "Reset lyrics timing offset, currently ${state.lyricsOffsetMs} ms"
            ) {
                if (state.lyricsOffsetMs != 0) actions.shiftLyricsOffset(-state.lyricsOffsetMs)
            }
            SettingsPill(
                "+100 ms",
                horizontalPadding = 12.dp,
                description = "Shift lyrics later 100 ms"
            ) { actions.shiftLyricsOffset(100) }
        }
        HorizontalDivider()
        Text("Streaming cache", Modifier.semantics { heading() }, fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Text("128 MiB maximum. Saved downloads are kept separately.", color = colors.onSurfaceVariant)
        SettingsPill(if (cleared) "Cache cleared" else "Clear cache") {
            actions.clearCache()
            cleared = true
        }
        HorizontalDivider()
        Text("Library", Modifier.semantics { heading() }, fontSize = 22.sp, fontFamily = FontFamily.Serif)
        Text(state.server, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text("${state.songs.size} ${if (state.songs.size == 1) "song" else "songs"}", color = colors.onSurfaceVariant)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SettingsPill(if (state.syncing) "Syncing…" else "Sync now", enabled = !state.syncing, onClick = actions.refresh)
            SettingsPill("Sign out", onClick = actions.signOut)
        }
    }
}
