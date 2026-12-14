package me.c137.grace

import android.net.Uri
import androidx.compose.animation.core.*
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.*
import androidx.compose.ui.input.nestedscroll.*
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.input.pointer.util.addPointerInputChange
import androidx.compose.ui.layout.*
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.lifecycle.*
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.Player
import coil3.compose.AsyncImage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.ceil
import kotlin.math.roundToInt

@Composable
fun Cover(actions: Actions, s: Song, modifier: Modifier, width: Int = 128, radius: Dp = 10.dp) {
    Box(modifier.clip(RoundedCornerShape(radius))) {
        GeneratedCover(s, Modifier.fillMaxSize())
        if (s.cover.isNotBlank()) actions.image(s, width)
    }
}

@Composable
fun CoverImage(lib: Library, s: Song, width: Int = 512) {
    val request = remember(s.cover, lib, width, s.cover in lib.pinnedCovers) { artRequest(lib, s, width) }
    var loaded by remember(request) { mutableStateOf(false) }
    AsyncImage(request, null, lib.images, Modifier.fillMaxSize()
        .then(if (loaded) Modifier.background(colors.surfaceVariant) else Modifier),
        onSuccess = { loaded = true }, contentScale = ContentScale.Fit)
}

@Composable
fun Titles(title: String, artist: String, modifier: Modifier = Modifier, active: Boolean = false,
           lines: Int = 1, titleSize: Int = 15) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(title, fontSize = titleSize.sp, lineHeight = (titleSize + 5).sp, fontWeight = FontWeight.Bold,
            letterSpacing = (-.25).sp, maxLines = lines, overflow = TextOverflow.Ellipsis,
            color = if (active) colors.primary else colors.onSurface)
        Text(artist, fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium,
            maxLines = lines, overflow = TextOverflow.Ellipsis, color = colors.onSurfaceVariant)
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

@Composable
fun GraceSeekBar(s: Song, time: @Composable () -> Long, seek: (Long) -> Unit) {
    val knownDuration = s.duration > 0L
    val duration = s.duration.coerceAtLeast(1L)
    var drag by remember(s.id) { mutableStateOf<Long?>(null) }
    var focused by remember { mutableStateOf(false) }
    val current = time()
    val shown = if (knownDuration) (drag ?: current.coerceIn(0, duration)) else current.coerceAtLeast(0L)
    val indicator by animateDpAsState(if (drag == null) 22.dp else 26.dp)
    val accent = colors.primary
    val dark = colors.background.luminance() < 0.5f
    val base = colors.onSurface.copy(alpha = if (dark) 0.5f else 0.58f)
    val commit by rememberUpdatedState(seek)
    Box(Modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth().padding(top = 34.dp),
            horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            val style = TextStyle(fontSize = 12.sp, fontFeatureSettings = "tnum", color = colors.onSurfaceVariant)
            Text(if (knownDuration) clock(shown) else if (current > 0L) clock(current) else "--:--", style = style)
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
            val railY = 18.dp.toPx()
            if (focused && knownDuration) {
                drawRoundRect(
                    color = accent,
                    topLeft = Offset(1.dp.toPx(), 1.dp.toPx()),
                    size = Size(size.width - 2.dp.toPx(), 22.dp.toPx()),
                    cornerRadius = CornerRadius(6.dp.toPx(), 6.dp.toPx()),
                    style = Stroke(width = 2.dp.toPx())
                )
            }
            val right = (x + 6.dp.toPx()).coerceAtMost(size.width)
            drawLine(base, Offset(right, railY), Offset(size.width, railY), 4.dp.toPx(), StrokeCap.Round)
            if (knownDuration) {
                val end = (x - 6.dp.toPx()).coerceAtLeast(0f)
                val wave = Path().apply {
                    moveTo(0f, railY)
                    var px = 0f
                    while (px < end) {
                        px = minOf(px + 1.dp.toPx(), end)
                        lineTo(px, railY + 2.6.dp.toPx() * kotlin.math.sin(px / 3.dp.toPx()))
                    }
                }
                drawPath(wave, accent, style = Stroke(3.dp.toPx(), cap = StrokeCap.Round))
                val w = 5.dp.toPx()
                drawRoundRect(accent, Offset((x - w / 2).coerceIn(0f, (size.width - w).coerceAtLeast(0f)),
                    railY - indicator.toPx() / 2), Size(w, indicator.toPx()), CornerRadius(w))
            }
        }
    }
}

