package me.c137.grace

import android.content.SharedPreferences
import androidx.core.content.edit
import android.net.Uri
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.lazy.grid.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.Sort
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.draw.*
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import java.text.DateFormat
import java.text.Normalizer
import java.util.Date
import kotlin.math.roundToLong
import kotlinx.coroutines.delay

enum class LibraryFilter { Favorites, Albums, Songs, Offline, Memories }
enum class LibrarySort { Newest, Oldest, Title, Artist }

class LibraryPreferences(private val prefs: SharedPreferences) {
    var filter by mutableStateOf(LibraryFilter.entries.firstOrNull {
        it.name == prefs.getString("library_filter", null)
    } ?: LibraryFilter.Favorites)
        private set
    var sort by mutableStateOf(LibrarySort.entries.firstOrNull {
        it.name == prefs.getString("library_sort", null)
    } ?: LibrarySort.Newest)
        private set

    fun select(value: LibraryFilter) {
        filter = value
        prefs.edit { putString("library_filter", value.name) }
    }
    fun sortBy(value: LibrarySort) {
        sort = value
        prefs.edit { putString("library_sort", value.name) }
    }
}

internal fun List<Song>.ordered(sort: LibrarySort, albums: Boolean = false): List<Song> {
    val title: (Song) -> String = if (albums) Song::albumKey else Song::titleKey
    val comparator = when (sort) {
        LibrarySort.Newest -> compareByDescending(Song::updated)
        LibrarySort.Oldest -> compareBy(Song::updated)
        LibrarySort.Title -> compareBy(title)
        LibrarySort.Artist -> compareBy(Song::artistKey).thenBy(title)
    }.thenBy(Song::id)
    val rows = if (albums) groupBy { it.artist to it.album }.values.map { tracks ->
        tracks.maxWith(compareBy(Song::updated, Song::id))
    } else this
    return rows.sortedWith(comparator)
}

internal fun List<Song>.matching(query: String): List<Song> {
    val terms = Normalizer.normalize(query.lowercase(), Normalizer.Form.NFC)
        .split(Regex("\\s+")).filter(String::isNotBlank)
    val (plain, exact) = terms.partition { it == fold(it) }
    return filter { s ->
        plain.all(s.key::contains) && (exact.isEmpty() || exact.all(
            Normalizer.normalize("${s.title} ${s.artist} ${s.album}".lowercase(), Normalizer.Form.NFC)::contains
        ))
    }
}

internal fun committedQuery(previous: String, value: TextFieldValue) =
    if (value.composition == null) value.text else previous

internal fun resultsInset(mini: Dp, ime: Dp) = maxOf(mini, ime)

@Composable
fun miniHeight() = maxOf(72.dp, with(LocalDensity.current) { 21.sp.toDp() + 18.sp.toDp() + 18.dp })

