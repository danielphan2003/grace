package me.c137.grace

import android.net.Uri
import androidx.compose.animation.*
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import java.util.Locale
import kotlinx.coroutines.launch

@Composable
fun FabMenu(
    panel: Panel, state: ScreenState, actions: Actions, prefs: LibraryPreferences,
    source: Backdrop?, show: (Panel) -> Unit, browse: (String) -> Unit,
    surface: Modifier = Modifier, dismiss: () -> Unit
) {
    // Inline overlays inherit the activity's consumed insets, including asymmetric cutouts.
    // Reapplying the union also protects standalone previews and alternate hosts.
    val centered = panel == Panel.Stats || panel == Panel.Pair || panel is Panel.AudioSource
    val alignment = when {
        panel is Panel.AudioSource -> Alignment.Center
        centered -> Alignment.TopCenter
        panel is Panel.Track || panel is Panel.Memory -> Alignment.CenterEnd
        else -> Alignment.TopEnd
    }
    Box(Modifier.fillMaxSize().background(Color.Black.copy(.21f)), contentAlignment = Alignment.TopCenter) {
        Box(Modifier.matchParentSize().clickable(remember { MutableInteractionSource() }, null,
            onClickLabel = "Dismiss menu", onClick = dismiss))
        Box(
            Modifier.widthIn(max = 620.dp).fillMaxSize().windowInsetsPadding(graceInsets)
                .then(if (panel is Panel.Memory) Modifier.imePadding() else Modifier)
                .padding(12.dp),
            contentAlignment = alignment
        ) {
        val title = when (panel) {
            Panel.Playback -> "Playback"
            is Panel.Track -> "Track actions"
            is Panel.Memory -> "Save memory"
            Panel.Sort -> "Sort library"
            Panel.OfflinePolicy -> "Offline downloads"
            Panel.Stats -> "Listening stats"
            Panel.Pair -> "Pair a device"
            is Panel.AudioSource -> "Audio source"
        }
        val scaled = LocalDensity.current.fontScale > 1.15f
        val width = when {
            panel == Panel.Sort -> if (scaled) 246.dp else 210.dp
            scaled || panel == Panel.Pair || panel == Panel.Stats || panel is Panel.Memory || panel is Panel.AudioSource -> 356.dp
            else -> 308.dp
        }
        Glass(surface.widthIn(max = width).fillMaxWidth().testTag("fab-menu").semantics { paneTitle = title },
            26.dp, source = source, opacity = .965f) {
            Column(Modifier.fillMaxWidth().padding(10.dp)) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 10.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Heading(title, Modifier.weight(1f), if (scaled) 19 else 22)
                    Glass(Modifier.size(48.dp), 24.dp, primary = true) {
                        Glyph(Icons.Rounded.Close, "Close menu", colors.onPrimaryContainer, click = dismiss)
                    }
                }
                val scrollState = key(panel) { rememberScrollState() }
                val dividerAlpha by animateFloatAsState(
                    if (scrollState.value > 0) 0.7f else 0f,
                    spring(stiffness = 700f),
                    label = "Menu header divider"
                )
                HorizontalDivider(
                    Modifier.padding(horizontal = 4.dp),
                    color = colors.outlineVariant.copy(alpha = dividerAlpha)
                )
                key(panel) {
                    Column(
                        Modifier.weight(1f, fill = false).verticalScroll(scrollState)
                            .padding(top = 4.dp).testTag("menu-scroll")
                    ) {
                        when (panel) {
                            Panel.Sort -> LibrarySort.entries.forEach { sort ->
                                if (sort == LibrarySort.Title) {
                                    HorizontalDivider(Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
                                }
                                if (sort == LibrarySort.Newest || sort == LibrarySort.Title) {
                                    Text(if (sort == LibrarySort.Newest) "Date added" else "A to Z",
                                        Modifier.padding(start = 10.dp, end = 10.dp, top = 6.dp, bottom = 2.dp),
                                        fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = colors.onSurfaceVariant)
                                }
                                Entry(sort.name, if (prefs.sort == sort) Icons.Rounded.Check else null,
                                    selected = prefs.sort == sort) { prefs.sortBy(sort); dismiss() }
                            }
                            Panel.Playback -> PlaybackOptions(state, actions, show)
                            Panel.OfflinePolicy -> OfflinePolicyOptions(state, actions, dismiss)
                            Panel.Stats -> ListeningStatsPanel(state, actions, dismiss)
                            Panel.Pair -> PairDevice(actions)
                            is Panel.Track -> TrackOptions(panel.song, state, actions, show, browse, dismiss)
                            is Panel.Memory -> MemoryForm(panel.song, actions, dismiss)
                            is Panel.AudioSource -> AudioSourceOptions(panel.song, state, actions, dismiss)
                        }
                    }
                }
            }
        }
        }
    }
}

