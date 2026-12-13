package me.c137.grace

import android.net.Uri
import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.QueueMusic
import androidx.compose.material.icons.automirrored.rounded.*
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.*
import androidx.lifecycle.*
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.input.key.*
import androidx.compose.ui.input.pointer.pointerInput
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import kotlinx.coroutines.delay

@Composable
fun Sunrise(seed: String) {
    val hue = (seed.hashCode().toLong() and 0xffff) % 360L
    Canvas(Modifier.fillMaxSize()) {
        val w = size.width
        val h = size.height
        val main = if (seed == "Grace") 232f else hue.toFloat()
        drawRect(Brush.verticalGradient(listOf(Color.hsl(main, .52f, .34f),
            Color.hsl((main + 34) % 360, .8f, .78f))))
        drawCircle(Color(0xFFFFE4BB), size.minDimension * .29f, Offset(w * .62f, h * .46f))
        repeat(3) { n ->
            val y = h * (.7f + n * .085f)
            drawPath(Path().apply {
                moveTo(0f, y)
                cubicTo(w * .3f, y - h * .35f, w * .55f, y + h * .32f, w, y - h * .14f)
                lineTo(w, h); lineTo(0f, h); close()
            }, Color.hsl(main, .48f, .42f - n * .11f))
        }
        drawPath(Path().apply {
            moveTo(.26f*w, .38f*h)
            quadraticTo(.4f*w, .35f*h, .46f*w, .43f*h)
            quadraticTo(.55f*w, .3f*h, .74f*w, .29f*h)
            quadraticTo(.52f*w, .39f*h, .46f*w, .53f*h)
            quadraticTo(.41f*w, .42f*h, .26f*w, .38f*h)
        }, Color.White)
    }
}

@Composable
fun Cover(actions: Actions, s: Song, modifier: Modifier, width: Int = 128) {
    Box(modifier.clip(RoundedCornerShape(5.dp))) {
        Sunrise(s.album)
        if (s.cover.isNotBlank()) actions.image(s, width)
    }
}