@Composable
fun Heading(label: String, modifier: Modifier = Modifier, size: Int = 24) {
    Text(label, modifier.semantics { heading() }, fontSize = size.sp, lineHeight = (size + 7).sp,
        fontWeight = FontWeight.Bold, letterSpacing = (-.8).sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun TrackDuration(song: Song) {
    Text(durationLabel(song.duration), color = colors.onSurfaceVariant, maxLines = 1,
        style = TextStyle(fontSize = 12.sp, lineHeight = 18.sp, fontFeatureSettings = "tnum"))
}

@Composable
private fun LibraryHeader(
    prefs: LibraryPreferences,
    actions: Actions,
    downloadingOffline: Boolean,
    show: (Panel) -> Unit
) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val scaled = LocalDensity.current.fontScale > 1.15f
        val narrow = maxWidth < 360.dp
        Column {
            Row(Modifier.fillMaxWidth().padding(start = ContentGutter, end = ControlGutter)
                .heightIn(min = 68.dp), verticalAlignment = Alignment.CenterVertically) {
                Heading("Library", Modifier.weight(1f), if (narrow && scaled) 26 else 32)
                Row(Modifier.heightIn(min = 48.dp).widthIn(min = 48.dp)
                    .clip(RoundedCornerShape(24.dp)).clickable(role = Role.Button) { show(Panel.Sort) }
                    .semantics { contentDescription = "Sort library"; stateDescription = prefs.sort.name }
                    .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                    Icon(Icons.AutoMirrored.Rounded.Sort, null, Modifier.size(ActionIconSize))
                    if (!narrow && !scaled) Text(prefs.sort.name, Modifier.padding(start = 6.dp), fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold)
                }
                Glyph(Icons.Rounded.Search, "Search") { actions.open("Search") }
                Glyph(Icons.Rounded.Settings, "Playback settings") { show(Panel.Playback) }
            }
            val tabListState = rememberLazyListState()
            LaunchedEffect(prefs.filter) {
                val targetIndex = prefs.filter.ordinal
                val visible = tabListState.layoutInfo.visibleItemsInfo.firstOrNull { it.index == targetIndex }
                val clipped = visible == null ||
                    visible.offset < tabListState.layoutInfo.viewportStartOffset ||
                    visible.offset + visible.size > tabListState.layoutInfo.viewportEndOffset
                if (clipped) tabListState.animateScrollToItem(targetIndex)
            }
            val fadeLeft by remember { derivedStateOf { tabListState.canScrollBackward } }
            val fadeRight by remember { derivedStateOf { tabListState.canScrollForward } }
            LazyRow(
                state = tabListState,
                modifier = Modifier.fillMaxWidth()
                    .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
                    .drawWithContent {
                        drawContent()
                        val fadePx = 28.dp.toPx()
                        if (fadeLeft && size.width > fadePx) {
                            drawRect(
                                brush = Brush.horizontalGradient(
                                    0f to Color.Transparent,
                                    1f to Color.Black,
                                    startX = 0f,
                                    endX = fadePx
                                ),
                                topLeft = Offset.Zero,
                                size = Size(fadePx, size.height),
                                blendMode = BlendMode.DstIn
                            )
                        }
                        if (fadeRight && size.width > fadePx) {
                            drawRect(
                                brush = Brush.horizontalGradient(
                                    0f to Color.Black,
                                    1f to Color.Transparent,
                                    startX = size.width - fadePx,
                                    endX = size.width
                                ),
                                topLeft = Offset(size.width - fadePx, 0f),
                                size = Size(fadePx, size.height),
                                blendMode = BlendMode.DstIn
                            )
                        }
                    }
                    .selectableGroup(),
                contentPadding = PaddingValues(horizontal = ContentGutter, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                items(LibraryFilter.entries, key = LibraryFilter::name) { filter ->
                    val active = filter == prefs.filter
                    val bg by animateColorAsState(
                        if (active) colors.secondaryContainer else colors.surfaceVariant.copy(alpha = .58f),
                        spring(stiffness = 900f),
                        label = "Library filter"
                    )
                    Box(
                        Modifier.sizeIn(minWidth = ControlSize, minHeight = ControlSize)
                            .clip(RoundedCornerShape(24.dp))
                            .background(bg)
                            .selectable(active, role = Role.Tab) { prefs.select(filter) }
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Text(
                                filter.name,
                                fontSize = if (narrow) 13.sp else 14.sp,
                                lineHeight = 20.sp,
                                maxLines = 1,
                                fontWeight = if (active) FontWeight.Bold else FontWeight.SemiBold,
                                color = if (active) colors.onSecondaryContainer else colors.onSurfaceVariant
                            )
                            if (filter == LibraryFilter.Offline && downloadingOffline) {
                                Spacer(Modifier.size(7.dp).background(colors.primary, CircleShape))
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SearchHeader(actions: Actions, committed: String, publish: (String) -> Unit) {
    // The IME owns composing spans and selection. Only completed edits reach the list.
    var field by remember { mutableStateOf(TextFieldValue(committed)) }
    val focus = LocalFocusManager.current
    val requester = remember { FocusRequester() }
    LaunchedEffect(Unit) { requester.requestFocus() }
    Row(Modifier.fillMaxWidth().padding(start = ControlGutter, end = ContentGutter, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Glyph(Icons.AutoMirrored.Rounded.ArrowBack, "Back") {
            actions.back()
            focus.clearFocus(force = true)
        }
        BasicTextField(field, { value ->
            field = value
            if (value.composition == null) publish(committedQuery(committed, value))
        }, Modifier.weight(1f).testTag("search-field").focusRequester(requester)
            .clip(RoundedCornerShape(30.dp)).background(colors.surfaceVariant)
            .heightIn(min = 52.dp).padding(start = 16.dp, end = 4.dp)
            .semantics { contentDescription = "Search library" }, singleLine = true,
            textStyle = TextStyle(color = colors.onSurface, fontSize = 16.sp),
            cursorBrush = SolidColor(colors.primary),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
            decorationBox = { input ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                        if (field.text.isEmpty()) Text("Songs, albums or artists", maxLines = 1,
                            overflow = TextOverflow.Ellipsis, color = colors.onSurfaceVariant)
                        input()
                    }
                    if (field.text.isNotEmpty()) Glyph(Icons.Rounded.Close, "Clear search") {
                        field = TextFieldValue()
                        publish("")
                    }
                }
            })
    }
}

@Composable
fun CollectionContent(
    state: ScreenState, actions: Actions, route: String, detail: Song?,
    prefs: LibraryPreferences, show: (Panel) -> Unit, artistFilter: String? = null, expand: () -> Unit
) {
    var query by rememberSaveable { mutableStateOf("") }
    val tab = prefs.filter
    val sort = prefs.sort
    val search = route == "Search"
    val library = route == "Library"
    val album = route.startsWith("Album")
    val activeArtist = remember(artistFilter, detail) {
        artistFilter?.takeIf(String::isNotBlank) ?: detail?.artistList?.firstOrNull() ?: detail?.artist
    }
    val albums = library && tab == LibraryFilter.Albums
    val offline = library && tab == LibraryFilter.Offline
    val memoriesTab = library && tab == LibraryFilter.Memories
    val list = rememberLazyListState()
    val grid = rememberLazyGridState()
    LaunchedEffect(memoriesTab) {
        if (memoriesTab) actions.loadMemories()
    }
    val songsById = remember(state.songs) { state.songs.associateBy(Song::id) }
    val sortedMemories = remember(memoriesTab, state.memories, sort) {
        if (!memoriesTab) emptyList() else when (sort) {
            LibrarySort.Newest -> state.memories.sortedWith(compareByDescending<Memory> { it.heardAtMs }.thenBy(Memory::id))
            LibrarySort.Oldest -> state.memories.sortedWith(compareBy<Memory> { it.heardAtMs }.thenBy(Memory::id))
            LibrarySort.Title -> state.memories.sortedWith(compareBy(Memory::titleKey).thenByDescending(Memory::heardAtMs))
            LibrarySort.Artist -> state.memories.sortedWith(compareBy(Memory::artistKey).thenBy(Memory::titleKey))
        }
    }
    val relevantPins = if (offline) state.pins else null
    val relevantFavorites = if (library && tab == LibraryFilter.Favorites) state.favorites else null
    val relevantHistory = if (search && query.isBlank()) state.history else null
    val songs = remember(state.songs, relevantPins, relevantFavorites, relevantHistory, query, tab, sort, detail, activeArtist, route) {
        when {
            search && query.isBlank() -> state.history.distinct().mapNotNull(songsById::get)
            search -> state.songs.matching(query).ordered(sort)
            album -> state.songs.filter { it.album == detail?.album && it.artist == detail.artist }
                .sortedWith(compareBy(Song::disc, Song::number, Song::id))
            !library -> state.songs.filter { song ->
                activeArtist != null && song.artistList.any { it.equals(activeArtist, ignoreCase = true) }
            }.sortedWith(compareBy(Song::album, Song::disc, Song::number))
            offline -> state.songs.filter { it.id in state.pins }.ordered(sort)
            memoriesTab -> emptyList()
            tab == LibraryFilter.Favorites -> state.songs.filter { it.id in state.favorites }.ordered(sort)
            else -> state.songs.ordered(sort, albums)
        }
    }
    val pending = remember(offline, state.transfers, state.songs, state.pins) {
        if (offline) state.songs.filter { it.id in state.transfers && it.id !in state.pins } else emptyList()
    }
    val navBottom = graceInsets.asPaddingValues().calculateBottomPadding()
    val mini = if (state.song != null) miniHeight() + 22.dp + navBottom else navBottom
    val ime = if (search) WindowInsets.ime.asPaddingValues().calculateBottomPadding() else 0.dp
    val inset = resultsInset(mini, ime)
    LaunchedEffect(tab, sort, query) {
        if (albums) grid.scrollToItem(0) else list.scrollToItem(0)
    }
    val activeDownloads = remember(state.transfers) {
        state.transfers.values.count { it.startsWith("Saving") }
    }
    val downloadingOffline = state.offlineProgress.active || activeDownloads > 0
    var onDemandResults by remember { mutableStateOf<List<CatalogTrack>>(emptyList()) }
    var onDemandLoading by remember { mutableStateOf(false) }
    LaunchedEffect(search, query) {
        val trimmed = query.trim()
        if (!search || trimmed.length < 2) {
            onDemandResults = emptyList()
            onDemandLoading = false
            return@LaunchedEffect
        }
        onDemandLoading = true
        delay(250L)
        onDemandResults = actions.searchCatalog(trimmed)
        onDemandLoading = false
    }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 620.dp).fillMaxSize()
                .windowInsetsPadding(graceInsets.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
        ) {
        when {
            search -> SearchHeader(actions, query) { query = it }
            library -> LibraryHeader(prefs, actions, downloadingOffline, show)
            else -> Row(Modifier.fillMaxWidth().padding(horizontal = ControlGutter, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Glyph(Icons.AutoMirrored.Rounded.ArrowBack, "Back", click = actions.back)
                Heading(if (album) detail?.album ?: "Album" else activeArtist ?: "Artist", Modifier.weight(1f))
                if (detail != null) Glyph(Icons.Rounded.MoreHoriz, "Track actions") { show(Panel.Track(detail)) }
            }
        }
        if (memoriesTab) {
            LazyColumn(
                Modifier.testTag("results"),
                state = list,
                contentPadding = PaddingValues(start = ContentGutter, end = ContentGutter, top = 6.dp, bottom = inset),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (sortedMemories.isEmpty()) {
                    item {
                        Text(
                            "Choose Save memory in a song's menu to remember where and when it found you.",
                            Modifier.padding(vertical = 24.dp),
                            color = colors.onSurfaceVariant
                        )
                    }
                } else {
                    items(sortedMemories, key = Memory::id) { memory ->
                        val linked = memory.trackId?.let(songsById::get)
                        MemoryCard(memory, linked, state, actions) {
                            if (linked != null) {
                                actions.load(listOf(linked), 0)
                                expand()
                            }
                        }
                    }
                }
            }
        } else if (albums && songs.isNotEmpty()) {
            LazyVerticalGrid(GridCells.Fixed(2), state = grid, contentPadding = PaddingValues(ContentGutter, 8.dp, ContentGutter, inset),
                horizontalArrangement = Arrangement.spacedBy(15.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
                items(songs, key = Song::id) { song ->
                    Column(Modifier.clickable(role = Role.Button) { actions.open("Album/${Uri.encode(song.id)}") }) {
                        Cover(actions, song, Modifier.fillMaxWidth().aspectRatio(1f), 512, 13.dp)
                        Spacer(Modifier.height(8.dp))
                        Titles(song.album, song.artist, lines = 2)
                    }
                }
            }
        } else {
            LazyColumn(Modifier.testTag("results"), state = list,
                contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = inset)) {
                if (search) item {
                    Heading(if (query.isBlank()) "Recently played" else "In Library",
                        Modifier.padding(horizontal = 12.dp, vertical = 10.dp), 19)
                }
                if (offline) item {
                    OfflinePolicyBanner(state.offlinePolicy, state.offlineProgress, activeDownloads, songs.size) {
                        show(Panel.OfflinePolicy)
                    }
                }
                if (album && detail != null && songs.isNotEmpty()) item {
                    Box(Modifier.padding(horizontal = 12.dp)) {
                        AlbumHero(detail, songs, state, actions, expand)
                    }
                }
                if (library && !albums && songs.isNotEmpty()) item {
                    ShuffleRow(tab, songs, actions) { actions.shufflePlay(songs); expand() }
                }
                if (songs.isEmpty() && pending.isEmpty()) item {
                    val message = when {
                        state.syncing -> "Syncing…"
                        state.songs.isEmpty() -> "Your library is quiet"
                        search && query.isBlank() -> "Recently played songs will appear here."
                        search -> "No matches. Try another title or artist."
                        offline -> "Pin songs or pick an offline policy to listen without a connection."
                        library && tab == LibraryFilter.Favorites -> "Tap the heart on any song to save it here."
                        else -> "No songs available."
                    }
                    Column(Modifier.padding(horizontal = 12.dp)) {
                        Text(message, Modifier.padding(vertical = 24.dp), color = colors.onSurfaceVariant)
                        if (state.songs.isEmpty() && !state.syncing) TextButton(actions.refresh) { Text("Sync library") }
                        else if (library && !state.syncing) TextButton({ prefs.select(LibraryFilter.Songs) }) { Text("Browse songs") }
                    }
                }
                itemsIndexed(songs, key = { _, s -> s.id }) { index, s ->
                    SongRow(s, state, actions, show) { actions.load(songs, index); expand() }
                }
                if (search && query.trim().length >= 2) {
                    item(key = "on-demand-heading") {
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Icon(Icons.Rounded.Public, null, Modifier.size(18.dp), tint = colors.onSurface)
                            Heading("On Demand", Modifier.weight(1f), 19)
                            if (onDemandLoading) {
                                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                            }
                        }
                    }
                    if (!onDemandLoading && onDemandResults.isEmpty()) {
                        item(key = "on-demand-empty") {
                            Text(
                                "No On Demand matches found.",
                                Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                color = colors.onSurfaceVariant
                            )
                        }
                    }
                    items(onDemandResults, key = { "od_${it.id}" }) { item ->
                        val virtual = remember(item) { item.toVirtualSong() }
                        val upgradedId = state.onDemand[virtual.id]?.upgradedTrack?.id
                        val active = state.song?.id == virtual.id || (upgradedId != null && state.song?.id == upgradedId)
                        val favorite = virtual.id in state.favorites || (upgradedId != null && upgradedId in state.favorites)
                        val subtitle = if (item.album.isNotBlank()) "${item.artist} · ${item.album}" else item.artist
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 68.dp)
                                .clip(RoundedCornerShape(14.dp))
                                .background(if (active) colors.secondaryContainer.copy(alpha = .32f) else Color.Transparent),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Row(
                                Modifier
                                    .weight(1f)
                                    .heightIn(min = 68.dp)
                                    .clip(RoundedCornerShape(14.dp))
                                    .combinedClickable(
                                        role = Role.Button,
                                        onClickLabel = "Play ${item.title}",
                                        onLongClickLabel = "Song actions for ${item.title}",
                                        onClick = {
                                            actions.playOnDemand(item)
                                            expand()
                                        },
                                        onLongClick = { show(Panel.Track(actions.ensureOnDemand(item))) }
                                    )
                                    .padding(start = 12.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp)
                            ) {
                                Cover(actions, virtual, Modifier.size(48.dp), 128, 10.dp)
                                Titles(item.title, subtitle, Modifier.weight(1f), active = active)
                                TrackDuration(virtual)
                            }
                            FavoriteHeartButton(
                                favorite = favorite,
                                label = if (favorite) "Remove ${item.title} from favorites" else "Add ${item.title} to favorites"
                            ) { actions.starOnDemand(item) }
                            Glyph(Icons.Rounded.MoreHoriz, "Song actions for ${item.title}, ${item.artist}", colors.onSurfaceVariant) {
                                show(Panel.Track(actions.ensureOnDemand(item)))
                            }
                        }
                    }
                }
                items(pending, key = Song::id) { s -> SongRow(s, state, actions, show, null) }
                if (offline && songs.isNotEmpty()) item {
                    val bytes = songs.sumOf { it.bytes }
                    Text("${songs.size} saved · ${if (bytes in 1..1048575) "< 1" else bytes / 1048576} MiB",
                        Modifier.padding(horizontal = 12.dp, vertical = 12.dp), color = colors.onSurfaceVariant)
                }
            }
        }
        }
    }
}

@Composable
private fun MemoryCard(
    memory: Memory,
    linked: Song?,
    state: ScreenState,
    actions: Actions,
    play: () -> Unit
) {
    val active = linked != null && state.song?.id == linked.id
    val dateLabel = remember(memory.heardAtMs) {
        DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(memory.heardAtMs))
    }
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        color = colors.surfaceVariant.copy(alpha = 0.55f)
    ) {
        Row(
            Modifier.fillMaxWidth().padding(start = 10.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(
                Modifier.weight(1f)
                    .clip(RoundedCornerShape(12.dp))
                    .then(
                        if (linked != null) Modifier.clickable(
                            role = Role.Button,
                            onClickLabel = "Play ${memory.title}",
                            onClick = play
                        ) else Modifier
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (linked != null) {
                    Cover(actions, linked, Modifier.size(48.dp))
                } else {
                    Box(
                        Modifier.size(48.dp).clip(RoundedCornerShape(10.dp)).background(colors.surfaceVariant),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Rounded.MusicNote, null, Modifier.size(ActionIconSize), tint = colors.onSurfaceVariant)
                    }
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Titles(memory.title, memory.artist, active = active, lines = 2)
                    FlowRow(
                        modifier = Modifier.padding(top = 2.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp)
                    ) {
                        Text(dateLabel, fontSize = 12.sp, color = colors.onSurfaceVariant)
                        if (!memory.place.isNullOrBlank()) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                                Icon(Icons.Rounded.LocationOn, null, Modifier.size(InlineIconSize), tint = colors.primary)
                                Text(
                                    memory.place,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.primary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                    if (!memory.note.isNullOrBlank()) {
                        Text(
                            memory.note,
                            Modifier.padding(top = 4.dp),
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            color = colors.onSurface
                        )
                    }
                }
            }
            Glyph(Icons.Rounded.DeleteOutline, "Delete memory for ${memory.title}", colors.onSurfaceVariant) {
                actions.deleteMemory(memory.id)
            }
        }
    }
}

@Composable
private fun OfflinePolicyBanner(
    policy: OfflinePolicy,
    progress: OfflineProgress,
    activeTransfers: Int,
    savedCount: Int,
    click: () -> Unit
) {
    val isDownloading = progress.active && progress.total > 0
    val title = when {
        isDownloading -> "Downloading offline · ${progress.completed} / ${progress.total}"
        activeTransfers > 0 -> "Downloading offline · $activeTransfers ${if (activeTransfers == 1) "song" else "songs"}"
        else -> "Offline policy · ${policy.label}"
    }
    val subtitle = when {
        isDownloading -> {
            val pct = progress.currentPercent
            when {
                progress.currentTitle.isNotBlank() && pct in 0..100 -> "${progress.currentTitle} · $pct%"
                progress.currentTitle.isNotBlank() -> progress.currentTitle
                else -> policy.label
            }
        }
        activeTransfers > 0 -> "${policy.label} · ${policy.summary}"
        policy != OfflinePolicy.Custom && progress.total > 0 && progress.failed > 0 ->
            "${progress.completed} of ${progress.total} saved · ${progress.failed} failed, tap to retry"
        policy != OfflinePolicy.Custom && progress.total > 0 && savedCount > progress.total -> {
            val extra = savedCount - progress.total
            "${progress.total} from policy · $extra manually pinned"
        }
        policy != OfflinePolicy.Custom && progress.total > 0 ->
            "All ${progress.total} ${if (progress.total == 1) "song" else "songs"} saved offline"
        else -> policy.summary
    }
    val fraction = if (isDownloading) {
        val partial = progress.currentPercent.coerceIn(0, 100) / 100f
        ((progress.completed + partial) / progress.total.coerceAtLeast(1)).coerceIn(0f, 1f)
    } else null

    Column(
        Modifier.fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(colors.surfaceVariant.copy(alpha = .68f))
            .clickable(role = Role.Button, onClickLabel = "Change offline policy", onClick = click)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 38.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Icon(
                if (isDownloading || activeTransfers > 0) Icons.Rounded.Downloading else Icons.Rounded.OfflinePin,
                null,
                Modifier.size(ActionIconSize),
                tint = colors.primary
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    title,
                    fontSize = 14.sp,
                    lineHeight = 19.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    subtitle,
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                    color = colors.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            Icon(Icons.Rounded.ChevronRight, null, Modifier.size(ActionIconSize), tint = colors.onSurfaceVariant)
        }
        if (fraction != null) {
            LinearProgressIndicator(
                progress = { fraction },
                modifier = Modifier.fillMaxWidth().height(4.dp).clip(CircleShape),
                color = colors.primary,
                trackColor = colors.onSurface.copy(alpha = .12f)
            )
        } else if (activeTransfers > 0) {
            LinearProgressIndicator(
                modifier = Modifier.fillMaxWidth().height(4.dp).clip(CircleShape),
                color = colors.primary,
                trackColor = colors.onSurface.copy(alpha = .12f)
            )
        }
    }
}

@Composable
internal fun FavoriteHeartButton(
    favorite: Boolean,
    label: String,
    prominent: Boolean = false,
    click: () -> Unit
) {
    val haptic = LocalHapticFeedback.current
    val scale by animateFloatAsState(
        if (favorite) 1.08f else 1f,
        spring(dampingRatio = .52f, stiffness = 750f),
        label = "Favorite heart scale"
    )
    val bg by animateColorAsState(
        when {
            prominent && favorite -> colors.primaryContainer
            prominent -> colors.surfaceVariant.copy(alpha = .75f)
            favorite -> colors.primary.copy(alpha = .15f)
            else -> Color.Transparent
        },
        spring(stiffness = 800f),
        label = "Favorite heart bg"
    )
    val tint by animateColorAsState(
        when {
            prominent && favorite -> colors.onPrimaryContainer
            favorite -> colors.primary
            prominent -> colors.onSurface
            else -> colors.onSurfaceVariant
        },
        spring(stiffness = 800f),
        label = "Favorite heart tint"
    )
    Box(
        Modifier.size(ControlSize)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClickLabel = label) {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                click()
            }
            .semantics {
                contentDescription = label
                selected = favorite
            },
        contentAlignment = Alignment.Center
    ) {
        Box(
            Modifier.size(if (prominent) 42.dp else 36.dp)
                .clip(CircleShape)
                .background(bg),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                if (favorite) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                null,
                Modifier.size(if (prominent) 23.dp else 21.dp).graphicsLayer {
                    scaleX = scale
                    scaleY = scale
                },
                tint = tint
            )
        }
    }
}

@Composable
private fun SongRow(s: Song, state: ScreenState, actions: Actions, show: (Panel) -> Unit, play: (() -> Unit)?) {
    val active = state.song?.id == s.id
    val favorite = s.id in state.favorites
    val scaled = LocalDensity.current.fontScale > 1.15f
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 68.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(if (active) colors.secondaryContainer.copy(alpha = .32f) else Color.Transparent),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Row(
            Modifier.weight(1f)
                .heightIn(min = 68.dp)
                .clip(RoundedCornerShape(14.dp))
                .semantics { if (active) stateDescription = "Now playing" }
                .then(
                    if (play != null) Modifier.combinedClickable(
                        role = Role.Button,
                        onClickLabel = "Play ${s.title}",
                        onLongClickLabel = "Song actions for ${s.title}",
                        onClick = play,
                        onLongClick = { show(Panel.Track(s)) }
                    ) else Modifier.combinedClickable(
                        role = Role.Button,
                        onLongClickLabel = "Song actions for ${s.title}",
                        onClick = {},
                        onLongClick = { show(Panel.Track(s)) }
                    )
                )
                .padding(start = 12.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Cover(actions, s, Modifier.size(48.dp))
            val transfer = state.transfers[s.id]
            val saving = transfer?.startsWith("Saving") == true
            Titles(s.title, transfer ?: s.artist, Modifier.weight(1f), active, if (scaled) 2 else 1)
            if (saving) {
                val pct = transfer.substringAfter("· ", "").removeSuffix("%").toIntOrNull()
                if (pct != null) {
                    CircularProgressIndicator(
                        progress = { (pct / 100f).coerceIn(0f, 1f) },
                        modifier = Modifier.size(InlineIconSize),
                        strokeWidth = 2.dp,
                        color = colors.primary,
                        trackColor = colors.onSurface.copy(alpha = .14f)
                    )
                } else {
                    CircularProgressIndicator(
                        modifier = Modifier.size(InlineIconSize),
                        strokeWidth = 2.dp,
                        color = colors.primary
                    )
                }
            } else if (s.id in state.pins) {
                Icon(Icons.Rounded.OfflinePin, "Pinned offline", Modifier.size(InlineIconSize), tint = colors.primary)
            }
            if (active && state.playing) Icon(Icons.Rounded.GraphicEq, "Playing", Modifier.size(InlineIconSize), tint = colors.primary)
            else if (!scaled && !saving) TrackDuration(s)
        }
        FavoriteHeartButton(
            favorite = favorite,
            label = if (favorite) "Remove ${s.title} from favorites" else "Add ${s.title} to favorites"
        ) { actions.star(s.id) }
        Glyph(Icons.Rounded.MoreHoriz, "Song actions for ${s.title}, ${s.artist}", colors.onSurfaceVariant) {
            show(Panel.Track(s))
        }
    }
}

internal fun songSummary(songs: List<Song>): String {
    val minutes = (songs.sumOf { it.duration.coerceAtLeast(0) } / 60000.0).roundToLong()
    val duration = when {
        minutes == 0L -> clock(songs.sumOf { it.duration.coerceAtLeast(0) })
        minutes < 60 -> "$minutes min"
        minutes % 60 == 0L -> "${minutes / 60} hr"
        else -> "${minutes / 60} hr ${minutes % 60} min"
    }
    return "${songs.size} ${if (songs.size == 1) "song" else "songs"} · $duration"
}

@Composable
private fun ShuffleRow(tab: LibraryFilter, songs: List<Song>, actions: Actions, play: () -> Unit) {
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 68.dp)
            .clip(RoundedCornerShape(14.dp))
            .clickable(role = Role.Button, onClick = play)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
            Cover(actions, songs.first(), Modifier.size(38.dp).offset((-3).dp, (-3).dp).rotate(-14f))
            Cover(actions, songs.getOrElse(1) { songs.first() }, Modifier.size(38.dp).offset(2.dp, (-1).dp).rotate(5f))
            Glass(Modifier.size(38.dp).offset(4.dp, 4.dp), 10.dp, primary = true) {
                Icon(Icons.Rounded.Shuffle, null, Modifier.size(ActionIconSize))
            }
        }
        Titles("Shuffle ${tab.name.lowercase()}", remember(songs) { songSummary(songs) }, active = true, lines = 2)
    }
}

