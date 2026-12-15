package me.c137.grace

import android.app.UiModeManager
import android.graphics.Bitmap
import android.graphics.RenderEffect
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.*
import androidx.compose.ui.draw.*
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.layout.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.*
import androidx.core.graphics.ColorUtils
import androidx.core.graphics.get
import androidx.lifecycle.compose.LifecycleResumeEffect
import coil3.Extras
import coil3.memory.MemoryCache
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import coil3.request.allowHardware
import coil3.toBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.abs

// Align the icon viewport with text and artwork while leaving space for its touch target.
internal val ContentGutter = 20.dp
internal val ControlSize = 48.dp
internal val ActionIconSize = 24.dp
internal val InlineIconSize = 18.dp
internal val ControlGutter = ContentGutter - (ControlSize - ActionIconSize) / 2

internal fun seedHue(album: String, artist: String = "", title: String = "") =
    coverArtHue(album, artist, title)

// Prefer a recurring saturated tone to white margins, lettering and black backgrounds.
internal fun artworkHue(bitmap: Bitmap, fallback: Float): Float {
    val buckets = FloatArray(36)
    val hsl = FloatArray(3)
    for (y in 0 until bitmap.height step maxOf(1, bitmap.height / 32)) {
        for (x in 0 until bitmap.width step maxOf(1, bitmap.width / 32)) {
            val pixel = bitmap[x, y]
            if (pixel ushr 24 < 128) continue
            ColorUtils.colorToHSL(pixel, hsl)
            if (hsl[1] > .12f && hsl[2] in 0.1f..0.9f) {
                buckets[(hsl[0] / 10).toInt() % 36] += hsl[1] * (1f - abs(hsl[2] - .5f))
            }
        }
    }
    val best = buckets.indices.maxBy { buckets[it] }
    return if (buckets[best] > 0f) best * 10f + 5f else fallback
}

internal fun normalizeCoverWidth(width: Int): Int = when {
    width <= 128 -> 128
    width <= 256 -> 256
    width <= 512 -> 512
    else -> 1024
}

private val ArtRetryExtraKey = Extras.Key(default = 0)

internal fun artRequest(lib: Library, song: Song, width: Int, retryKey: Int = 0): ImageRequest {
    val effective = normalizeCoverWidth(width)
    val builder = ImageRequest.Builder(lib.app)
        .data(lib.cover(song, effective))
        .size(effective)
        .memoryCacheKey("${lib.account}:${song.cover}:$effective")
        .diskCacheKey("${lib.account}:${song.cover}:$effective")
        .allowHardware(effective > 128)
    if (retryKey > 0) {
        builder.extras[ArtRetryExtraKey] = retryKey
    }
    if (effective > 128 && song.cover.isNotBlank()) {
        builder.placeholderMemoryCacheKey(MemoryCache.Key("${lib.account}:${song.cover}:128"))
    }
    return builder.build()
}

data class ArtworkPalette(val hue: Float, val thumbnail: ImageBitmap? = null)
private val LocalArt = staticCompositionLocalOf<ImageBitmap?> { null }

@Composable
fun trackPalette(lib: Library?, song: Song?): ArtworkPalette {
    val seed = song?.let { coverArtHue(it.album.ifBlank { it.id }, it.artist, it.title) } ?: 165f
    if (lib == null || song == null || song.cover.isBlank()) return ArtworkPalette(seed)
    val pinned = song.cover in lib.pinnedCovers
    var loaded by remember(lib, song.cover, pinned) { mutableStateOf(false) }
    val retryKey = if (loaded) 0 else lib.artRetryEpoch
    val palette by produceState(ArtworkPalette(seed), lib, song.cover, pinned, seed, retryKey) {
        if (loaded) return@produceState
        // Share the thumbnail request and account-specific cache with the mini player.
        val result = lib.images.execute(artRequest(lib, song, 128, retryKey)) as? SuccessResult
        if (result != null) {
            loaded = true
            value = withContext(Dispatchers.Default) {
                val thumbnail = result.image.toBitmap()
                ArtworkPalette(artworkHue(thumbnail, seed), thumbnail.asImageBitmap())
            }
        }
    }
    return palette
}