@Composable
internal fun PlayerHeading(
    title: String, arrangement: Arrangement.Horizontal = Arrangement.spacedBy(6.dp),
    actions: @Composable FlowRowScope.() -> Unit = {}
) {
    Box(Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(horizontal = ContentGutter, vertical = 8.dp),
        contentAlignment = Alignment.CenterStart) {
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = arrangement,
            verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Heading(title, Modifier.align(Alignment.CenterVertically).padding(end = 8.dp))
            actions()
        }
    }
}

// Track the finger directly. Grabbing a returning item keeps its visible offset.
internal class DragOffset {
    var pixels by mutableFloatStateOf(0f)
    private var rebound: Job? = null

    fun grab() { rebound?.cancel() }

    fun settle(scope: CoroutineScope, velocity: Float) {
        rebound = scope.launch {
            animate(pixels, 0f, initialVelocity = velocity, animationSpec = spring(.86f, 580f)) { value, _ ->
                pixels = value
            }
        }
    }
}

// A system cancellation after crossing the distance threshold is not a drop.
// Pass null separately from a deliberate release at zero velocity.
@Composable
internal fun Modifier.playerDrag(
    orientation: Orientation, onStart: () -> Unit = {}, onDrag: (Float) -> Unit, onStop: (Float?) -> Unit
): Modifier {
    val start by rememberUpdatedState(onStart)
    val move by rememberUpdatedState(onDrag)
    val stop by rememberUpdatedState(onStop)
    return pointerInput(orientation) {
        val tracker = VelocityTracker()
        detectDragGestures(
            orientationLock = orientation,
            onDragStart = { down, _, _ ->
                tracker.resetTracking()
                tracker.addPointerInputChange(down)
                start()
            },
            onDragEnd = { up ->
                tracker.addPointerInputChange(up)
                val velocity = tracker.calculateVelocity()
                stop(if (orientation == Orientation.Horizontal) velocity.x else velocity.y)
            },
            onDragCancel = { stop(null) },
            onDrag = { change, delta ->
                tracker.addPointerInputChange(change)
                move(if (orientation == Orientation.Horizontal) delta.x else delta.y)
            }
        )
    }
}

private fun ScreenState.adjacent(step: Int): Int? {
    val index = current + step
    return when {
        index in queue.indices -> index
        repeatMode == Player.REPEAT_MODE_ALL && queue.isNotEmpty() -> index.mod(queue.size)
        else -> null
    }
}

@Composable
private fun Modifier.trackSwipe(state: ScreenState, actions: Actions): Modifier {
    val offset = remember { DragOffset() }
    val scope = rememberCoroutineScope()
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    val flick = with(density) { 650.dp.toPx() }
    var width by remember { mutableFloatStateOf(0f) }
    var distance by remember { mutableFloatStateOf(0f) }
    val previous = state.adjacent(-1)
    val next = state.adjacent(1)
    return onSizeChanged { width = it.width.toFloat() }
        .playerDrag(Orientation.Horizontal,
            onStart = {
                offset.grab()
                distance = offset.pixels
            },
            onDrag = { delta ->
                distance += delta
                val blocked = if (distance > 0f) previous == null else next == null
                offset.pixels = if (blocked) distance * .18f else distance
            },
            onStop = { velocity ->
                val threshold = minOf(width * .24f, with(density) { 96.dp.toPx() })
                val target = when {
                    velocity == null -> null
                    velocity <= -flick -> next
                    velocity >= flick -> previous
                    distance < -threshold -> next
                    distance > threshold -> previous
                    else -> null
                }
                if (target != null) {
                    haptic.performHapticFeedback(HapticFeedbackType.GestureEnd)
                    actions.go(target)
                }
                offset.settle(scope, velocity?.coerceIn(-2 * flick, 2 * flick) ?: 0f)
            })
        .graphicsLayer { translationX = offset.pixels }
}

@Composable
private fun BoxScope.MiniProgress(song: Song, time: @Composable () -> Long) {
    if (song.duration <= 0L) return
    val tint = colors.primary.copy(alpha = .15f)
    val fraction by animateFloatAsState((time().toFloat() / song.duration).coerceIn(0f, 1f),
        spring(stiffness = 365f), visibilityThreshold = .0001f, label = "Mini playback progress")
    Canvas(Modifier.matchParentSize()) {
        drawRect(tint, size = Size(size.width * fraction, size.height))
    }
}

