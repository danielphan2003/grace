package me.c137.grace

import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.compose.runtime.*
import androidx.core.net.toUri
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.*

fun ByteArray.encoded() = Base64.getUrlEncoder().withoutPadding().encodeToString(this)
fun digest(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).encoded()
fun randomString() = ByteArray(32).also { SecureRandom().nextBytes(it) }.encoded()
fun json(vararg pairs: Pair<String, Any>) = JSONObject(mapOf(*pairs))
fun JSONArray.strings() = List(length()) { getString(it) }
fun JSONArray.objects() = List(length()) { getJSONObject(it) }
fun serverUrl(input: String): String {
    val url = input.trim().toHttpUrl()
    require(url.isHttps || url.host in listOf("localhost", "127.0.0.1"))
    require(url.username.isEmpty() && url.password.isEmpty() && url.query == null && url.fragment == null)
    return url.toString().trimEnd('/')
}

fun Context.isNetworkMetered(): Boolean = runCatching {
    getSystemService(ConnectivityManager::class.java)?.isActiveNetworkMetered == true
}.getOrDefault(false)

internal fun coverAcceptHeader(sdkInt: Int = Build.VERSION.SDK_INT): String =
    if (sdkInt >= Build.VERSION_CODES.S) "image/avif, image/webp;q=0.9, image/jpeg;q=0.8, */*;q=0.7"
    else "image/webp, image/jpeg;q=0.9, */*;q=0.8"

class HttpFailure(val status: Int) : java.io.IOException("HTTP $status")

class Api(val server: String, private val token: String, cacheDir: File? = null) {
    val client = OkHttpClient.Builder()
        .followRedirects(false)
        .dispatcher(Dispatcher().apply {
            maxRequests = 64
            maxRequestsPerHost = 24
        })
        .connectionPool(ConnectionPool(8, 5, TimeUnit.MINUTES))
        .apply { if (cacheDir != null) cache(Cache(cacheDir, 32L shl 20)) }
        .addInterceptor { chain ->
            val req = chain.request()
            val origin = server.toHttpUrl()
            require(req.url.host == origin.host && req.url.port == origin.port && req.url.scheme == origin.scheme)
            val builder = req.newBuilder()
            if (token.isNotEmpty()) builder.header("Authorization", "Bearer $token")
            if (req.url.encodedPath.contains("/api/covers/") && req.header("Accept") == null) {
                builder.header("Accept", coverAcceptHeader())
            }
            chain.proceed(builder.build())
        }.build()

    // Prefer replay-safe writes. Only fall back if the server lacks the mutation route.
    fun mutate(envelope: JSONObject) {
        try {
            val receipt = call("mutations", envelope)
            check(receipt.getString("mutationId") == envelope.getString("mutationId"))
        } catch (e: HttpFailure) {
            if (e.status != 404 && e.status != 405) throw e
            val edit = envelope.getJSONObject("mutation").getJSONObject("mutation")
            when (edit.getString("_tag")) {
                "ReplaceQueue" -> call("queue", edit.getJSONObject("input"), "PUT")
                "RecordPlay" -> call("history/play", edit.getJSONObject("input"))
                "SetFavorite" -> {
                    val path = "tracks/${Uri.encode(edit.getString("trackId"))}/favorite"
                    if (edit.getBoolean("favorite")) call(path, JSONObject(), "PUT")
                    else call(path, method = "DELETE")
                }
                else -> throw e
            }
        }
    }

    fun request(path: String) = Request.Builder().url("$server/api/$path")
    fun call(path: String, body: JSONObject? = null, method: String = if (body == null) "GET" else "POST"): JSONObject {
        val req = request(path).method(method, body?.toString()?.toRequestBody("application/json".toMediaType())).build()
        return client.newCall(req).execute().use {
            if (!it.isSuccessful) throw HttpFailure(it.code)
            JSONObject(it.body!!.string())
        }
    }
    fun delete(path: String) {
        val req = request(path).delete().build()
        client.newCall(req).execute().use {
            if (!it.isSuccessful && it.code != 404) throw HttpFailure(it.code)
        }
    }
    fun prewarm(songId: String, format: String? = null, bitrateKbps: Int? = null) {
        val query = if (format != null && bitrateKbps != null) "?format=$format&bitrate=$bitrateKbps" else ""
        val req = request("tracks/${Uri.encode(songId)}/prewarm$query")
            .post(ByteArray(0).toRequestBody(null))
            .build()
        client.newCall(req).enqueue(object : Callback {
            override fun onFailure(call: Call, e: java.io.IOException) {}
            override fun onResponse(call: Call, response: Response) { response.close() }
        })
    }
}