internal fun unwrapHue(current: Float, target: Float): Float {
    val delta = ((target - current) % 360f + 540f) % 360f - 180f
    return current + delta
}

internal fun trackColors(dark: Boolean, hue: Float): ColorScheme {
    val normalized = ((hue % 360f) + 360f) % 360f
    fun tone(saturation: Float, lightness: Float) = Color.hsl(normalized, saturation, lightness)
    val base = if (dark) tone(.25f, .084f) else tone(.19f, .97f)
    val quiet = if (dark) tone(.18f, .78f) else tone(.14f, .265f)
    val ink = if (dark) tone(.32f, .975f) else tone(.27f, .089f)
    val panel = if (dark) tone(.22f, .14f) else tone(.2f, .918f)
    val accent = if (dark) tone(.63f, .792f) else tone(.66f, .22f)
    val tint = tone(.65f, if (dark) .76f else .735f)
    return (if (dark) darkColorScheme() else lightColorScheme()).copy(
        background = base, onBackground = ink, surface = base, onSurface = ink,
        surfaceVariant = panel, onSurfaceVariant = quiet, surfaceContainer = panel,
        surfaceContainerHigh = panel, surfaceContainerHighest = panel, surfaceTint = accent,
        primary = accent, onPrimary = if (dark) base else Color.White,
        primaryContainer = tint, onPrimaryContainer = tone(.58f, .095f),
        secondaryContainer = lerp(panel, tint, if (dark) .19f else .37f),
        onSecondaryContainer = ink, tertiary = accent, secondary = accent,
        outline = quiet, outlineVariant = ink.copy(alpha = .12f)
    )
}

private val LocalOpaque = staticCompositionLocalOf { false }

@Composable
fun GraceTheme(dark: Boolean, palette: ArtworkPalette = ArtworkPalette(165f), content: @Composable () -> Unit) {
    val context = LocalContext.current
    var opaque by remember { mutableStateOf(false) }
    LifecycleResumeEffect(context) {
        opaque = Settings.Secure.getInt(context.contentResolver, "high_text_contrast_enabled", 0) != 0 ||
            Settings.Global.getInt(context.contentResolver, "disable_window_blurs", 0) != 0 ||
            Settings.Secure.getInt(context.contentResolver, "reduce_transparency", 0) != 0 ||
            (Build.VERSION.SDK_INT >= 34 && context.getSystemService(UiModeManager::class.java).contrast > 0f)
        onPauseOrDispose {}
    }
    var unwrappedHue by remember { mutableFloatStateOf(palette.hue) }
    SideEffect {
        val next = unwrapHue(unwrappedHue, palette.hue)
        if (next != unwrappedHue) unwrappedHue = next
    }
    val animated by animateFloatAsState(unwrappedHue, tween(320), label = "Artwork tint")
    CompositionLocalProvider(LocalOpaque provides opaque, LocalArt provides palette.thumbnail) {
        MaterialTheme(colorScheme = trackColors(dark, animated), content = content)
    }
}

@Composable
fun Haze(strong: Boolean = false) {
    val base = colors.surface
    val accent = colors.primaryContainer
    val strength = if (LocalOpaque.current) 0f else if (strong) .22f else .08f
    Canvas(Modifier.fillMaxSize()) {
        drawRect(base)
        drawRect(Brush.linearGradient(listOf(accent.copy(alpha = strength * .68f), Color.Transparent)))
        drawRect(Brush.radialGradient(listOf(accent.copy(alpha = strength), Color.Transparent),
            Offset(size.width * .78f, size.height * .56f), size.width * .82f))
    }
    if (!LocalOpaque.current && Build.VERSION.SDK_INT >= 31) LocalArt.current?.let { art ->
        Image(art, null, Modifier.fillMaxSize().blur(36.dp), contentScale = ContentScale.Crop,
            alpha = if (strong) .16f else .065f)
    }
}

