package me.c137.grace

import android.net.Uri
import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.TextOverflow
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
fun Cover(actions: Actions, s: Song, modifier: Modifier) {
    Box(modifier.clip(RoundedCornerShape(5.dp))) {
        Sunrise(s.album)
        if (s.cover.isNotBlank()) actions.image(s)
    }
}

@Composable
fun CoverImage(lib: Library, s: Song) {
    val context = LocalContext.current
    val request = remember(s.cover, lib) {
        ImageRequest.Builder(context).data(lib.cover(s)).diskCacheKey(lib.account + s.cover).build()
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
fun Titles(s: Song, modifier: Modifier) {
    Column(modifier) {
        Text(s.title, fontSize = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(s.artist, fontSize = 14.sp, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun Mini(state: ScreenState, actions: Actions) {
    val s = state.song ?: return
    Row(Modifier.padding(12.dp).fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(colors.surfaceVariant)
        .clickable(onClickLabel = "Now Playing") { actions.open("Now Playing") }.padding(10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
        Cover(actions, s, Modifier.size(46.dp))
        Titles(s, Modifier.weight(1f))
        Play(state.playing, actions.toggle, 48)
        Glyph(Icons.Rounded.SkipNext, "Next") { actions.go(state.current + 1) }
    }
}

@Composable
fun position(p: Playback, interval: Long, verses: List<Verse> = emptyList()): Long {
    val owner = LocalLifecycleOwner.current
    var time by remember(p.song) { mutableLongStateOf(p.player.currentPosition.coerceAtLeast(0)) }
    LaunchedEffect(p.song, p.playing, owner, p.seekEpoch, p.speed, verses) {
        owner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            do {
                time = p.player.currentPosition.coerceAtLeast(0)
                val wait = nextCue(verses, time)?.let { ((it - time) / p.speed).toLong() }
                delay(wait?.coerceIn(16L, interval) ?: interval)
            } while (p.playing)
        }
    }
    return time
}

@Composable
fun GraceSeekBar(s: Song, saved: Boolean, time: Long, seek: (Long) -> Unit, modifier: Modifier) {
    val duration = s.duration.coerceAtLeast(1)
    var drag by remember(s.id) { mutableStateOf<Long?>(null) }
    val shown = drag ?: time.coerceIn(0, duration)
    val indicator by animateDpAsState(if (drag == null) 10.dp else 22.dp)
    val accent = colors.primary
    val base = colors.onSurface.copy(alpha = .16f)
    val commit by rememberUpdatedState(seek)
    Canvas(modifier.height(48.dp).semantics {
        contentDescription = "Playback position"
        stateDescription = "${clock(shown)} of ${clock(duration)}"
        progressBarRangeInfo = ProgressBarRangeInfo(shown.toFloat(), 0f..duration.toFloat())
        setProgress { seek(it.toLong().coerceIn(0, duration)); true }
    }.onKeyEvent {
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
    }.focusable().pointerInput(s.id, duration) {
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
    }) {
        val x = shown.toFloat() / duration * size.width
        val top = Offset(0f, center.y - 1.dp.toPx())
        drawRect(base, top, Size(size.width, 2.dp.toPx()))
        drawRect(accent, top, Size(x, 2.dp.toPx()))
        val w = if (drag == null) 3.dp.toPx() else 5.dp.toPx()
        drawRect(accent, Offset((x - w / 2).coerceIn(0f, size.width - w), center.y - indicator.toPx() / 2),
            Size(w, indicator.toPx()))
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
        val style = TextStyle(fontSize = 12.sp, fontFeatureSettings = "tnum", color = colors.onSurfaceVariant)
        Text(clock(shown), style = style)
        Text((if (saved) "✓  " else "") + s.quality, Modifier.weight(1f).padding(horizontal = 6.dp),
            style = style, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        Text(clock(s.duration), style = style)
    }
}

@Composable
private fun Sleeves(state: ScreenState, actions: Actions, full: Boolean, width: Dp) {
    val s = state.song ?: return
    val next = state.queue.getOrNull(state.current + 1)
    val haptic = LocalHapticFeedback.current
    var offset by remember { mutableFloatStateOf(0f) }
    val slide by animateFloatAsState(offset, spring(stiffness = 900f))
    Box(Modifier.fillMaxWidth().clip(RectangleShape)) {
        val stride = width + 12.dp
        val threshold = with(LocalDensity.current) { width.toPx() * .21f }
        val moving = rememberDraggableState { offset = (offset + it).coerceIn(-threshold * 1.5f, threshold * 1.5f) }
        Box(Modifier.fillMaxWidth().height(width).graphicsLayer { translationX = slide }) {
            AnimatedContent(s, transitionSpec = {
                (slideInHorizontally(tween(300)) { it } + fadeIn()) togetherWith
                    (slideOutHorizontally(tween(300)) { -it } + fadeOut())
            }, label = "Sleeve") { track ->
                Cover(actions, track, Modifier.size(width).testTag("artwork").semantics { contentDescription = track.album }
                    .draggable(moving, Orientation.Horizontal, onDragStopped = { velocity ->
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
                    }).clickable(onClickLabel = if (full) "Album" else "Now Playing") {
                        actions.open(if (full) "Album/${Uri.encode(track.id)}" else "Now Playing")
                    })
            }
            if (!full && next != null) Cover(actions, next, Modifier.offset(x = stride).size(width))
        }
    }
}

@Composable
fun PlayerContent(state: ScreenState, actions: Actions, full: Boolean, time: @Composable () -> Long) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 72.dp), verticalAlignment = Alignment.CenterVertically) {
            if (full) {
                Glyph(Icons.AutoMirrored.Rounded.ArrowBack, "Back", click = actions.back)
                Text("Now Playing", Modifier.weight(1f), fontFamily = FontFamily.Serif,
                    fontSize = if (LocalDensity.current.fontScale > 1.15f) 16.sp else 20.sp,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                Glyph(Icons.Rounded.Lyrics, "Lyrics") { actions.open("Lyrics") }
                Glyph(Icons.Rounded.Tune, "Playback settings") { actions.open("Playback settings") }
            } else {
                val scaled = LocalDensity.current.fontScale > 1.15f
                Mark(if (scaled) 32 else 38, Modifier.weight(1f))
                if (scaled) {
                    Glyph(Icons.Rounded.LibraryMusic, "Collection") { actions.open("Collection") }
                } else TextButton({ actions.open("Collection") }) { Text("Collection", fontSize = 16.sp) }
                Glyph(Icons.Rounded.Search, "Search") { actions.open("Search") }
            }
        }
        val s = state.song
        if (s == null) {
            Box(Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(8.dp))) { Sunrise("Grace") }
            Text(if (state.syncing) "Finding your music…" else "Your library is quiet", Modifier.padding(vertical = 22.dp),
                fontFamily = FontFamily.Serif, fontSize = 28.sp)
            Button(actions.refresh) { Text("Sync library") }
        } else {
            BoxWithConstraints(Modifier.fillMaxWidth()) {
                val width = if (full || state.current == state.queue.lastIndex) maxWidth else maxWidth * .91f
                Column {
                    Sleeves(state, actions, full, width)
                    Row(Modifier.width(width).padding(top = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f).padding(end = 10.dp)) {
                            Text(s.title, Modifier.testTag("title").widthIn(min = 48.dp).clickable {
                                actions.open(if (full) "Album/${Uri.encode(s.id)}" else "Now Playing")
                            }.heightIn(min = 48.dp), fontSize = 32.sp, lineHeight = 39.sp, letterSpacing = (-.8).sp,
                                fontFamily = FontFamily.Serif)
                            Text(s.artist, Modifier.widthIn(min = 48.dp).clickable {
                                actions.open("Artist/${Uri.encode(s.id)}")
                            }.heightIn(min = 48.dp), fontSize = 17.sp, color = colors.onSurfaceVariant)
                        }
                        if (full) Star(state, actions, s) else Play(state.playing, actions.toggle)
                    }
                    GraceSeekBar(s, s.id in state.pins, time(), actions.seek, Modifier.width(width))
                }
            }
            if (full) Row(Modifier.fillMaxWidth().padding(top = 16.dp), horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically) {
                Pin(state, actions, s)
                Glyph(Icons.Rounded.SkipPrevious, "Previous", click = actions.previous)
                Play(state.playing, actions.toggle)
                Glyph(Icons.Rounded.SkipNext, "Next") { actions.go(state.current + 1) }
                Glyph(Icons.Rounded.Album, "Album") { actions.open("Album/${Uri.encode(s.id)}") }
            }
            Row(Modifier.fillMaxWidth().padding(top = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Up next", Modifier.weight(1f), fontFamily = FontFamily.Serif, fontSize = 24.sp)
                TextButton({ actions.open("Queue") }) { Text("Queue", fontSize = 16.sp) }
            }
            if (state.current == state.queue.lastIndex) Text("End of queue", color = colors.onSurfaceVariant)
            for (index in state.current + 1..minOf(state.current + 2, state.queue.lastIndex)) {
                val track = state.queue[index]
                Row(Modifier.fillMaxWidth().clickable { actions.go(index) }.padding(vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Cover(actions, track, Modifier.size(46.dp))
                    Titles(track, Modifier.weight(1f))
                }
            }
        }
        if (state.problem.isNotEmpty()) Text(state.problem, color = colors.error)
        if (state.status.isNotEmpty()) TextButton(actions.refresh) { Text(state.status) }
    }
}