@Composable
private fun SheetHandle() {
    Box(Modifier.fillMaxWidth().height(16.dp), contentAlignment = Alignment.Center) {
        Spacer(Modifier.size(36.dp, 4.dp).background(colors.onSurfaceVariant.copy(.42f), CircleShape))
    }
}

private fun PlayerPage.level() = when (this) {
    PlayerPage.Mini -> 0f
    PlayerPage.Cover -> 1f
    else -> 2f
}

@Composable
fun PlayerSheet(
    state: ScreenState, actions: Actions, page: PlayerPage, change: (PlayerPage) -> Unit,
    browse: (String) -> Unit, show: (Panel) -> Unit, source: Backdrop?,
    time: @Composable () -> Long, lyrics: @Composable () -> Unit
) {
    val song = state.song ?: return
    val mini = miniHeight()
    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
        val density = LocalDensity.current
        val height = constraints.maxHeight.toFloat()
        val travel = with(density) { height - (mini + 10.dp).toPx() }.coerceAtLeast(1f)
        val position = remember { Animatable(page.level(), visibilityThreshold = .0005f) }
        var drag by remember { mutableStateOf<Float?>(null) }
        var releaseVelocity by remember { mutableFloatStateOf(0f) }
        var secondary by remember { mutableStateOf(if (page == PlayerPage.Lyrics) page else PlayerPage.Queue) }
        val level by remember { derivedStateOf { (drag ?: position.value).coerceIn(0f, 2f) } }
        val showMini by remember { derivedStateOf { level < .24f } }
        val showCover by remember { derivedStateOf { level > 0f && level < 2f } }
        val showSecondary by remember { derivedStateOf { level > 1f } }
        SideEffect {
            if (page.level() == 2f) secondary = page
            else if (!showSecondary) secondary = PlayerPage.Queue
        }
        // The mini player travels less than a full page. Switch units at the cover
        // anchor, including when the user reverses a pull before lifting.
        val shift by rememberUpdatedState<(Float) -> Float>({ delta ->
            val pixels = if (level <= 1f) level * travel else travel + (level - 1f) * height
            val min = if (page.level() == 2f) travel else 0f
            val max = if (page == PlayerPage.Mini) travel else travel + height
            val moved = (pixels - delta).coerceIn(min, max)
            drag = if (moved <= travel) moved / travel else 1f + (moved - travel) / height
            pixels - moved
        })
        var settled by remember { mutableIntStateOf(0) }
        val settle by rememberUpdatedState<(Float?) -> Unit>({ velocity ->
            val current = level
            val threshold = with(density) { 580.dp.toPx() }
            val initial = page.level().toInt()
            val target = when {
                velocity == null -> initial
                velocity < -threshold -> current.toInt() + 1
                velocity > threshold -> ceil(current).toInt() - 1
                current > initial + .43f -> initial + 1
                current < initial - .43f -> initial - 1
                else -> initial
            }.coerceIn(if (page.level() == 2f) 1 else 0, if (page == PlayerPage.Mini) 1 else 2)
            releaseVelocity = -(velocity ?: 0f) / (if (current > 1f) height else travel)
            change(when (target) {
                0 -> PlayerPage.Mini
                1 -> PlayerPage.Cover
                else -> secondary
            })
            settled++
        })
        LaunchedEffect(page, settled) {
            val velocity = if (drag == null) position.velocity else releaseVelocity
            drag?.let { position.snapTo(it) }
            drag = null
            position.animateTo(page.level(), spring(stiffness = 365f), initialVelocity = velocity)
        }
        // A list keeps its own scroll until it reaches the top. Only the leftover pull moves the page.
        val pull = remember {
            object : NestedScrollConnection {
                override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                    if (source != NestedScrollSource.UserInput || drag == null || available.y >= 0f) return Offset.Zero
                    return Offset(0f, shift(available.y))
                }
                override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                    if (source != NestedScrollSource.UserInput || available.y <= 0f) return Offset.Zero
                    return Offset(0f, shift(available.y))
                }
                override suspend fun onPreFling(available: Velocity): Velocity {
                    if (drag == null) return Velocity.Zero
                    settle(available.y)
                    return Velocity(0f, available.y)
                }
            }
        }
        val gesture = Modifier.playerDrag(Orientation.Vertical, onDrag = { shift(it) }, onStop = settle)
        Box(Modifier.fillMaxSize().offset { IntOffset(0, ((1f - level.coerceAtMost(1f)) * travel).roundToInt()) }
            .then(gesture)) {
            if (showMini) {
                Glass(Modifier.padding(horizontal = 12.dp).fillMaxWidth().height(mini)
                    .trackSwipe(state, actions).graphicsLayer { alpha = (1f - level / .24f).coerceIn(0f, 1f) }
                    .testTag("mini"), 23.dp, source = source, opacity = .93f) {
                    key(song.id) { MiniProgress(song, time) }
                    Row(Modifier.fillMaxWidth().height(mini)
                        .padding(start = 8.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Row(Modifier.weight(1f).fillMaxHeight().clickable(role = Role.Button,
                            onClickLabel = "Open Now Playing") { change(PlayerPage.Cover) },
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            if (!showCover) Cover(actions, song, Modifier.size(52.dp), radius = 13.dp)
                            else Spacer(Modifier.width(52.dp))
                            Titles(song.title, song.artist, Modifier.weight(1f).padding(end = 6.dp), titleSize = 16)
                        }
                        CompactControls(state, actions)
                    }
                }
            }
            if (showCover) {
                CoverScreen(state, actions, { level.coerceAtMost(1f) }, browse, show, change, time)
            }
            if (showSecondary) {
                Box(Modifier.fillMaxSize().offset { IntOffset(0, ((2f - level) * height).roundToInt()) }
                    .nestedScroll(pull).testTag("player-page")) {
                    Haze(strong = secondary == PlayerPage.Lyrics)
                    Column(Modifier.fillMaxSize()) {
                        SheetHandle()
                        Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(horizontal = ControlGutter),
                            verticalAlignment = Alignment.CenterVertically) {
                            Glyph(Icons.Rounded.KeyboardArrowDown, "Back to cover") { change(PlayerPage.Cover) }
                            Row(Modifier.weight(1f).heightIn(min = 60.dp).clickable(role = Role.Button) {
                                change(PlayerPage.Cover)
                            }.padding(vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(12.dp),
                                verticalAlignment = Alignment.CenterVertically) {
                                Cover(actions, song, Modifier.size(44.dp))
                                Titles(song.title, song.artist, Modifier.weight(1f).padding(end = 6.dp))
                            }
                            CompactControls(state, actions)
                        }
                        HorizontalDivider(Modifier.padding(horizontal = ContentGutter))
                        if (secondary == PlayerPage.Lyrics) lyrics() else QueueContent(state, actions)
                    }
                }
            }
        }
    }
}

