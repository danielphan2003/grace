package me.c137.grace

import android.Manifest
import android.content.*
import android.content.pm.PackageManager
import android.net.Uri
import android.os.*
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.*
import androidx.core.content.ContextCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.navArgument
import androidx.navigation.compose.*

class MainActivity : ComponentActivity(), ServiceConnection {
    private val app get() = application as Grace
    private var playback by mutableStateOf<Playback?>(null)
    private var incoming by mutableStateOf<Uri?>(null)
    private val requestNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(
                android.graphics.Color.TRANSPARENT,
                android.graphics.Color.TRANSPARENT
            ),
            navigationBarStyle = SystemBarStyle.auto(
                android.graphics.Color.TRANSPARENT,
                android.graphics.Color.TRANSPARENT
            )
        )
        if (savedInstanceState == null) incoming = intent.data
        bindService(Intent(this, Playback::class.java).setAction("me.c137.grace.LOCAL"), this, BIND_AUTO_CREATE)
        setContent {
            val lib = app.library
            val dark = when (lib?.appearance) {
                "light" -> false
                "dark" -> true
                else -> isSystemInDarkTheme()
            }
            val palette = if (lib == null) ArtworkPalette(232f) else trackPalette(lib, playback?.song)
            GraceTheme(dark, palette) {
                SideEffect {
                    if (Build.VERSION.SDK_INT >= 29) {
                        window.isStatusBarContrastEnforced = false
                        window.isNavigationBarContrastEnforced = false
                    }
                    WindowInsetsControllerCompat(window, window.decorView).apply {
                        isAppearanceLightStatusBars = !dark
                        isAppearanceLightNavigationBars = !dark
                    }
                }
                LaunchedEffect(incoming, app.busy) {
                    if (!app.busy && incoming != null) {
                        app.handle(incoming)
                        incoming = null
                    }
                }
                Surface(Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
                        val p = playback
                        when {
                            app.busy || p == null -> CircularProgressIndicator(
                                Modifier.align(Alignment.Center).semantics { contentDescription = "Loading" }
                            )
                            lib == null -> Welcome(app)
                            else -> key(lib.account) {
                                var attached by remember(p) { mutableStateOf(false) }
                                LaunchedEffect(p) { p.attach(lib); attached = true }
                                if (attached) {
                                    LaunchedEffect(lib.songs, lib.queue, lib.syncing) {
                                        val saved = lib.queue
                                        val emptySaved = saved != null && (saved.optJSONArray("trackIds")?.length() ?: 0) == 0
                                        if (!p.clearedExplicitly && (saved == null || !emptySaved)) {
                                            p.restore()
                                        }
                                    }
                                    if (Build.VERSION.SDK_INT >= 33) {
                                        LaunchedEffect(p.playing) {
                                            if (p.playing &&
                                                !app.prefs.getBoolean("asked_notifications", false) &&
                                                ContextCompat.checkSelfPermission(
                                                    this@MainActivity,
                                                    Manifest.permission.POST_NOTIFICATIONS
                                                ) != PackageManager.PERMISSION_GRANTED
                                            ) {
                                                app.prefs.edit().putBoolean("asked_notifications", true).apply()
                                                runCatching {
                                                    requestNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
                                                }
                                            }
                                        }
                                    }
                                    Screens(lib, p)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        incoming = intent.data
    }

    override fun onServiceConnected(name: ComponentName, binder: IBinder) {
        playback = (binder as Playback.Local).service
    }
    override fun onServiceDisconnected(name: ComponentName) { playback = null }
    override fun onStart() {
        super.onStart()
        app.foreground = true
        app.library?.start()
    }
    override fun onStop() {
        app.foreground = false
        app.library?.stop()
        playback?.checkpoint(false)
        super.onStop()
    }
    override fun onDestroy() {
        unbindService(this)
        super.onDestroy()
    }
}

// safeDrawing includes the IME. Only the search results and sign-in form should resize.
val graceInsets @Composable get() = WindowInsets.statusBars.union(WindowInsets.navigationBars)
    .union(WindowInsets.displayCutout).union(WindowInsets.captionBar)

val colors @Composable get() = MaterialTheme.colorScheme

@Composable
fun Glyph(icon: ImageVector, label: String, color: Color = colors.onSurface, enabled: Boolean = true, click: () -> Unit) {
    IconButton(onClick = click, modifier = Modifier.size(48.dp), enabled = enabled) {
        Icon(icon, label, tint = if (enabled) color else color.copy(alpha = 0.5f))
    }
}

fun NavHostController.open(route: String) {
    val current = currentBackStackEntry ?: return
    if (current.lifecycle.currentState != Lifecycle.State.RESUMED) return
    // Filled routes include their arguments, so two albums share a template but not an entry.
    val existing = try {
        getBackStackEntry(route)
    } catch (_: IllegalArgumentException) {
        null
    }
    if (existing != null) {
        if (existing != current) popBackStack(route, inclusive = false)
        return
    }
    navigate(route) { launchSingleTop = true }
}

internal fun NavGraphBuilder.graceDestinations(content: @Composable (String, NavBackStackEntry) -> Unit) {
    listOf("Library", "Search", "Album/{id}", "Artist/{id}").forEach { route ->
        // AndroidX compares only declared arguments when matching a filled route.
        val arguments = if (route.endsWith("/{id}")) listOf(navArgument("id") { type = NavType.StringType })
            else emptyList()
        composable(route, arguments = arguments) { entry -> content(route, entry) }
    }
}

@Composable
fun Screens(lib: Library, p: Playback) {
    val nav = rememberNavController()
    NavHost(nav, startDestination = "Library", modifier = Modifier.fillMaxSize()) {
        graceDestinations { route, entry ->
            val rawId = entry.arguments?.getString("id")
            val detail = rawId?.let(lib.index::get)
            val artistFilter = if (route.startsWith("Artist")) {
                detail?.artistList?.firstOrNull() ?: rawId?.let(Uri::decode)
            } else null
            Route(lib, p, nav, route, detail, artistFilter) {
                if (entry.lifecycle.currentState == Lifecycle.State.RESUMED) nav.popBackStack()
            }
        }
    }
}
