package me.c137.grace

import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.*
import kotlinx.coroutines.*

@Composable
fun Lyrics(lib: Library, p: Playback) {
    val song = p.song ?: return
    var roman by rememberSaveable { mutableStateOf(lib.prefs.getBoolean("roman", true)) }
    var translation by rememberSaveable { mutableStateOf(lib.prefs.getBoolean("translation", true)) }
    var lines by remember(song) { mutableStateOf<List<Verse>?>(null) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(song, attempt) {
        lines = withContext(Dispatchers.IO) { runCatching { lib.lyrics(song) }.getOrDefault(emptyList()) }
    }
    LyricsContent(song, lines, roman, translation, position(p, 1000, lines.orEmpty()),
        { attempt++ }, { p.player.seekTo(it) }, {
            roman = !roman
            lib.prefs.edit().putBoolean("roman", roman).apply()
        }, {
            translation = !translation
            lib.prefs.edit().putBoolean("translation", translation).apply()
        })
}

@Composable
fun LyricsContent(song: Song, verses: List<Verse>?, roman: Boolean, translation: Boolean, time: Long,
                  retry: () -> Unit, seek: (Long) -> Unit, toggleRoman: () -> Unit, toggleTranslation: () -> Unit) {
    var follow by rememberSaveable(song.id) { mutableStateOf(true) }
    if (verses.isNullOrEmpty()) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            if (verses == null) CircularProgressIndicator()
            else TextButton(retry) { Text("Lyrics unavailable · Retry") }
        }
        return
    }
    val state = rememberLazyListState()
    val dragging by state.interactionSource.collectIsDraggedAsState()
    LaunchedEffect(dragging) { if (dragging) follow = false }
    val timed = verses.any { it.start > 0 || it.words.isNotEmpty() }
    val current = if (timed) activeVerse(verses, time) else -1
    LaunchedEffect(current, follow, song) {
        if (follow && current >= 0) state.animateScrollToItem(current, -state.layoutInfo.viewportEndOffset / 4)
    }
    Column(Modifier.fillMaxSize().padding(horizontal = 20.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            FilterChip(roman, toggleRoman, { Text("Romanization") })
            FilterChip(translation, toggleTranslation, { Text("Translation") })
        }
        Spacer(Modifier.height(8.dp))
        Box(Modifier.weight(1f)) {
            LazyColumn(state = state, contentPadding = PaddingValues(top = 16.dp, bottom = 240.dp)) {
                itemsIndexed(verses) { i, line ->
                    val active = current == i
                    val ink = if (!timed || active) colors.onSurface else colors.onSurface.copy(alpha = 0.72f)
                    val accent = colors.primary
                    Column(Modifier.fillMaxWidth().clickable(enabled = timed) {
                        seek(line.start)
                        follow = true
                    }.padding(vertical = 13.dp)) {
                        val text = if (active && line.words.isNotEmpty()) buildAnnotatedString {
                            var cursor = 0
                            for (word in line.words) {
                                val start = line.text.indexOf(word.text, cursor)
                                if (start >= cursor) append(line.text.substring(cursor, start))
                                withStyle(SpanStyle(color = if (time >= word.start) accent else ink)) { append(word.text) }
                                if (start >= 0) cursor = start + word.text.length
                            }
                            if (cursor > 0) append(line.text.substring(cursor))
                        } else AnnotatedString(line.text)
                        Text(text, color = ink, fontSize = if (active) 30.sp else 23.sp,
                            fontWeight = FontWeight.Medium, lineHeight = if (active) 40.sp else 33.sp)
                        if (roman && line.roman.isNotBlank()) Text(line.roman, color = colors.onSurfaceVariant, fontSize = 16.sp)
                        if (translation && line.translation.isNotBlank()) Text(line.translation, color = ink, fontSize = 17.sp)
                    }
                }
            }
            if (timed && !follow) Button({ follow = true }, Modifier.align(Alignment.BottomCenter)) { Text("Resume sync") }
        }
    }
}