@Composable
private fun Entry(
    label: String,
    icon: ImageVector?,
    value: String = "",
    selected: Boolean? = null,
    expandable: Boolean = false,
    expanded: Boolean = false,
    click: () -> Unit
) {
    val scaled = LocalDensity.current.fontScale > 1.15f
    val chevronRotation by animateFloatAsState(if (expanded) 180f else 0f,
        spring(stiffness = 650f), label = "Menu chevron")
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(RoundedCornerShape(14.dp))
            .semantics {
                if (selected != null) this.selected = selected
                if (expandable) stateDescription = if (expanded) "Expanded" else "Collapsed"
            }
            .clickable(role = Role.Button, onClick = click).padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        if (icon != null) Icon(icon, null, Modifier.size(ActionIconSize)) else Spacer(Modifier.width(ActionIconSize))
        Column(Modifier.weight(1f)) {
            Text(label, fontSize = if (scaled) 14.sp else 15.sp,
                lineHeight = 20.sp, fontWeight = FontWeight.SemiBold)
            if (scaled && value.isNotBlank()) {
                Text(value, color = colors.onSurfaceVariant, fontSize = 12.sp, lineHeight = 17.sp,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (!scaled && value.isNotBlank()) {
            Text(value, Modifier.widthIn(max = 128.dp), fontSize = 13.sp, lineHeight = 17.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
                color = colors.onSurfaceVariant, textAlign = TextAlign.End)
        }
        if (expandable) {
            Icon(Icons.Rounded.KeyboardArrowDown, null,
                Modifier.size(ActionIconSize).graphicsLayer { rotationZ = chevronRotation },
                tint = colors.onSurfaceVariant)
        }
    }
}

@Composable
private fun TrackOptions(
    s: Song,
    state: ScreenState,
    actions: Actions,
    show: (Panel) -> Unit,
    browse: (String) -> Unit,
    dismiss: () -> Unit
) {
    val favorite = s.id in state.favorites
    val pinned = s.id in state.pins
    Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Cover(actions, s, Modifier.size(48.dp))
        Titles(s.title, s.artist, Modifier.weight(1f), lines = 2)
    }
    HorizontalDivider()
    Entry("Start sonic radio", Icons.Rounded.Radio) { actions.radio(s); dismiss() }
    Entry("Play next", Icons.AutoMirrored.Rounded.PlaylistPlay) { actions.next(s); dismiss() }
    Entry("Add to queue", Icons.AutoMirrored.Rounded.PlaylistAdd) { actions.append(s); dismiss() }
    Entry("Save memory", Icons.Rounded.BookmarkAdd) { show(Panel.Memory(s)) }
    Entry(if (favorite) "Remove from favorites" else "Add to favorites",
        if (favorite) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder, selected = favorite) {
        actions.star(s.id)
    }
    Entry(if (pinned) "Unpin offline" else "Pin offline", if (pinned) Icons.Rounded.OfflinePin else Icons.Rounded.Download,
        state.transfers[s.id].orEmpty(), pinned) { actions.pin(s) }
    HorizontalDivider()
    Entry("View album", Icons.Rounded.Album, s.album) { browse("Album/${Uri.encode(s.id)}") }
    s.artistList.forEach { artist ->
        Entry("View artist", Icons.Rounded.Person, artist) { browse("Artist/${Uri.encode(artist)}") }
    }
}

@Composable
private fun MemoryForm(s: Song, actions: Actions, dismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var place by remember(s.id) { mutableStateOf("") }
    var note by remember(s.id) { mutableStateOf("") }
    var saving by remember(s.id) { mutableStateOf(false) }

    Column(
        Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Cover(actions, s, Modifier.size(48.dp))
            Titles(s.title, s.artist, Modifier.weight(1f), lines = 2)
        }
        OutlinedTextField(
            value = place,
            onValueChange = { if (it.length <= 120) place = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Place (optional)") },
            placeholder = { Text("Where were you?") },
            singleLine = true,
            shape = RoundedCornerShape(14.dp)
        )
        OutlinedTextField(
            value = note,
            onValueChange = { if (it.length <= 500) note = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Note (optional)") },
            placeholder = { Text("What stood out?") },
            minLines = 2,
            maxLines = 4,
            shape = RoundedCornerShape(14.dp)
        )
        FlowRow(
            Modifier.fillMaxWidth().padding(top = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            TextButton(onClick = dismiss, enabled = !saving) { Text("Cancel") }
            Button(
                enabled = !saving,
                onClick = {
                    saving = true
                    scope.launch {
                        val ok = actions.saveMemory(s, place.trim(), note.trim())
                        saving = false
                        if (ok) dismiss()
                    }
                }
            ) {
                Text(if (saving) "Saving..." else "Save memory")
            }
        }
    }
}

@Composable
private fun MenuChoices(visible: Boolean, content: @Composable () -> Unit) {
    AnimatedVisibility(visible,
        enter = expandVertically(expandFrom = Alignment.Top) + fadeIn(),
        exit = shrinkVertically(shrinkTowards = Alignment.Top) + fadeOut()) {
        content()
    }
}

@Composable
private fun PlaybackOptions(state: ScreenState, actions: Actions, show: (Panel) -> Unit) {
    var active by remember { mutableStateOf("") }
    var cleared by remember { mutableStateOf(false) }
    val quality = state.song?.quality.orEmpty()
    Row(Modifier.fillMaxWidth().padding(10.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(Icons.Rounded.Headphones, null, Modifier.size(ActionIconSize))
        Titles("System audio", quality.ifBlank { "No track selected" }, Modifier.weight(1f), lines = 2)
    }
    HorizontalDivider()
    @Composable
    fun Options(
        label: String,
        icon: ImageVector,
        value: String,
        selectedChoice: String,
        choices: List<String>,
        choose: (String) -> Unit
    ) {
        val isOpen = active == label
        Entry(label, icon, value, expandable = true, expanded = isOpen) { active = if (isOpen) "" else label }
        MenuChoices(isOpen) {
            FlowRow(
                Modifier.fillMaxWidth().padding(start = 42.dp, end = 10.dp, top = 2.dp, bottom = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                choices.forEach { choice ->
                    val isSelected = choice.equals(selectedChoice, ignoreCase = true)
                    Box(
                        Modifier.sizeIn(minWidth = ControlSize, minHeight = ControlSize).clip(RoundedCornerShape(16.dp))
                            .background(if (isSelected) colors.primaryContainer else colors.surfaceVariant)
                            .semantics { selected = isSelected }
                            .clickable(role = Role.Button) { choose(choice); active = "" }
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            choice,
                            color = if (isSelected) colors.onPrimaryContainer else colors.onSurface,
                            fontSize = 13.sp,
                            fontWeight = if (isSelected) FontWeight.Bold else FontWeight.Medium
                        )
                    }
                }
            }
        }
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Rounded.Speed, null, Modifier.size(ActionIconSize))
        Text("Speed", Modifier.weight(1f).padding(start = 8.dp), fontSize = if (LocalDensity.current.fontScale > 1.15f) 14.sp else 15.sp,
            lineHeight = 20.sp, fontWeight = FontWeight.SemiBold)
        Glyph(Icons.Rounded.Remove, "Slow down", enabled = state.speed > .75f) {
            actions.changeSpeed((state.speed - .25f).coerceAtLeast(.75f))
        }
        Text("${state.speed.toString().removeSuffix(".0")}×", fontSize = 14.sp, fontWeight = FontWeight.Bold)
        Glyph(Icons.Rounded.Add, "Speed up", enabled = state.speed < 2f) {
            actions.changeSpeed((state.speed + .25f).coerceAtMost(2f))
        }
    }
    val gain = if (LocalDensity.current.fontScale > 1.15f) state.gain else state.activeGainDb?.let { "${state.gain} %.1f dB".format(Locale.ROOT, it) } ?: state.gain
    Options("ReplayGain", Icons.Rounded.GraphicEq, gain, state.gain, listOf("Off", "Track", "Album"), actions.changeGain)
    val sleep = when (state.sleep) { 0 -> "Off"; -1 -> "End"; else -> "${state.sleep}m" }
    Options("Sleep timer", Icons.Rounded.Bedtime, sleep, sleep, listOf("Off", "15m", "30m", "45m", "60m", "End")) {
        actions.sleepAfter(if (it == "End") -1 else it.removeSuffix("m").toIntOrNull() ?: 0)
    }
    Entry("Cellular lossless", Icons.Rounded.SignalCellularAlt, if (state.cellularLossless) "On" else "Off",
        state.cellularLossless) { actions.changeCellularLossless(!state.cellularLossless) }
    val offlineSummary = if (state.offlineProgress.active && state.offlineProgress.total > 0) {
        "${state.offlineProgress.completed} / ${state.offlineProgress.total}"
    } else {
        state.offlinePolicy.label
    }
    Entry("Offline downloads", Icons.Rounded.OfflinePin, offlineSummary) {
        show(Panel.OfflinePolicy)
    }
    val appearanceLabel = state.appearance.replaceFirstChar(Char::uppercase)
    Options("Appearance", Icons.Rounded.Contrast, appearanceLabel, appearanceLabel,
        listOf("System", "Light", "Dark")) { actions.changeAppearance(it.lowercase()) }
    Entry("Listening stats", Icons.Rounded.BarChart) { show(Panel.Stats) }
    Entry("Pair a device", Icons.Rounded.QrCode2) { show(Panel.Pair) }
    HorizontalDivider(Modifier.padding(vertical = 4.dp))
    Entry("More settings", Icons.Rounded.Tune, expandable = true, expanded = active == "More") {
        active = if (active == "More") "" else "More"
    }
    MenuChoices(active == "More") {
        Column {
            Entry("Lyrics timing", Icons.Rounded.Lyrics, "${state.lyricsOffsetMs} ms") {
                actions.shiftLyricsOffset(-state.lyricsOffsetMs)
            }
            Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp), horizontalArrangement = Arrangement.SpaceEvenly) {
                TextButton({ actions.shiftLyricsOffset(-100) }) { Text("-100 ms", color = colors.onSurface) }
                TextButton({ actions.shiftLyricsOffset(100) }) { Text("+100 ms", color = colors.onSurface) }
            }
            Entry(if (cleared) "Cache cleared" else "Clear cache", Icons.Rounded.CleaningServices, "128 MiB") {
                actions.clearCache()
                cleared = true
            }
            if (state.queue.isNotEmpty()) Entry("Clear queue", Icons.Rounded.ClearAll, click = actions.clearQueue)
            Text(state.server, Modifier.padding(horizontal = 10.dp, vertical = 4.dp), fontSize = 12.sp,
                color = colors.onSurfaceVariant)
            if (state.status.isNotBlank()) Text(state.status, Modifier.padding(horizontal = 10.dp, vertical = 2.dp),
                fontSize = 12.sp, color = colors.onSurfaceVariant)
            Entry(if (state.syncing) "Syncing…" else "Sync now", Icons.Rounded.Sync, "${state.songs.size} songs") {
                if (!state.syncing) actions.refresh()
            }
            Entry("Sign out", Icons.AutoMirrored.Rounded.Logout, click = actions.signOut)
        }
    }
}

@Composable
private fun OfflinePolicyOptions(state: ScreenState, actions: Actions, dismiss: () -> Unit) {
    val scaled = LocalDensity.current.fontScale > 1.15f
    OfflinePolicy.entries.forEach { policy ->
        val selected = state.offlinePolicy == policy
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp).clip(RoundedCornerShape(14.dp))
                .background(if (selected) colors.secondaryContainer.copy(alpha = .72f) else Color.Transparent)
                .semantics { this.selected = selected }
                .clickable(role = Role.Button) {
                    actions.changeOfflinePolicy(policy)
                    dismiss()
                }
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            if (selected) {
                Icon(Icons.Rounded.Check, null, Modifier.size(ActionIconSize), tint = colors.primary)
            } else {
                Spacer(Modifier.size(ActionIconSize))
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    policy.label,
                    fontSize = if (scaled) 14.sp else 15.sp,
                    lineHeight = 20.sp,
                    fontWeight = if (selected) FontWeight.Bold else FontWeight.SemiBold,
                    color = colors.onSurface
                )
                Text(
                    policy.summary,
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                    color = colors.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

private fun formatListenDuration(ms: Long): String {
    val totalMin = (ms / 60_000L).coerceAtLeast(0L)
    if (totalMin < 60L) return "${totalMin}m"
    val hours = totalMin / 60L
    val mins = totalMin % 60L
    return if (mins > 0L) "${hours}h ${mins}m" else "${hours}h"
}

@Composable
private fun ListeningStatsPanel(state: ScreenState, actions: Actions, dismiss: () -> Unit) {
    val ranges = listOf("7d" to "7d", "30d" to "30d", "90d" to "90d", "all" to "All")
    var selectedRange by remember { mutableStateOf("30d") }
    var stats by remember { mutableStateOf<ListeningStats?>(null) }
    var loading by remember { mutableStateOf(true) }
    val songsById = remember(state.songs) { state.songs.associateBy(Song::id) }

    LaunchedEffect(selectedRange) {
        loading = true
        stats = actions.loadStats(selectedRange)
        loading = false
    }

    Column(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            ranges.forEach { (id, label) ->
                val isSelected = selectedRange == id
                Box(
                    Modifier.weight(1f).heightIn(min = 44.dp).clip(RoundedCornerShape(14.dp))
                        .background(if (isSelected) colors.primaryContainer else colors.surfaceVariant)
                        .semantics { selected = isSelected }
                        .clickable(role = Role.Button) { selectedRange = id },
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        label,
                        color = if (isSelected) colors.onPrimaryContainer else colors.onSurface,
                        fontSize = 13.sp,
                        fontWeight = if (isSelected) FontWeight.Bold else FontWeight.Medium
                    )
                }
            }
        }

        val current = stats
        when {
            loading && current == null -> {
                Text("Loading stats…", Modifier.padding(8.dp), fontSize = 14.sp, color = colors.onSurfaceVariant)
            }
            current == null -> {
                Text("Could not load listening stats right now.", Modifier.padding(8.dp), fontSize = 14.sp, color = colors.onSurfaceVariant)
            }
            else -> {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StatCard("${current.totalPlays}", "Plays", Modifier.weight(1f))
                    StatCard(formatListenDuration(current.totalDurationMs), "Listened", Modifier.weight(1f))
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StatCard("${current.uniqueArtists}", "Artists", Modifier.weight(1f))
                    StatCard("${current.streakDays}d", "Streak", Modifier.weight(1f))
                }

                if (current.topTracks.isNotEmpty()) {
                    Text("Top songs", Modifier.padding(start = 4.dp, top = 4.dp), fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold, color = colors.onSurfaceVariant)
                    current.topTracks.take(5).forEach { item ->
                        val song = item.trackId?.let(songsById::get)
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(RoundedCornerShape(12.dp))
                                .then(if (song != null) Modifier.clickable(role = Role.Button) {
                                    actions.load(listOf(song), 0)
                                    dismiss()
                                } else Modifier)
                                .padding(horizontal = 6.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            if (song != null) Cover(actions, song, Modifier.size(36.dp))
                            Column(Modifier.weight(1f)) {
                                Text(item.title.ifBlank { "Untitled" }, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(item.artist, fontSize = 12.sp, color = colors.onSurfaceVariant,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            Text("${item.playCount}×", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = colors.onSurfaceVariant)
                        }
                    }
                }

                if (current.topArtists.isNotEmpty()) {
                    Text("Top artists", Modifier.padding(start = 4.dp, top = 2.dp), fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold, color = colors.onSurfaceVariant)
                    current.topArtists.take(5).forEach { item ->
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Text(item.artist, Modifier.weight(1f), fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(
                                "${item.playCount} ${if (item.playCount == 1) "play" else "plays"} · ${formatListenDuration(item.durationMs)}",
                                fontSize = 12.sp,
                                color = colors.onSurfaceVariant
                            )
                        }
                    }
                }

                if (current.totalPlays == 0) {
                    Text("No plays recorded in this window yet.", Modifier.padding(8.dp), fontSize = 13.sp, color = colors.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
private fun StatCard(value: String, label: String, modifier: Modifier = Modifier) {
    Column(
        modifier.clip(RoundedCornerShape(14.dp)).background(colors.surfaceVariant.copy(alpha = .65f))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp)
    ) {
        Text(value, fontSize = 18.sp, fontWeight = FontWeight.Bold, color = colors.onSurface)
        Text(label, fontSize = 12.sp, color = colors.onSurfaceVariant)
    }
}

@Composable
private fun AudioSourceOptions(
    song: Song,
    state: ScreenState,
    actions: Actions,
    dismiss: () -> Unit
) {
    val onDemand = state.onDemand[song.id] ?: return
    val readyTrack = onDemand.takeIf { it.upgradeStatus == "ready" }?.upgradedTrack
    val readyCodec = readyTrack?.quality?.substringBefore(" · ")?.trim().orEmpty().ifEmpty { "FLAC" }
    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (readyTrack != null) {
            Button(
                onClick = {
                    dismiss()
                    actions.switchOnDemandToLibrary(song.id)
                },
                modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp),
                shape = RoundedCornerShape(14.dp)
            ) {
                Icon(Icons.Rounded.AutoAwesome, null, Modifier.size(16.dp))
                Spacer(Modifier.width(8.dp))
                Text("Switch to $readyCodec in library", fontWeight = FontWeight.SemiBold)
            }
        } else {
            val statusText = when (onDemand.upgradeStatus) {
                "searching" -> "Searching Soulseek for highest-quality match…"
                "downloading" -> "Downloading ${onDemand.upgradeCodec?.uppercase(Locale.ROOT) ?: "audio"} from Soulseek…"
                "importing" -> "Applying ReplayGain and importing to library…"
                else -> onDemand.upgradeError ?: "No library upgrade available yet."
            }
            Text(
                statusText,
                Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                fontSize = 13.sp,
                color = colors.onSurfaceVariant
            )
        }
        if (onDemand.youtubeCandidates.isNotEmpty()) {
            HorizontalDivider(Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
            Text(
                "YouTube match",
                Modifier.padding(start = 10.dp, end = 10.dp, top = 4.dp, bottom = 2.dp),
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.onSurfaceVariant
            )
            onDemand.youtubeCandidates.forEach { candidate ->
                val active = candidate.id == onDemand.youtubeVideoId
                val thumbSong = remember(candidate) {
                    song.copy(id = "yt_${candidate.id}", cover = candidate.thumbnailUrl.orEmpty())
                }
                val meta = if (candidate.durationMs > 0L) {
                    "${candidate.channel} · ${clock(candidate.durationMs)}"
                } else {
                    candidate.channel
                }
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(if (active) colors.surfaceVariant.copy(alpha = 0.72f) else Color.Transparent)
                        .clickable(role = Role.Button) {
                            dismiss()
                            actions.selectOnDemandYoutubeMatch(song.id, candidate.id)
                        }
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Cover(actions, thumbSong, Modifier.size(38.dp), 128, 8.dp)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            candidate.title,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            meta,
                            fontSize = 12.sp,
                            color = colors.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    if (active) {
                        Icon(Icons.Rounded.Check, "Selected", Modifier.size(18.dp), tint = colors.primary)
                    }
                }
            }
        }
    }
}
