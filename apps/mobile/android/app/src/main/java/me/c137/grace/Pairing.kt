package me.c137.grace

import android.graphics.Bitmap
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.*

private val BrandIndigo = Color(0xFF1C2556)
private val BrandCoralGlow = Color(0xFFFFAD88)
private val BrandSkyGlow = Color(0xFFA3B8FF)

@Composable
private fun GraceBrandMark(modifier: Modifier = Modifier) {
    Box(
        modifier
            .size(72.dp)
            .shadow(
                elevation = 14.dp,
                shape = RoundedCornerShape(22.dp),
                ambientColor = BrandIndigo.copy(alpha = 0.45f),
                spotColor = BrandIndigo.copy(alpha = 0.55f)
            )
            .clip(RoundedCornerShape(22.dp))
            .background(BrandIndigo)
            .border(1.dp, Color.White.copy(alpha = 0.16f), RoundedCornerShape(22.dp)),
        contentAlignment = Alignment.Center
    ) {
        Image(
            painter = painterResource(R.drawable.ic_launcher_foreground),
            contentDescription = null,
            modifier = Modifier.fillMaxSize().scale(1.32f)
        )
    }
}

@Composable
private fun GraceAuthField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    icon: ImageVector,
    modifier: Modifier = Modifier,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    visualTransformation: VisualTransformation = VisualTransformation.None
) {
    val interactionSource = remember { MutableInteractionSource() }
    val focused by interactionSource.collectIsFocusedAsState()
    val shape = RoundedCornerShape(16.dp)
    val dark = colors.surface.red < 0.5f
    val container = if (dark) {
        colors.surface.copy(alpha = if (focused) 0.88f else 0.62f)
    } else {
        colors.surfaceVariant.copy(alpha = if (focused) 0.58f else 0.42f)
    }
    TextField(
        value = value,
        onValueChange = onValueChange,
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .border(
                width = if (focused) 1.5.dp else 1.dp,
                color = if (focused) colors.primary else colors.outlineVariant,
                shape = shape
            ),
        label = { Text(label) },
        leadingIcon = { Icon(icon, null, Modifier.size(20.dp), tint = if (focused) colors.primary else colors.onSurfaceVariant) },
        singleLine = true,
        shape = shape,
        interactionSource = interactionSource,
        keyboardOptions = keyboardOptions,
        keyboardActions = keyboardActions,
        visualTransformation = visualTransformation,
        colors = TextFieldDefaults.colors(
            focusedContainerColor = container,
            unfocusedContainerColor = container,
            disabledContainerColor = container,
            focusedIndicatorColor = Color.Transparent,
            unfocusedIndicatorColor = Color.Transparent,
            disabledIndicatorColor = Color.Transparent,
            errorIndicatorColor = Color.Transparent,
            focusedLabelColor = colors.primary,
            unfocusedLabelColor = colors.onSurfaceVariant
        )
    )
}

