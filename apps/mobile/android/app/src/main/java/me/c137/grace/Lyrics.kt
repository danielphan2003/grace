package me.c137.grace

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.*
import kotlinx.coroutines.*

private val cjk = Regex("[\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af]")

// Keep the same text and metrics before, during and after the highlight so a cue
// never rewraps the verse.
private const val WORD_START_TAG = "wordStart"

internal fun Verse.lyricText(now: Long?, fill: Color, syllables: Boolean = false) = buildAnnotatedString {
    if (words.isEmpty()) append(text)
    words.forEachIndexed { i, word ->
        if (i > 0) {
            val previous = words[i - 1].text
            val gap = when (word.spaceBefore) {
                true -> " "
                false -> ""
                null -> if (!(cjk.containsMatchIn(previous) && cjk.containsMatchIn(word.text))) " " else ""
            }
            if (gap.isNotEmpty()) append(gap)
        }
        if (syllables && word.parts.size > 1) {
            word.parts.forEach { part ->
                val start = length
                append(part.text)
                val end = length
                if (now != null) {
                    val alpha = if (now >= part.start) 1f else .5f
                    addStyle(SpanStyle(color = fill.copy(alpha = fill.alpha * alpha)), start, end)
                }
                addStringAnnotation(WORD_START_TAG, part.start.toString(), start, end)
            }
        } else {
            val start = length
            append(word.text)
            val end = length
            if (now != null) {
                val alpha = if (now >= word.start) 1f else .5f
                addStyle(SpanStyle(color = fill.copy(alpha = fill.alpha * alpha)), start, end)
            }
            addStringAnnotation(WORD_START_TAG, word.start.toString(), start, end)
        }
    }
}

internal fun AnnotatedString.wordStartAtOffset(offset: Int): Long? {
    if (isEmpty()) return null
    val clamped = offset.coerceIn(0, lastIndex)
    return getStringAnnotations(WORD_START_TAG, clamped, clamped)
        .firstOrNull()?.item?.toLongOrNull()
}

