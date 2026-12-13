package me.c137.grace

import android.content.*
import android.net.Uri
import android.os.*
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.*
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.lifecycle.Lifecycle
import androidx.navigation.NavHostController
import androidx.navigation.compose.*

class MainActivity : ComponentActivity(), ServiceConnection {
    private val app get() = application as Grace
    private var playback by mutableStateOf<Playback?>(null)
    private var incoming by mutableStateOf<Uri?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) incoming = intent.data
        bindService(Intent(this, Playback::class.java).setAction("me.c137.grace.LOCAL"), this, BIND_AUTO_CREATE)
        setContent {
            val dark = isSystemInDarkTheme()
            MaterialTheme(colorScheme = if (dark) darkColorScheme(
                background = Color.Black, surface = Color.Black, onSurface = Color(0xFFF5F3FA),
                surfaceVariant = Color(0xFF191A21), onSurfaceVariant = Color(0xFFABAAB8),
                primary = Color(0xFFB4C3FF), onPrimary = Color(0xFF152352), tertiary = Color(0xFF89D9C5)
            ) else lightColorScheme(
                background = Color(0xFFF7F8FF), surface = Color(0xFFF7F8FF), onSurface = Color(0xFF151622),
                surfaceVariant = Color(0xFFE8EAF4), onSurfaceVariant = Color(0xFF606176),
                primary = Color(0xFF384FAD), onPrimary = Color.White, tertiary = Color(0xFF176E60)
            )) {
                LaunchedEffect(incoming, app.busy) {
                    if (!app.busy && incoming != null) {
                        app.handle(incoming)
                        incoming = null
                    }
                }
                Surface(Modifier.fillMaxSize()) {
                    Box(Modifier.safeDrawingPadding().imePadding(), contentAlignment = Alignment.TopCenter) {
                        val lib = app.library
                        val p = playback
                        when {
                            app.busy || p == null -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                            lib == null -> Welcome(app)
                            else -> key(lib.account) {
                                var attached by remember(p) { mutableStateOf(false) }
                                LaunchedEffect(p) { p.attach(lib); attached = true }
                                if (attached) {
                                    LaunchedEffect(lib.songs, lib.queue, lib.syncing) { p.restore() }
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

val colors @Composable get() = MaterialTheme.colorScheme

@Composable
fun Glyph(icon: ImageVector, label: String, color: Color = colors.onSurface, click: () -> Unit) {
    IconButton(onClick = click, modifier = Modifier.size(48.dp)) { Icon(icon, label, tint = color) }
}

@Composable
fun Mark(size: Int = 38) {
    Text("Grace", fontFamily = FontFamily.Serif, fontStyle = FontStyle.Italic, fontSize = size.sp,
        letterSpacing = (-1.5).sp, lineHeight = (size + 10).sp)
}

@Composable
fun Welcome(app: Grace) {
    val pair = app.pairing
    var address by rememberSaveable(pair) { mutableStateOf(pair?.getQueryParameter("server") ?: app.address) }
    var token by remember { mutableStateOf("") }
    Column(Modifier.widthIn(max = 480.dp).fillMaxWidth().verticalScroll(rememberScrollState()).padding(28.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Spacer(Modifier.height(24.dp))
        Mark(56)
        Box(Modifier.fillMaxWidth().height(140.dp)) { Sunrise("Grace") }
        Text(if (pair == null) "Connect your library" else "Pair this device", fontFamily = FontFamily.Serif, fontSize = 27.sp)
        OutlinedTextField(address, { address = it }, Modifier.fillMaxWidth(), readOnly = pair != null,
            label = { Text("Server URL") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
        if (pair == null) {
            OutlinedTextField(token, { token = it }, Modifier.fillMaxWidth(), singleLine = true,
                label = { Text("Bearer token (optional)") }, visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
            Button({ app.connect(address, token) }, Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text("Connect") }
            OutlinedButton({ app.login(address) }, Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text("Sign in with Authelia") }
            Text("Or open a pairing link from Grace on the web.", color = colors.onSurfaceVariant)
        } else {
            Button({ app.connect(address, "", json("code" to pair.getQueryParameter("code")!!)) }) { Text("Pair with this server") }
            TextButton({ app.pairing = null }) { Text("Cancel") }
        }
        if (app.message.isNotBlank()) Text(app.message, color = colors.error)
    }
}

fun NavHostController.open(route: String) {
    if (currentBackStackEntry?.lifecycle?.currentState == Lifecycle.State.RESUMED)
        navigate(route) { launchSingleTop = true }
}

@Composable
fun Screens(lib: Library, p: Playback) {
    val nav = rememberNavController()
    NavHost(nav, startDestination = "Listen", modifier = Modifier.widthIn(max = 620.dp).fillMaxSize()) {
        composable("Listen") { PlayerScreen(lib, p, nav, false) }
        composable("Now Playing") { PlayerScreen(lib, p, nav, true) }
        listOf("Collection", "Offline", "Search", "Queue", "Lyrics", "Playback settings",
            "Album/{id}", "Artist/{id}").forEach { route ->
            composable(route) { entry ->
                val detail = entry.arguments?.getString("id")?.let(lib.index::get)
                val name = when {
                    route.startsWith("Album") -> detail?.album ?: "Album"
                    route.startsWith("Artist") -> detail?.artist ?: "Artist"
                    else -> route
                }
                Column(Modifier.fillMaxSize()) {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Glyph(Icons.AutoMirrored.Rounded.ArrowBack, "Back") {
                            if (entry.lifecycle.currentState == Lifecycle.State.RESUMED) nav.popBackStack()
                        }
                        Text(name, Modifier.weight(1f), fontFamily = FontFamily.Serif, fontSize = 25.sp,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (route == "Collection") Glyph(Icons.Rounded.Search, "Search") { nav.open("Search") }
                        if (route != "Playback settings") Glyph(Icons.Rounded.Tune, "Playback settings") { nav.open("Playback settings") }
                    }
                    Box(Modifier.weight(1f)) {
                        when (route) {
                            "Lyrics" -> Lyrics(lib, p)
                            "Queue" -> Queue(lib, p)
                            "Playback settings" -> Settings(lib, p)
                            else -> Collection(lib, p, nav, route, detail)
                        }
                    }
                    if (p.song != null) Mini(lib, p, nav)
                }
            }
        }
    }
}