// A single-use credential. Keep it out of saved state and generated toString() output.
class PairingCode(val code: String, val uri: String, val expiresAt: Long)

suspend fun Api.pairDevice() = withContext(Dispatchers.IO) {
    val issued = call("auth/pair", JSONObject())
    val code = issued.getString("code")
    val uri = issued.getString("pairUri").toUri()
    require(code.isNotBlank() && uri.scheme == "grace" && uri.host == "pair" &&
        uri.getQueryParameter("code") == code && uri.getQueryParameter("server")?.let(::serverUrl) == server)
    PairingCode(code, uri.toString(), issued.getLong("expiresAtMs"))
}

suspend fun Api.similarTracks(songId: String, limit: Int = 25): Pair<String, List<Song>> = withContext(Dispatchers.IO) {
    val res = call("tracks/${Uri.encode(songId)}/similar?limit=$limit")
    val source = res.optString("source", "fallback")
    val tracks = res.optJSONArray("tracks")?.objects().orEmpty().map(JSONObject::song)
    source to tracks
}

suspend fun Api.memories(): List<Memory> = withContext(Dispatchers.IO) {
    val res = call("memories")
    res.optJSONArray("memories")?.objects().orEmpty().map(JSONObject::memory)
}

suspend fun Api.saveMemory(song: Song, place: String?, note: String?): Memory = withContext(Dispatchers.IO) {
    val body = JSONObject().apply {
        put("trackId", song.id)
        put("recognizedTitle", song.title)
        put("recognizedArtist", song.artist)
        place?.trim()?.takeIf(String::isNotEmpty)?.let { put("placeLabel", it) }
        note?.trim()?.takeIf(String::isNotEmpty)?.let { put("note", it) }
        put("source", "playback")
    }
    call("memories", body).memory()
}

suspend fun Api.deleteMemory(id: String) = withContext(Dispatchers.IO) {
    delete("memories/${Uri.encode(id)}")
}

suspend fun Api.listeningStats(range: String = "30d", tzOffsetMin: Int = 0): ListeningStats = withContext(Dispatchers.IO) {
    val res = call("history/stats?range=${Uri.encode(range)}&tzOffsetMin=$tzOffsetMin")
    val topTracks = res.optJSONArray("topTracks")?.objects().orEmpty().map { obj ->
        TopTrackStat(
            trackId = if (obj.isNull("trackId")) null else obj.optString("trackId").takeIf(String::isNotBlank),
            title = obj.optString("title"),
            artist = obj.optString("artist"),
            album = obj.optString("album"),
            playCount = obj.optInt("playCount"),
            durationMs = obj.optLong("durationMs")
        )
    }
    val topArtists = res.optJSONArray("topArtists")?.objects().orEmpty().map { obj ->
        TopArtistStat(
            artist = obj.optString("artist"),
            playCount = obj.optInt("playCount"),
            durationMs = obj.optLong("durationMs"),
            uniqueTracks = obj.optInt("uniqueTracks")
        )
    }
    ListeningStats(
        range = res.optString("range", range),
        totalPlays = res.optInt("totalPlays"),
        totalDurationMs = res.optLong("totalDurationMs"),
        uniqueTracks = res.optInt("uniqueTracks"),
        uniqueArtists = res.optInt("uniqueArtists"),
        streakDays = res.optInt("streakDays"),
        topTracks = topTracks,
        topArtists = topArtists
    )
}

// Only ciphertext lives in preferences. A restore without the device key requires sign-in.
private fun crypt(value: String, encrypt: Boolean): String {
    val alias = "grace-session"
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val key = store.getKey(alias, null) as? SecretKey ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
        init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes("GCM").setEncryptionPaddings("NoPadding").build())
        generateKey()
    }
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    if (encrypt) {
        cipher.init(Cipher.ENCRYPT_MODE, key)
        return (cipher.iv + cipher.doFinal(value.toByteArray())).encoded()
    }
    val data = Base64.getUrlDecoder().decode(value)
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, data, 0, 12))
    return String(cipher.doFinal(data, 12, data.size - 12))
}

