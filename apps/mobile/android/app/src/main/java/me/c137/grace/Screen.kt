package me.c137.grace

import androidx.activity.compose.BackHandler
import androidx.compose.animation.*
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.spring
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.*
import androidx.media3.common.Player
import androidx.navigation.NavHostController
import kotlinx.coroutines.launch

data class ScreenState(
    val songs: List<Song>, val queue: List<Song>, val current: Int, val playing: Boolean,
    val favorites: Set<String>, val pins: Set<String>, val history: List<String>,
    val transfers: Map<String, String>, val syncing: Boolean, val status: String, val problem: String,
    val server: String, val gain: String, val speed: Float, val sleep: Int,
    val appearance: String = "system", val cellularLossless: Boolean = false,
    val offlinePolicy: OfflinePolicy = OfflinePolicy.Custom,
    val offlineProgress: OfflineProgress = OfflineProgress(),
    val activeGainDb: Double? = null, val lyricsOffsetMs: Int = 0, val resolvedDurationMs: Long = 0L,
    val shuffled: Boolean = false, val repeatMode: Int = Player.REPEAT_MODE_OFF,
    val memories: List<Memory> = emptyList(), val reconnecting: Boolean = false,
    val onDemand: Map<String, OnDemandTrackState> = emptyMap()
) {
    val song get() = queue.getOrNull(current)?.let {
        if (it.duration > 0L || resolvedDurationMs <= 0L) it else it.copy(duration = resolvedDurationMs)
    }
}

class Actions(
    val open: (String) -> Unit, val back: () -> Unit,
    val toggle: () -> Unit, val previous: () -> Unit, val go: (Int) -> Unit,
    val seek: (Long) -> Unit, val load: (List<Song>, Int) -> Unit,
    val move: (Int, Int) -> Unit, val remove: (Int) -> Unit, val next: (Song) -> Unit,
    val star: (String) -> Unit, val pin: (Song) -> Unit, val refresh: () -> Unit,
    val changeGain: (String) -> Unit, val changeSpeed: (Float) -> Unit, val sleepAfter: (Int) -> Unit,
    val clearCache: () -> Unit, val signOut: () -> Unit,
    val clearQueue: () -> Unit = {},
    val changeAppearance: (String) -> Unit = {},
    val changeCellularLossless: (Boolean) -> Unit = {},
    val changeOfflinePolicy: (OfflinePolicy) -> Unit = {},
    val shiftLyricsOffset: (Int) -> Unit = {},
    val append: (Song) -> Unit = {},
    val shufflePlay: (List<Song>) -> Unit = { load(it.shuffled(), 0) },
    val shuffle: () -> Unit = {},
    val repeat: () -> Unit = {},
    val pair: suspend () -> PairingCode = { error("Pairing unavailable") },
    val radio: (Song) -> Unit = {},
    val loadMemories: () -> Unit = {},
    val saveMemory: suspend (Song, String, String) -> Boolean = { _, _, _ -> false },
    val deleteMemory: (String) -> Unit = {},
    val loadStats: suspend (String) -> ListeningStats? = { null },
    val searchCatalog: suspend (String) -> List<CatalogTrack> = { emptyList() },
    val playOnDemand: (CatalogTrack) -> Unit = {},
    val ensureOnDemand: (CatalogTrack) -> Song = { it.toVirtualSong() },
    val starOnDemand: (CatalogTrack) -> Unit = {},
    val selectOnDemandYoutubeMatch: (String, String) -> Unit = { _, _ -> },
    val switchOnDemandToLibrary: (String) -> Unit = {},
    val image: @Composable (Song, Int) -> Unit
)