@Composable
private fun AlbumHero(s: Song, songs: List<Song>, state: ScreenState, actions: Actions, expand: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(vertical = 12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Cover(actions, s, Modifier.fillMaxWidth(.66f).aspectRatio(1f), 1024, 18.dp)
        if (s.artistList.size > 1) {
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally),
                verticalArrangement = Arrangement.Center
            ) {
                s.artistList.forEach { artist ->
                    TextButton({ actions.open("Artist/${Uri.encode(artist)}") }) { Text(artist) }
                }
            }
        } else {
            TextButton({ actions.open("Artist/${Uri.encode(s.artistList.firstOrNull() ?: s.artist)}") }) { Text(s.artist) }
        }
        BoxWithConstraints(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            val compact = maxWidth < 320.dp || LocalDensity.current.fontScale > 1.15f
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Glass(Modifier.heightIn(min = 48.dp), 26.dp, true) {
                    Row(Modifier.clickable(role = Role.Button) { actions.load(songs, 0); expand() }
                        .heightIn(min = 48.dp).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.PlayArrow, null, Modifier.size(ActionIconSize))
                        Text("Play album", Modifier.padding(start = 4.dp), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
                Glass(Modifier.heightIn(min = 48.dp), 26.dp) {
                    Row(Modifier.clickable(role = Role.Button) { actions.shufflePlay(songs); expand() }
                        .heightIn(min = 48.dp).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.Shuffle, "Shuffle album", Modifier.size(ActionIconSize))
                        if (!compact) Text("Shuffle", Modifier.padding(start = 6.dp), fontSize = 14.sp)
                    }
                }
                val pinned = songs.all { it.id in state.pins }
                Glass(Modifier.size(48.dp), 24.dp) {
                    Glyph(if (pinned) Icons.Rounded.OfflinePin else Icons.Rounded.Download,
                        if (pinned) "Unpin album" else "Pin album") {
                        songs.filter { pinned || it.id !in state.pins }.forEach(actions.pin)
                    }
                }
            }
        }
    }
}