class Grace : Application() {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val prefs by lazy { getSharedPreferences("grace", MODE_PRIVATE) }
    var library by mutableStateOf<Library?>(null)
    var busy by mutableStateOf(true)
    var message by mutableStateOf("")
    var pairing by mutableStateOf<Uri?>(null)
    var foreground = false
    val address get() = prefs.getString("server", "https://grace.c-137.me")!!

    private val sessionLock = Any()
    private var sessionJob: CompletableDeferred<Library?>? = null

    override fun onCreate() {
        super.onCreate()
        if (prefs.getString("session", null) == null) {
            busy = false
            return
        }
        scope.launch {
            val lib = ensureSessionDeferred().await()
            if (lib != null) {
                if (library == null) {
                    library = lib
                    if (foreground) lib.start()
                }
            } else if (library == null) {
                message = "Please connect again."
            }
            busy = false
        }
    }

    internal fun ensureSessionDeferred(): Deferred<Library?> = synchronized(sessionLock) {
        sessionJob?.let { return it }
        val job = CompletableDeferred<Library?>()
        sessionJob = job
        scope.launch(Dispatchers.IO) {
            val lib = runCatching {
                val saved = prefs.getString("session", null) ?: return@runCatching null
                val data = JSONObject(crypt(saved, false))
                val api = Api(address, data.getString("token"), File(cacheDir, "http"))
                Library(this@Grace, api, data.getString("id"))
            }.getOrNull()
            job.complete(lib)
        }
        job
    }

    private suspend fun open(api: Api, id: String) {
        val lib = withContext(Dispatchers.IO) { Library(this@Grace, api, id) }
        library = lib
        if (foreground) lib.start()
    }

    fun login(input: String) {
        runCatching {
            val url = serverUrl(input)
            val state = randomString()
            val verifier = randomString()
            prefs.edit().putString("pending", url).putString("state", state).putString("verifier", verifier).apply()
            val path = "auth/mobile-login?code_challenge=${digest(verifier)}&code_challenge_method=S256&state=$state"
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$url/api/$path")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }.onFailure { message = "Check the server address and browser." }
    }

    fun handle(uri: Uri?) {
        if (uri == null || !uri.isHierarchical || uri.scheme != "grace" || library != null) return
        val code = uri.getQueryParameter("code")?.takeIf { it.isNotBlank() } ?: return
        if (uri.host == "pair") {
            pairing = uri
        } else if (uri.host == "auth" && uri.path == "/callback") {
            val state = prefs.getString("state", null) ?: return
            if (uri.getQueryParameter("state") != state) {
                message = "Sign-in expired. Try again."
                return
            }
            val url = prefs.getString("pending", null) ?: return
            val verifier = prefs.getString("verifier", null) ?: return
            prefs.edit().remove("state").remove("pending").remove("verifier").apply()
            connect(url, "", json("code" to code, "state" to state, "codeVerifier" to verifier))
        }
    }

    fun approvePairing(input: String, code: String) {
        if (code.isBlank()) return
        connect(input, "", json("code" to code.trim(), "label" to android.os.Build.MODEL))
    }

    fun connect(input: String, token: String, exchange: JSONObject? = null) {
        if (busy || library != null) return
        busy = true
        message = ""
        scope.launch {
            runCatching {
                val (api, id) = withContext(Dispatchers.IO) {
                    val url = serverUrl(input)
                    val httpCache = File(cacheDir, "http")
                    val bearer = if (exchange == null) token.trim()
                        else Api(url, "", httpCache).call("auth/mobile-exchange", exchange).getString("token")
                    val api = Api(url, bearer, httpCache)
                    api.call("health")
                    val id = api.call("me").getString("id")
                    val data = crypt(json("token" to bearer, "id" to id).toString(), true)
                    prefs.edit().putString("server", url).putString("session", data).commit()
                    api to id
                }
                pairing = null
                open(api, id)
            }.onFailure { message = "Couldn’t connect. Check the address, sign-in and network." }
            busy = false
        }
    }

    fun disconnect() {
        val old = library ?: return
        library = null
        synchronized(sessionLock) { sessionJob = null }
        prefs.edit().remove("session").apply()
        old.close()
        scope.launch(Dispatchers.IO) {
            runCatching { old.api.client.cache?.evictAll() }
            runCatching { old.api.call("auth/logout", JSONObject()) }
        }
    }
}