@Composable
fun Route(
    lib: Library,
    p: Playback,
    nav: NavHostController,
    route: String,
    detail: Song?,
    artistFilter: String? = null,
    back: () -> Unit
) {
    var repeatMode by remember(p) { mutableIntStateOf(p.player.repeatMode) }
    DisposableEffect(p) {
        val player = p.player
        val listener = object : Player.Listener {
            override fun onRepeatModeChanged(mode: Int) { repeatMode = mode }
        }
        player.addListener(listener)
        onDispose { player.removeListener(listener) }
    }
    val state = ScreenState(
        songs = lib.songs, queue = p.queue, current = p.current, playing = p.playing,
        favorites = lib.favorites, pins = lib.pins, history = lib.history,
        transfers = lib.transfers.toMap(), syncing = lib.syncing, status = lib.status, problem = p.problem,
        server = lib.api.server, gain = p.gain, speed = p.speed, sleep = p.sleep,
        appearance = lib.appearance, cellularLossless = lib.cellularLossless,
        offlinePolicy = lib.offlinePolicy, offlineProgress = lib.offlineProgress,
        activeGainDb = p.activeGainDb(), lyricsOffsetMs = p.lyricsOffsetMs,
        resolvedDurationMs = p.resolvedDurationMs, shuffled = p.shuffled, repeatMode = repeatMode,
        memories = lib.memories, reconnecting = p.reconnecting, onDemand = lib.onDemand
    )
    val actions = remember(lib, p, nav, back) {
        Actions(
            open = nav::open,
            back = back,
            toggle = p::toggle,
            previous = { p.player.seekToPrevious() },
            go = p::go,
            seek = p::seek,
            load = { songs, index -> p.load(songs, index) },
            move = p::move,
            remove = p::remove,
            next = p::next,
            star = lib::star,
            pin = lib::pin,
            refresh = lib::refresh,
            changeGain = p::changeGain,
            changeSpeed = p::changeSpeed,
            sleepAfter = p::sleepAfter,
            clearCache = p::clearCache,
            signOut = { p.releasePlayer(); lib.app.disconnect() },
            clearQueue = p::clearQueue,
            changeAppearance = lib::setAppearance,
            changeCellularLossless = lib::setCellularLossless,
            changeOfflinePolicy = lib::setOfflinePolicy,
            shiftLyricsOffset = p::shiftLyricsOffset,
            append = { song ->
                if (p.queue.isEmpty()) {
                    p.next(song)
                } else {
                    p.queue = p.queue + song
                    p.player.addMediaItem(p.mediaItemFor(song))
                    p.checkpoint()
                }
            },
            shufflePlay = p::shufflePlay,
            shuffle = p::toggleShuffle,
            repeat = {
                p.player.repeatMode = when (p.player.repeatMode) {
                    Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
                    Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
                    else -> Player.REPEAT_MODE_OFF
                }
            },
            pair = { lib.api.pairDevice() },
            radio = { seed ->
                lib.scope.launch {
                    val (_, similar) = lib.similarTracks(seed) ?: return@launch
                    if (similar.isNotEmpty()) p.loadRadio(seed, similar)
                }
            },
            loadMemories = lib::ensureMemoriesLoaded,
            saveMemory = lib::saveMemory,
            deleteMemory = lib::deleteMemory,
            loadStats = { range ->
                val tzMin = java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000
                runCatching { lib.api.listeningStats(range, tzMin) }.getOrNull()
            },
            searchCatalog = { query -> runCatching { lib.api.searchCatalog(query) }.getOrDefault(emptyList()) },
            playOnDemand = p::playOnDemand,
            ensureOnDemand = lib::ensureOnDemandEntry,
            starOnDemand = lib::starOnDemand,
            selectOnDemandYoutubeMatch = p::selectOnDemandYoutubeMatch,
            switchOnDemandToLibrary = p::switchOnDemandToLibrary,
            image = { song, width -> CoverImage(lib, song, width) }
        )
    }
    val timeProvider = remember(p) {
        @Composable { rememberPositionState(p, 1000).value }
    }
    val prefs = remember(lib) { LibraryPreferences(lib.prefs) }
    ScreenContent(route, detail, state, actions, timeProvider, prefs, artistFilter = artistFilter) { Lyrics(lib, p) }
}

enum class PlayerPage { Mini, Cover, Queue, Lyrics }
sealed interface Panel {
    data object Playback : Panel
    data object Sort : Panel
    data object OfflinePolicy : Panel
    data object Stats : Panel
    data object Pair : Panel
    data class Track(val song: Song) : Panel
    data class Memory(val song: Song) : Panel
    data class AudioSource(val song: Song) : Panel
}

@Composable
fun ScreenContent(
    route: String, detail: Song?, state: ScreenState, actions: Actions,
    time: @Composable () -> Long, prefs: LibraryPreferences,
    initialPage: PlayerPage = PlayerPage.Mini, initialPanel: Panel? = null,
    artistFilter: String? = null,
    lyrics: @Composable () -> Unit
) {
    var page by rememberSaveable { mutableStateOf(initialPage) }
    var panel by remember { mutableStateOf(initialPanel) }
    val focus = LocalFocusManager.current
    val show: (Panel) -> Unit = { focus.clearFocus(); panel = it }
    val changePage: (PlayerPage) -> Unit = { focus.clearFocus(); page = it }
    val browse: (String) -> Unit = { panel = null; page = PlayerPage.Mini; actions.open(it) }
    LaunchedEffect(state.song == null) {
        if (state.song == null) page = PlayerPage.Mini
    }
    BackHandler(panel != null || page != PlayerPage.Mini) {
        when {
            panel != null -> panel = null
            page == PlayerPage.Cover -> page = PlayerPage.Mini
            else -> page = PlayerPage.Cover
        }
    }
    val menuSource = rememberBackdrop()
    val miniSource = rememberBackdrop()
    Box(Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxSize().backdrop(menuSource)
            .then(if (panel != null) Modifier.clearAndSetSemantics {} else Modifier)) {
            Box(Modifier.fillMaxSize().backdrop(miniSource)
                .then(if (page != PlayerPage.Mini) Modifier.clearAndSetSemantics {} else Modifier)) {
                Haze()
                CollectionContent(state, actions, route, detail, prefs, show, artistFilter = artistFilter) {
                    changePage(PlayerPage.Cover)
                }
            }
            state.song?.let {
                PlayerSheet(state, actions, page, changePage, browse, show, miniSource, time, lyrics)
            }
        }
        AnimatedContent(panel, transitionSpec = {
            (fadeIn(spring(stiffness = 900f)) togetherWith fadeOut(spring(stiffness = 1400f))).using(null)
        }, label = "Player menu") { visible ->
            if (visible != null) {
                val scale by transition.animateFloat(transitionSpec = { spring(stiffness = 900f) },
                    label = "Menu surface") { if (it == EnterExitState.Visible) 1f else .96f }
                val originX = if (visible == Panel.Stats || visible == Panel.Pair || visible is Panel.AudioSource) .5f else 1f
                val originY = if (visible is Panel.Track || visible is Panel.Memory || visible is Panel.AudioSource) .5f else 0f
                FabMenu(visible, state, actions, prefs, menuSource, show, browse, Modifier.graphicsLayer {
                    transformOrigin = TransformOrigin(originX, originY)
                    scaleX = scale
                    scaleY = scale
                }) { panel = null }
            }
        }
    }
}
