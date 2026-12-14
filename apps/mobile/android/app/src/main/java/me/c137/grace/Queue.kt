package me.c137.grace

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.PlaylistPlay
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.*
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.*
import kotlin.math.roundToInt

@Composable
fun QueueContent(state: ScreenState, actions: Actions) {
    val start = state.current + 1
    val end = state.queue.lastIndex
    val upcoming = remember(state.queue, start) { state.queue.drop(start) }
    val haptic = LocalHapticFeedback.current
    val keys = remember(state.queue) {
        val counts = mutableMapOf<String, Int>()
        state.queue.map { "${it.id}:${counts.merge(it.id, 1, Int::plus)}" }
    }
    var opened by remember { mutableStateOf<String?>(null) }
    val scaled = LocalDensity.current.fontScale > 1.15f
    val height = with(LocalDensity.current) { maxOf(56.dp, 20.sp.toDp() + 18.sp.toDp() + 16.dp) }
    val rowHeight = with(LocalDensity.current) { height.toPx() }
    Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
        Heading("Up next")
        Text(remember(upcoming) { songSummary(upcoming) }, Modifier.padding(start = 8.dp),
            fontSize = 13.sp, color = colors.onSurfaceVariant)
    }
    LazyColumn(contentPadding = PaddingValues(start = 20.dp, end = 8.dp, bottom = 16.dp)) {
        if (upcoming.isEmpty()) item {
            Text("End of queue", Modifier.padding(vertical = 12.dp), color = colors.onSurfaceVariant)
        }
        itemsIndexed(upcoming, key = { i, _ -> keys[start + i] }) { index, song ->
            val i = start + index
            val key = keys[i]
            val expanded = opened == key
            var offset by remember { mutableFloatStateOf(0f) }
            var focused by remember { mutableStateOf(false) }
            val reorder = buildList {
                if (i > start) add(CustomAccessibilityAction("Move up") { actions.move(i, i - 1); true })
                if (i < end) add(CustomAccessibilityAction("Move down") { actions.move(i, i + 1); true })
                add(CustomAccessibilityAction("Remove from queue") { actions.remove(i); true })
            }
            Column(Modifier.fillMaxWidth().animateItem().zIndex(if (offset == 0f) 0f else 1f)
                .graphicsLayer { translationY = offset }
                .then(if (offset == 0f) Modifier else Modifier.background(colors.secondaryContainer, RoundedCornerShape(12.dp)))) {
                Row(Modifier.fillMaxWidth().height(height), verticalAlignment = Alignment.CenterVertically) {
                    Row(Modifier.weight(1f).fillMaxHeight().semantics { customActions = reorder }
                        .clickable(role = Role.Button, onClickLabel = "Play ${song.title}") { actions.go(i) },
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Cover(actions, song, Modifier.size(40.dp))
                        Titles(song.title, song.artist, Modifier.weight(1f))
                        if (!scaled) Text(durationLabel(song.duration), fontSize = 12.sp, color = colors.onSurfaceVariant)
                    }
                    val label = "Reorder ${song.title}, item ${index + 1} of ${upcoming.size}"
                    Box(Modifier.size(48.dp).clip(RoundedCornerShape(10.dp))
                        .then(if (focused) Modifier.border(2.dp, colors.primary, RoundedCornerShape(10.dp)) else Modifier)
                        .semantics {
                            stateDescription = if (expanded) "Expanded" else "Collapsed"
                            customActions = reorder
                        }.onFocusChanged { focused = it.isFocused }.onKeyEvent {
                            if (!expanded || it.type != KeyEventType.KeyDown) return@onKeyEvent false
                            when (it.key) {
                                Key.DirectionUp -> if (i > start) { actions.move(i, i - 1); true } else false
                                Key.DirectionDown -> if (i < end) { actions.move(i, i + 1); true } else false
                                Key.Escape -> { opened = null; true }
                                else -> false
                            }
                        }.clickable(role = Role.Button, onClickLabel = label) { opened = if (expanded) null else key }
                        .draggable(rememberDraggableState {
                            offset = (offset + it).coerceIn((start - i) * rowHeight, (end - i) * rowHeight)
                        }, Orientation.Vertical, onDragStarted = { opened = null }, onDragStopped = {
                            val to = i + (offset / rowHeight).roundToInt()
                            offset = 0f
                            if (to != i) {
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                actions.move(i, to)
                            }
                        }), contentAlignment = Alignment.Center) {
                        Icon(Icons.Rounded.DragHandle, label, tint = colors.onSurfaceVariant)
                    }
                }
                if (expanded) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Glyph(Icons.AutoMirrored.Rounded.PlaylistPlay, "Play next", enabled = i > start) { actions.move(i, start); opened = null }
                    Glyph(Icons.Rounded.KeyboardArrowUp, "Move up", enabled = i > start) { actions.move(i, i - 1) }
                    Glyph(Icons.Rounded.KeyboardArrowDown, "Move down", enabled = i < end) { actions.move(i, i + 1) }
                    Glyph(Icons.Rounded.Close, "Remove ${song.title} from queue") { actions.remove(i); opened = null }
                }
            }
        }
    }
}