// Record the layer behind a lens only. Foreground text and icons never pass through the shader.
class Backdrop(val layer: GraphicsLayer) {
    var origin by mutableStateOf(Offset.Zero)
}

@Composable
fun rememberBackdrop(): Backdrop? {
    if (Build.VERSION.SDK_INT < 33 || LocalOpaque.current) return null
    val layer = rememberGraphicsLayer()
    return remember(layer) { Backdrop(layer) }
}

fun Modifier.backdrop(source: Backdrop?): Modifier {
    if (source == null) return this
    return onGloballyPositioned { source.origin = it.positionInRoot() }.drawWithContent {
        if (drawContext.canvas.nativeCanvas.isHardwareAccelerated) {
            source.layer.record { this@drawWithContent.drawContent() }
            drawLayer(source.layer)
        } else drawContent()
    }
}

@RequiresApi(33)
private fun refraction(size: IntSize, radius: Float, density: Float): androidx.compose.ui.graphics.RenderEffect {
    val shader = RuntimeShader("""
        uniform shader background;
        uniform float2 extent;
        uniform float radius;
        uniform float rim;
        half4 main(float2 p) {
            float2 v = p - extent;
            float2 d = abs(v) - extent + radius;
            float edge = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - radius;
            float bend = smoothstep(-rim, 0.0, edge);
            float2 normal = sign(v) * max(d, 0.0);
            float2 uv = p - normal / max(length(normal), 1.0) * bend * rim * 0.75;
            return background.eval(uv);
        }
    """.trimIndent())
    shader.setFloatUniform("extent", size.width / 2f, size.height / 2f)
    shader.setFloatUniform("radius", minOf(radius, minOf(size.width, size.height) / 2f))
    shader.setFloatUniform("rim", 8f * density)
    return RenderEffect.createChainEffect(
        RenderEffect.createRuntimeShaderEffect(shader, "background"),
        RenderEffect.createBlurEffect(5 * density, 5 * density, Shader.TileMode.CLAMP)
    ).asComposeRenderEffect()
}

@Composable
fun Glass(
    modifier: Modifier, radius: Dp, primary: Boolean = false, source: Backdrop? = null,
    opacity: Float = if (primary) .87f else .9f,
    content: @Composable BoxScope.() -> Unit
) {
    val shape = RoundedCornerShape(radius)
    val opaque = LocalOpaque.current
    val surface = if (primary) colors.primaryContainer else colors.secondaryContainer
    val tint = surface.copy(alpha = when {
        opaque -> 1f
        source == null && !primary -> maxOf(opacity, .96f)
        else -> opacity
    })
    val rim = Brush.linearGradient(listOf(Color.White.copy(.55f), Color.White.copy(.06f), Color.White.copy(.29f)))
    Box(modifier.shadow(if (opaque) 0.dp else 5.dp, shape).clip(shape), contentAlignment = Alignment.Center) {
        if (source != null && Build.VERSION.SDK_INT >= 33 && !opaque) {
            var origin by remember { mutableStateOf(Offset.Zero) }
            var size by remember { mutableStateOf(IntSize.Zero) }
            val density = androidx.compose.ui.platform.LocalDensity.current
            val effect = remember(size, radius, density) {
                if (size == IntSize.Zero) null else with(density) { refraction(size, radius.toPx(), this.density) }
            }
            Canvas(Modifier.matchParentSize().onGloballyPositioned {
                origin = it.positionInRoot()
                size = it.size
            }.graphicsLayer { renderEffect = effect }) {
                if (drawContext.canvas.nativeCanvas.isHardwareAccelerated) {
                    val delta = source.origin - origin
                    translate(delta.x, delta.y) { drawLayer(source.layer) }
                }
            }
        }
        Spacer(Modifier.matchParentSize().background(tint).then(if (opaque) Modifier else
            Modifier.background(Brush.linearGradient(listOf(Color.White.copy(.11f), Color.Transparent,
                Color.White.copy(.045f)))).border(1.dp, rim, shape)))
        CompositionLocalProvider(LocalContentColor provides
            if (primary) colors.onPrimaryContainer else colors.onSecondaryContainer) { content() }
    }
}
