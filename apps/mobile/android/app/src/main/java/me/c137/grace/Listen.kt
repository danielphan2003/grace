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
import androidx.navigation.NavHostController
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
fun Cover(lib: Library, s: Song, modifier: Modifier) {
    val context = LocalContext.current
    Box(modifier.clip(RoundedCornerShape(5.dp))) {
        Sunrise(s.album)
        if (s.cover.isNotBlank()) {
            val request = remember(s.cover, lib) {
                ImageRequest.Builder(context).data(lib.cover(s)).diskCacheKey(lib.account + s.cover).build()
            }
            AsyncImage(request, null, lib.images, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        }
    }
}

@Composable
fun Play(p: Playback, size: Int = 64) {
    FilledIconButton(p::toggle, Modifier.size(size.dp)) {
        Icon(if (p.playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
            if (p.playing) "Pause" else "Play", Modifier.size((size * .56f).dp))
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
fun Mini(lib: Library, p: Playback, nav: NavHostController) {
    val s = p.song ?: return
    Row(Modifier.padding(12.dp).fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(colors.surfaceVariant)
        .clickable(onClickLabel = "Now Playing") { nav.open("Now Playing") }.padding(10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
        Cover(lib, s, Modifier.size(46.dp))
        Titles(s, Modifier.weight(1f))
        Play(p, 48)
        Glyph(Icons.Rounded.SkipNext, "Next") { p.go(p.current + 1) }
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
@OptIn(ExperimentalMaterial3Api::class)
private fun Rail(lib: Library, p: Playback, s: Song) {
    val time = position(p, 250)
    var drag by remember(s, p.playing, p.seekEpoch) { mutableStateOf<Float?>(null) }
    val duration = s.duration.coerceAtLeast(1).toFloat()
    val shown = drag ?: time.toFloat().coerceIn(0f, duration)
    Slider(shown, { drag = it }, Modifier.fillMaxWidth().semantics { contentDescription = "Playback position" },
        valueRange = 0f..duration, onValueChangeFinished = {
            p.player.seekTo((drag ?: shown).toLong())
            if (p.playing) drag = null
        }, thumb = { Box(Modifier.size(12.dp).background(colors.primary, CircleShape)) },
        track = {
            Box(Modifier.fillMaxWidth().height(4.dp).clip(CircleShape).background(colors.surfaceVariant)) {
                Box(Modifier.fillMaxWidth(shown / duration).fillMaxHeight().background(colors.primary))
            }
        })
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
        val style = TextStyle(fontSize = 12.sp, fontFeatureSettings = "tnum", color = colors.onSurfaceVariant)
        Text(clock(shown.toLong()), style = style)
        Text((if (s.id in lib.pins) "✓  " else "") + s.quality, Modifier.weight(1f).padding(horizontal = 6.dp),
            style = style, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        Text(clock(s.duration), style = style)
    }
}

@Composable
private fun Sleeves(lib: Library, p: Playback, nav: NavHostController, full: Boolean) {
    val s = p.song ?: return
    val next = p.queue.getOrNull(p.current + 1)
    val haptic = LocalHapticFeedback.current
    var offset by remember { mutableFloatStateOf(0f) }
    val slide by animateFloatAsState(offset, spring(stiffness = 900f))
    BoxWithConstraints(Modifier.fillMaxWidth().clip(RectangleShape)) {
        val width = if (full || next == null) maxWidth else maxWidth * .91f
        val stride = width + 12.dp
        val threshold = with(LocalDensity.current) { width.toPx() * .21f }
        val moving = rememberDraggableState { offset = (offset + it).coerceIn(-threshold * 1.5f, threshold * 1.5f) }
        Box(Modifier.fillMaxWidth().height(width).graphicsLayer { translationX = slide }) {
            AnimatedContent(s, transitionSpec = {
                (slideInHorizontally(tween(300)) { it } + fadeIn()) togetherWith
                    (slideOutHorizontally(tween(300)) { -it } + fadeOut())
            }, label = "Sleeve") { track ->
                Cover(lib, track, Modifier.size(width).semantics { contentDescription = track.album }
                    .draggable(moving, Orientation.Horizontal, onDragStopped = { velocity ->
                        val target = when {
                            offset < -threshold || velocity < -900 -> p.current + 1
                            offset > threshold || velocity > 900 -> p.current - 1
                            else -> -1
                        }
                        offset = 0f
                        if (target in p.queue.indices) {
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            p.go(target)
                        }
                    }).clickable(onClickLabel = if (full) "Album" else "Now Playing") {
                        nav.open(if (full) "Album/${Uri.encode(track.id)}" else "Now Playing")
                    })
            }
            if (!full && next != null) Cover(lib, next, Modifier.offset(x = stride).size(width)
                .clickable(onClickLabel = "Play next") { p.go(p.current + 1) }
                .semantics { contentDescription = "Next: ${next.title}" })
        }
    }
}

@Composable
fun PlayerScreen(lib: Library, p: Playback, nav: NavHostController, full: Boolean) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 76.dp), verticalAlignment = Alignment.CenterVertically) {
            if (full) {
                Glyph(Icons.AutoMirrored.Rounded.ArrowBack, "Back") {
                    if (nav.currentDestination?.route == "Now Playing") nav.popBackStack()
                }
                Text("Now Playing", Modifier.weight(1f), fontFamily = FontFamily.Serif, fontSize = 23.sp)
            } else {
                Mark()
                Spacer(Modifier.weight(1f))
                Glyph(Icons.Rounded.Search, "Search") { nav.open("Search") }
                Glyph(Icons.Rounded.OfflinePin, "Offline") { nav.open("Offline") }
            }
            Glyph(Icons.Rounded.Tune, "Playback settings") { nav.open("Playback settings") }
        }
        val s = p.song
        if (s == null) {
            Box(Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(8.dp))) { Sunrise("Grace") }
            Text(if (lib.syncing) "Finding your music…" else "Your library is quiet", Modifier.padding(vertical = 22.dp),
                fontFamily = FontFamily.Serif, fontSize = 28.sp)
            Button(lib::refresh) { Text("Sync library") }
        } else {
            Sleeves(lib, p, nav, full)
            Row(Modifier.fillMaxWidth().padding(top = 20.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).padding(end = 12.dp)) {
                    Text(s.title, Modifier.clickable { nav.open(if (full) "Album/${Uri.encode(s.id)}" else "Now Playing") },
                        fontSize = 34.sp, lineHeight = 42.sp, letterSpacing = (-.8).sp, fontFamily = FontFamily.Serif)
                    Text(s.artist, Modifier.clickable { nav.open("Artist/${Uri.encode(s.id)}") }.padding(vertical = 6.dp),
                        fontSize = 17.sp, color = colors.onSurfaceVariant)
                }
                if (full) Star(lib, s) else Play(p)
            }
            Rail(lib, p, s)
            if (full) Row(Modifier.fillMaxWidth().padding(top = 20.dp), horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically) {
                Pin(lib, s)
                Glyph(Icons.Rounded.SkipPrevious, "Previous") { p.player.seekToPrevious() }
                Play(p)
                Glyph(Icons.Rounded.SkipNext, "Next") { p.go(p.current + 1) }
                Glyph(Icons.Rounded.Album, "Album") { nav.open("Album/${Uri.encode(s.id)}") }
            }
        }
        Row(Modifier.fillMaxWidth().padding(vertical = 16.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            listOf("Collection", "Lyrics", "Queue").forEach { route ->
                TextButton({ nav.open(route) }) { Text(route, fontSize = 16.sp) }
            }
        }
        if (p.problem.isNotEmpty()) Text(p.problem, color = colors.error)
        if (lib.status.isNotEmpty()) TextButton(lib::refresh) { Text(lib.status) }
        p.queue.getOrNull(p.current + 1)?.let {
            HorizontalDivider(color = colors.surfaceVariant)
            Row(Modifier.fillMaxWidth().clickable { nav.open("Queue") }.padding(vertical = 16.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Up next", color = colors.onSurfaceVariant, fontSize = 13.sp)
                Titles(it, Modifier.weight(1f))
                Glyph(Icons.Rounded.SkipNext, "Play next") { p.go(p.current + 1) }
            }
        }
    }
}
