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
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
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
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.compose.ui.util.lerp
import androidx.lifecycle.*
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.Player
import coil3.compose.AsyncImage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.exp
import kotlin.math.roundToInt

@Composable
fun Cover(actions: Actions, s: Song, modifier: Modifier, width: Int = 128, radius: Dp = 10.dp) {
    Box(modifier.clip(RoundedCornerShape(radius))) {
        GeneratedCover(s, Modifier.fillMaxSize())
        if (s.cover.isNotBlank()) actions.image(s, width)
    }
}

@Composable
fun CoverImage(lib: Library, s: Song, width: Int = 1024) {
    var loaded by remember(s.cover, width) { mutableStateOf(false) }
    var failed by remember(s.cover, width) { mutableStateOf(false) }
    var retryKey by remember(s.cover, width) { mutableIntStateOf(0) }
    val retryEpoch = lib.artRetryEpoch
    var seenEpoch by remember(s.cover, width) { mutableIntStateOf(retryEpoch) }
    LaunchedEffect(failed, retryEpoch) {
        if (retryEpoch != seenEpoch) {
            seenEpoch = retryEpoch
            if (failed) {
                failed = false
                retryKey++
            }
        }
    }
    val request = remember(s.cover, lib, width, s.cover in lib.pinnedCovers, retryKey) {
        artRequest(lib, s, width, retryKey)
    }
    AsyncImage(
        request,
        null,
        lib.images,
        Modifier.fillMaxSize().then(if (loaded) Modifier.background(colors.surfaceVariant) else Modifier),
        onSuccess = {
            loaded = true
            failed = false
        },
        onError = {
            failed = true
        },
        contentScale = ContentScale.Fit
    )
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
fun rememberPositionState(p: Playback, interval: Long = 1000L, verses: List<Verse> = emptyList(), offsetMs: Int = 0, includeParts: Boolean = false): State<Long> {
    val owner = LocalLifecycleOwner.current
    val time = remember(p.song) { mutableLongStateOf(p.player.currentPosition.coerceAtLeast(0)) }
    LaunchedEffect(p.song, p.playing, owner, p.seekEpoch, p.speed, verses, offsetMs, includeParts) {
        owner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            do {
                val t = p.player.currentPosition.coerceAtLeast(0)
                time.longValue = t
                val cue = nextCue(verses, t + offsetMs, includeParts)?.let {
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
fun position(p: Playback, interval: Long = 1000L, verses: List<Verse> = emptyList(), offsetMs: Int = 0, includeParts: Boolean = false): Long =
    rememberPositionState(p, interval, verses, offsetMs, includeParts).value

internal fun generateWaveformBars(seed: String, count: Int): FloatArray {
    if (count <= 0) return FloatArray(0)
    var h = 0x811c9dc5.toInt()
    for (ch in seed) {
        h = (h xor ch.code) * 0x01000193
    }
    var state = if (h == 0) 0x9e3779b9.toInt() else h
    fun nextFloat(): Float {
        state = state xor (state shl 13)
        state = state xor (state ushr 17)
        state = state xor (state shl 5)
        return ((state ushr 1) and 0x7fffffff).toFloat() / 0x7fffffff.toFloat()
    }
    val phase1 = nextFloat() * 6.2831855f
    val phase2 = nextFloat() * 6.2831855f
    val phase3 = nextFloat() * 6.2831855f
    val peakCenter = 0.56f + nextFloat() * 0.18f
    val raw = FloatArray(count) { nextFloat() }
    val smooth = FloatArray(count) { i ->
        val a = raw[(i - 1).coerceAtLeast(0)]
        val b = raw[i]
        val c = raw[(i + 1).coerceAtMost(count - 1)]
        a * 0.25f + b * 0.50f + c * 0.25f
    }
    fun smoothstep(edge0: Float, edge1: Float, x: Float): Float {
        val t = ((x - edge0) / (edge1 - edge0)).coerceIn(0f, 1f)
        return t * t * (3f - 2f * t)
    }
    return FloatArray(count) { i ->
        val t = if (count == 1) 0.5f else i.toFloat() / (count - 1).toFloat()
        val intro = 0.34f + 0.66f * smoothstep(0f, 0.09f, t)
        val outro = 0.30f + 0.70f * smoothstep(1f, 0.89f, t)
        val phrase = 0.54f +
            0.20f * kotlin.math.sin(t * 13.2f + phase1) +
            0.13f * kotlin.math.sin(t * 27.6f + phase2) +
            0.07f * kotlin.math.cos(t * 43.0f + phase3)
        val d = (t - peakCenter) / 0.22f
        val climax = 0.15f * exp(-d * d)
        val detail = (smooth[i] - 0.5f) * 0.42f
        ((phrase + climax + detail) * intro * outro).coerceIn(0.16f, 1f)
    }
}

internal class ScrubFilter(
    initialX: Float,
    initialUptimeMs: Long,
    private val holdSlopPx: Float,
    private val settleQuietMs: Long = 75L
) {
    private var anchorX = initialX
    var outputX = initialX
        private set
    private var moving = false
    private var lastMoveUptimeMs = initialUptimeMs

    fun update(rawX: Float, uptimeMs: Long): Float {
        if (!moving) {
            if (abs(rawX - anchorX) < holdSlopPx) return outputX
            moving = true
            outputX = rawX
            anchorX = rawX
            lastMoveUptimeMs = uptimeMs
            return outputX
        }
        val delta = abs(rawX - outputX)
        if (delta >= holdSlopPx * 0.35f) {
            outputX += (rawX - outputX) * 0.72f
            anchorX = outputX
            lastMoveUptimeMs = uptimeMs
        } else if (uptimeMs - lastMoveUptimeMs >= settleQuietMs) {
            moving = false
            anchorX = outputX
        }
        return outputX
    }
}

@Composable
fun GraceSeekBar(
    s: Song,
    time: @Composable () -> Long,
    seek: (Long) -> Unit,
    onDemand: OnDemandTrackState? = null,
    onOpenSource: (() -> Unit)? = null
) {
    val knownDuration = s.duration > 0L
    val duration = s.duration.coerceAtLeast(1L)
    var drag by remember(s.id) { mutableStateOf<Long?>(null) }
    var pendingSeek by remember(s.id) { mutableStateOf<Long?>(null) }
    var needlePosMs by remember(s.id) { mutableLongStateOf(0L) }
    var focused by remember { mutableStateOf(false) }
    val current = time()
    LaunchedEffect(pendingSeek, current) {
        val target = pendingSeek ?: return@LaunchedEffect
        if (abs(current - target) <= 2_000L) {
            pendingSeek = null
        }
    }
    LaunchedEffect(pendingSeek) {
        if (pendingSeek != null) {
            delay(1_500L)
            pendingSeek = null
        }
    }
    val shown = if (knownDuration) (drag ?: pendingSeek ?: current).coerceIn(0, duration) else current.coerceAtLeast(0L)
    val dragLift by animateFloatAsState(
        if (drag != null) 1f else 0f,
        spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = 700f),
        label = "Waveform scrub lift"
    )
    val accent = colors.primary
    val dark = colors.background.luminance() < 0.5f
    val unplayedBar = colors.onSurface.copy(alpha = if (dark) 0.32f else 0.34f)
    val unplayedReflection = colors.onSurface.copy(alpha = if (dark) 0.12f else 0.13f)
    val playedReflection = accent.copy(alpha = if (dark) 0.38f else 0.36f)
    val commit by rememberUpdatedState(seek)
    val readyTrack = onDemand?.takeIf { it.upgradeStatus == "ready" }?.upgradedTrack
    val readyCodec = readyTrack?.quality?.substringBefore(" · ")?.trim().orEmpty().ifEmpty { "FLAC" }
    val codec = when {
        readyTrack != null -> "Switch to $readyCodec"
        onDemand != null -> "YouTube · ${onDemand.streamCodec.trim().uppercase()}"
        else -> s.quality.substringBefore(" · ").trim()
    }
    val waveformSeed = "${s.id}:${s.duration}"
    Box(Modifier.fillMaxWidth()) {
        Box(
            Modifier.fillMaxWidth().padding(top = 38.dp).heightIn(min = 24.dp),
            contentAlignment = Alignment.Center
        ) {
            val style = TextStyle(
                fontSize = 12.sp,
                lineHeight = 14.sp,
                fontWeight = FontWeight.Medium,
                fontFeatureSettings = "tnum",
                color = colors.onSurfaceVariant,
                platformStyle = PlatformTextStyle(includeFontPadding = false),
                lineHeightStyle = LineHeightStyle(
                    alignment = LineHeightStyle.Alignment.Center,
                    trim = LineHeightStyle.Trim.Both
                )
            )
            Text(
                if (knownDuration) clock(shown) else if (current > 0L) clock(current) else "--:--",
                Modifier.align(Alignment.CenterStart),
                style = style
            )
            if (codec.isNotEmpty()) {
                val badgeBg = when {
                    readyTrack != null -> colors.primary.copy(alpha = 0.18f)
                    dark -> Color.Black.copy(alpha = 0.22f)
                    else -> colors.onSurface.copy(alpha = 0.06f)
                }
                val badgeFg = if (readyTrack != null) colors.primary else colors.onSurfaceVariant
                val interactive = onDemand != null && onOpenSource != null
                Row(
                    Modifier
                        .align(Alignment.Center)
                        .clip(RoundedCornerShape(8.dp))
                        .background(badgeBg)
                        .then(
                            if (interactive) Modifier.clickable(role = Role.Button, onClickLabel = "Audio source") {
                                onOpenSource.invoke()
                            } else Modifier
                        )
                        .padding(horizontal = 12.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    if (readyTrack != null) {
                        Icon(Icons.Rounded.AutoAwesome, null, Modifier.size(12.dp), tint = badgeFg)
                    }
                    Text(
                        codec,
                        maxLines = 1,
                        softWrap = false,
                        style = TextStyle(
                            fontSize = 12.sp,
                            lineHeight = 14.sp,
                            fontWeight = FontWeight.Medium,
                            letterSpacing = 0.25.sp,
                            color = badgeFg,
                            platformStyle = PlatformTextStyle(includeFontPadding = false),
                            lineHeightStyle = LineHeightStyle(
                                alignment = LineHeightStyle.Alignment.Center,
                                trim = LineHeightStyle.Trim.Both
                            )
                        )
                    )
                }
            }
            Text(durationLabel(s.duration), Modifier.align(Alignment.CenterEnd), style = style)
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
                val holdSlopPx = 3.dp.toPx()
                awaitEachGesture {
                    val down = awaitFirstDown()
                    down.consume()
                    val filter = ScrubFilter(down.position.x, down.uptimeMillis, holdSlopPx)
                    val startPos = at(filter.outputX)
                    pendingSeek = null
                    drag = startPos
                    needlePosMs = startPos
                    try {
                        do {
                            val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                            if (change.isConsumed) break
                            change.consume()
                            if (!change.pressed) {
                                val finalPos = at(filter.outputX)
                                pendingSeek = finalPos
                                needlePosMs = finalPos
                                commit(finalPos)
                            } else {
                                val filteredX = filter.update(change.position.x, change.uptimeMillis)
                                val pos = at(filteredX)
                                if (pos != drag) {
                                    drag = pos
                                    needlePosMs = pos
                                }
                            }
                        } while (change.pressed)
                    } finally {
                        drag = null
                    }
                }
            }
        } else {
            railBase
        }
        var cachedCount by remember(waveformSeed) { mutableIntStateOf(0) }
        var cachedBars by remember(waveformSeed) { mutableStateOf(FloatArray(0)) }
        Canvas(railModifier) {
            val x = if (knownDuration) (shown.toFloat() / duration * size.width).coerceIn(0f, size.width) else 0f
            val needleCenterX = if (knownDuration) {
                (needlePosMs.toFloat() / duration * size.width).coerceIn(0f, size.width)
            } else 0f
            val baselineY = 23.dp.toPx()
            val barWidth = 2.75.dp.toPx()
            val minGap = 2.0.dp.toPx()
            val count = ((size.width + minGap) / (barWidth + minGap)).toInt().coerceIn(32, 84)
            val bars = if (cachedCount == count) cachedBars else {
                generateWaveformBars(waveformSeed, count).also {
                    cachedCount = count
                    cachedBars = it
                }
            }
            val step = if (count > 1) (size.width - barWidth) / (count - 1) else 0f
            val maxUp = 17.5.dp.toPx()
            val maxDown = 6.8.dp.toPx()
            val minUp = 3.0.dp.toPx()
            val minDown = 1.6.dp.toPx()
            val radius = CornerRadius(barWidth / 2f, barWidth / 2f)
            val mirrorGap = 0.75.dp.toPx()

            if (focused && knownDuration) {
                drawRoundRect(
                    color = accent,
                    topLeft = Offset(1.dp.toPx(), 1.dp.toPx()),
                    size = Size(size.width - 2.dp.toPx(), 32.dp.toPx()),
                    cornerRadius = CornerRadius(8.dp.toPx(), 8.dp.toPx()),
                    style = Stroke(width = 2.dp.toPx())
                )
            }

            fun drawBars(topColor: Color, reflectionColor: Color) {
                for (i in bars.indices) {
                    val left = i * step
                    val cx = left + barWidth / 2f
                    val boost = if (dragLift > 0.01f && knownDuration) {
                        val dist = (cx - needleCenterX) / (step * 3.6f).coerceAtLeast(1f)
                        1f + dragLift * 0.24f * exp(-dist * dist)
                    } else 1f
                    val amp = bars[i]
                    val upH = (amp * maxUp * boost).coerceIn(minUp, maxUp * 1.18f)
                    val downH = (amp * maxDown * (1f + dragLift * 0.12f)).coerceAtLeast(minDown)
                    drawRoundRect(
                        color = topColor,
                        topLeft = Offset(left, baselineY - upH),
                        size = Size(barWidth, upH - mirrorGap / 2f),
                        cornerRadius = radius
                    )
                    drawRoundRect(
                        color = reflectionColor,
                        topLeft = Offset(left, baselineY + mirrorGap / 2f),
                        size = Size(barWidth, downH),
                        cornerRadius = radius
                    )
                }
            }

            drawBars(unplayedBar, unplayedReflection)
            if (knownDuration && x > 0f) {
                clipRect(left = 0f, top = 0f, right = x, bottom = size.height) {
                    drawBars(accent, playedReflection)
                }
            }
            if (knownDuration && dragLift > 0.02f) {
                val needleW = (2.6.dp + 0.6.dp * dragLift).toPx()
                val needleTop = baselineY - maxUp - 2.dp.toPx()
                val needleHeight = maxUp + maxDown + 4.dp.toPx()
                val needleX = (needleCenterX - needleW / 2f).coerceIn(0f, (size.width - needleW).coerceAtLeast(0f))
                drawRoundRect(
                    color = accent.copy(alpha = (0.95f * dragLift).coerceIn(0f, 1f)),
                    topLeft = Offset(needleX, needleTop),
                    size = Size(needleW, needleHeight),
                    cornerRadius = CornerRadius(needleW / 2f, needleW / 2f)
                )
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

    fun settle(scope: CoroutineScope, velocity: Float, dampingRatio: Float = .88f, stiffness: Float = 560f) {
        rebound?.cancel()
        rebound = scope.launch {
            animate(pixels, 0f, initialVelocity = velocity, animationSpec = spring(dampingRatio, stiffness)) { value, _ ->
                pixels = value
            }
        }
    }
}

internal fun rubberBand(distance: Float, maxTravel: Float): Float {
    if (distance == 0f || maxTravel <= 0f) return 0f
    val sign = if (distance >= 0f) 1f else -1f
    val absDistance = abs(distance)
    return sign * maxTravel * (1f - exp((-absDistance / (maxTravel * 1.15f)).toDouble()).toFloat())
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
private fun BoxScope.MiniProgress(song: Song, playing: Boolean, speed: Float, time: @Composable () -> Long) {
    if (song.duration <= 0L) return
    val tint = colors.primary.copy(alpha = .16f)
    val anchorMs = time().coerceIn(0L, song.duration)
    val anchorFraction = (anchorMs.toFloat() / song.duration.toFloat()).coerceIn(0f, 1f)
    val progress = remember(song.id) { Animatable(anchorFraction) }
    var lastAnchorMs by remember(song.id) { mutableLongStateOf(anchorMs) }
    LaunchedEffect(song.id, anchorMs, playing, speed) {
        val deltaMs = anchorMs - lastAnchorMs
        lastAnchorMs = anchorMs
        if (!playing || song.duration <= 0L) {
            progress.snapTo(anchorFraction)
            return@LaunchedEffect
        }
        if (deltaMs == 0L) {
            // Keep initial settled state exact (and test-clock friendly) until playback ticks.
            progress.snapTo(anchorFraction)
            return@LaunchedEffect
        }
        val expectedMs = (progress.value * song.duration).toLong()
        if (abs(anchorMs - expectedMs) > 1_500L) {
            progress.snapTo(anchorFraction)
        }
        val stepMs = 1_000L
        val targetFraction = ((anchorMs + stepMs).coerceAtMost(song.duration).toFloat() / song.duration.toFloat()).coerceIn(0f, 1f)
        val durationMs = ((stepMs / speed.coerceAtLeast(.25f)).roundToInt()).coerceIn(250, 1_600)
        progress.animateTo(targetFraction, tween(durationMs, easing = LinearEasing))
    }
    Canvas(Modifier.matchParentSize()) {
        drawRect(tint, size = Size(size.width * progress.value, size.height))
    }
}

@Composable
private fun MiniPlayerPill(
    state: ScreenState,
    song: Song,
    actions: Actions,
    mini: Dp,
    source: Backdrop?,
    hideCover: Boolean,
    level: () -> Float,
    time: @Composable () -> Long,
    openCover: () -> Unit
) {
    val offset = remember { DragOffset() }
    val scope = rememberCoroutineScope()
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    val maxTravel = with(density) { 52.dp.toPx() }
    val blockedTravel = with(density) { 18.dp.toPx() }
    val commitThreshold = with(density) { 44.dp.toPx() }
    val flickVelocity = with(density) { 600.dp.toPx() }
    var rawDistance by remember { mutableFloatStateOf(0f) }
    val previous = state.adjacent(-1)
    val next = state.adjacent(1)

    Box(
        Modifier.fillMaxWidth()
            .windowInsetsPadding(graceInsets.only(WindowInsetsSides.Horizontal))
            .height(mini)
            .graphicsLayer { alpha = (1f - level() / .24f).coerceIn(0f, 1f) },
        contentAlignment = Alignment.Center
    ) {
        Box(
            Modifier.widthIn(max = 620.dp).fillMaxWidth().padding(horizontal = 12.dp).fillMaxHeight(),
            contentAlignment = Alignment.Center
        ) {
        val px = offset.pixels
        if (abs(px) > 2f) {
            val reveal = (abs(px) / with(density) { 38.dp.toPx() }).coerceIn(0f, 1f)
            val ready = abs(rawDistance) >= commitThreshold
            val goingPrev = px > 0f
            val canGo = if (goingPrev) previous != null else next != null
            if (canGo) {
                Box(
                    Modifier.align(if (goingPrev) Alignment.CenterStart else Alignment.CenterEnd)
                        .padding(horizontal = 10.dp)
                        .size(36.dp)
                        .graphicsLayer {
                            alpha = reveal
                            val s = .78f + .22f * reveal
                            scaleX = s
                            scaleY = s
                        }
                        .clip(CircleShape)
                        .background(if (ready) colors.primaryContainer else colors.surfaceVariant),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        if (goingPrev) Icons.Rounded.SkipPrevious else Icons.Rounded.SkipNext,
                        null,
                        Modifier.size(20.dp),
                        tint = if (ready) colors.onPrimaryContainer else colors.onSurfaceVariant
                    )
                }
            }
        }
        Glass(
            Modifier.fillMaxSize()
                .playerDrag(
                    Orientation.Horizontal,
                    onStart = {
                        offset.grab()
                        rawDistance = 0f
                    },
                    onDrag = { delta ->
                        rawDistance += delta
                        val blocked = if (rawDistance > 0f) previous == null else next == null
                        offset.pixels = rubberBand(rawDistance, if (blocked) blockedTravel else maxTravel)
                    },
                    onStop = { velocity ->
                        val target = when {
                            velocity == null -> null
                            velocity <= -flickVelocity -> next
                            velocity >= flickVelocity -> previous
                            rawDistance <= -commitThreshold -> next
                            rawDistance >= commitThreshold -> previous
                            else -> null
                        }
                        if (target != null) {
                            haptic.performHapticFeedback(HapticFeedbackType.GestureEnd)
                            actions.go(target)
                        }
                        offset.settle(scope, ((velocity ?: 0f) * .22f).coerceIn(-flickVelocity, flickVelocity))
                        rawDistance = 0f
                    }
                )
                .graphicsLayer { translationX = offset.pixels }
                .testTag("mini"),
            23.dp,
            source = source,
            opacity = .93f
        ) {
            key(song.id) { MiniProgress(song, state.playing, state.speed, time) }
            Row(
                Modifier.fillMaxWidth().height(mini).padding(start = 8.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(
                    Modifier.weight(1f).fillMaxHeight()
                        .clip(RoundedCornerShape(18.dp))
                        .clickable(role = Role.Button, onClickLabel = "Open Now Playing", onClick = openCover),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Cover(
                        actions,
                        song,
                        Modifier.size(52.dp).graphicsLayer { alpha = if (hideCover) 0f else 1f },
                        radius = 13.dp
                    )
                    Titles(song.title, song.artist, Modifier.weight(1f).padding(end = 6.dp), titleSize = 16)
                }
                CompactControls(state, actions)
            }
        }
        }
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
    val bottomInset = graceInsets.asPaddingValues().calculateBottomPadding()
    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
        val density = LocalDensity.current
        val height = constraints.maxHeight.toFloat()
        val columnLeft = ((maxWidth - minOf(maxWidth, 620.dp)) / 2f).coerceAtLeast(0.dp)
        val travel = with(density) { height - (mini + 10.dp + bottomInset).toPx() }.coerceAtLeast(1f)
        val position = remember { Animatable(page.level(), visibilityThreshold = .0005f) }
        var drag by remember { mutableStateOf<Float?>(null) }
        var releaseVelocity by remember { mutableFloatStateOf(0f) }
        var secondary by remember { mutableStateOf(if (page == PlayerPage.Lyrics) page else PlayerPage.Queue) }
        val level by remember { derivedStateOf { (drag ?: position.value).coerceIn(0f, 2f) } }
        val showMini by remember { derivedStateOf { level < .24f } }
        val showCover by remember { derivedStateOf { level > 0f && level < 2f } }
        val showSecondary by remember { derivedStateOf { level > 1f } }
        val heroTransitioning by remember { derivedStateOf { level > .001f && level < .999f } }
        var destArtRect by remember { mutableStateOf<Rect?>(null) }
        val fallbackArtRect = remember(maxWidth, maxHeight, density) {
            with(density) {
                val side = (maxWidth * .0645f).coerceIn(16.dp, 32.dp)
                val short = maxHeight < 490.dp
                val artSize = if (short) 160.dp.toPx() else (maxWidth - side * 2).toPx().coerceAtMost((maxHeight * .44f).toPx())
                val left = ((maxWidth.toPx() - artSize) / 2f).coerceAtLeast(side.toPx())
                val top = (if (short) 76.dp else 96.dp).toPx()
                Rect(left, top, left + artSize, top + artSize)
            }
        }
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
            position.animateTo(page.level(), spring(dampingRatio = .88f, stiffness = 420f), initialVelocity = velocity)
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
                MiniPlayerPill(
                    state = state,
                    song = song,
                    actions = actions,
                    mini = mini,
                    source = source,
                    hideCover = heroTransitioning,
                    level = { level },
                    time = time,
                    openCover = { change(PlayerPage.Cover) }
                )
            }
            if (showCover) {
                CoverScreen(
                    state = state,
                    actions = actions,
                    progress = { level.coerceAtMost(1f) },
                    hideHeroCover = heroTransitioning,
                    onArtBounds = { destArtRect = it },
                    browse = browse,
                    show = show,
                    change = change,
                    time = time
                )
            }
            if (heroTransitioning) {
                val targetRect = destArtRect ?: fallbackArtRect
                val artSizeDp = with(density) { targetRect.width.coerceAtLeast(1f).toDp() }
                Box(
                    Modifier.size(artSizeDp)
                        .graphicsLayer {
                            val t = level.coerceIn(0f, 1f)
                            val startX = (columnLeft + ContentGutter).toPx()
                            val startY = (mini - 52.dp).toPx() / 2f
                            val startSizePx = 52.dp.toPx()
                            val destWidth = targetRect.width.coerceAtLeast(1f)
                            val scale = lerp(startSizePx / destWidth, 1f, t)
                            transformOrigin = TransformOrigin(0f, 0f)
                            translationX = lerp(startX, targetRect.left, t)
                            translationY = lerp(startY, targetRect.top, t)
                            scaleX = scale
                            scaleY = scale
                            val visualRadiusPx = lerp(13.dp.toPx(), 20.dp.toPx(), t)
                            shape = RoundedCornerShape(visualRadiusPx / scale.coerceAtLeast(.05f))
                            clip = true
                        }
                ) {
                    Cover(actions, song, Modifier.fillMaxSize(), width = 1024, radius = 0.dp)
                }
            }
            if (showSecondary) {
                Box(Modifier.fillMaxSize().offset { IntOffset(0, ((2f - level) * height).roundToInt()) }
                    .nestedScroll(pull).testTag("player-page"), contentAlignment = Alignment.TopCenter) {
                    Haze(strong = secondary == PlayerPage.Lyrics)
                    Column(Modifier.widthIn(max = 620.dp).fillMaxSize().windowInsetsPadding(graceInsets)) {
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
private fun CoverCarousel(
    state: ScreenState,
    song: Song,
    actions: Actions,
    artSize: Dp,
    hideCover: Boolean,
    sheet: LayoutCoordinates?,
    onArtBounds: (Rect) -> Unit,
    modifier: Modifier = Modifier
) {
    val offset = remember { DragOffset() }
    val scope = rememberCoroutineScope()
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    val gapPx = with(density) { 20.dp.toPx() }
    val flickVelocity = with(density) { 620.dp.toPx() }
    var artWidthPx by remember { mutableFloatStateOf(0f) }
    var rawDistance by remember { mutableFloatStateOf(0f) }
    val previousIndex = state.adjacent(-1)
    val nextIndex = state.adjacent(1)
    val prevSong = previousIndex?.let(state.queue::getOrNull)
    val nextSong = nextIndex?.let(state.queue::getOrNull)
    val stridePx = (artWidthPx + gapPx).coerceAtLeast(1f)

    Box(
        modifier
            .fillMaxWidth()
            .clipToBounds()
            .playerDrag(
                Orientation.Horizontal,
                onStart = {
                    offset.grab()
                    rawDistance = offset.pixels
                },
                onDrag = { delta ->
                    rawDistance += delta
                    val blocked = if (rawDistance > 0f) previousIndex == null else nextIndex == null
                    offset.pixels = if (blocked) {
                        rubberBand(rawDistance, with(density) { 42.dp.toPx() })
                    } else {
                        rawDistance.coerceIn(-stridePx, stridePx)
                    }
                },
                onStop = { velocity ->
                    val threshold = minOf(artWidthPx * .26f, with(density) { 96.dp.toPx() }).coerceAtLeast(48f)
                    val target = when {
                        velocity == null -> null
                        velocity <= -flickVelocity -> nextIndex
                        velocity >= flickVelocity -> previousIndex
                        rawDistance <= -threshold -> nextIndex
                        rawDistance >= threshold -> previousIndex
                        else -> null
                    }
                    if (target != null) {
                        haptic.performHapticFeedback(HapticFeedbackType.GestureEnd)
                        val goingNext = target == nextIndex && rawDistance <= 0f || (velocity != null && velocity <= -flickVelocity)
                        // Shift offset by one stride so the incoming neighbor occupies the exact pixel
                        // it was peeking from as state.song switches immediately.
                        offset.pixels = if (goingNext) offset.pixels + stridePx else offset.pixels - stridePx
                        actions.go(target)
                    }
                    offset.settle(
                        scope,
                        velocity = (velocity ?: 0f).coerceIn(-2.2f * flickVelocity, 2.2f * flickVelocity),
                        dampingRatio = .90f,
                        stiffness = 540f
                    )
                    rawDistance = 0f
                }
            ),
        contentAlignment = Alignment.Center
    ) {
        val dark = colors.background.luminance() < 0.5f
        val artShape = RoundedCornerShape(22.dp)
        val artFrame = Modifier
            .shadow(
                elevation = if (dark) 16.dp else 12.dp,
                shape = artShape,
                ambientColor = Color.Black.copy(alpha = if (dark) 0.45f else 0.24f),
                spotColor = Color.Black.copy(alpha = if (dark) 0.50f else 0.26f)
            )
            .border(1.dp, colors.onSurface.copy(alpha = if (dark) 0.10f else 0.14f), artShape)
        val artBoxModifier = Modifier.size(artSize)
        val px = offset.pixels

        if (!hideCover && prevSong != null && px > 1f) {
            val reveal = (px / stridePx).coerceIn(0f, 1f)
            Box(
                artBoxModifier.graphicsLayer {
                    translationX = px - stridePx
                    val s = .90f + .10f * reveal
                    scaleX = s
                    scaleY = s
                    alpha = .55f + .45f * reveal
                }
            ) {
                Cover(actions, prevSong, Modifier.fillMaxSize().then(artFrame), width = 1024, radius = 22.dp)
            }
        }
        if (!hideCover && nextSong != null && px < -1f) {
            val reveal = (-px / stridePx).coerceIn(0f, 1f)
            Box(
                artBoxModifier.graphicsLayer {
                    translationX = px + stridePx
                    val s = .90f + .10f * reveal
                    scaleX = s
                    scaleY = s
                    alpha = .55f + .45f * reveal
                }
            ) {
                Cover(actions, nextSong, Modifier.fillMaxSize().then(artFrame), width = 1024, radius = 22.dp)
            }
        }

        Box(
            artBoxModifier
                .onPlaced { art ->
                    artWidthPx = art.size.width.toFloat()
                    sheet?.let {
                        val pos = it.localPositionOf(art, Offset.Zero)
                        onArtBounds(Rect(pos, Size(art.size.width.toFloat(), art.size.height.toFloat())))
                    }
                }
                .graphicsLayer {
                    val dragFraction = (abs(px) / stridePx).coerceIn(0f, 1f)
                    val s = 1f - .04f * dragFraction
                    translationX = px
                    scaleX = s
                    scaleY = s
                    alpha = if (hideCover) 0f else 1f
                }
                .testTag("album-art")
        ) {
            Cover(actions, song, Modifier.fillMaxSize().then(artFrame), width = 1024, radius = 22.dp)
        }
    }
}

@Composable
private fun CoverScreen(
    state: ScreenState,
    actions: Actions,
    progress: () -> Float,
    hideHeroCover: Boolean,
    onArtBounds: (Rect) -> Unit,
    browse: (String) -> Unit,
    show: (Panel) -> Unit,
    change: (PlayerPage) -> Unit,
    time: @Composable () -> Long
) {
    val song = state.song ?: return
    val favorite = song.id in state.favorites
    val haze = rememberBackdrop()
    val fade = Modifier.graphicsLayer { alpha = ((progress() - .18f) / .54f).coerceIn(0f, 1f) }
    var sheet by remember { mutableStateOf<LayoutCoordinates?>(null) }
    Box(Modifier.fillMaxSize().onPlaced { sheet = it }.testTag("cover"), contentAlignment = Alignment.TopCenter) {
        Box(Modifier.fillMaxSize().graphicsLayer { alpha = (progress() / .24f).coerceAtMost(1f) }.backdrop(haze)) {
            Haze(strong = true)
        }
        BoxWithConstraints(Modifier.widthIn(max = 620.dp).fillMaxSize().windowInsetsPadding(graceInsets)) {
            val compact = maxHeight < 690.dp || maxWidth < 355.dp
            val scaled = LocalDensity.current.fontScale > 1.15f
            val side = (maxWidth * .05f).coerceIn(16.dp, 28.dp)
            val artSide = (maxWidth * .038f).coerceIn(12.dp, 20.dp)
            val short = maxHeight < 490.dp
            val controlsReserve = when {
                scaled -> 440.dp
                compact -> 372.dp
                else -> 418.dp
            }
            val artSize = if (short) 160.dp else minOf(
                maxWidth - artSide * 2,
                (maxHeight - controlsReserve).coerceAtLeast(168.dp)
            )
            Column(
                Modifier.fillMaxSize().then(if (short) Modifier.verticalScroll(rememberScrollState()) else Modifier),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
            Box(fade) { SheetHandle() }
            Row(Modifier.fillMaxWidth().then(fade).heightIn(min = if (compact) ControlSize else 50.dp)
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
            CoverCarousel(
                state = state,
                song = song,
                actions = actions,
                artSize = artSize,
                hideCover = hideHeroCover,
                sheet = sheet,
                onArtBounds = onArtBounds,
                modifier = Modifier.height(artSize + 20.dp)
            )
            if (short) {
                Spacer(Modifier.height(10.dp))
            } else {
                Spacer(Modifier.weight(0.28f).defaultMinSize(minHeight = if (compact) 6.dp else 14.dp))
            }
            Row(
                Modifier.fillMaxWidth().then(fade).padding(horizontal = side),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                Column(Modifier.weight(1f).padding(end = 4.dp)) {
                    val titleSize = if (scaled || compact || song.title.length > 12) 21 else 30
                    Text(song.title, fontSize = titleSize.sp, lineHeight = (titleSize + 6).sp,
                        fontWeight = FontWeight.Bold, letterSpacing = (-.8).sp, maxLines = if (scaled) 3 else 2,
                        overflow = TextOverflow.Ellipsis)
                    Text(song.artist, color = colors.onSurfaceVariant,
                        fontSize = 16.sp, lineHeight = 22.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                FavoriteHeartButton(
                    favorite = favorite,
                    label = if (favorite) "Remove from favorites" else "Add to favorites",
                    prominent = false
                ) { actions.star(song.id) }
                Glyph(Icons.Rounded.Lyrics, "Lyrics", colors.onSurfaceVariant) { change(PlayerPage.Lyrics) }
                Glyph(Icons.Rounded.MoreHoriz, "Track actions", colors.onSurfaceVariant) { show(Panel.Track(song)) }
            }
            if (short) {
                Spacer(Modifier.height(8.dp))
            } else {
                Spacer(Modifier.weight(0.32f).defaultMinSize(minHeight = if (compact) 8.dp else 16.dp))
            }
            Column(Modifier.fillMaxWidth().then(fade),
                horizontalAlignment = Alignment.CenterHorizontally) {
                if (state.problem.isNotBlank()) {
                    if (state.reconnecting) {
                        Row(
                            Modifier
                                .padding(horizontal = side, vertical = 4.dp)
                                .clip(CircleShape)
                                .background(colors.onSurface.copy(alpha = 0.08f))
                                .padding(horizontal = 12.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            CircularProgressIndicator(
                                Modifier.size(12.dp),
                                color = colors.onSurfaceVariant,
                                strokeWidth = 1.6.dp
                            )
                            Text(
                                state.problem,
                                color = colors.onSurfaceVariant,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    } else {
                        Row(
                            Modifier
                                .padding(horizontal = side)
                                .heightIn(min = ControlSize)
                                .clip(CircleShape)
                                .clickable(role = Role.Button, onClickLabel = "Retry playback") { actions.toggle() }
                                .padding(horizontal = 12.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Icon(Icons.Rounded.Refresh, null, Modifier.size(15.dp), tint = colors.primary)
                            Text(
                                "${state.problem} · Retry",
                                color = colors.primary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                }
                Box(Modifier.padding(horizontal = side)) {
                    val onDemand = state.onDemand[song.id]
                    GraceSeekBar(
                        song,
                        time,
                        actions.seek,
                        onDemand = onDemand,
                        onOpenSource = if (onDemand != null) { { show(Panel.AudioSource(song)) } } else null
                    )
                }
            }
            if (short) {
                Spacer(Modifier.height(10.dp))
            } else {
                Spacer(Modifier.weight(0.35f).defaultMinSize(minHeight = if (compact) 10.dp else 20.dp))
            }
            Box(Modifier.fillMaxWidth().then(fade)) { Transport(state, actions, side, haze) }
            if (short) {
                Spacer(Modifier.height(10.dp))
            } else {
                Spacer(Modifier.weight(0.45f).defaultMinSize(minHeight = if (compact) 6.dp else 20.dp))
            }
            Row(Modifier.then(fade).clip(CircleShape).clickable(role = Role.Button) { change(PlayerPage.Queue) }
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