@Composable
fun Welcome(app: Grace) {
    val pair = app.pairing
    var address by rememberSaveable(pair) { mutableStateOf(pair?.getQueryParameter("server") ?: app.address) }
    var code by remember(pair) { mutableStateOf("") }
    var advanced by remember { mutableStateOf(false) }
    var token by remember { mutableStateOf("") }
    val scrollState = rememberScrollState()
    val focus = LocalFocusManager.current
    val chevronRotation by animateFloatAsState(
        if (advanced) 180f else 0f,
        spring(stiffness = 650f),
        label = "Advanced options chevron"
    )

    LaunchedEffect(app.message) {
        if (app.message.isNotBlank()) {
            scrollState.animateScrollTo(scrollState.maxValue)
        }
    }
    LaunchedEffect(advanced) {
        if (advanced) {
            delay(120)
            scrollState.animateScrollTo(scrollState.maxValue)
        }
    }

    Box(Modifier.fillMaxSize()) {
        Haze(true)
        // Subtle horizon glow tied to Grace's emblem so the welcome screen feels intentional.
        Canvas(Modifier.fillMaxSize()) {
            drawRect(
                Brush.radialGradient(
                    colors = listOf(BrandCoralGlow.copy(alpha = 0.13f), Color.Transparent),
                    center = Offset(size.width * 0.5f, size.height * 0.14f),
                    radius = size.width * 0.78f
                )
            )
            drawRect(
                Brush.radialGradient(
                    colors = listOf(BrandSkyGlow.copy(alpha = 0.11f), Color.Transparent),
                    center = Offset(size.width * 0.82f, size.height * 0.28f),
                    radius = size.width * 0.72f
                )
            )
        }

        Column(
            Modifier
                .align(Alignment.Center)
                .widthIn(max = 440.dp)
                .fillMaxWidth()
                .windowInsetsPadding(graceInsets)
                .imePadding()
                .verticalScroll(scrollState)
                .padding(horizontal = 24.dp, vertical = 28.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            GraceBrandMark()
            Spacer(Modifier.height(18.dp))
            Text(
                text = if (pair == null) "Sign in to Grace" else "Pair this device",
                modifier = Modifier.semantics { heading() },
                textAlign = TextAlign.Center,
                fontSize = 30.sp,
                lineHeight = 36.sp,
                letterSpacing = (-0.8).sp,
                fontWeight = FontWeight.Bold,
                color = colors.onSurface
            )
            Spacer(Modifier.height(8.dp))
            Text(
                text = if (pair == null) {
                    "Scan a QR code from a signed-in device, or enter your pairing code below."
                } else {
                    "Check the server address below. Only approve requests you started yourself."
                },
                modifier = Modifier.widthIn(max = 310.dp),
                textAlign = TextAlign.Center,
                fontSize = 14.sp,
                lineHeight = 20.sp,
                color = colors.onSurfaceVariant
            )
            Spacer(Modifier.height(24.dp))

            val darkSurface = colors.surface.red < 0.5f
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(26.dp),
                color = if (darkSurface) colors.surfaceVariant.copy(alpha = 0.56f) else colors.surface.copy(alpha = 0.80f),
                border = BorderStroke(1.dp, colors.outlineVariant)
            ) {
                Column(
                    Modifier.fillMaxWidth().padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    if (pair == null) {
                        val canPair = code.isNotBlank() && address.isNotBlank()
                        GraceAuthField(
                            value = address,
                            onValueChange = { address = it },
                            label = "Server URL",
                            icon = Icons.Rounded.Dns,
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Uri,
                                imeAction = ImeAction.Next
                            ),
                            keyboardActions = KeyboardActions(onNext = { focus.moveFocus(FocusDirection.Down) })
                        )
                        GraceAuthField(
                            value = code,
                            onValueChange = { code = it },
                            label = "Pairing code",
                            icon = Icons.Rounded.Key,
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Password,
                                imeAction = ImeAction.Done
                            ),
                            keyboardActions = KeyboardActions(onDone = {
                                focus.clearFocus()
                                if (canPair) app.approvePairing(address, code)
                            })
                        )
                        Spacer(Modifier.height(2.dp))
                        Button(
                            onClick = {
                                focus.clearFocus()
                                app.approvePairing(address, code)
                            },
                            modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
                            enabled = canPair,
                            shape = RoundedCornerShape(16.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.primary,
                                contentColor = colors.onPrimary,
                                disabledContainerColor = colors.onSurface.copy(alpha = 0.10f),
                                disabledContentColor = colors.onSurfaceVariant.copy(alpha = 0.60f)
                            )
                        ) {
                            Text("Pair this device", fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        }

                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            HorizontalDivider(Modifier.weight(1f), color = colors.outlineVariant)
                            Text("or", fontSize = 12.sp, color = colors.onSurfaceVariant)
                            HorizontalDivider(Modifier.weight(1f), color = colors.outlineVariant)
                        }

                        FilledTonalButton(
                            onClick = {
                                focus.clearFocus()
                                app.login(address)
                            },
                            modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
                            shape = RoundedCornerShape(16.dp),
                            colors = ButtonDefaults.filledTonalButtonColors(
                                containerColor = colors.secondaryContainer.copy(alpha = 0.82f),
                                contentColor = colors.onSecondaryContainer
                            )
                        ) {
                            Icon(Icons.Rounded.OpenInBrowser, null, Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("Sign in with browser", fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                        }
                    } else {
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(16.dp),
                            color = colors.surface.copy(alpha = 0.72f),
                            border = BorderStroke(1.dp, colors.outlineVariant)
                        ) {
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                Icon(Icons.Rounded.Dns, null, Modifier.size(20.dp), tint = colors.primary)
                                Text(
                                    text = address,
                                    modifier = Modifier.weight(1f),
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.onSurface,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                        Button(
                            onClick = { app.approvePairing(address, pair.getQueryParameter("code").orEmpty()) },
                            modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
                            shape = RoundedCornerShape(16.dp)
                        ) {
                            Text("Approve pairing", fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }

            if (pair == null) {
                Spacer(Modifier.height(10.dp))
                TextButton(
                    onClick = { advanced = !advanced },
                    modifier = Modifier.heightIn(min = 48.dp)
                ) {
                    Text(
                        "Other connection options",
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Medium,
                        color = colors.onSurfaceVariant
                    )
                    Spacer(Modifier.width(4.dp))
                    Icon(
                        Icons.Rounded.KeyboardArrowDown,
                        null,
                        Modifier.size(18.dp).graphicsLayer { rotationZ = chevronRotation },
                        tint = colors.onSurfaceVariant
                    )
                }

                AnimatedVisibility(
                    visible = advanced,
                    enter = expandVertically(expandFrom = Alignment.Top) + fadeIn(),
                    exit = shrinkVertically(shrinkTowards = Alignment.Top) + fadeOut()
                ) {
                    val darkAdvanced = colors.surface.red < 0.5f
                    Surface(
                        modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                        shape = RoundedCornerShape(22.dp),
                        color = if (darkAdvanced) colors.surfaceVariant.copy(alpha = 0.44f) else colors.surface.copy(alpha = 0.72f),
                        border = BorderStroke(1.dp, colors.outlineVariant)
                    ) {
                        Column(
                            Modifier.fillMaxWidth().padding(18.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            GraceAuthField(
                                value = token,
                                onValueChange = { token = it },
                                label = "Bearer token (optional)",
                                icon = Icons.Rounded.VpnKey,
                                visualTransformation = PasswordVisualTransformation(),
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = KeyboardType.Password,
                                    imeAction = ImeAction.Done
                                ),
                                keyboardActions = KeyboardActions(onDone = {
                                    focus.clearFocus()
                                    app.connect(address, token)
                                })
                            )
                            Button(
                                onClick = {
                                    focus.clearFocus()
                                    app.connect(address, token)
                                },
                                modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
                                shape = RoundedCornerShape(16.dp)
                            ) {
                                Text("Connect", fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }
                }
            } else {
                Spacer(Modifier.height(8.dp))
                TextButton(
                    onClick = { app.pairing = null },
                    modifier = Modifier.heightIn(min = 48.dp)
                ) {
                    Text("Cancel", fontSize = 14.sp, color = colors.onSurfaceVariant)
                }
            }

            if (app.message.isNotBlank()) {
                Spacer(Modifier.height(14.dp))
                Surface(
                    modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
                    shape = RoundedCornerShape(16.dp),
                    color = colors.errorContainer.copy(alpha = 0.9f),
                    border = BorderStroke(1.dp, colors.error.copy(alpha = 0.25f))
                ) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Icon(Icons.Rounded.ErrorOutline, null, Modifier.size(18.dp), tint = colors.error)
                        Text(
                            text = app.message,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            color = colors.onErrorContainer
                        )
                    }
                }
            }
        }
    }
}

internal fun pairingQr(uri: String): Bitmap {
    val grid = QRCodeWriter().encode(uri, BarcodeFormat.QR_CODE, 512, 512)
    val pixels = IntArray(grid.width * grid.height) { i ->
        if (grid[i % grid.width, i / grid.width]) android.graphics.Color.BLACK else android.graphics.Color.WHITE
    }
    return Bitmap.createBitmap(pixels, grid.width, grid.height, Bitmap.Config.ARGB_8888)
}

@Composable
fun PairDevice(actions: Actions) {
    var attempt by remember { mutableIntStateOf(0) }
    var issued by remember { mutableStateOf<PairingCode?>(null) }
    var qr by remember { mutableStateOf<Bitmap?>(null) }
    var remaining by remember { mutableLongStateOf(0L) }
    var failure by remember { mutableStateOf("") }
    LaunchedEffect(attempt) {
        failure = ""
        try {
            val result = actions.pair()
            qr = withContext(Dispatchers.Default) { pairingQr(result.uri) }
            issued = result
            while (true) {
                remaining = result.expiresAt - System.currentTimeMillis()
                if (remaining <= 0) break
                delay(minOf(remaining, 1000L))
            }
            issued = null
            qr = null
            failure = "Code expired"
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failure = "Couldn’t create a code. Check your connection."
        }
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        when {
            failure.isNotEmpty() -> {
                Text(failure, textAlign = TextAlign.Center, color = colors.onSurfaceVariant)
                Button({ attempt++ }, shape = RoundedCornerShape(14.dp)) { Text("Get a new code") }
            }
            issued == null -> CircularProgressIndicator()
            else -> {
                Text(
                    "Scan with your new device or enter this code in Grace. Only share it with a device you trust.",
                    textAlign = TextAlign.Center,
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = colors.onSurfaceVariant
                )
                qr?.let {
                    Surface(
                        color = Color.White,
                        shape = RoundedCornerShape(18.dp)
                    ) {
                        Image(
                            it.asImageBitmap(),
                            "Pairing QR code",
                            Modifier.padding(12.dp).sizeIn(maxWidth = 200.dp).fillMaxWidth().aspectRatio(1f)
                        )
                    }
                }
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.surfaceVariant.copy(alpha = 0.7f)
                ) {
                    Text(
                        issued?.code.orEmpty(),
                        Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                        fontWeight = FontWeight.Bold,
                        fontSize = 16.sp,
                        letterSpacing = 1.5.sp,
                        textAlign = TextAlign.Center
                    )
                }
                Text(
                    "Expires in ${clock(remaining.coerceAtLeast(0) + 999)}",
                    fontSize = 12.sp,
                    color = colors.onSurfaceVariant
                )
            }
        }
    }
}
