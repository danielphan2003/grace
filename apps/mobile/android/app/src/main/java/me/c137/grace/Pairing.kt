package me.c137.grace

import android.graphics.Bitmap
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.*
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.*

@Composable
fun Welcome(app: Grace) {
    val pair = app.pairing
    var address by rememberSaveable(pair) { mutableStateOf(pair?.getQueryParameter("server") ?: app.address) }
    var code by remember(pair) { mutableStateOf("") }
    var advanced by remember { mutableStateOf(false) }
    var token by remember { mutableStateOf("") }
    Box(Modifier.fillMaxSize()) {
        Haze(true)
        Column(Modifier.align(Alignment.Center).widthIn(max = 460.dp).fillMaxWidth().imePadding()
            .verticalScroll(rememberScrollState()).padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Glass(Modifier.size(66.dp), 23.dp, primary = true) {
                Icon(Icons.Rounded.GraphicEq, null, Modifier.size(34.dp))
            }
            Text(if (pair == null) "Sign in to Grace" else "Pair this device", Modifier.semantics { heading() },
                textAlign = TextAlign.Center, fontSize = 29.sp, lineHeight = 36.sp, fontWeight = FontWeight.Bold)
            Text(if (pair == null) "On a signed-in device, open Playback settings and choose Pair a device. Scan its QR code with your camera or enter the code below."
                else "Check the server address. Only approve if you started this request on a device you trust.",
                textAlign = TextAlign.Center, color = colors.onSurfaceVariant)
            if (pair == null) {
                OutlinedTextField(address, { address = it }, Modifier.fillMaxWidth(), label = { Text("Server URL") },
                    singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
                OutlinedTextField(code, { code = it }, Modifier.fillMaxWidth(), label = { Text("Pairing code") },
                    singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    visualTransformation = PasswordVisualTransformation())
                Button({ app.approvePairing(address, code) }, Modifier.fillMaxWidth().heightIn(min = 52.dp),
                    enabled = code.isNotBlank() && address.isNotBlank()) { Text("Pair this device") }
                Text("First device?", color = colors.onSurfaceVariant)
                OutlinedButton({ app.login(address) }, Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                    Text("Sign in with browser")
                }
                TextButton({ advanced = !advanced }) { Text("Other connection options") }
                if (advanced) {
                    OutlinedTextField(token, { token = it }, Modifier.fillMaxWidth(), singleLine = true,
                        label = { Text("Bearer token (optional)") }, visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
                    Button({ app.connect(address, token) }, Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text("Connect") }
                }
            } else {
                Text(address, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
                Button({ app.approvePairing(address, pair.getQueryParameter("code").orEmpty()) },
                    Modifier.fillMaxWidth().heightIn(min = 52.dp)) { Text("Approve pairing") }
                TextButton({ app.pairing = null }) { Text("Cancel") }
            }
            if (app.message.isNotBlank()) Text(app.message, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                color = colors.error)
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
                Text(failure)
                Button({ attempt++ }) { Text("Get a new code") }
            }
            issued == null -> CircularProgressIndicator()
            else -> {
                Text("Scan with your new device or enter this code in Grace. Only share it with a device you trust.",
                    textAlign = TextAlign.Center)
                qr?.let { Image(it.asImageBitmap(), "Pairing QR code", Modifier.sizeIn(maxWidth = 220.dp)
                    .fillMaxWidth().aspectRatio(1f).background(androidx.compose.ui.graphics.Color.White, RoundedCornerShape(8.dp))) }
                Text(issued?.code.orEmpty(), fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
                Text("Expires in ${clock(remaining.coerceAtLeast(0) + 999)}", color = colors.onSurfaceVariant)
            }
        }
    }
}