@Composable
private fun CompactControls(state: ScreenState, actions: Actions) {
    Glyph(if (state.playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
        if (state.playing) "Pause" else "Play", click = actions.toggle)
    NextControl(state, actions) { enabled, next ->
        Glyph(Icons.Rounded.SkipNext, "Next track", enabled = enabled, click = next)
    }
}

@Composable
private fun NextControl(state: ScreenState, actions: Actions, content: @Composable (Boolean, () -> Unit) -> Unit) {
    val target = state.adjacent(1)
    content(target != null) { target?.let(actions.go) }
}

@Composable
private fun CoverScreen(
    state: ScreenState, actions: Actions, progress: () -> Float, browse: (String) -> Unit,
    show: (Panel) -> Unit, change: (PlayerPage) -> Unit, time: @Composable () -> Long
) {
    val song = state.song ?: return
    val favorite = song.id in state.favorites
    val artSource = rememberBackdrop()
    val haze = rememberBackdrop()
    val fade = Modifier.graphicsLayer { alpha = ((progress() - .18f) / .54f).coerceIn(0f, 1f) }
    var sheet by remember { mutableStateOf<LayoutCoordinates?>(null) }
    BoxWithConstraints(Modifier.fillMaxSize().onPlaced { sheet = it }.testTag("cover")) {
        val compact = maxHeight < 690.dp || maxWidth < 355.dp
        val scaled = LocalDensity.current.fontScale > 1.15f
        val side = (maxWidth * .0645f).coerceIn(16.dp, 32.dp)
        val mini = miniHeight()
        Box(Modifier.fillMaxSize().graphicsLayer { alpha = (progress() / .24f).coerceAtMost(1f) }.backdrop(haze)) {
            Haze(strong = true)
        }
        val short = maxHeight < 490.dp
        Column(Modifier.fillMaxSize().then(if (short) Modifier.verticalScroll(rememberScrollState()) else Modifier)) {
            Box(fade) { SheetHandle() }
            Row(Modifier.fillMaxWidth().then(fade).heightIn(min = if (compact) ControlSize else 56.dp)
                .padding(horizontal = side - 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Glyph(Icons.Rounded.KeyboardArrowDown, "Minimize player") { change(PlayerPage.Mini) }
                Row(Modifier.weight(1f).heightIn(min = 48.dp).clickable(role = Role.Button,
                    onClickLabel = "View album") { browse("Album/${Uri.encode(song.id)}") },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                    Icon(Icons.Rounded.Album, null, Modifier.size(InlineIconSize), tint = colors.onSurfaceVariant)
                    Text(song.album, Modifier.padding(start = 7.dp).semantics { heading() },
                        fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Box {
                    Glyph(Icons.Rounded.Headphones, "Playback settings") { show(Panel.Playback) }
                    if (state.sleep != 0) Box(Modifier.padding(8.dp).size(6.dp).align(Alignment.TopEnd)
                        .background(colors.primary, CircleShape))
                }
            }
            Column(Modifier.fillMaxWidth().then(if (short) Modifier else Modifier.weight(1f)).padding(horizontal = side),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
                var dest by remember { mutableStateOf(Offset.Zero) }
                val imageSize = if (short) Modifier.size(160.dp) else Modifier.weight(1f, fill = false).aspectRatio(1f)
                // Measure before either gesture transform, in the moving sheet's own coordinates.
                Box(imageSize.onPlaced { art -> sheet?.let { dest = it.localPositionOf(art, Offset.Zero) } }
                    .trackSwipe(state, actions)
                    .graphicsLayer {
                        val fraction = progress()
                        val start = Offset(ContentGutter.toPx(), (mini - 52.dp).toPx() / 2f)
                        val delta = (start - dest) * (1f - fraction)
                        translationX = delta.x
                        translationY = delta.y
                        transformOrigin = TransformOrigin(0f, 0f)
                        val scale = fraction + (1f - fraction) * 52.dp.toPx() / size.width.coerceAtLeast(1f)
                        scaleX = scale
                        scaleY = scale
                    }.testTag("album-art")) {
                    Cover(actions, song, Modifier.fillMaxSize().backdrop(artSource), 768, 20.dp)
                    val showHeart by remember(progress) { derivedStateOf { progress() > .78f } }
                    if (showHeart) Glass(Modifier.align(Alignment.BottomEnd).padding(13.dp).size(ControlSize)
                        .graphicsLayer { alpha = ((progress() - .78f) / .22f).coerceIn(0f, 1f) }, 24.dp,
                        primary = true, source = artSource, opacity = if (favorite) .93f else .76f) {
                        Glyph(if (favorite) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                            if (favorite) "Remove from favorites" else "Add to favorites", colors.onPrimaryContainer) {
                            actions.star(song.id)
                        }
                    }
                }
                Spacer(Modifier.height(if (compact) 14.dp else 24.dp))
                Row(Modifier.fillMaxWidth().then(fade), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(end = 8.dp)) {
                        val titleSize = if (scaled || compact || song.title.length > 12) 21 else 30
                        Text(song.title, fontSize = titleSize.sp, lineHeight = (titleSize + 6).sp,
                            fontWeight = FontWeight.Bold, letterSpacing = (-.8).sp, maxLines = if (scaled) 3 else 2,
                            overflow = TextOverflow.Ellipsis)
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(song.artist, Modifier.weight(1f, false), color = colors.onSurfaceVariant,
                                fontSize = 16.sp, lineHeight = 22.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (song.quality.isNotBlank()) Text(" · ${song.quality.substringBefore(" · ")}",
                                color = colors.primary, fontSize = 11.sp, fontWeight = FontWeight.Bold, maxLines = 1,
                                overflow = TextOverflow.Ellipsis)
                        }
                    }
                    Glyph(Icons.Rounded.Lyrics, "Lyrics", colors.onSurfaceVariant) { change(PlayerPage.Lyrics) }
                    Glass(Modifier.size(48.dp), 16.dp, source = haze) {
                        Glyph(Icons.Rounded.MoreHoriz, "Track actions") { show(Panel.Track(song)) }
                    }
                }
            }
            Column(Modifier.fillMaxWidth().then(fade).padding(top = if (compact) 8.dp else 16.dp),
                horizontalAlignment = Alignment.CenterHorizontally) {
                if (state.problem.isNotBlank()) Text(state.problem, color = colors.error,
                    modifier = Modifier.padding(horizontal = side), maxLines = 2, overflow = TextOverflow.Ellipsis)
                Box(Modifier.padding(horizontal = side)) { GraceSeekBar(song, time, actions.seek) }
                Spacer(Modifier.height(if (compact) 10.dp else 18.dp))
                Transport(state, actions, side, haze)
                Spacer(Modifier.height(if (compact) 10.dp else 22.dp))
                Row(Modifier.clip(CircleShape).clickable(role = Role.Button) { change(PlayerPage.Queue) }
                    .heightIn(min = 48.dp).padding(horizontal = 24.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.KeyboardArrowUp, null, Modifier.size(ActionIconSize), tint = colors.onSurfaceVariant)
                    Text("Up next", Modifier.padding(start = 6.dp), color = colors.onSurfaceVariant,
                        fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}

@Composable
private fun Transport(state: ScreenState, actions: Actions, side: Dp, source: Backdrop?) {
    val repeat = state.repeatMode
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = side - 12.dp)) {
        val height = (maxWidth * .2f).coerceIn(68.dp, 84.dp)
        val gap = (maxWidth * .018f).coerceIn(5.dp, 9.dp)
        val skipWidth = ((maxWidth - ControlSize * 2 - gap * 2) / 4).coerceAtLeast(ControlSize)
        Row(Modifier.fillMaxWidth().height(height), verticalAlignment = Alignment.CenterVertically) {
            ModeButton(Icons.Rounded.Shuffle, "Shuffle", state.shuffled, actions.shuffle)
            Row(Modifier.weight(1f).fillMaxHeight(), horizontalArrangement = Arrangement.spacedBy(gap, Alignment.CenterHorizontally)) {
                @Composable
                fun KeyButton(icon: ImageVector, label: String,
                              enabled: Boolean = true, center: Boolean = false, click: () -> Unit) {
                    val input = remember { MutableInteractionSource() }
                    val pressed by input.collectIsPressedAsState()
                    val scale by animateFloatAsState(if (pressed) .96f else 1f,
                        spring(stiffness = if (pressed) 1800f else 650f), label = "Transport press")
                    val width = if (center) Modifier.weight(1f) else Modifier.width(skipWidth)
                    val radius = if (center) 22.dp else height / 2
                    Glass(width.fillMaxHeight().graphicsLayer { scaleX = scale; scaleY = scale },
                        radius, primary = center, source = source) {
                        Box(Modifier.fillMaxSize().clickable(input, LocalIndication.current, enabled,
                            role = Role.Button, onClick = click), contentAlignment = Alignment.Center) {
                            Icon(icon, label, Modifier.size(if (center) 36.dp else 28.dp),
                                tint = LocalContentColor.current.copy(alpha = if (enabled) 1f else .45f))
                        }
                    }
                }
                KeyButton(Icons.Rounded.SkipPrevious, "Previous track", click = actions.previous)
                KeyButton(if (state.playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                    if (state.playing) "Pause" else "Play", center = true, click = actions.toggle)
                NextControl(state, actions) { enabled, next ->
                    KeyButton(Icons.Rounded.SkipNext, "Next track", enabled, click = next)
                }
            }
            ModeButton(if (repeat == Player.REPEAT_MODE_ONE) Icons.Rounded.RepeatOne else Icons.Rounded.Repeat,
                when (repeat) {
                    Player.REPEAT_MODE_ALL -> "Repeat all"
                    Player.REPEAT_MODE_ONE -> "Repeat one"
                    else -> "Repeat off"
                }, repeat != Player.REPEAT_MODE_OFF, actions.repeat)
        }
    }
}

@Composable
private fun ModeButton(icon: ImageVector, label: String, active: Boolean, click: () -> Unit) {
    Box(Modifier.size(48.dp).semantics { selected = active }) {
        Glyph(icon, label, if (active) colors.primary else colors.onSurfaceVariant, click = click)
        if (active) Spacer(Modifier.align(Alignment.BottomCenter).size(4.dp).background(colors.primary, CircleShape))
    }
}