@Composable
fun Lyrics(lib: Library, p: Playback) {
    val song = p.song ?: return
    var roman by rememberSaveable { mutableStateOf(lib.prefs.getBoolean("roman", true)) }
    var translation by rememberSaveable { mutableStateOf(lib.prefs.getBoolean("translation", true)) }
    var background by rememberSaveable { mutableStateOf(lib.prefs.getBoolean("background", true)) }
    var syllables by rememberSaveable { mutableStateOf(lib.prefs.getBoolean("syllables", false)) }
    var lines by remember(song) { mutableStateOf<List<Verse>?>(null) }
    var failed by remember(song) { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(song, attempt) {
        failed = false
        lines = null
        try {
            lines = withContext(Dispatchers.IO) { lib.lyrics(song) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            failed = true
            lines = emptyList()
        }
    }
    val timed = remember(lines) { lines?.any { it.start > 0L || it.words.isNotEmpty() } == true }
    val timeState = if (timed) rememberPositionState(p, 1000, lines.orEmpty(), p.lyricsOffsetMs, syllables) else null
    LyricsContent(
        song = song,
        verses = lines,
        roman = roman,
        translation = translation,
        background = background,
        timeProvider = { timeState?.value ?: 0L },
        offsetMs = p.lyricsOffsetMs,
        failed = failed,
        retry = { attempt++ },
        seek = p::seek,
        toggleRoman = {
            roman = !roman
            lib.prefs.edit().putBoolean("roman", roman).apply()
        },
        toggleTranslation = {
            translation = !translation
            lib.prefs.edit().putBoolean("translation", translation).apply()
        },
        toggleBackground = {
            background = !background
            lib.prefs.edit().putBoolean("background", background).apply()
        },
        syllables = syllables,
        toggleSyllables = {
            syllables = !syllables
            lib.prefs.edit().putBoolean("syllables", syllables).apply()
        }
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LyricsContent(song: Song, verses: List<Verse>?, roman: Boolean, translation: Boolean,
                  background: Boolean, timeProvider: () -> Long, offsetMs: Int = 0,
                  retry: () -> Unit, seek: (Long) -> Unit,
                  toggleRoman: () -> Unit, toggleTranslation: () -> Unit, toggleBackground: () -> Unit,
                  failed: Boolean = false, syllables: Boolean = false, toggleSyllables: (() -> Unit)? = null) {
    var follow by rememberSaveable(song.id) { mutableStateOf(true) }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val narrow = maxWidth < 360.dp
        val scaled = LocalDensity.current.fontScale > 1.15f
        val compactChip = narrow && scaled
        val horizontalPad = ContentGutter
        if (verses == null) {
            Column(Modifier.fillMaxSize()) {
                PlayerHeading("Lyrics")
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.semantics { contentDescription = "Loading lyrics" })
                }
            }
            return@BoxWithConstraints
        }
        if (verses.isEmpty()) {
            Column(Modifier.fillMaxSize()) {
                PlayerHeading("Lyrics")
                Box(Modifier.weight(1f).fillMaxWidth().padding(horizontal = horizontalPad, vertical = 24.dp),
                    contentAlignment = Alignment.Center) {
                    if (failed) {
                        TextButton(retry, Modifier.heightIn(min = 48.dp)) { Text("Lyrics unavailable · Retry") }
                    } else {
                        Text("No lyrics for this song.", color = colors.onSurfaceVariant)
                    }
                }
            }
            return@BoxWithConstraints
        }
        val shown = remember(verses, background) {
            if (background) verses else verses.filter { it.voice != "background" }
        }
        val state = rememberLazyListState()
        val dragging by state.interactionSource.collectIsDraggedAsState()
        LaunchedEffect(dragging) { if (dragging) follow = false }
        val timed = remember(shown) { shown.any { it.start > 0 || it.words.isNotEmpty() } }
        val clock by rememberUpdatedState(timeProvider)
        val current by remember(shown, timed, offsetMs) {
            derivedStateOf { if (timed) activeVerse(shown, clock() + offsetMs) else -1 }
        }
        LaunchedEffect(current, follow, song) {
            if (follow && current >= 0) state.animateScrollToItem(current, -state.layoutInfo.viewportSize.height / 4)
        }
        val showTopFade by remember {
            derivedStateOf { state.firstVisibleItemIndex > 0 || state.firstVisibleItemScrollOffset > 0 }
        }
        Column(Modifier.fillMaxSize()) {
            PlayerHeading("Lyrics") {
                if (verses.any { it.translation.isNotBlank() }) LyricsChip(translation, "Translation", compactChip, toggleTranslation)
                if (verses.any { it.roman.isNotBlank() }) LyricsChip(roman, "Rōmaji", compactChip, toggleRoman)
                if (verses.any { it.voice == "background" }) LyricsChip(background, "Background", compactChip, toggleBackground)
                toggleSyllables?.let { toggle ->
                    if (verses.any { line -> line.words.any { it.parts.size > 1 } }) {
                        LyricsChip(syllables, "Syllables", compactChip, toggle)
                    }
                }
            }
            Box(Modifier.weight(1f).fillMaxWidth()) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize()
                        .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
                        .drawWithContent {
                            drawContent()
                            if (showTopFade) drawRect(Brush.verticalGradient(
                                listOf(Color.Transparent, Color.Black), endY = 32.dp.toPx()), blendMode = BlendMode.DstIn)
                        },
                    state = state,
                    contentPadding = PaddingValues(
                        start = horizontalPad - 4.dp,
                        end = horizontalPad - 4.dp,
                        top = 4.dp,
                        bottom = 120.dp
                    )
                ) {
                    itemsIndexed(shown) { i, line ->
                        val active = current == i
                        val unfocusedInk = colors.onSurfaceVariant.copy(alpha = 0.42f)
                        val ink by animateColorAsState(
                            if (!timed || active) colors.onSurface else unfocusedInk,
                            spring(stiffness = 800f), label = "Lyric emphasis")
                        val accent = colors.primary
                        val duet = line.voice == "duet"
                        val bg = line.voice == "background"
                        val align = if (duet) TextAlign.End else TextAlign.Start
                        val style = if (bg) FontStyle.Italic else FontStyle.Normal
                        val rowModifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).semantics {
                            if (active) stateDescription = "Current line"
                        }.let { base ->
                            if (timed) {
                                base.clickable(role = Role.Button, onClickLabel = "Jump to line") {
                                    seek((line.start - offsetMs).coerceAtLeast(0))
                                    follow = true
                                }
                            } else base
                        }.heightIn(min = ControlSize).padding(horizontal = 4.dp, vertical = 12.dp)
                        Column(
                            rowModifier,
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                            horizontalAlignment = if (duet) Alignment.End else Alignment.Start
                        ) {
                            val now = if (active && line.words.isNotEmpty()) timeProvider() + offsetMs else null
                            val text = remember(line, now, ink, syllables) { line.lyricText(now, ink, syllables) }
                            val lineColor = if (active && line.words.isEmpty()) accent else ink
                            var textLayout by remember(line) { mutableStateOf<TextLayoutResult?>(null) }
                            val textModifier = Modifier.fillMaxWidth().let { base ->
                                if (timed && line.words.isNotEmpty()) {
                                    base.pointerInput(line, offsetMs) {
                                        detectTapGestures { tapOffset ->
                                            val charOffset = textLayout?.getOffsetForPosition(tapOffset)
                                            val targetStart = charOffset?.let(text::wordStartAtOffset) ?: line.start
                                            seek((targetStart - offsetMs).coerceAtLeast(0L))
                                            follow = true
                                        }
                                    }
                                } else base
                            }
                            Text(text, textModifier, color = lineColor, fontSize = if (narrow) 21.sp else 24.sp,
                                fontWeight = FontWeight.Bold, lineHeight = if (narrow) 30.sp else 34.sp,
                                letterSpacing = 0.sp, style = LocalTextStyle.current.copy(lineBreak = LineBreak.Heading),
                                fontStyle = style, textAlign = align, onTextLayout = { textLayout = it })
                            if (roman && line.roman.isNotBlank()) {
                                Text(line.roman, Modifier.fillMaxWidth(),
                                    color = if (!timed || active) colors.onSurfaceVariant else unfocusedInk,
                                    fontSize = 15.sp, lineHeight = 22.sp, fontStyle = style, textAlign = align)
                            }
                            if (translation && line.translation.isNotBlank()) {
                                Text(line.translation, Modifier.fillMaxWidth(), color = ink,
                                    fontSize = 16.sp, lineHeight = 23.sp, fontStyle = FontStyle.Italic, textAlign = align)
                            }
                        }
                    }
                }
                if (timed && !follow) {
                    Button({ follow = true }, Modifier.align(Alignment.BottomCenter).padding(bottom = 16.dp)) {
                        Text("Resume sync")
                    }
                }
            }
        }
    }
}

