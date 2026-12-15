package me.c137.grace

import androidx.compose.animation.core.spring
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
    val density = LocalDensity.current
    val height = with(density) { maxOf(60.dp, 20.sp.toDp() + 18.sp.toDp() + 17.dp) }
    val rowHeight = with(density) { height.roundToPx().toFloat() }
    PlayerHeading("Up next", Arrangement.SpaceBetween) {
        Text(remember(upcoming) { songSummary(upcoming) }, Modifier.align(Alignment.CenterVertically),
            fontSize = 13.sp, lineHeight = 18.sp, color = colors.onSurfaceVariant)
    }
    LazyColumn(contentPadding = PaddingValues(start = ContentGutter, end = ControlGutter, bottom = 16.dp)) {
        if (upcoming.isEmpty()) item {
            Text("End of queue", Modifier.padding(vertical = 12.dp), color = colors.onSurfaceVariant)
        }
        itemsIndexed(upcoming, key = { i, _ -> keys[start + i] }) { index, song ->
            val i = start + index
            val key = keys[i]
            val expanded = opened == key
            val scope = rememberCoroutineScope()
            val offset = remember { DragOffset() }
            val lifted by remember { derivedStateOf { offset.pixels != 0f } }
            var focused by remember { mutableStateOf(false) }
            val reorder = buildList {
                if (i > start) add(CustomAccessibilityAction("Move up") { actions.move(i, i - 1); true })
                if (i < end) add(CustomAccessibilityAction("Move down") { actions.move(i, i + 1); true })
                add(CustomAccessibilityAction("Remove from queue") { actions.remove(i); true })
            }
            Column(Modifier.fillMaxWidth().animateItem(placementSpec = if (lifted) null else spring())
                .zIndex(if (lifted) 1f else 0f).graphicsLayer { translationY = offset.pixels }
                .then(if (lifted) Modifier.background(colors.secondaryContainer, RoundedCornerShape(12.dp)) else Modifier)) {
                Row(Modifier.fillMaxWidth().height(height), verticalAlignment = Alignment.CenterVertically) {
                    Row(Modifier.weight(1f).fillMaxHeight().semantics { customActions = reorder }
                        .clickable(role = Role.Button, onClickLabel = "Play ${song.title}") { actions.go(i) },
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Cover(actions, song, Modifier.size(44.dp))
                        Titles(song.title, song.artist, Modifier.weight(1f))
                        TrackDuration(song)
                    }
                    Glyph(Icons.Rounded.Close, "Remove ${song.title} from queue", colors.onSurfaceVariant) {
                        actions.remove(i)
                        if (opened == key) opened = null
                    }
                    val label = "Reorder ${song.title}, item ${index + 1} of ${upcoming.size}"
                    Box(Modifier.size(ControlSize).clip(RoundedCornerShape(10.dp))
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
                        .playerDrag(Orientation.Vertical, onStart = {
                            offset.grab()
                            opened = null
                        }, onDrag = {
                            offset.pixels = (offset.pixels + it).coerceIn((start - i) * rowHeight, (end - i) * rowHeight)
                        }, onStop = { velocity ->
                            val to = if (velocity == null) i else
                                (i + (offset.pixels / rowHeight).roundToInt()).coerceIn(start, end)
                            if (to != i) {
                                haptic.performHapticFeedback(HapticFeedbackType.GestureEnd)
                                offset.pixels -= (to - i) * rowHeight
                                actions.move(i, to)
                            }
                            offset.settle(scope, velocity?.coerceIn(-rowHeight * 3, rowHeight * 3) ?: 0f)
                        }), contentAlignment = Alignment.Center) {
                        Icon(Icons.Rounded.DragHandle, label, Modifier.size(ActionIconSize), tint = colors.onSurfaceVariant)
                    }
                }
                if (expanded) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Glyph(Icons.AutoMirrored.Rounded.PlaylistPlay, "Play next", enabled = i > start) { actions.move(i, start); opened = null }
                    Glyph(Icons.Rounded.KeyboardArrowUp, "Move up", enabled = i > start) { actions.move(i, i - 1) }
                    Glyph(Icons.Rounded.KeyboardArrowDown, "Move down", enabled = i < end) { actions.move(i, i + 1) }
                }
            }
        }
    }
}