@Composable
fun CoverImage(lib: Library, s: Song, width: Int = 512) {
    val context = LocalContext.current
    val request = remember(s.cover, lib, width) {
        ImageRequest.Builder(context)
            .data(lib.cover(s, width))
            .size(width)
            .diskCacheKey("${lib.account}:${s.cover}:$width")
            .build()
    }
    AsyncImage(request, null, lib.images, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
}

@Composable
fun Play(playing: Boolean, toggle: () -> Unit, size: Int = 64) {
    FilledIconButton(toggle, Modifier.size(size.dp)) {
        Icon(if (playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
            if (playing) "Pause" else "Play", Modifier.size((size * .56f).dp))
    }
}

@Composable
fun Titles(
    s: Song,
    modifier: Modifier,
    active: Boolean = false,
    titleMaxLines: Int = 1,
    artistMaxLines: Int = 1
) {
    Column(modifier) {
        Text(
            s.title,
            color = if (active) colors.primary else Color.Unspecified,
            fontSize = 16.sp,
            lineHeight = 20.sp,
            fontWeight = FontWeight.Medium,
            maxLines = titleMaxLines,
            overflow = TextOverflow.Ellipsis
        )
        Text(
            s.artist,
            fontSize = 14.sp,
            lineHeight = 18.sp,
            color = colors.onSurfaceVariant,
            maxLines = artistMaxLines,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Composable
fun Mini(state: ScreenState, actions: Actions) {
    val s = state.song ?: return
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val narrow = maxWidth < 360.dp
        val scaled = LocalDensity.current.fontScale > 1.15f
        val compact = narrow && scaled
        val outerPad = if (compact) 8.dp else 12.dp
        val innerPad = if (compact) 8.dp else 10.dp
        val gap = if (compact) 8.dp else 12.dp
        val coverSize = if (compact) 38.dp else 46.dp
        Row(Modifier.testTag("mini").padding(outerPad).fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(colors.surfaceVariant)
            .clickable(role = Role.Button, onClickLabel = "Open Now Playing") { actions.open("Now Playing") }.padding(innerPad),
            horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
            Cover(actions, s, Modifier.size(coverSize))
            Titles(s, Modifier.weight(1f), titleMaxLines = if (narrow || scaled) 2 else 1)
            Play(state.playing, actions.toggle, 48)
            val hasNext = state.queue.isNotEmpty() && state.current < state.queue.lastIndex
            Glyph(Icons.Rounded.SkipNext, "Next", enabled = hasNext) { actions.go(state.current + 1) }
        }
    }
}

@Composable
fun rememberPositionState(p: Playback, interval: Long = 1000L, verses: List<Verse> = emptyList(), offsetMs: Int = 0): State<Long> {
    val owner = LocalLifecycleOwner.current
    val time = remember(p.song) { mutableLongStateOf(p.player.currentPosition.coerceAtLeast(0)) }
    LaunchedEffect(p.song, p.playing, owner, p.seekEpoch, p.speed, verses, offsetMs) {
        owner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            do {
                val t = p.player.currentPosition.coerceAtLeast(0)
                time.longValue = t
                val cue = nextCue(verses, t + offsetMs)?.let {
                    (((it - (t + offsetMs)) / p.speed).toLong()).coerceIn(100L, interval)
                }
                val second = (((1000L - (t % 1000L)).coerceAtLeast(100L) / p.speed).toLong()).coerceAtLeast(100L)
                delay(cue ?: second)
            } while (p.playing)
        }
    }
    return time
}

@Composable
fun position(p: Playback, interval: Long = 1000L, verses: List<Verse> = emptyList(), offsetMs: Int = 0): Long =
    rememberPositionState(p, interval, verses, offsetMs).value

private fun compactQuality(quality: String): String {
    val parts = quality.split("·").map(String::trim).filter(String::isNotEmpty)
    if (parts.isEmpty()) return quality
    val codec = parts.first()
    val bits = parts.firstOrNull { it.endsWith("bit") }?.removeSuffix("bit")?.trim()
    val rate = parts.firstOrNull { it.endsWith("kHz") }?.removeSuffix("kHz")?.trim()
        ?.removeSuffix(".0")
    return when {
        bits != null && rate != null -> "$codec $bits/$rate"
        parts.size >= 2 -> "$codec ${parts[1]}"
        else -> codec
    }
}

@Composable
fun GraceSeekBar(s: Song, saved: Boolean, time: @Composable () -> Long, seek: (Long) -> Unit,
                 modifier: Modifier, compact: Boolean = false) {
    val knownDuration = s.duration > 0L
    val duration = s.duration.coerceAtLeast(1L)
    var drag by remember(s.id) { mutableStateOf<Long?>(null) }
    var focused by remember { mutableStateOf(false) }
    val current = time()
    val shown = if (knownDuration) (drag ?: current.coerceIn(0, duration)) else current.coerceAtLeast(0L)
    val indicator by animateDpAsState(if (drag == null) 10.dp else 22.dp)
    val accent = colors.primary
    val dark = colors.background.luminance() < 0.5f
    val base = colors.onSurface.copy(alpha = if (dark) 0.38f else 0.48f)
    val commit by rememberUpdatedState(seek)
    Box(modifier) {
        Row(Modifier.fillMaxWidth().padding(top = 28.dp),
            horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            val style = TextStyle(fontSize = 12.sp, fontFeatureSettings = "tnum", color = colors.onSurfaceVariant)
            Text(if (knownDuration) clock(shown) else if (current > 0L) clock(current) else "--:--", style = style)
            val quality = buildAnnotatedString {
                if (saved) {
                    withStyle(SpanStyle(color = colors.tertiary, fontWeight = FontWeight.SemiBold)) { append("✓") }
                    append(if (compact) " " else "  ")
                }
                append(if (compact) compactQuality(s.quality) else s.quality)
            }
            Text(quality, Modifier.weight(1f).padding(horizontal = if (compact) 6.dp else 10.dp),
                style = style, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
            Text(durationLabel(s.duration), style = style)
        }
        val railBase = Modifier.fillMaxWidth().height(48.dp).semantics {
            contentDescription = "Playback position"
            stateDescription = if (knownDuration) "${clock(shown)} of ${clock(duration)}" else "Duration unavailable"
            if (knownDuration) {
                progressBarRangeInfo = ProgressBarRangeInfo(shown.toFloat(), 0f..duration.toFloat())
                setProgress { seek(it.toLong().coerceIn(0, duration)); true }
            } else {
                disabled()
            }
        }
        val railModifier = if (knownDuration) {
            railBase.onKeyEvent {
                if (it.type != KeyEventType.KeyDown) return@onKeyEvent false
                val target = when (it.key) {
                    Key.DirectionLeft -> shown - 5000
                    Key.DirectionRight -> shown + 5000
                    Key.MoveHome -> 0L
                    Key.MoveEnd -> duration
                    else -> return@onKeyEvent false
                }
                seek(target.coerceIn(0, duration))
                true
            }.onFocusChanged { focused = it.isFocused }.focusable().pointerInput(s.id, duration) {
                fun at(x: Float) = (x / size.width * duration).toLong().coerceIn(0, duration)
                awaitEachGesture {
                    val down = awaitFirstDown()
                    drag = at(down.position.x)
                    try {
                        do {
                            val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                            if (change.isConsumed) break
                            drag = at(change.position.x)
                            change.consume()
                            if (!change.pressed) commit(at(change.position.x))
                        } while (change.pressed)
                    } finally {
                        drag = null
                    }
                }
            }
        } else {
            railBase
        }
        Canvas(railModifier) {
            val x = if (knownDuration) shown.toFloat() / duration * size.width else 0f
            val railY = 12.dp.toPx()
            if (focused && knownDuration) {
                drawRoundRect(
                    color = accent,
                    topLeft = Offset(1.dp.toPx(), 1.dp.toPx()),
                    size = Size(size.width - 2.dp.toPx(), 22.dp.toPx()),
                    cornerRadius = CornerRadius(6.dp.toPx(), 6.dp.toPx()),
                    style = Stroke(width = 2.dp.toPx())
                )
            }
            val top = Offset(0f, railY - 1.dp.toPx())
            drawRect(base, top, Size(size.width, 2.dp.toPx()))
            if (knownDuration) {
                drawRect(accent, top, Size(x, 2.dp.toPx()))
                val w = if (drag == null) 3.dp.toPx() else 5.dp.toPx()
                drawRect(accent, Offset((x - w / 2).coerceIn(0f, size.width - w), railY - indicator.toPx() / 2),
                    Size(w, indicator.toPx()))
            }
        }
    }
}

@Composable
private fun Sleeves(state: ScreenState, actions: Actions, full: Boolean, width: Dp, startPadding: Dp) {
    val s = state.song ?: return
    val next = state.queue.getOrNull(state.current + 1)
    val haptic = LocalHapticFeedback.current
    var offset by remember { mutableFloatStateOf(0f) }
    val slide by animateFloatAsState(offset, spring(stiffness = 900f))
    Box(Modifier.fillMaxWidth().clip(RectangleShape).padding(start = startPadding)) {
        val stride = width + 12.dp
        val threshold = with(LocalDensity.current) { width.toPx() * .21f }
        val moving = rememberDraggableState { offset = (offset + it).coerceIn(-threshold * 1.5f, threshold * 1.5f) }
        var previousIndex by remember { mutableIntStateOf(state.current) }
        val forward = state.current >= previousIndex
        SideEffect { previousIndex = state.current }
        Box(Modifier.fillMaxWidth().height(width).graphicsLayer { translationX = slide }) {
            val dir = if (forward) 1 else -1
            AnimatedContent(s, transitionSpec = {
                (slideInHorizontally(tween(300)) { dir * it } + fadeIn()) togetherWith
                    (slideOutHorizontally(tween(300)) { -dir * it } + fadeOut())
            }, label = "Sleeve") { track ->
                Cover(actions, track, Modifier.size(width).testTag("artwork").semantics {
                    contentDescription = track.album
                    customActions = buildList {
                        if (state.current < state.queue.lastIndex) {
                            add(CustomAccessibilityAction("Next track") { actions.go(state.current + 1); true })
                        }
                        if (state.current > 0) {
                            add(CustomAccessibilityAction("Previous track") { actions.go(state.current - 1); true })
                        }
                    }
                }.draggable(moving, Orientation.Horizontal, onDragStopped = { velocity ->
                    val target = when {
                        offset < -threshold || velocity < -900 -> state.current + 1
                        offset > threshold || velocity > 900 -> state.current - 1
                        else -> -1
                    }
                    offset = 0f
                    if (target in state.queue.indices) {
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        actions.go(target)
                    }
                }).clickable(role = Role.Button, onClickLabel = if (full) "Open album" else "Open Now Playing") {
                    actions.open(if (full) "Album/${Uri.encode(track.id)}" else "Now Playing")
                }, width = 512)
            }
            if (!full && next != null) {
                Cover(actions, next, Modifier.offset(x = stride).size(width)
                    .semantics { contentDescription = "Play next: ${next.title}" }
                    .clickable(role = Role.Button, onClickLabel = "Play next: ${next.title}") {
                        actions.go(state.current + 1)
                    }, width = 512)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PlayerContent(state: ScreenState, actions: Actions, full: Boolean, time: @Composable () -> Long) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val viewportWidth = maxWidth
        val viewportHeight = maxHeight
        val scaled = LocalDensity.current.fontScale > 1.15f
        val narrow = viewportWidth < 360.dp
        val compactHeader = full && scaled && narrow
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
            if (full) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Glyph(Icons.AutoMirrored.Rounded.ArrowBack, "Back", click = actions.back)
                    if (compactHeader) {
                        Spacer(Modifier.weight(1f))
                    } else {
                        Text("Now Playing", Modifier.weight(1f).semantics { heading() }, fontFamily = FontFamily.Serif,
                            fontSize = 20.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Glyph(Icons.Rounded.Lyrics, "Lyrics") { actions.open("Lyrics") }
                    Glyph(Icons.Rounded.Tune, "Playback settings") { actions.open("Playback settings") }
                }
                if (compactHeader) {
                    Text("Now Playing", Modifier.padding(start = 24.dp, end = 24.dp, bottom = 6.dp).semantics { heading() },
                        fontFamily = FontFamily.Serif, fontSize = 22.sp, maxLines = 1)
                }
            } else {
                Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 24.dp, end = 8.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Mark(if (scaled) 32 else 38, Modifier.weight(1f))
                    Glyph(Icons.Rounded.LibraryMusic, "Collection") { actions.open("Collection") }
                    Glyph(Icons.Rounded.Search, "Search") { actions.open("Search") }
                    Glyph(Icons.Rounded.Tune, "Playback settings") { actions.open("Playback settings") }
                }
            }
            val s = state.song
            if (s == null) {
                Column(Modifier.padding(horizontal = 24.dp)) {
                    Box(Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(8.dp))) { Sunrise("Grace") }
                    if (state.songs.isEmpty()) {
                        Text(if (state.syncing) "Finding your music…" else "Your library is quiet",
                            Modifier.padding(vertical = 22.dp), fontFamily = FontFamily.Serif, fontSize = 28.sp)
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Button(actions.refresh, Modifier.heightIn(min = 48.dp)) { Text("Sync library") }
                            OutlinedButton({ actions.open("Playback settings") }, Modifier.heightIn(min = 48.dp)) {
                                Text("Playback settings")
                            }
                        }
                    } else {
                        Text("Queue is empty",
                            Modifier.padding(vertical = 22.dp), fontFamily = FontFamily.Serif, fontSize = 28.sp)
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Button({ actions.open("Collection") }, Modifier.heightIn(min = 48.dp)) { Text("Browse collection") }
                            OutlinedButton({ actions.open("Playback settings") }, Modifier.heightIn(min = 48.dp)) {
                                Text("Playback settings")
                            }
                        }
                    }
                }
            } else {
                val contentWidth = viewportWidth - 48.dp
                val reserve = when {
                    full && narrow && scaled -> 500.dp
                    scaled -> 470.dp
                    else -> 430.dp
                }
                val width = when {
                    full -> minOf(contentWidth, (viewportHeight - reserve).coerceAtLeast(160.dp))
                    state.current == state.queue.lastIndex -> contentWidth
                    else -> minOf(contentWidth * .91f, (contentWidth - 40.dp).coerceAtLeast(160.dp))
                }
                val startPadding = if (full) (viewportWidth - width) / 2 else 24.dp
                Sleeves(state, actions, full, width, startPadding)
                val titleSize = when {
                    full && narrow && scaled -> 22.sp
                    narrow -> 26.sp
                    else -> 32.sp
                }
                val titleLine = when {
                    full && narrow && scaled -> 27.sp
                    narrow -> 32.sp
                    else -> 39.sp
                }
                val headerRowModifier = if (full) {
                    Modifier.fillMaxWidth().padding(horizontal = 24.dp)
                        .padding(top = if (viewportHeight < 720.dp) 10.dp else 14.dp)
                } else {
                    Modifier.padding(start = startPadding, top = 14.dp).width(width)
                }
                Row(headerRowModifier, verticalAlignment = if (full) Alignment.Top else Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(end = 10.dp)) {
                        Box(Modifier.testTag("title").widthIn(min = 48.dp).heightIn(min = 48.dp)
                            .clickable(role = Role.Button, onClickLabel = if (full) "Open album" else "Open Now Playing") {
                                actions.open(if (full) "Album/${Uri.encode(s.id)}" else "Now Playing")
                            }, contentAlignment = Alignment.CenterStart) {
                            Text(s.title, fontSize = titleSize, lineHeight = titleLine,
                                letterSpacing = (-.8).sp, fontFamily = FontFamily.Serif,
                                maxLines = if (full) Int.MAX_VALUE else 2,
                                overflow = if (full) TextOverflow.Clip else TextOverflow.Ellipsis)
                        }
                        Box(Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp)
                            .clickable(role = Role.Button, onClickLabel = "Open artist") {
                                actions.open("Artist/${Uri.encode(s.id)}")
                            }, contentAlignment = Alignment.CenterStart) {
                            Text(s.artist, fontSize = 17.sp, color = colors.onSurfaceVariant,
                                maxLines = if (full) 3 else if (narrow || scaled) 2 else 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    if (full) Star(state, actions, s) else Play(state.playing, actions.toggle)
                }
                GraceSeekBar(s, s.id in state.pins, time, actions.seek,
                    Modifier.padding(start = startPadding).width(width), compact = narrow && scaled)
                Column(Modifier.padding(horizontal = 24.dp)) {
                    if (full) Row(Modifier.fillMaxWidth().padding(top = if (viewportHeight < 720.dp) 8.dp else 14.dp),
                        horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Pin(state, actions, s)
                        Glyph(Icons.Rounded.SkipPrevious, "Previous", click = actions.previous)
                        Play(state.playing, actions.toggle)
                        val hasNext = state.queue.isNotEmpty() && state.current < state.queue.lastIndex
                        Glyph(Icons.Rounded.SkipNext, "Next", enabled = hasNext) { actions.go(state.current + 1) }
                        Glyph(Icons.AutoMirrored.Outlined.QueueMusic, "Queue") { actions.open("Queue") }
                    }
                    Row(Modifier.fillMaxWidth().padding(top = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text("Up next", Modifier.weight(1f).semantics { heading() }, fontFamily = FontFamily.Serif, fontSize = 24.sp)
                        TextButton({ actions.open("Queue") }) { Text("Queue", fontSize = 16.sp) }
                    }
                    if (state.current == state.queue.lastIndex) Text("End of queue", color = colors.onSurfaceVariant)
                    for (index in state.current + 1..minOf(state.current + 2, state.queue.lastIndex)) {
                        val track = state.queue[index]
                        Row(Modifier.fillMaxWidth()
                            .clickable(role = Role.Button, onClickLabel = "Play ${track.title}") { actions.go(index) }
                            .padding(vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Cover(actions, track, Modifier.size(46.dp))
                            Titles(track, Modifier.weight(1f),
                                titleMaxLines = if (narrow || scaled) 2 else 1,
                                artistMaxLines = if (narrow || scaled) 2 else 1)
                            if (track.id in state.pins) {
                                Icon(Icons.Outlined.CheckCircle, "Pinned offline", Modifier.size(16.dp), tint = colors.tertiary)
                            }
                            Text(durationLabel(track.duration), style = TextStyle(fontSize = 13.sp,
                                fontFeatureSettings = "tnum", color = colors.onSurfaceVariant))
                        }
                    }
                }
            }
            Column(Modifier.padding(horizontal = 24.dp)) {
                if (state.problem.isNotEmpty()) {
                    Text(state.problem, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = colors.error)
                }
                if (state.status.isNotEmpty()) {
                    TextButton(actions.refresh, Modifier.heightIn(min = 48.dp)) {
                        Text(state.status, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                    }
                }
            }
        }
    }
}