@Composable
private fun LyricsChip(selected: Boolean, label: String, compact: Boolean, onToggle: () -> Unit) {
    Box(
        Modifier.sizeIn(minWidth = ControlSize, minHeight = ControlSize).clip(RoundedCornerShape(24.dp))
            .toggleable(value = selected, role = Role.Checkbox, onValueChange = { onToggle() }),
        contentAlignment = Alignment.Center
    ) {
        Row(
            Modifier.testTag("lyrics-chip-pill")
                .heightIn(min = 36.dp)
                .clip(RoundedCornerShape(22.dp))
                .background(if (selected) colors.primaryContainer else Color.Transparent)
                .border(
                    width = 1.dp,
                    color = if (selected) Color.Transparent else colors.onSurface.copy(alpha = 0.22f),
                    shape = RoundedCornerShape(22.dp)
                )
                .padding(horizontal = if (compact) 10.dp else 12.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            if (selected) {
                Icon(
                    Icons.Rounded.Check,
                    contentDescription = null,
                    modifier = Modifier.size(14.dp),
                    tint = colors.onPrimaryContainer
                )
            }
            Text(
                label,
                color = if (selected) colors.onPrimaryContainer else colors.onSurfaceVariant,
                fontSize = if (compact) 12.sp else 13.sp,
                lineHeight = if (compact) 17.sp else 18.sp,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                maxLines = 1,
                softWrap = false
            )
        }
    }
}
