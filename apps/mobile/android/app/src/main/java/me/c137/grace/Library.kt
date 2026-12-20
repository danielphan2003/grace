package me.c137.grace

import android.content.Context
import android.content.SharedPreferences
import android.media.AudioAttributes as PlatformAudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Looper
import android.os.SystemClock
import androidx.compose.runtime.*
import coil3.ImageLoader
import coil3.disk.DiskCache
import coil3.memory.MemoryCache
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import okio.Path.Companion.toOkioPath
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToLong
import kotlin.random.Random
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.*
import org.json.*

internal fun JSONObject.song(): Song {
    fun number(name: String) = optDouble(name).takeIf { it.isFinite() }
    val rawCodec = getString("codec")
    val codec = rawCodec.uppercase(Locale.ROOT)
    val bitDepth = number("bitDepth")?.toInt()?.takeIf { it > 0 }
    val sampleRate = number("sampleRateHz")?.takeIf { it > 0 }?.let { hz ->
        val tenths = (hz / 100.0).roundToLong()
        if (tenths % 10L == 0L) "${tenths / 10L} kHz" else "${tenths / 10L}.${tenths % 10L} kHz"
    }
    val lossless = rawCodec.lowercase(Locale.ROOT) in setOf("flac", "alac", "wav", "aiff")
    val bitrate = if (lossless && bitDepth != null && sampleRate != null) null
    else number("bitrateKbps")?.toInt()?.takeIf { it > 0 }?.let { "$it kbps" }
    val quality = listOfNotNull(
        codec,
        bitDepth?.let { "$it bit" },
        sampleRate,
        bitrate
    ).joinToString(" · ")
    val updatedAtMs = getLong("updatedAtMs")
    val audioUpdatedAtMs = if (isNull("audioUpdatedAtMs")) updatedAtMs else optLong("audioUpdatedAtMs", updatedAtMs)
    val rawArtist = getString("artist")
    val parsedArtists = optJSONArray("artists")?.strings()?.flatMap(::splitSemicolonArtists)?.distinctBy { it.lowercase(Locale.ROOT) }.orEmpty()
    val artists = parsedArtists.ifEmpty { splitSemicolonArtists(rawArtist) }
    val displayArtist = if (artists.size > 1 && ';' in rawArtist) artists.joinToString(", ") else rawArtist
    return Song(getString("id"), getString("title"), displayArtist, getString("album"),
        optString("coverHash"), getLong("durationMs"), getLong("sizeBytes"), quality,
        number("replayGainTrackDb"), number("replayGainAlbumDb"),
        number("replayGainTrackPeak"), number("replayGainAlbumPeak"),
        optInt("discNumber"), optInt("trackNumber"), updatedAtMs,
        optBoolean("hasLyrics", false), audioUpdatedAtMs, artists)
}

internal fun JSONObject.memory(): Memory {
    fun optionalString(name: String): String? =
        if (isNull(name)) null else optString(name).trim().takeIf(String::isNotEmpty)
    return Memory(
        id = getString("id"),
        trackId = optionalString("trackId"),
        title = getString("recognizedTitle"),
        artist = getString("recognizedArtist"),
        heardAtMs = getLong("heardAtMs"),
        place = optionalString("placeLabel"),
        note = optionalString("note"),
        source = optString("source", "playback")
    )
}

internal fun parseLyrics(doc: JSONObject): List<Verse> {
    val plain = doc.optString("format") == "plain"
    return doc.getJSONArray("lines").objects().map { line ->
        val rawWords = line.optJSONArray("words")?.objects().orEmpty().map {
            val spaceBefore = if (it.has("spaceBefore") && !it.isNull("spaceBefore")) {
                it.getBoolean("spaceBefore")
            } else null
            val parts = it.optJSONArray("parts")?.objects().orEmpty().map { part ->
                WordPart(part.getLong("startMs"), part.getLong("endMs"), part.getString("text"))
            }
            Word(
                it.getLong("startMs"), it.getLong("endMs"), it.getString("text"),
                it.optString("romanization"), spaceBefore, parts
            )
        }
        val rawVoice = if (line.isNull("voice")) "" else line.optString("voice")
        val voice = when (rawVoice) {
            "duet", "background", "lead" -> rawVoice
            else -> "lead"
        }
        Verse(
            start = if (plain) 0L else line.getLong("startMs"),
            text = line.getString("text"),
            roman = line.optString("romanization").ifBlank { rawWords.joinToString("") { it.roman } },
            translation = line.optString("translation"),
            words = if (plain) emptyList() else rawWords,
            voice = voice
        )
    }
}

internal fun Song.audioRevision(): String = "${audioUpdated}:${bytes}"

internal fun matchesAudioRevision(saved: String, song: Song, file: File): Boolean {
    if (saved == song.audioRevision()) return true
    return saved.isNotEmpty() &&
        saved.all(Char::isDigit) &&
        saved == song.audioUpdated.toString() &&
        (song.bytes <= 0L || (file.isFile && file.length() == song.bytes))
}

internal fun reconnectDelayMs(attempt: Int): Long = (1000L shl attempt.coerceIn(0, 6)).coerceAtMost(60_000L)

internal fun jitteredReconnectDelayMs(
    attempt: Int,
    randomOffset: Double = Random.nextDouble(-0.2, 0.2)
): Long {
    val base = reconnectDelayMs(attempt)
    val factor = 1.0 + randomOffset.coerceIn(-0.2, 0.2)
    return (base * factor).roundToLong().coerceAtLeast(100L)
}

internal data class ContentRange(val start: Long, val end: Long, val total: Long)

private fun parseDigitsLong(raw: String): Long? =
    if (raw.isNotEmpty() && raw.all { it in '0'..'9' }) raw.toLongOrNull() else null

internal fun parseContentRange(header: String?): ContentRange? {
    val raw = header?.trim() ?: return null
    if (!raw.startsWith("bytes ", ignoreCase = true)) return null
    val rest = raw.substring(6).trim()
    val slashIdx = rest.indexOf('/')
    if (slashIdx <= 0 || slashIdx != rest.lastIndexOf('/')) return null
    val rangePart = rest.substring(0, slashIdx).trim()
    val totalPart = rest.substring(slashIdx + 1).trim()
    if (totalPart == "*" || totalPart.isEmpty()) return null
    val dashIdx = rangePart.indexOf('-')
    if (dashIdx <= 0 || dashIdx != rangePart.lastIndexOf('-')) return null
    val start = parseDigitsLong(rangePart.substring(0, dashIdx).trim()) ?: return null
    val end = parseDigitsLong(rangePart.substring(dashIdx + 1).trim()) ?: return null
    val total = parseDigitsLong(totalPart) ?: return null
    if (end < start || total <= end) return null
    return ContentRange(start, end, total)
}

internal fun isValidPartialContentRange(
    header: String?,
    existingBytes: Long,
    expectedSongBytes: Long,
    contentLengthHeader: String? = null
): Boolean {
    val parsed = parseContentRange(header) ?: return false
    if (parsed.start != existingBytes) return false
    if (expectedSongBytes > 0L && parsed.total != expectedSongBytes) return false
    if (contentLengthHeader != null) {
        val contentLength = parseDigitsLong(contentLengthHeader.trim()) ?: return false
        if (contentLength != (parsed.end - parsed.start + 1L)) return false
    }
    return true
}

internal fun isStrongEtag(etag: String?): Boolean {
    val trimmed = etag?.trim() ?: return false
    if (trimmed.length < 2) return false
    if (trimmed.startsWith("W/", ignoreCase = true)) return false
    if (!trimmed.startsWith("\"") || !trimmed.endsWith("\"")) return false
    var escaped = false
    for (i in 1 until trimmed.length - 1) {
        val ch = trimmed[i]
        if (escaped) {
            escaped = false
        } else if (ch == '\\') {
            escaped = true
        } else if (ch == '"') {
            return false
        }
    }
    return !escaped
}

internal fun JSONObject.queueMembershipRevision(): Long =
    if (has("membershipRevision") && !isNull("membershipRevision")) {
        optLong("membershipRevision", optLong("revision", 0L))
    } else {
        optLong("revision", 0L)
    }

internal data class QueueStatePatch(
    val currentIndex: Int,
    val positionMs: Long,
    val isPlaying: Boolean,
    val revision: Long,
    val membershipRevision: Long,
    val updatedAtMs: Long
)

internal fun parseQueueStatePatch(state: JSONObject): QueueStatePatch? {
    if (!state.has("currentIndex") || !state.has("positionMs") || !state.has("isPlaying")) return null
    val revision = state.optLong("revision", 0L)
    val membershipRevision = state.queueMembershipRevision()
    return QueueStatePatch(
        currentIndex = state.optInt("currentIndex", -1),
        positionMs = state.optLong("positionMs", 0L).coerceAtLeast(0L),
        isPlaying = state.optBoolean("isPlaying", false),
        revision = revision,
        membershipRevision = membershipRevision,
        updatedAtMs = state.optLong("updatedAtMs", 0L)
    )
}

internal fun mergeQueueWithStatePatch(base: JSONObject, patch: QueueStatePatch): JSONObject =
    JSONObject(base.toString()).apply {
        put("currentIndex", patch.currentIndex)
        put("positionMs", patch.positionMs)
        put("isPlaying", patch.isPlaying)
        put("revision", patch.revision)
        put("membershipRevision", patch.membershipRevision)
        if (patch.updatedAtMs > 0L) put("updatedAtMs", patch.updatedAtMs)
    }

internal data class SyncResult(
    val changed: Boolean,
    val invalidatedPins: Set<String>,
    val removedIds: Set<String>,
    val upsertedSongs: Map<String, Song> = emptyMap(),
    val wasColdBootstrap: Boolean = false,
    val latestFavorites: Set<String>? = null,
    val latestQueue: JSONObject? = null,
    val historyUpdates: List<String> = emptyList(),
    val metadataChangedIds: Set<String> = emptySet(),
    val latestQueueStatePatch: JSONObject? = null
)

private data class PriorTrackMeta(
    val updated: Long,
    val audioUpdated: Long,
    val bytes: Long,
    val cover: String
)

private data class SyncPageOutcome(
    val result: SyncResult,
    val nextCursor: Long,
    val pageMaxCursor: Long,
    val boundaryCursor: Long?,
    val hasMore: Boolean,
    val metadataChangedTracks: List<Pair<Song, String>>,
    val droppedTrackCovers: Map<String, String>
)

internal data class CellularStreamProfile(
    val format: String,
    val bitrateKbps: Int,
    val hardwareOffload: Boolean
) {
    val cacheTag: String get() = "${format}${bitrateKbps}"
}

internal fun selectCellularProfile(
    supportsOpusOffload: Boolean,
    supportsAacOffload: Boolean
): CellularStreamProfile = when {
    // Prefer DSP-offloaded Opus 128 kbps first (lowest cellular bytes + CPU deep sleep),
    // then DSP-offloaded AAC-LC 128 kbps (hardware audio DSP offload across Android/Pixel HALs),
    // falling back to Opus 128 kbps when neither codec reports hardware offload.
    supportsOpusOffload -> CellularStreamProfile("opus", 128, hardwareOffload = true)
    supportsAacOffload -> CellularStreamProfile("aac", 128, hardwareOffload = true)
    else -> CellularStreamProfile("opus", 128, hardwareOffload = false)
}

internal fun probeDeviceCellularProfile(): CellularStreamProfile {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        return selectCellularProfile(supportsOpusOffload = false, supportsAacOffload = false)
    }
    val attrs = PlatformAudioAttributes.Builder()
        .setUsage(PlatformAudioAttributes.USAGE_MEDIA)
        .setContentType(PlatformAudioAttributes.CONTENT_TYPE_MUSIC)
        .build()

    fun supports(encoding: Int): Boolean = runCatching {
        val format = AudioFormat.Builder()
            .setEncoding(encoding)
            .setSampleRate(48_000)
            .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            AudioManager.getPlaybackOffloadSupport(format, attrs) != AudioManager.PLAYBACK_OFFLOAD_NOT_SUPPORTED
        } else {
            @Suppress("DEPRECATION")
            AudioManager.isOffloadedPlaybackSupported(format, attrs)
        }
    }.getOrDefault(false)

    return selectCellularProfile(
        supportsOpusOffload = supports(AudioFormat.ENCODING_OPUS),
        supportsAacOffload = supports(AudioFormat.ENCODING_AAC_LC)
    )
}

data class OfflineProgress(
    val active: Boolean = false,
    val completed: Int = 0,
    val total: Int = 0,
    val currentTitle: String = "",
    val currentPercent: Int = -1,
    val failed: Int = 0
)

enum class OfflinePolicy(val id: String, val label: String, val summary: String) {
    Favorites("favorites", "Only favorites", "Keep all favorite songs downloaded"),
    FavoritesAndRecent("favorites_recent", "Favorites & recent", "Keep favorites and recent plays offline"),
    Recent("recent", "Only recent", "Keep your 25 most recent plays offline"),
    Custom("custom", "Custom", "Only songs you pin manually");

    companion object {
        fun fromId(raw: String?): OfflinePolicy = entries.firstOrNull { it.id == raw } ?: Custom
    }
}

internal fun desiredPolicyPinIds(
    policy: OfflinePolicy,
    index: Map<String, Song>,
    favorites: Set<String>,
    history: List<String>,
    recentLimit: Int = 25
): Set<String> = when (policy) {
    OfflinePolicy.Custom -> emptySet()
    OfflinePolicy.Favorites -> favorites.filterTo(LinkedHashSet()) { it in index }
    OfflinePolicy.Recent -> history.asSequence().filter { it in index }.take(recentLimit).toCollection(LinkedHashSet())
    OfflinePolicy.FavoritesAndRecent -> LinkedHashSet<String>().apply {
        favorites.filterTo(this) { it in index }
        history.asSequence().filter { it in index }.take(recentLimit).forEach { add(it) }
    }
}

class Library(val app: Grace, val api: Api, val user: String) {
    val account = digest(api.server + "\n" + user)
    val prefs = app.getSharedPreferences(account, 0)
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val db = app.openOrCreateDatabase("$account.db", 0, null).apply {
        enableWriteAheadLogging()
        execSQL("CREATE TABLE IF NOT EXISTS tracks(id TEXT PRIMARY KEY, data TEXT)")
        execSQL("CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY, data TEXT)")
        execSQL("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER)")
    }
    val images = ImageLoader.Builder(app)
        .memoryCache {
            MemoryCache.Builder()
                .maxSizePercent(app, 0.25)
                .build()
        }
        .diskCache {
            DiskCache.Builder()
                .directory(File(app.cacheDir, "covers").toOkioPath())
                .maxSizeBytes(64L shl 20)
                .build()
        }
        .components {
            add(OkHttpNetworkFetcherFactory(callFactory = { api.client }))
        }.build()
    private val folder = File(app.filesDir, account).apply { mkdirs() }
    private val lyricsCacheFolder = File(app.cacheDir, "$account/lyrics").apply { mkdirs() }
    fun file(id: String) = File(folder, digest(id))
    internal fun pinnedLyricsFile(id: String) = File(folder, digest(id) + ".lyrics")
    internal fun pinnedCoverFile(coverHash: String) = File(folder, digest(coverHash) + ".cover1024")
    internal fun legacyPinnedCoverFile(coverHash: String) = File(folder, digest(coverHash) + ".cover")
    private fun deletePinnedCoverFiles(coverHash: String) {
        pinnedCoverFile(coverHash).delete()
        legacyPinnedCoverFile(coverHash).delete()
    }
    internal fun cachedLyricsFile(id: String) = File(lyricsCacheFolder, digest(id) + ".lyrics")
    internal fun cachedLyricsEtagFile(id: String) = File(lyricsCacheFolder, digest(id) + ".lyrics.etag")
    internal val cellularProfile: CellularStreamProfile = probeDeviceCellularProfile()
    internal fun losslessCacheKey(song: Song) = "$account/${song.id}/${song.audioRevision()}"
    internal fun opusCacheKey(song: Song) = "$account/${song.id}/${song.audioRevision()}/${cellularProfile.cacheTag}"
    fun stream(id: String, metered: Boolean = app.isNetworkMetered() && !cellularLossless): String {
        val base = "${api.server}/api/tracks/${Uri.encode(id)}/stream"
        return if (metered) "$base?format=${cellularProfile.format}&bitrate=${cellularProfile.bitrateKbps}" else base
    }
    fun youtubeStreamUrl(videoId: String): String =
        "${api.server}/api/discovery/youtube/${Uri.encode(videoId)}/stream"
    fun discoveryCoverUrl(url: String): String =
        "${api.server}/api/discovery/cover?url=${Uri.encode(url)}"
    fun cover(song: Song, width: Int = 1024): String {
        if (song.cover.isBlank()) return ""
        if (song.cover.startsWith("http://") || song.cover.startsWith("https://")) {
            return discoveryCoverUrl(song.cover)
        }
        if (song.cover in pinnedCovers) return Uri.fromFile(pinnedCoverFile(song.cover)).toString()
        if (!networkAvailable && song.cover in legacyPinnedCovers) {
            return Uri.fromFile(legacyPinnedCoverFile(song.cover)).toString()
        }
        val effective = normalizeCoverWidth(width)
        return "${api.server}/api/covers/${Uri.encode(song.cover)}?w=$effective"
    }
    var onDemand by mutableStateOf<Map<String, OnDemandTrackState>>(emptyMap())
        private set
    internal val onDemandVideos = ConcurrentHashMap<String, String>()
    private val upgradeJobs = ConcurrentHashMap<String, Job>()

    internal fun setOnDemandState(trackId: String, state: OnDemandTrackState) {
        state.youtubeVideoId?.let { onDemandVideos[trackId] = it }
        onDemand = onDemand + (trackId to state)
    }

    internal fun updateOnDemandState(trackId: String, transform: (OnDemandTrackState) -> OnDemandTrackState) {
        val existing = onDemand[trackId] ?: return
        setOnDemandState(trackId, transform(existing))
    }

    fun prefetchOnDemandLyrics(song: Song) {
        if (!song.isOnDemand()) return
        val cached = cachedLyricsFile(song.id)
        if (cached.isFile) return
        scope.launch(Dispatchers.IO) {
            runCatching {
                val doc = api.discoveryLyrics(song.id, song.artist, song.title, song.album, song.duration)
                if (doc != null) {
                    cached.parentFile?.mkdirs()
                    cached.writeText(doc.toString())
                }
            }
        }
    }

    fun startOnDemandUpgrade(trackId: String, item: CatalogTrack) {
        upgradeJobs.remove(trackId)?.cancel()
        val job = scope.launch {
            try {
                var state = api.startUpgrade(trackId, item)
                applyUpgradeJobState(trackId, state)
                var attempts = 0
                while (state.status in setOf("searching", "downloading", "importing") && attempts < 60) {
                    delay(2_500L)
                    attempts++
                    val polled = api.upgradeStatus(trackId) ?: break
                    state = polled
                    applyUpgradeJobState(trackId, state)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                updateOnDemandState(trackId) {
                    it.copy(upgradeStatus = "failed", upgradeError = "Library upgrade unavailable")
                }
            } finally {
                upgradeJobs.remove(trackId)
            }
        }
        upgradeJobs[trackId] = job
    }

    private fun applyUpgradeJobState(trackId: String, job: UpgradeJobState) {
        val readyTrack = job.importedTrack ?: job.importedTrackId?.let { index[it] }
        updateOnDemandState(trackId) { current ->
            current.copy(
                upgradeStatus = job.status,
                upgradeCodec = job.codec ?: current.upgradeCodec,
                upgradedTrack = readyTrack ?: current.upgradedTrack,
                upgradeError = job.error
            )
        }
        if (job.status == "ready") {
            refresh()
        }
    }
    fun prefetchCovers(targets: List<Song>) {
        val seen = HashSet<String>()
        for (target in targets) {
            if (target.cover.isBlank() || !seen.add(target.cover)) continue
            images.enqueue(artRequest(this, target, 128))
            images.enqueue(artRequest(this, target, 1024))
        }
    }
    private val appearanceState = mutableStateOf(prefs.getString("appearance", "system") ?: "system")
    val appearance: String get() = appearanceState.value
    private val cellularLosslessState = mutableStateOf(prefs.getBoolean("cellularLossless", false))
    val cellularLossless: Boolean get() = cellularLosslessState.value
    private val offlinePolicyState = mutableStateOf(OfflinePolicy.fromId(prefs.getString("offline_policy", null)))
    val offlinePolicy: OfflinePolicy get() = offlinePolicyState.value
    var offlineProgress by mutableStateOf(OfflineProgress())
        private set
    private val policyManagedPins: MutableSet<String> =
        prefs.getStringSet("policy_pins", emptySet())?.toMutableSet() ?: mutableSetOf()
    private var policyReconcileJob: Job? = null
    fun setAppearance(mode: String) {
        val next = when (mode) { "light", "dark", "system" -> mode else -> "system" }
        appearanceState.value = next
        prefs.edit().putString("appearance", next).apply()
    }
    fun setCellularLossless(enabled: Boolean) {
        cellularLosslessState.value = enabled
        prefs.edit().putBoolean("cellularLossless", enabled).apply()
    }
    fun setOfflinePolicy(policy: OfflinePolicy) {
        val same = offlinePolicyState.value == policy
        offlinePolicyState.value = policy
        if (policy == OfflinePolicy.Custom) {
            policyManagedPins.clear()
            prefs.edit()
                .putString("offline_policy", policy.id)
                .putStringSet("policy_pins", emptySet())
                .apply()
            policyReconcileJob?.cancel()
            policyReconcileJob = null
            offlineProgress = OfflineProgress()
            return
        }
        if (!same) {
            prefs.edit().putString("offline_policy", policy.id).apply()
        }
        reconcileOfflinePolicy()
    }
    private fun savePolicyManagedPins() {
        prefs.edit().putStringSet("policy_pins", policyManagedPins.toSet()).apply()
    }
    internal fun reconcileOfflinePolicy() {
        val policy = offlinePolicy
        if (policy == OfflinePolicy.Custom) {
            offlineProgress = OfflineProgress()
            return
        }
        val previousJob = policyReconcileJob
        previousJob?.cancel()
        policyReconcileJob = scope.launch {
            previousJob?.join()
            if (!isActive || offlinePolicy != policy) return@launch
            val desired = desiredPolicyPinIds(policy, index, favorites, history)
            val staleManaged = policyManagedPins.filter { it !in desired }
            for (id in staleManaged) {
                policyManagedPins.remove(id)
                if (id in pins) {
                    val song = index[id]
                    if (song != null) unpinInternal(song)
                }
            }
            if (staleManaged.isNotEmpty()) savePolicyManagedPins()

            val total = desired.size
            var completed = desired.count { it in pins }
            var failed = 0
            val pendingIds = desired.filter { it !in pins }
            if (pendingIds.isEmpty()) {
                offlineProgress = OfflineProgress(active = false, completed = completed, total = total)
                return@launch
            }
            offlineProgress = OfflineProgress(
                active = true,
                completed = completed,
                total = total,
                currentTitle = index[pendingIds.first()]?.title.orEmpty(),
                currentPercent = 0
            )
            try {
                for (id in pendingIds) {
                    if (!isActive || offlinePolicy != policy) return@launch
                    if (id in pins) {
                        completed = desired.count { it in pins }
                        continue
                    }
                    if (transfers[id]?.startsWith("Saving") == true) continue
                    val song = index[id] ?: continue
                    transfers[id] = "Saving…"
                    offlineProgress = OfflineProgress(
                        active = true,
                        completed = completed,
                        total = total,
                        currentTitle = song.title,
                        currentPercent = 0,
                        failed = failed
                    )
                    val failure = try {
                        performPinDownload(song) { pct ->
                            scope.launch(Dispatchers.Main.immediate) {
                                if (transfers[id]?.startsWith("Saving") == true) {
                                    transfers[id] = "Saving · $pct%"
                                }
                                if (offlineProgress.active && offlinePolicy == policy) {
                                    offlineProgress = offlineProgress.copy(
                                        currentTitle = song.title,
                                        currentPercent = pct
                                    )
                                }
                            }
                        }
                    } catch (e: CancellationException) {
                        if (transfers[id]?.startsWith("Saving") == true) {
                            transfers.remove(id)
                        }
                        throw e
                    }
                    if (failure == null) {
                        pins += id
                        pinVersions[id] = song.audioRevision()
                        policyManagedPins += id
                        transfers.remove(id)
                        completed = desired.count { it in pins }
                        savePins()
                        savePolicyManagedPins()
                        launch(Dispatchers.IO) {
                            runCatching { lyrics(song) }
                            persistPinnedCover(song)
                        }
                        offlineProgress = OfflineProgress(
                            active = completed + failed < total,
                            completed = completed,
                            total = total,
                            currentTitle = song.title,
                            currentPercent = 100,
                            failed = failed
                        )
                    } else {
                        transfers[id] = failure
                        failed += 1
                        offlineProgress = OfflineProgress(
                            active = completed + failed < total,
                            completed = completed,
                            total = total,
                            currentTitle = song.title,
                            currentPercent = -1,
                            failed = failed
                        )
                        if (failure == "Storage full" || !networkAvailable) break
                    }
                }
            } finally {
                if (offlinePolicy == policy) {
                    offlineProgress = OfflineProgress(
                        active = false,
                        completed = desired.count { it in pins },
                        total = total,
                        failed = failed
                    )
                }
            }
        }
    }
    private fun readSongsMap(): MutableMap<String, Song> =
        db.rawQuery("SELECT id, data FROM tracks ORDER BY id", null).use { rows ->
            val map = HashMap<String, Song>()
            while (rows.moveToNext()) {
                map[rows.getString(0)] = JSONObject(rows.getString(1)).song()
            }
            map
        }

    private val songMap = readSongsMap()
    private val initialSorted = songMap.values.sortedBy { it.titleKey }
    var songs by mutableStateOf(initialSorted)
    var index by mutableStateOf(initialSorted.associateBy { it.id })
    var favorites by mutableStateOf(prefs.getStringSet("stars", emptySet())!!.toSet())
    var history by mutableStateOf(JSONArray(prefs.getString("recent", "[]")).strings())
    var memories by mutableStateOf<List<Memory>>(emptyList())
    @Volatile private var memoriesLoaded = false
    var queue by mutableStateOf(prefs.getString("queue", null)?.let(::JSONObject))
    var status by mutableStateOf("")
    var syncing by mutableStateOf(false)
    var artRetryEpoch by mutableIntStateOf(0)
        private set

    fun retryArt() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            artRetryEpoch++
        } else {
            scope.launch { artRetryEpoch++ }
        }
    }
    private val pinVersions = loadPinVersions()
    var pins by mutableStateOf(validateInitialPins())
    val transfers = mutableStateMapOf<String, String>()
    private val coverLock = Any()
    private val queuePersistLock = Any()
    @Volatile internal var pinnedCovers: Set<String> = emptySet()
    @Volatile internal var legacyPinnedCovers: Set<String> = emptySet()
    private var coverUpgradeJob: Job? = null
    private val writer = Mutex()
    private var socket: WebSocket? = null
    private var connectJob: Job? = null
    private var reconnectJob: Job? = null
    private var stopCloseJob: Job? = null
    private var reconnectAttempt = 0
    internal var visible = false
    private var refreshAgain = false
    private val io = Dispatchers.IO.limitedParallelism(1)
    private val permanentMutationStatuses = setOf(400, 404, 409, 410, 422)
    internal var lastSyncElapsedMs = 0L
    internal var nowElapsedMs: () -> Long = { SystemClock.elapsedRealtime() }
    internal var onRemoteQueue: ((JSONObject) -> Unit)? = null
    internal var onCatalogUpdated: (() -> Unit)? = null
    internal var copyCachedLossless: ((Song, File) -> Boolean)? = null
    internal var isPlayingProvider: (() -> Boolean)? = null
    private val connectivityManager = app.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    @Volatile internal var networkAvailable = false
    @Volatile private var networkMetered = app.isNetworkMetered()
    internal var networkCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile private var pendingQueueCount = 0
    @Volatile private var pendingReplaceQueueCount = 0
    @Volatile private var enqueuingQueueCount = 0
    @Volatile private var enqueuingReplaceQueueCount = 0
    @Volatile private var pendingQueueLoaded = false
    @Volatile internal var syncedMembershipIds: List<String> = emptyList()
        private set
    @Volatile internal var syncedMembershipRevision: Long = 0L
        private set
    @Volatile internal var currentQueueRevision: Long = 0L
        private set
    @Volatile private var bootstrapMaxHintCursor: Long = 0L
    @Volatile private var writingCursorPref = false
    @Volatile private var pendingPrefsCursor: Long? = null
    @Volatile private var currentCursor: Long = 0L
    private val unpinJobs = ConcurrentHashMap<String, Job>()
    private val pinJobs = mutableMapOf<String, Job>()
    private val prefsListener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == "cursor" && !writingCursorPref) {
            val value = prefs.getLong("cursor", 0L)
            currentCursor = value
            pendingPrefsCursor = value
        }
    }

    init {
        val dbCursor = readDbCursor()
        val prefCursor = prefs.getLong("cursor", 0L)
        if (dbCursor != null) {
            currentCursor = dbCursor
            if (prefCursor != dbCursor) {
                writingCursorPref = true
                prefs.edit().putLong("cursor", dbCursor).apply()
                writingCursorPref = false
            }
        } else {
            currentCursor = prefCursor
            if (prefCursor != 0L) {
                db.execSQL("INSERT OR REPLACE INTO meta VALUES('cursor', ?)", arrayOf(prefCursor))
            }
        }
        prefs.registerOnSharedPreferenceChangeListener(prefsListener)
        sweepOrphanedFiles()
        prefs.getStringSet("retry", emptySet())!!.forEach { transfers[it] = "Interrupted" }
        savePins()
        registerNetworkCallback()
        queue?.let {
            recordSyncedQueueMembership(it)
            currentQueueRevision = it.optLong("revision", 0L)
        }
        if (Looper.myLooper() != Looper.getMainLooper()) {
            val (scanned, legacy) = scanPinnedCovers()
            synchronized(coverLock) {
                pinnedCovers = pinnedCovers + scanned
                legacyPinnedCovers = legacyPinnedCovers + legacy
            }
            val (totalQueue, replaceQueue) = countPendingQueueState()
            synchronized(queuePersistLock) {
                pendingQueueCount = totalQueue
                pendingReplaceQueueCount = replaceQueue
                pendingQueueLoaded = true
            }
        } else {
            scope.launch(io) {
                val (scanned, legacy) = scanPinnedCovers()
                synchronized(coverLock) {
                    pinnedCovers = pinnedCovers + scanned
                    legacyPinnedCovers = legacyPinnedCovers + legacy
                }
                writer.withLock { ensurePendingQueueCountLoaded() }
                if (networkAvailable && !networkMetered) {
                    schedulePinnedCoverUpgrade()
                }
            }
        }
    }

    private fun readDbCursor(): Long? =
        db.rawQuery("SELECT v FROM meta WHERE k='cursor'", null).use { rows ->
            if (rows.moveToFirst()) rows.getLong(0) else null
        }

    internal fun readCursor(): Long = currentCursor

    private fun scanPinnedCovers(): Pair<Set<String>, Set<String>> {
        val fresh = mutableSetOf<String>()
        val legacy = mutableSetOf<String>()
        for (id in pins) {
            val coverHash = index[id]?.cover
            if (coverHash.isNullOrBlank()) continue
            when {
                pinnedCoverFile(coverHash).isFile -> fresh += coverHash
                legacyPinnedCoverFile(coverHash).isFile -> legacy += coverHash
            }
        }
        return fresh to legacy
    }

    internal fun schedulePinnedCoverUpgrade() {
        if (coverUpgradeJob?.isActive == true) return
        val targets = pins.mapNotNull { index[it] }
            .filter { it.cover.isNotBlank() && it.cover !in pinnedCovers }
            .distinctBy { it.cover }
        if (targets.isEmpty()) return
        coverUpgradeJob = scope.launch(io) {
            for (song in targets) {
                if (!networkAvailable || networkMetered) break
                if (song.cover in pinnedCovers) continue
                persistPinnedCover(song)
            }
        }
    }

    private fun queueMutationTag(payload: String): String? = runCatching {
        val mut = JSONObject(payload).optJSONObject("mutation") ?: return null
        if (mut.optString("_tag") != "Queue") return null
        mut.optJSONObject("mutation")?.optString("_tag")
    }.getOrNull()

    private fun countPendingQueueState(): Pair<Int, Int> =
        db.rawQuery("SELECT data FROM pending", null).use { cursor ->
            var total = 0
            var replace = 0
            while (cursor.moveToNext()) {
                when (queueMutationTag(cursor.getString(0))) {
                    "ReplaceQueue" -> { total++; replace++ }
                    "UpdatePlaybackState" -> total++
                }
            }
            total to replace
        }

    private fun ensurePendingQueueCountLoaded() {
        if (!pendingQueueLoaded) {
            val (total, replace) = countPendingQueueState()
            synchronized(queuePersistLock) {
                if (!pendingQueueLoaded) {
                    pendingQueueCount = total
                    pendingReplaceQueueCount = replace
                    pendingQueueLoaded = true
                }
            }
        }
    }

    private fun registerNetworkCallback() {
        val cm = connectivityManager ?: return
        runCatching {
            val active = cm.activeNetwork
            val caps = active?.let { cm.getNetworkCapabilities(it) }
            networkAvailable = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            networkMetered = if (caps != null) {
                !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            } else {
                app.isNetworkMetered()
            }
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val capsNow = cm.getNetworkCapabilities(network)
                    val meteredNow = if (capsNow != null) {
                        !capsNow.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
                    } else {
                        app.isNetworkMetered()
                    }
                    val becameAvailable = !networkAvailable
                    networkAvailable = true
                    networkMetered = meteredNow
                    if (becameAvailable) {
                        scope.launch {
                            retryArt()
                            if (visible) {
                                refresh(automatic = true)
                                if (socket == null) {
                                    startListening()
                                }
                            }
                            launch(io) {
                                if (networkAvailable) {
                                    runCatching { flushNow() }
                                    if (!networkMetered) schedulePinnedCoverUpgrade()
                                }
                            }
                        }
                    }
                }

                override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                    val hasInternet = networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    val meteredNow = !networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
                    val becameAvailable = !networkAvailable && hasInternet
                    val becameUnmetered = networkMetered && !meteredNow && hasInternet
                    networkAvailable = hasInternet
                    networkMetered = meteredNow
                    if (becameAvailable || becameUnmetered) {
                        scope.launch {
                            if (visible) {
                                refresh(automatic = true)
                                if (socket == null) {
                                    startListening()
                                }
                            }
                            if (becameAvailable) {
                                launch(io) {
                                    if (networkAvailable) {
                                        runCatching { flushNow() }
                                    }
                                }
                            }
                            if (networkAvailable && !networkMetered) {
                                schedulePinnedCoverUpgrade()
                            }
                        }
                    }
                }

                override fun onLost(network: Network) {
                    val activeNow = cm.activeNetwork
                    val capsNow = if (activeNow != null && activeNow != network) {
                        cm.getNetworkCapabilities(activeNow)
                    } else null
                    val availableNow = capsNow?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
                    networkAvailable = availableNow
                    if (capsNow != null) {
                        networkMetered = !capsNow.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
                    }
                    if (!availableNow) {
                        scope.launch {
                            if (!networkAvailable) {
                                cancelReconnectAndSocket()
                            }
                        }
                    }
                }
            }
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        }
    }

    private fun unregisterNetworkCallback() {
        val cb = networkCallback ?: return
        networkCallback = null
        runCatching { connectivityManager?.unregisterNetworkCallback(cb) }
    }

    private fun loadPinVersions(): MutableMap<String, String> {
        val raw = prefs.getString("pinVersions", null) ?: return mutableMapOf()
        return runCatching {
            val obj = JSONObject(raw)
            buildMap {
                obj.keys().forEach { key ->
                    val v = obj.opt(key)?.toString()
                    if (!v.isNullOrBlank()) put(key, v)
                }
            }.toMutableMap()
        }.getOrDefault(mutableMapOf())
    }

    private fun validateInitialPins(): Set<String> {
        val saved = prefs.getStringSet("pins", emptySet())!!.toSet()
        val valid = mutableSetOf<String>()
        for (id in saved) {
            val track = index[id]
            val target = file(id)
            val recordedVersion = pinVersions[id]
            if (track != null && target.isFile && target.length() == track.bytes &&
                (recordedVersion == null || matchesAudioRevision(recordedVersion, track, target))
            ) {
                valid += id
                val currentRev = track.audioRevision()
                if (recordedVersion == null || recordedVersion != currentRev) {
                    pinVersions[id] = currentRev
                }
            } else {
                target.delete()
                pinnedLyricsFile(id).delete()
                pinVersions.remove(id)
            }
        }
        pinVersions.keys.retainAll(valid)
        return valid
    }

    internal fun isPinValid(id: String, track: Song?, pinFile: File): Boolean {
        if (track == null || id !in pins || !pinFile.isFile || pinFile.length() != track.bytes) return false
        val recorded = pinVersions[id] ?: return true
        return matchesAudioRevision(recorded, track, pinFile)
    }

    private fun sweepOrphanedFiles() {
        val nowMs = System.currentTimeMillis()
        val validNames = buildSet {
            for (id in pins) {
                val key = digest(id)
                add(key)
                add("$key.lyrics")
                val coverHash = index[id]?.cover
                if (!coverHash.isNullOrBlank()) {
                    val freshName = digest(coverHash) + ".cover1024"
                    add(freshName)
                    if (!File(folder, freshName).isFile) {
                        add(digest(coverHash) + ".cover")
                    }
                }
            }
        }
        val entries = folder.listFiles().orEmpty()
        val activeParts = entries
            .filter { it.isFile && it.name.endsWith(".part") && nowMs - it.lastModified() <= PART_RETENTION_MS }
            .mapTo(mutableSetOf()) { it.name }
        entries.forEach { entry ->
            val keep = when {
                entry.name in validNames -> true
                entry.name in activeParts -> true
                entry.name.endsWith(".part.etag") && entry.name.removeSuffix(".etag") in activeParts -> true
                entry.name.endsWith(".part.rev") && entry.name.removeSuffix(".rev") in activeParts -> true
                else -> false
            }
            if (!keep) entry.delete()
        }
        val validLyricCache = buildSet {
            for (id in index.keys) {
                val key = digest(id)
                add("$key.lyrics")
                add("$key.lyrics.etag")
            }
        }
        lyricsCacheFolder.listFiles()?.forEach { entry ->
            if (entry.name !in validLyricCache) entry.delete()
        }
    }

    private fun deleteUnusedPinnedCover(coverHash: String?, remainingPins: Set<String>, deleteOnIo: Boolean = false) {
        if (coverHash.isNullOrBlank()) return
        val stillUsed = remainingPins.any { index[it]?.cover == coverHash }
        if (!stillUsed) {
            synchronized(coverLock) {
                pinnedCovers = pinnedCovers - coverHash
                legacyPinnedCovers = legacyPinnedCovers - coverHash
            }
            if (deleteOnIo) {
                scope.launch(io) { deletePinnedCoverFiles(coverHash) }
            } else {
                deletePinnedCoverFiles(coverHash)
            }
        }
    }

    private fun savePins() {
        val versionsJson = JSONObject().apply {
            pinVersions.forEach { (id, updated) -> put(id, updated) }
        }
        prefs.edit()
            .putStringSet("pins", pins)
            .putStringSet("retry", transfers.keys.toSet())
            .putString("pinVersions", versionsJson.toString())
            .apply()
    }

    fun invalidatePin(id: String) {
        file(id).delete()
        pinnedLyricsFile(id).delete()
        cachedLyricsFile(id).delete()
        cachedLyricsEtagFile(id).delete()
        val coverHash = index[id]?.cover
        if (id in pins || id in pinVersions) {
            scope.launch(Dispatchers.Main.immediate) {
                val nextPins = pins - id
                pins = nextPins
                pinVersions.remove(id)
                deleteUnusedPinnedCover(coverHash, nextPins, deleteOnIo = true)
                savePins()
            }
        } else {
            deleteUnusedPinnedCover(coverHash, pins)
        }
    }

    fun clearLyricsCache() {
        lyricsCacheFolder.listFiles()?.forEach { it.delete() }
    }

    private fun persistPinnedCover(song: Song) {
        if (song.cover.isBlank()) return
        val dest = pinnedCoverFile(song.cover)
        if (dest.isFile) {
            legacyPinnedCoverFile(song.cover).delete()
            synchronized(coverLock) {
                pinnedCovers = pinnedCovers + song.cover
                legacyPinnedCovers = legacyPinnedCovers - song.cover
            }
            return
        }
        val tmp = File(folder, dest.name + ".tmp")
        runCatching {
            val req = Request.Builder()
                .url("${api.server}/api/covers/${Uri.encode(song.cover)}?w=1024")
                .build()
            api.client.newCall(req).execute().use { res ->
                check(res.isSuccessful)
                tmp.outputStream().use { out ->
                    res.body!!.byteStream().copyTo(out)
                    out.fd.sync()
                }
            }
            check(tmp.renameTo(dest))
            legacyPinnedCoverFile(song.cover).delete()
            synchronized(coverLock) {
                pinnedCovers = pinnedCovers + song.cover
                legacyPinnedCovers = legacyPinnedCovers - song.cover
            }
        }.onFailure { tmp.delete() }
    }

    internal fun copyStreamWithProgress(
        input: java.io.InputStream,
        output: java.io.OutputStream,
        initialBytes: Long,
        totalBytes: Long,
        onProgress: ((Int) -> Unit)?
    ): Long {
        val buf = ByteArray(64 * 1024)
        var copied = 0L
        var lastPct = -1
        var lastReportMs = 0L
        while (true) {
            val read = input.read(buf)
            if (read < 0) break
            if (read == 0) continue
            output.write(buf, 0, read)
            copied += read
            if (onProgress != null && totalBytes > 0L) {
                // Cap streaming progress at 99% until EOF, fsync, and atomic rename commit the pin.
                val pct = (((initialBytes + copied) * 100L) / totalBytes).toInt().coerceIn(0, 99)
                val now = SystemClock.elapsedRealtime()
                if (pct != lastPct && (pct == 99 || pct - lastPct >= 2 || now - lastReportMs >= 120L)) {
                    lastPct = pct
                    lastReportMs = now
                    onProgress(pct)
                }
            }
        }
        return copied
    }

    internal suspend fun performPinDownload(
        song: Song,
        onProgress: ((Int) -> Unit)? = null
    ): String? = withContext(Dispatchers.IO) {
        val id = song.id
        unpinJobs[id]?.join()
        val target = file(id)
        val temp = File(folder, target.name + ".part")
        val etagFile = File(folder, temp.name + ".etag")
        val revFile = File(folder, temp.name + ".rev")
        if (song.bytes > 0L && copyCachedLossless?.invoke(song, temp) == true) {
            if (temp.isFile && temp.length() == song.bytes && temp.renameTo(target)) {
                etagFile.delete()
                revFile.delete()
                return@withContext null
            }
            temp.delete()
            etagFile.delete()
            revFile.delete()
        }
        val expectedRev = song.audioRevision()
        val savedEtag = if (etagFile.isFile) etagFile.readText().trim().takeIf(::isStrongEtag) else null
        val savedRev = if (revFile.isFile) revFile.readText().trim().takeIf { it.isNotEmpty() } else null
        val partValid = song.bytes > 0L && temp.isFile && savedEtag != null && savedRev == expectedRev
        var existingLen = if (partValid) temp.length() else 0L
        if (!partValid || existingLen > song.bytes) {
            temp.delete()
            etagFile.delete()
            revFile.delete()
            existingLen = 0L
        }
        if (partValid && song.bytes > 0L && existingLen == song.bytes && temp.renameTo(target)) {
            etagFile.delete()
            revFile.delete()
            return@withContext null
        }
        val initialNeededSpace = (song.bytes - existingLen).coerceAtLeast(0L)
        if (folder.usableSpace < initialNeededSpace) return@withContext "Storage full"

        var resuming = partValid && song.bytes > 0L && existingLen in 1 until song.bytes
        for (attempt in 0..1) {
            var deleteTemp = false
            var restartFromZero = false
            val neededSpace = (song.bytes - existingLen).coerceAtLeast(0L)
            if (folder.usableSpace < neededSpace) return@withContext "Storage full"
            try {
                val reqBuilder = Request.Builder()
                    .url(stream(id, metered = false))
                    .cacheControl(CacheControl.Builder().noStore().build())
                val resumeEtag = savedEtag
                if (resuming && resumeEtag != null) {
                    reqBuilder.header("Range", "bytes=$existingLen-")
                    reqBuilder.header("If-Range", resumeEtag)
                }
                val call = api.client.newCall(reqBuilder.build())
                val cancelHook = coroutineContext.job.invokeOnCompletion { cause ->
                    if (cause != null) call.cancel()
                }
                try {
                    call.execute().use { res ->
                        when (res.code) {
                            206 -> {
                                val respEtag = res.header("ETag")?.trim()
                                val rangeValid = resuming && isValidPartialContentRange(
                                    header = res.header("Content-Range"),
                                    existingBytes = existingLen,
                                    expectedSongBytes = song.bytes,
                                    contentLengthHeader = res.header("Content-Length")
                                )
                                val etagValid = respEtag != null && isStrongEtag(respEtag) && respEtag == resumeEtag
                                if (!rangeValid || !etagValid) {
                                    deleteTemp = true
                                    restartFromZero = resuming && attempt == 0
                                } else {
                                    revFile.writeText(expectedRev)
                                    FileOutputStream(temp, true).use { out ->
                                        val copied = copyStreamWithProgress(
                                            res.body!!.byteStream(),
                                            out,
                                            existingLen,
                                            song.bytes,
                                            onProgress
                                        )
                                        out.fd.sync()
                                        val total = existingLen + copied
                                        if (total != song.bytes || total <= 0L) {
                                            deleteTemp = true
                                            error("Size mismatch")
                                        }
                                    }
                                }
                            }
                            200 -> {
                                val freshEtag = res.header("ETag")?.trim()?.takeIf(::isStrongEtag)
                                if (freshEtag != null) {
                                    etagFile.writeText(freshEtag)
                                } else {
                                    etagFile.delete()
                                }
                                revFile.writeText(expectedRev)
                                val expectedBytes = if (song.bytes > 0L) {
                                    song.bytes
                                } else {
                                    res.header("Content-Length")?.toLongOrNull()?.takeIf { it > 0L } ?: 0L
                                }
                                FileOutputStream(temp, false).use { out ->
                                    val copied = copyStreamWithProgress(
                                        res.body!!.byteStream(),
                                        out,
                                        0L,
                                        expectedBytes,
                                        onProgress
                                    )
                                    out.fd.sync()
                                    if (copied <= 0L || (expectedBytes > 0L && copied != expectedBytes)) {
                                        deleteTemp = true
                                        error("Size mismatch")
                                    }
                                }
                            }
                            in 400..499 -> {
                                deleteTemp = true
                                throw HttpFailure(res.code)
                            }
                            else -> throw HttpFailure(res.code)
                        }
                    }
                } finally {
                    cancelHook.dispose()
                }
                if (restartFromZero) {
                    temp.delete()
                    etagFile.delete()
                    revFile.delete()
                    existingLen = 0L
                    resuming = false
                    continue
                }
                if (deleteTemp) {
                    temp.delete()
                    etagFile.delete()
                    revFile.delete()
                    return@withContext "Failed"
                }
                ensureActive()
                check(temp.renameTo(target))
                etagFile.delete()
                revFile.delete()
                return@withContext null
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                if (!isActive) throw CancellationException("Pin download cancelled", e)
                if (deleteTemp) {
                    temp.delete()
                    etagFile.delete()
                    revFile.delete()
                }
                return@withContext if (folder.usableSpace < neededSpace) "Storage full" else "Failed"
            } catch (e: Exception) {
                if (!isActive) throw CancellationException("Pin download cancelled", e)
                if (deleteTemp) {
                    temp.delete()
                    etagFile.delete()
                    revFile.delete()
                }
                return@withContext if (folder.usableSpace < neededSpace) "Storage full" else "Failed"
            }
        }
        return@withContext "Failed"
    }

    private fun unpinInternal(song: Song) {
        val id = song.id
        val nextPins = pins - id
        pins = nextPins
        pinVersions.remove(id)
        if (policyManagedPins.remove(id)) savePolicyManagedPins()
        val coverHash = song.cover.takeIf { it.isNotBlank() }
        val unusedCover = coverHash?.takeIf { hash -> nextPins.none { index[it]?.cover == hash } }
        if (unusedCover != null) {
            synchronized(coverLock) {
                pinnedCovers = pinnedCovers - unusedCover
                legacyPinnedCovers = legacyPinnedCovers - unusedCover
            }
        }
        savePins()
        val prevUnpin = unpinJobs[id]
        val job = scope.launch(io, start = CoroutineStart.LAZY) {
            prevUnpin?.join()
            file(id).delete()
            pinnedLyricsFile(id).delete()
            if (unusedCover != null) deletePinnedCoverFiles(unusedCover)
        }
        unpinJobs[id] = job
        job.invokeOnCompletion { unpinJobs.remove(id, job) }
        job.start()
    }

    fun pin(song: Song) {
        val id = song.id
        if (id in pins) {
            unpinInternal(song)
            return
        }
        val activePinJob = pinJobs.remove(id)
        if (activePinJob?.isActive == true) {
            activePinJob.cancel()
            transfers.remove(id)
            savePins()
            return
        }
        if (transfers[id]?.startsWith("Saving") == true) return
        val metered = app.isNetworkMetered()
        if (metered) status = "Downloading on metered network"
        transfers[id] = "Saving…"
        savePins()
        val job = scope.launch {
            try {
                val failure = try {
                    performPinDownload(song) { pct ->
                        scope.launch(Dispatchers.Main.immediate) {
                            if (transfers[id]?.startsWith("Saving") == true) {
                                transfers[id] = "Saving · $pct%"
                            }
                        }
                    }
                } catch (e: CancellationException) {
                    if (transfers[id]?.startsWith("Saving") == true) {
                        transfers.remove(id)
                    }
                    savePins()
                    throw e
                }
                if (failure == null) {
                    pins += id
                    pinVersions[id] = song.audioRevision()
                    transfers.remove(id)
                    if (status == "Downloading on metered network") status = ""
                    launch(Dispatchers.IO) {
                        runCatching { lyrics(song) }
                        persistPinnedCover(song)
                    }
                } else transfers[id] = failure
                savePins()
            } finally {
                pinJobs.remove(id)
            }
        }
        pinJobs[id] = job
    }

    fun lyrics(song: Song): List<Verse> {
        val pinned = pinnedLyricsFile(song.id)
        val cached = cachedLyricsFile(song.id)
        val etagFile = cachedLyricsEtagFile(song.id)
        if (song.isOnDemand()) {
            if (cached.isFile) {
                return runCatching { parseLyrics(JSONObject(cached.readText())) }.getOrDefault(emptyList())
            }
            val query = buildString {
                append("discovery/lyrics?trackId=").append(Uri.encode(song.id))
                append("&artist=").append(Uri.encode(song.artist))
                append("&title=").append(Uri.encode(song.title))
                if (song.album.isNotBlank()) append("&album=").append(Uri.encode(song.album))
                if (song.duration > 0L) append("&durationMs=").append(song.duration)
            }
            val doc = runCatching {
                api.client.newCall(api.request(query).build()).execute().use { res ->
                    if (res.code == 404 || !res.isSuccessful) return@use null
                    val body = res.body?.string().orEmpty()
                    if (body.isBlank()) return@use null
                    JSONObject(body).also {
                        cached.parentFile?.mkdirs()
                        cached.writeText(it.toString())
                    }
                }
            }.getOrNull()
            return if (doc != null) parseLyrics(doc) else emptyList()
        }
        if (song.id in pins && pinned.isFile) {
            return parseLyrics(JSONObject(pinned.readText()))
        }
        if (song.id in pins && cached.isFile) {
            val doc = JSONObject(cached.readText())
            pinned.parentFile?.mkdirs()
            pinned.writeText(doc.toString())
            return parseLyrics(doc)
        }
        if (!song.hasLyrics) {
            return emptyList()
        }
        val doc = if (song.id !in pins && cached.isFile && app.isNetworkMetered()) {
            JSONObject(cached.readText())
        } else {
            runCatching {
                val reqBuilder = api.request("tracks/${Uri.encode(song.id)}/lyrics")
                if (cached.isFile && etagFile.isFile) {
                    val savedEtag = etagFile.readText().trim()
                    if (savedEtag.isNotEmpty()) reqBuilder.header("If-None-Match", savedEtag)
                }
                api.client.newCall(reqBuilder.build()).execute().use { res ->
                    when {
                        res.code == 404 -> {
                            cached.delete()
                            etagFile.delete()
                            null
                        }
                        res.code == 304 && cached.isFile -> {
                            res.header("ETag")?.trim()?.takeIf { it.isNotEmpty() }?.let { etag ->
                                etagFile.parentFile?.mkdirs()
                                etagFile.writeText(etag)
                            }
                            JSONObject(cached.readText()).also { doc ->
                                if (song.id in pins) {
                                    pinned.parentFile?.mkdirs()
                                    pinned.writeText(doc.toString())
                                }
                            }
                        }
                        else -> {
                            if (!res.isSuccessful) throw HttpFailure(res.code)
                            val bodyText = res.body!!.string()
                            JSONObject(bodyText).also { fresh ->
                                val target = if (song.id in pins) pinned else cached
                                target.parentFile?.mkdirs()
                                target.writeText(fresh.toString())
                                if (song.id !in pins) {
                                    res.header("ETag")?.trim()?.takeIf { it.isNotEmpty() }?.let { etag ->
                                        etagFile.parentFile?.mkdirs()
                                        etagFile.writeText(etag)
                                    }
                                }
                            }
                        }
                    }
                }
            }.getOrElse {
                if (cached.isFile) {
                    JSONObject(cached.readText()).also { doc ->
                        if (song.id in pins) {
                            pinned.parentFile?.mkdirs()
                            pinned.writeText(doc.toString())
                        }
                    }
                } else throw it
            } ?: return emptyList()
        }
        return parseLyrics(doc)
    }

    private fun replaceFavorites(ids: Set<String>) {
        favorites = ids
        prefs.edit().putStringSet("stars", ids).apply()
        reconcileOfflinePolicy()
    }

    fun ensureOnDemandEntry(item: CatalogTrack): Song {
        val virtual = item.toVirtualSong()
        if (onDemand[virtual.id] == null) {
            setOnDemandState(virtual.id, OnDemandTrackState(catalog = item))
        }
        return onDemand[virtual.id]?.upgradedTrack ?: virtual
    }

    fun starOnDemand(item: CatalogTrack) {
        val song = ensureOnDemandEntry(item)
        val id = song.id
        if (!id.startsWith("od_")) {
            star(id)
            return
        }
        if (id in favorites) {
            star(id)
            return
        }
        replaceFavorites(favorites + id)
        scope.launch(Dispatchers.IO) {
            runCatching {
                var videoId = onDemand[id]?.youtubeVideoId ?: onDemandVideos[id]
                if (videoId.isNullOrBlank()) {
                    val (best, candidates) = api.matchYoutube(item.artist, item.title, item.durationMs)
                    videoId = best?.id ?: candidates.firstOrNull()?.id
                    if (!videoId.isNullOrBlank()) {
                        setOnDemandState(
                            id,
                            (onDemand[id] ?: OnDemandTrackState(catalog = item)).copy(
                                youtubeVideoId = videoId,
                                youtubeCandidates = candidates
                            )
                        )
                    }
                }
                if (!videoId.isNullOrBlank()) {
                    val payload = json(
                        "trackId" to id,
                        "title" to item.title,
                        "artist" to item.artist,
                        "album" to item.album,
                        "durationMs" to item.durationMs,
                        "youtubeVideoId" to videoId,
                        "favorite" to true
                    )
                    val art = item.artworkUrl ?: item.artworkThumbUrl
                    if (!art.isNullOrBlank()) payload.put("artworkUrl", art)
                    api.call("discovery/save", payload, "POST")
                    refresh(automatic = true)
                }
                runCatching {
                    api.startUpgrade(id, item)
                }
            }
        }
    }

    fun star(id: String) {
        val add = id !in favorites
        replaceFavorites(if (add) favorites + id else favorites - id)
        if (add && id.startsWith("od_") && songs.none { it.id == id }) {
            val entry = onDemand[id]
            val videoId = entry?.youtubeVideoId ?: onDemandVideos[id]
            if (entry?.upgradedTrack != null) {
                val upgradedId = entry.upgradedTrack.id
                replaceFavorites((favorites - id) + upgradedId)
                submit("Favorite", json("_tag" to "SetFavorite", "trackId" to upgradedId, "favorite" to true))
                return
            }
            if (entry != null && !videoId.isNullOrBlank()) {
                scope.launch(Dispatchers.IO) {
                    runCatching {
                        val payload = json(
                            "trackId" to id,
                            "title" to entry.catalog.title,
                            "artist" to entry.catalog.artist,
                            "album" to entry.catalog.album,
                            "durationMs" to entry.catalog.durationMs,
                            "youtubeVideoId" to videoId,
                            "favorite" to true
                        )
                        val art = entry.catalog.artworkUrl ?: entry.catalog.artworkThumbUrl
                        if (!art.isNullOrBlank()) payload.put("artworkUrl", art)
                        api.call("discovery/save", payload, "POST")
                        refresh(automatic = true)
                    }
                }
                return
            }
        }
        submit("Favorite", json("_tag" to "SetFavorite", "trackId" to id, "favorite" to add))
    }

    private fun prependHistory(id: String) {
        history = (listOf(id) + (history - id)).take(50)
        prefs.edit().putString("recent", JSONArray(history).toString()).apply()
        reconcileOfflinePolicy()
    }

    fun record(id: String, position: Long) {
        prependHistory(id)
        submit("History", json("_tag" to "RecordPlay", "input" to json("trackId" to id,
            "positionMs" to position, "playedAtMs" to System.currentTimeMillis())))
    }

    internal fun hasPendingQueueMutation(): Boolean = synchronized(queuePersistLock) {
        pendingQueueCount > 0 || enqueuingQueueCount > 0
    }

    internal fun hasPendingReplaceQueue(): Boolean = synchronized(queuePersistLock) {
        pendingReplaceQueueCount > 0 || enqueuingReplaceQueueCount > 0
    }

    @Volatile internal var localQueueEpoch = 0L
        private set

    internal fun recordSyncedQueueMembership(remote: JSONObject) {
        val ids = remote.optJSONArray("trackIds")?.strings() ?: return
        val rev = remote.queueMembershipRevision()
        syncedMembershipIds = ids
        syncedMembershipRevision = rev
    }

    private fun applyRemoteQueue(
        remote: JSONObject,
        force: Boolean = false,
        expectedEpoch: Long? = null
    ) {
        val applied = synchronized(queuePersistLock) {
            if (hasPendingQueueMutation()) {
                return@synchronized false
            }
            if (expectedEpoch != null && localQueueEpoch != expectedEpoch) {
                return@synchronized false
            }
            if (remote.optJSONArray("trackIds") == null) return@synchronized false
            val remoteRev = remote.optLong("revision", 0L)
            if (!force && remoteRev > 0L && currentQueueRevision > 0L && remoteRev <= currentQueueRevision) {
                return@synchronized false
            }
            recordSyncedQueueMembership(remote)
            currentQueueRevision = remoteRev
            saveQueueLocked(remote, false)
            true
        }
        if (applied) {
            onRemoteQueue?.invoke(remote)
        }
    }

    private fun tryApplyLocalQueueStatePatch(patch: QueueStatePatch): Boolean {
        var updatedToNotify: JSONObject? = null
        val handled = synchronized(queuePersistLock) {
            if (hasPendingQueueMutation()) return@synchronized true
            val currentQueue = queue ?: return@synchronized false
            if (patch.membershipRevision <= 0L || patch.membershipRevision != syncedMembershipRevision) {
                return@synchronized false
            }
            if (currentQueueRevision > 0L && patch.revision <= currentQueueRevision) {
                return@synchronized true
            }
            val updated = mergeQueueWithStatePatch(currentQueue, patch)
            currentQueueRevision = patch.revision
            saveQueueLocked(updated, false)
            updatedToNotify = updated
            true
        }
        updatedToNotify?.let { onRemoteQueue?.invoke(it) }
        return handled
    }

    internal fun applyRemoteQueueStatePatch(state: JSONObject) {
        val patch = parseQueueStatePatch(state) ?: return
        if (tryApplyLocalQueueStatePatch(patch)) return
        val expectedEpoch = localQueueEpoch
        if (Looper.myLooper() == Looper.getMainLooper()) {
            scope.launch {
                val remoteQueue = withContext(io) { runCatching { api.call("queue") }.getOrNull() }
                if (remoteQueue != null) {
                    applyRemoteQueue(remoteQueue, expectedEpoch = expectedEpoch)
                }
            }
        } else {
            val remoteQueue = runCatching { api.call("queue") }.getOrNull() ?: return
            scope.launch(Dispatchers.Main.immediate) {
                applyRemoteQueue(remoteQueue, expectedEpoch = expectedEpoch)
            }
        }
    }

    private suspend fun applyRemoteQueueStatePatchSuspend(state: JSONObject) {
        val patch = parseQueueStatePatch(state) ?: return
        if (tryApplyLocalQueueStatePatch(patch)) return
        val expectedEpoch = localQueueEpoch
        val remoteQueue = withContext(io) { runCatching { api.call("queue") }.getOrNull() } ?: return
        applyRemoteQueue(remoteQueue, expectedEpoch = expectedEpoch)
    }

    private fun applyRemoteQueueStatePatchSync(state: JSONObject) {
        val patch = parseQueueStatePatch(state) ?: return
        if (tryApplyLocalQueueStatePatch(patch)) return
        val expectedEpoch = localQueueEpoch
        val remoteQueue = runCatching { api.call("queue") }.getOrNull() ?: return
        applyRemoteQueue(remoteQueue, expectedEpoch = expectedEpoch)
    }

    private fun saveQueueLocked(input: JSONObject, publish: Boolean): JSONObject? {
        val trackIdsArray = input.optJSONArray("trackIds") ?: JSONArray()
        val trackIds = trackIdsArray.strings()
        val baseRevision = syncedMembershipRevision
        val canSendCompactState = baseRevision > 0L && trackIds == syncedMembershipIds && !hasPendingReplaceQueue()
        val submittingReplaceQueue = publish && !canSendCompactState
        val persisted = JSONObject(input.toString())
        if (persisted.optLong("membershipRevision", 0L) <= 0L &&
            !submittingReplaceQueue &&
            baseRevision > 0L &&
            trackIds == syncedMembershipIds
        ) {
            persisted.put("membershipRevision", baseRevision)
            val rev = currentQueueRevision
            if (persisted.optLong("revision", 0L) <= 0L && rev > 0L) {
                persisted.put("revision", rev)
            }
        }
        queue = persisted
        prefs.edit().putString("queue", persisted.toString()).apply()
        if (!publish) return null
        localQueueEpoch++
        return if (canSendCompactState) {
            json(
                "_tag" to "UpdatePlaybackState",
                "input" to json(
                    "baseRevision" to baseRevision,
                    "currentIndex" to input.optInt("currentIndex", -1),
                    "positionMs" to input.optLong("positionMs", 0L).coerceAtLeast(0L),
                    "isPlaying" to input.optBoolean("isPlaying", false)
                )
            )
        } else {
            syncedMembershipRevision = 0L
            syncedMembershipIds = trackIds
            currentQueueRevision = 0L
            val replaceInput = json(
                "trackIds" to JSONArray(trackIds),
                "currentIndex" to input.optInt("currentIndex", -1),
                "positionMs" to input.optLong("positionMs", 0L).coerceAtLeast(0L),
                "isPlaying" to input.optBoolean("isPlaying", false)
            )
            json("_tag" to "ReplaceQueue", "input" to replaceInput)
        }
    }

    fun saveQueue(input: JSONObject, publish: Boolean) {
        val mutationToSubmit = synchronized(queuePersistLock) {
            saveQueueLocked(input, publish)?.also { mut ->
                val tag = mut.optString("_tag")
                if (tag == "ReplaceQueue" || tag == "UpdatePlaybackState") {
                    enqueuingQueueCount += 1
                    if (tag == "ReplaceQueue") {
                        enqueuingReplaceQueueCount += 1
                    }
                }
            }
        }
        if (mutationToSubmit != null) {
            submit("Queue", mutationToSubmit, trackedEnqueuing = true)
        }
    }

    private fun decrementEnqueuingCountersLocked(mutTag: String?) {
        if (mutTag == "ReplaceQueue" || mutTag == "UpdatePlaybackState") {
            enqueuingQueueCount = (enqueuingQueueCount - 1).coerceAtLeast(0)
            if (mutTag == "ReplaceQueue") {
                enqueuingReplaceQueueCount = (enqueuingReplaceQueueCount - 1).coerceAtLeast(0)
            }
        }
    }

    private fun decrementEnqueuingCounters(mutTag: String?) {
        if (mutTag == "ReplaceQueue" || mutTag == "UpdatePlaybackState") {
            synchronized(queuePersistLock) {
                decrementEnqueuingCountersLocked(mutTag)
            }
        }
    }

    private fun submit(kind: String, value: JSONObject, trackedEnqueuing: Boolean = false) {
        val mutTag = if (trackedEnqueuing) value.optString("_tag") else null
        val enqueuingCleared = if (trackedEnqueuing) AtomicBoolean(false) else null
        val job = scope.launch(io) { enqueueAndFlush(kind, value, enqueuingCleared) }
        if (enqueuingCleared != null) {
            job.invokeOnCompletion {
                if (enqueuingCleared.compareAndSet(false, true)) {
                    decrementEnqueuingCounters(mutTag)
                }
            }
        }
    }

    internal suspend fun enqueueAndFlush(
        kind: String,
        value: JSONObject,
        enqueuingCleared: AtomicBoolean? = null
    ) {
        val mutTag = value.optString("_tag")
        val id = UUID.randomUUID().toString()
        val nowMs = System.currentTimeMillis()
        val data = json(
            "version" to 1,
            "mutationId" to id,
            "userId" to user,
            "issuedAtMs" to nowMs,
            "mutation" to json("_tag" to kind, "mutation" to value)
        )
        try {
            writer.withLock {
                ensurePendingQueueCountLoaded()
                db.beginTransaction()
                try {
                    if (mutTag == "ReplaceQueue" || mutTag == "UpdatePlaybackState") {
                        val existingQueueRows = db.rawQuery(
                            "SELECT id, data FROM pending ORDER BY rowid",
                            null
                        ).use { cursor ->
                            buildList {
                                while (cursor.moveToNext()) {
                                    val rowId = cursor.getString(0)
                                    val rowData = cursor.getString(1)
                                    val rowTag = queueMutationTag(rowData)
                                    if (rowTag == "ReplaceQueue" || rowTag == "UpdatePlaybackState") {
                                        add(Triple(rowId, rowTag, rowData))
                                    }
                                }
                            }
                        }
                        if (mutTag == "ReplaceQueue") {
                            for ((oldId, _, _) in existingQueueRows) {
                                db.delete("pending", "id=?", arrayOf(oldId))
                            }
                            db.execSQL("INSERT INTO pending VALUES(?,?)", arrayOf(id, data.toString()))
                        } else {
                            val lastReplace = existingQueueRows.lastOrNull { it.second == "ReplaceQueue" }
                            if (lastReplace != null) {
                                val merged = JSONObject(lastReplace.third)
                                merged.put("mutationId", id)
                                merged.put("issuedAtMs", nowMs)
                                val replaceInput = merged.getJSONObject("mutation")
                                    .getJSONObject("mutation")
                                    .getJSONObject("input")
                                val stateInput = value.getJSONObject("input")
                                replaceInput.put("currentIndex", stateInput.optInt("currentIndex", -1))
                                replaceInput.put("positionMs", stateInput.optLong("positionMs", 0L).coerceAtLeast(0L))
                                replaceInput.put("isPlaying", stateInput.optBoolean("isPlaying", false))
                                for ((oldId, _, _) in existingQueueRows) {
                                    if (oldId != lastReplace.first) {
                                        db.delete("pending", "id=?", arrayOf(oldId))
                                    }
                                }
                                db.execSQL(
                                    "UPDATE pending SET id=?, data=? WHERE id=?",
                                    arrayOf(id, merged.toString(), lastReplace.first)
                                )
                            } else {
                                for ((oldId, _, _) in existingQueueRows) {
                                    db.delete("pending", "id=?", arrayOf(oldId))
                                }
                                db.execSQL("INSERT INTO pending VALUES(?,?)", arrayOf(id, data.toString()))
                            }
                        }
                    } else {
                        db.execSQL("INSERT INTO pending VALUES(?,?)", arrayOf(id, data.toString()))
                    }
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
                val (totalQueue, replaceQueue) = countPendingQueueState()
                synchronized(queuePersistLock) {
                    pendingQueueCount = totalQueue
                    pendingReplaceQueueCount = replaceQueue
                    pendingQueueLoaded = true
                    if (enqueuingCleared != null && enqueuingCleared.compareAndSet(false, true)) {
                        decrementEnqueuingCountersLocked(mutTag)
                    }
                }
                if (networkAvailable) {
                    runCatching { flush() }
                }
            }
        } finally {
            if (enqueuingCleared != null && enqueuingCleared.compareAndSet(false, true)) {
                decrementEnqueuingCounters(mutTag)
            }
        }
    }

    internal suspend fun flushNow() {
        writer.withLock { flush() }
    }

    internal fun pendingMutations(): List<Pair<String, JSONObject>> =
        db.rawQuery("SELECT id, data FROM pending ORDER BY rowid", null).use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    add(cursor.getString(0) to JSONObject(cursor.getString(1)))
                }
            }
        }

    private fun sendMutation(envelope: JSONObject): JSONObject {
        try {
            return api.call("mutations", envelope)
        } catch (e: HttpFailure) {
            if (e.status != 404 && e.status != 405) throw e
            val wrapper = envelope.getJSONObject("mutation")
            return when (wrapper.getString("_tag")) {
                "Queue" -> {
                    val queueMut = wrapper.getJSONObject("mutation")
                    when (queueMut.getString("_tag")) {
                        "UpdatePlaybackState" ->
                            api.call("queue/state", queueMut.getJSONObject("input"), "PATCH")
                        else ->
                            api.call("queue", queueMut.getJSONObject("input"), "PUT")
                    }
                }
                "History" ->
                    api.call("history/play", wrapper.getJSONObject("mutation").getJSONObject("input"), "POST")
                "Favorite" -> {
                    val edit = wrapper.getJSONObject("mutation")
                    val path = "tracks/${Uri.encode(edit.getString("trackId"))}/favorite"
                    if (edit.getBoolean("favorite")) api.call(path, JSONObject(), "PUT")
                    else api.call(path, method = "DELETE")
                }
                else -> throw e
            }
        }
    }

    private fun reconcileQueueSnapshot(remoteQueue: JSONObject, expectedEpoch: Long) {
        if (localQueueEpoch != expectedEpoch) return
        val apply = {
            applyRemoteQueue(remoteQueue, force = true, expectedEpoch = expectedEpoch)
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            apply()
        } else {
            scope.launch(Dispatchers.Main.immediate) { apply() }
        }
    }

    private fun decrementQueueCountersLocked(mutTag: String?) {
        if (mutTag == "ReplaceQueue" || mutTag == "UpdatePlaybackState") {
            pendingQueueCount = (pendingQueueCount - 1).coerceAtLeast(0)
            if (mutTag == "ReplaceQueue") {
                pendingReplaceQueueCount = (pendingReplaceQueueCount - 1).coerceAtLeast(0)
            }
        }
    }

    internal fun persistSyncedQueueRevisions(expectedEpoch: Long) {
        fun applyRevisions(
            raw: String?,
            membershipRev: Long,
            queueRev: Long,
            expectedIds: List<String>
        ): JSONObject? {
            if (raw.isNullOrBlank()) return null
            val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return null
            val ids = obj.optJSONArray("trackIds")?.strings() ?: return null
            if (ids != expectedIds) return null
            var changed = false
            if (membershipRev > 0L && membershipRev > obj.optLong("membershipRevision", 0L)) {
                obj.put("membershipRevision", membershipRev)
                changed = true
            }
            if (queueRev > 0L && queueRev > obj.optLong("revision", 0L)) {
                obj.put("revision", queueRev)
                changed = true
            }
            return if (changed) obj else null
        }

        var mainDispatchArgs: Triple<Long, Long, List<String>>? = null
        synchronized(queuePersistLock) {
            if (localQueueEpoch != expectedEpoch || hasPendingQueueMutation()) return
            val membershipRev = syncedMembershipRevision
            val queueRev = currentQueueRevision
            val expectedIds = syncedMembershipIds
            if (membershipRev <= 0L && queueRev <= 0L) return

            if (Looper.myLooper() == Looper.getMainLooper()) {
                val updated = applyRevisions(
                    queue?.toString() ?: prefs.getString("queue", null),
                    membershipRev,
                    queueRev,
                    expectedIds
                ) ?: return
                queue = updated
                prefs.edit().putString("queue", updated.toString()).apply()
                return
            }

            val updated = applyRevisions(prefs.getString("queue", null), membershipRev, queueRev, expectedIds)
            if (updated != null) {
                prefs.edit().putString("queue", updated.toString()).apply()
            }
            mainDispatchArgs = Triple(membershipRev, queueRev, expectedIds)
        }

        val (membershipRev, queueRev, expectedIds) = mainDispatchArgs ?: return
        scope.launch(Dispatchers.Main.immediate) {
            synchronized(queuePersistLock) {
                if (localQueueEpoch == expectedEpoch && !hasPendingQueueMutation()) {
                    val currentRaw = queue?.toString() ?: prefs.getString("queue", null)
                    val mainUpdated = applyRevisions(currentRaw, membershipRev, queueRev, expectedIds)
                    if (mainUpdated != null) {
                        queue = mainUpdated
                        prefs.edit().putString("queue", mainUpdated.toString()).apply()
                    }
                }
            }
        }
    }

    private fun flush() {
        ensurePendingQueueCountLoaded()
        val rows = db.rawQuery("SELECT id,data FROM pending ORDER BY rowid", null).use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    add(cursor.getString(0) to cursor.getString(1))
                }
            }
        }
        for ((id, payload) in rows) {
            val mutTag = queueMutationTag(payload)
            val epochBeforeSend = localQueueEpoch
            try {
                val envelope = JSONObject(payload)
                val response = sendMutation(envelope)
                db.delete("pending", "id=?", arrayOf(id))
                if (mutTag == "ReplaceQueue" || mutTag == "UpdatePlaybackState") {
                    val sentIds = if (mutTag == "ReplaceQueue") {
                        envelope.optJSONObject("mutation")
                            ?.optJSONObject("mutation")
                            ?.optJSONObject("input")
                            ?.optJSONArray("trackIds")
                            ?.strings()
                    } else null
                    val isReceipt = response.has("applied")
                    if (isReceipt && !response.optBoolean("applied", true)) {
                        val shouldReconcile = synchronized(queuePersistLock) {
                            decrementQueueCountersLocked(mutTag)
                            localQueueEpoch == epochBeforeSend && !hasPendingQueueMutation()
                        }
                        if (shouldReconcile) {
                            val remoteQueue = response.optJSONObject("queue")
                                ?: runCatching { api.call("queue") }.getOrNull()
                            if (remoteQueue != null) {
                                reconcileQueueSnapshot(remoteQueue, epochBeforeSend)
                            }
                        }
                    } else if (isReceipt) {
                        val receiptQueue = response.optJSONObject("queue")
                        val receiptMembershipRev = response.optLong("queueMembershipRevision", 0L)
                            .takeIf { it > 0L }
                            ?: receiptQueue?.queueMembershipRevision()?.takeIf { it > 0L }
                            ?: 0L
                        val receiptQueueRev = response.optLong("queueRevision", 0L)
                            .takeIf { it > 0L }
                            ?: receiptQueue?.optLong("revision", 0L)?.takeIf { it > 0L }
                            ?: 0L
                        synchronized(queuePersistLock) {
                            decrementQueueCountersLocked(mutTag)
                            if (localQueueEpoch == epochBeforeSend && !hasPendingQueueMutation()) {
                                var revisionsUpdated = false
                                if (receiptMembershipRev > 0L) {
                                    if (receiptMembershipRev > syncedMembershipRevision) {
                                        if (sentIds != null) {
                                            syncedMembershipIds = sentIds
                                        } else if (receiptQueue != null) {
                                            receiptQueue.optJSONArray("trackIds")?.strings()?.let {
                                                syncedMembershipIds = it
                                            }
                                        }
                                        syncedMembershipRevision = receiptMembershipRev
                                        revisionsUpdated = true
                                    }
                                } else if (receiptQueue != null) {
                                    val rqRev = receiptQueue.queueMembershipRevision()
                                    if (rqRev > syncedMembershipRevision) {
                                        recordSyncedQueueMembership(receiptQueue)
                                        revisionsUpdated = syncedMembershipRevision > 0L
                                    }
                                }
                                if (receiptQueueRev > currentQueueRevision) {
                                    currentQueueRevision = receiptQueueRev
                                    revisionsUpdated = true
                                }
                                if (revisionsUpdated) {
                                    persistSyncedQueueRevisions(epochBeforeSend)
                                }
                            }
                        }
                    } else if (response.optJSONArray("trackIds") != null) {
                        synchronized(queuePersistLock) {
                            decrementQueueCountersLocked(mutTag)
                            if (localQueueEpoch == epochBeforeSend && !hasPendingQueueMutation()) {
                                val respMembershipRev = response.queueMembershipRevision()
                                var updated = false
                                if (respMembershipRev > syncedMembershipRevision) {
                                    recordSyncedQueueMembership(response)
                                    updated = syncedMembershipRevision > 0L
                                }
                                response.optLong("revision", 0L).takeIf { it > 0L }?.let { rev ->
                                    if (rev > currentQueueRevision) {
                                        currentQueueRevision = rev
                                        updated = true
                                    }
                                }
                                if (updated && (syncedMembershipRevision > 0L || currentQueueRevision > 0L)) {
                                    persistSyncedQueueRevisions(epochBeforeSend)
                                }
                            }
                        }
                    } else {
                        val membershipRev = response.queueMembershipRevision()
                        val rev = response.optLong("revision", 0L)
                        synchronized(queuePersistLock) {
                            decrementQueueCountersLocked(mutTag)
                            if (membershipRev > 0L || rev > 0L) {
                                if (localQueueEpoch == epochBeforeSend && !hasPendingQueueMutation()) {
                                    var updated = false
                                    if (membershipRev > syncedMembershipRevision) {
                                        syncedMembershipRevision = membershipRev
                                        updated = true
                                    }
                                    if (rev > currentQueueRevision) {
                                        currentQueueRevision = rev
                                        updated = true
                                    }
                                    if (updated) {
                                        persistSyncedQueueRevisions(epochBeforeSend)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    synchronized(queuePersistLock) {
                        decrementQueueCountersLocked(mutTag)
                    }
                }
            } catch (e: HttpFailure) {
                if (e.status in permanentMutationStatuses) {
                    db.delete("pending", "id=?", arrayOf(id))
                    val shouldReconcile = synchronized(queuePersistLock) {
                        decrementQueueCountersLocked(mutTag)
                        e.status == 409 && mutTag == "UpdatePlaybackState" &&
                            localQueueEpoch == epochBeforeSend && !hasPendingQueueMutation()
                    }
                    if (shouldReconcile) {
                        val remoteQueue = runCatching { api.call("queue") }.getOrNull()
                        if (remoteQueue != null) {
                            reconcileQueueSnapshot(remoteQueue, epochBeforeSend)
                        }
                    }
                } else {
                    throw e
                }
            } catch (_: JSONException) {
                db.delete("pending", "id=?", arrayOf(id))
                synchronized(queuePersistLock) {
                    decrementQueueCountersLocked(mutTag)
                }
            }
        }
    }

    private class CatalogSyncBatch {
        var catalogDirty = false
        var opsSincePublish = 0
        val pinDropIds = mutableSetOf<String>()
        val removedIds = mutableSetOf<String>()
        val droppedCovers = mutableSetOf<String>()
        val metadataChangedTracks = mutableListOf<Pair<Song, String>>()
        var pendingRemoteQueue: JSONObject? = null
        var pendingRemoteQueueStatePatch: JSONObject? = null
    }

    private fun recordSyncOutcome(
        batch: CatalogSyncBatch,
        outcome: SyncPageOutcome,
        deferQueue: Boolean
    ) {
        val syncResult = outcome.result
        val dropPins = syncResult.invalidatedPins + syncResult.removedIds
        batch.pinDropIds.removeAll(syncResult.upsertedSongs.keys - syncResult.invalidatedPins)
        batch.pinDropIds += dropPins
        batch.removedIds.removeAll(syncResult.upsertedSongs.keys)
        batch.removedIds += syncResult.removedIds
        outcome.droppedTrackCovers.values.forEach { cover ->
            if (cover.isNotBlank()) batch.droppedCovers += cover
        }
        outcome.metadataChangedTracks.forEach { (song, prevCover) ->
            if (song.id in pins && song.id !in dropPins && prevCover.isNotBlank() && prevCover != song.cover) {
                batch.droppedCovers += prevCover
            }
        }
        batch.metadataChangedTracks += outcome.metadataChangedTracks
        if (syncResult.changed) {
            batch.catalogDirty = true
            batch.opsSincePublish += syncResult.upsertedSongs.size + syncResult.removedIds.size
        }
        syncResult.latestFavorites?.let { replaceFavorites(it) }
        syncResult.historyUpdates.forEach { prependHistory(it) }
        syncResult.latestQueue?.let { remoteQ ->
            if (deferQueue) {
                batch.pendingRemoteQueue = remoteQ
                batch.pendingRemoteQueueStatePatch = null
            } else if (!hasPendingQueueMutation()) {
                applyRemoteQueue(remoteQ)
            }
        }
        syncResult.latestQueueStatePatch?.let { patchObj ->
            if (deferQueue) {
                val pendingQ = batch.pendingRemoteQueue
                val patch = parseQueueStatePatch(patchObj)
                if (pendingQ != null && patch != null && patch.membershipRevision > 0L &&
                    patch.membershipRevision == pendingQ.queueMembershipRevision()
                ) {
                    if (patch.revision > pendingQ.optLong("revision", 0L)) {
                        batch.pendingRemoteQueue = mergeQueueWithStatePatch(pendingQ, patch)
                    }
                } else {
                    batch.pendingRemoteQueue = null
                    batch.pendingRemoteQueueStatePatch = patchObj
                }
            } else {
                applyRemoteQueueStatePatch(patchObj)
            }
        }
    }

    private fun publishCatalog(batch: CatalogSyncBatch, deleteCoversImmediately: Boolean): List<String> {
        val hasStructuralChange = batch.catalogDirty
        val sorted = if (hasStructuralChange) songMap.values.sortedBy { it.titleKey } else null
        val nextIndex = sorted?.associateBy { it.id } ?: index
        if (sorted != null) {
            index = nextIndex
            songs = sorted
        }
        batch.catalogDirty = false
        batch.opsSincePublish = 0

        val dropPins = batch.pinDropIds.toSet()
        val dropRemoved = batch.removedIds.toSet()
        val nextPins = if (dropPins.isNotEmpty()) pins - dropPins else pins
        val unusedCovers = if (dropPins.isNotEmpty() || dropRemoved.isNotEmpty() || batch.droppedCovers.isNotEmpty()) {
            pins = nextPins
            dropPins.forEach { pinVersions.remove(it) }
            dropRemoved.forEach { transfers.remove(it) }
            val unused = batch.droppedCovers.filter { coverHash ->
                nextPins.none { nextIndex[it]?.cover == coverHash }
            }
            if (unused.isNotEmpty()) {
                synchronized(coverLock) {
                    pinnedCovers = pinnedCovers - unused.toSet()
                    legacyPinnedCovers = legacyPinnedCovers - unused.toSet()
                }
                if (deleteCoversImmediately) {
                    unused.forEach { deletePinnedCoverFiles(it) }
                }
            }
            savePins()
            unused
        } else {
            emptyList()
        }
        batch.pinDropIds.clear()
        batch.removedIds.clear()
        batch.droppedCovers.clear()

        val sidecars = batch.metadataChangedTracks.toList()
        batch.metadataChangedTracks.clear()
        if (!deleteCoversImmediately && sidecars.isNotEmpty()) {
            val sidecarRefreshes = sidecars.filter { (song, _) -> song.id in nextPins }
            if (sidecarRefreshes.isNotEmpty()) {
                scope.launch(Dispatchers.IO) {
                    for ((song, prevCover) in sidecarRefreshes) {
                        if (song.hasLyrics) runCatching { lyrics(song) }
                        if (song.cover.isNotBlank() && song.cover != prevCover) persistPinnedCover(song)
                    }
                }
            }
        }

        if (hasStructuralChange) {
            val cb = onCatalogUpdated
            if (cb != null) {
                if (Looper.myLooper() == Looper.getMainLooper()) {
                    cb.invoke()
                } else {
                    scope.launch(Dispatchers.Main.immediate) { onCatalogUpdated?.invoke() }
                }
            }
            if (offlinePolicy != OfflinePolicy.Custom) {
                scope.launch(Dispatchers.Main.immediate) { reconcileOfflinePolicy() }
            }
        }

        batch.pendingRemoteQueue?.let { remoteQ ->
            batch.pendingRemoteQueue = null
            if (!hasPendingQueueMutation()) applyRemoteQueue(remoteQ)
        }

        return unusedCovers
    }

    private fun commitCursorValue(persistCursor: Long) {
        db.execSQL("INSERT OR REPLACE INTO meta VALUES('cursor', ?)", arrayOf(persistCursor))
        pendingPrefsCursor = null
        currentCursor = persistCursor
        writingCursorPref = true
        prefs.edit().putLong("cursor", persistCursor).apply()
        writingCursorPref = false
    }

    internal fun syncTracksNow(): SyncResult {
        var cursor = readCursor()
        val full = cursor == 0L
        var anyChanged = false
        val allInvalidated = mutableSetOf<String>()
        val allRemoved = mutableSetOf<String>()
        val allUpserted = mutableMapOf<String, Song>()
        var latestFavorites: Set<String>? = null
        var latestQueue: JSONObject? = null
        var latestQueueStatePatch: JSONObject? = null
        val allHistory = mutableListOf<String>()
        val allMetadataChanged = mutableSetOf<String>()
        val batch = CatalogSyncBatch()

        fun accum(outcome: SyncPageOutcome) {
            recordSyncOutcome(batch, outcome, deferQueue = true)
            anyChanged = anyChanged || outcome.result.changed
            allInvalidated.removeAll(outcome.result.upsertedSongs.keys - outcome.result.invalidatedPins)
            allInvalidated += outcome.result.invalidatedPins
            allRemoved.removeAll(outcome.result.upsertedSongs.keys)
            allRemoved += outcome.result.removedIds
            outcome.result.removedIds.forEach { allUpserted.remove(it) }
            allUpserted.putAll(outcome.result.upsertedSongs)
            outcome.result.latestFavorites?.let { latestFavorites = it }
            if (outcome.result.latestQueue != null) {
                latestQueue = outcome.result.latestQueue
                latestQueueStatePatch = null
            }
            if (outcome.result.latestQueueStatePatch != null) {
                val curQ = latestQueue
                val patchObj = outcome.result.latestQueueStatePatch
                val patch = parseQueueStatePatch(patchObj)
                if (curQ != null && patch != null && patch.membershipRevision > 0L &&
                    patch.membershipRevision == curQ.queueMembershipRevision()
                ) {
                    if (patch.revision > curQ.optLong("revision", 0L)) {
                        latestQueue = mergeQueueWithStatePatch(curQ, patch)
                    }
                } else {
                    latestQueue = null
                    latestQueueStatePatch = patchObj
                }
            }
            allHistory += outcome.result.historyUpdates
            allMetadataChanged += outcome.metadataChangedTracks.map { it.first.id }
        }

        try {
            if (full) {
                bootstrapMaxHintCursor = 0L
                val page1 = syncOnePage(0L, full = true, commitCursor = false)
                accum(page1)
                var boundaryCursor = page1.boundaryCursor
                var maxObservedCursor = maxOf(page1.pageMaxCursor, bootstrapMaxHintCursor)
                cursor = page1.nextCursor
                var hasMore = page1.hasMore
                while (hasMore) {
                    if (batch.catalogDirty && batch.opsSincePublish >= BATCH_PUBLISH_THRESHOLD) {
                        publishCatalog(batch, deleteCoversImmediately = true)
                    }
                    val outcome = syncOnePage(cursor, full = true, commitCursor = false)
                    accum(outcome)
                    maxObservedCursor = maxOf(maxObservedCursor, outcome.pageMaxCursor, bootstrapMaxHintCursor)
                    if (boundaryCursor == null && !outcome.hasMore) {
                        boundaryCursor = outcome.nextCursor
                    }
                    cursor = outcome.nextCursor
                    hasMore = outcome.hasMore
                }
                val finalBoundary = boundaryCursor ?: cursor
                commitCursorValue(finalBoundary)
                val latestObserved = maxOf(maxObservedCursor, bootstrapMaxHintCursor)
                if (latestObserved > finalBoundary) {
                    var evCursor = finalBoundary
                    do {
                        if (batch.catalogDirty && batch.opsSincePublish >= BATCH_PUBLISH_THRESHOLD) {
                            publishCatalog(batch, deleteCoversImmediately = true)
                        }
                        val evOutcome = syncOnePage(evCursor, full = false, commitCursor = true)
                        accum(evOutcome)
                        evCursor = evOutcome.nextCursor
                    } while (evOutcome.hasMore)
                }
            } else {
                do {
                    if (batch.catalogDirty && batch.opsSincePublish >= BATCH_PUBLISH_THRESHOLD) {
                        publishCatalog(batch, deleteCoversImmediately = true)
                    }
                    val outcome = syncOnePage(cursor, full = false, commitCursor = true)
                    accum(outcome)
                    cursor = outcome.nextCursor
                } while (outcome.hasMore)
            }
        } finally {
            if (batch.catalogDirty || batch.pinDropIds.isNotEmpty() || batch.removedIds.isNotEmpty() || batch.droppedCovers.isNotEmpty()) {
                publishCatalog(batch, deleteCoversImmediately = true)
            } else {
                batch.pendingRemoteQueue?.let { remoteQ ->
                    batch.pendingRemoteQueue = null
                    if (!hasPendingQueueMutation()) applyRemoteQueue(remoteQ)
                }
            }
            batch.pendingRemoteQueueStatePatch?.let { patchObj ->
                batch.pendingRemoteQueueStatePatch = null
                applyRemoteQueueStatePatchSync(patchObj)
            }
        }
        return SyncResult(
            changed = anyChanged,
            invalidatedPins = allInvalidated,
            removedIds = allRemoved,
            upsertedSongs = allUpserted,
            wasColdBootstrap = full,
            latestFavorites = latestFavorites,
            latestQueue = latestQueue,
            historyUpdates = allHistory,
            metadataChangedIds = allMetadataChanged,
            latestQueueStatePatch = latestQueueStatePatch
        )
    }

    private fun syncOnePage(cursor: Long, full: Boolean, commitCursor: Boolean = true): SyncPageOutcome {
        var changed = false
        val invalidatedPins = mutableSetOf<String>()
        val removedIds = mutableSetOf<String>()
        val upsertedSongs = mutableMapOf<String, Song>()
        var latestFavorites: Set<String>? = null
        var latestQueue: JSONObject? = null
        var latestQueueStatePatch: JSONObject? = null
        val historyUpdates = mutableListOf<String>()
        val metadataChangedTracks = mutableListOf<Pair<Song, String>>()

        val path = if (full) "sync" else "sync/events"
        val page = api.call("$path?cursor=$cursor&limit=200")
        val pageUpserts = mutableListOf<JSONObject>()
        val pageRemovals = mutableListOf<String>()
        if (full) {
            pageUpserts += page.getJSONArray("upsertedTracks").objects()
            pageRemovals += page.getJSONArray("removedTrackIds").strings()
        } else {
            page.getJSONArray("events").objects().forEach { ev ->
                when (ev.getString("_tag")) {
                    "TrackUpserted" -> pageUpserts += ev.getJSONObject("track")
                    "TrackRemoved" -> pageRemovals += ev.getString("trackId")
                    "FavoritesChanged" -> {
                        latestFavorites = ev.getJSONArray("trackIds").strings().toSet()
                    }
                    "QueueChanged" -> {
                        latestQueue = ev.getJSONObject("queue")
                        latestQueueStatePatch = null
                    }
                    "QueueStateChanged" -> {
                        val stateObj = ev.getJSONObject("state")
                        val curQ = latestQueue
                        val patch = parseQueueStatePatch(stateObj)
                        if (curQ != null && patch != null && patch.membershipRevision > 0L &&
                            patch.membershipRevision == curQ.queueMembershipRevision()
                        ) {
                            if (patch.revision > curQ.optLong("revision", 0L)) {
                                latestQueue = mergeQueueWithStatePatch(curQ, patch)
                            }
                        } else {
                            latestQueue = null
                            latestQueueStatePatch = stateObj
                        }
                    }
                    "HistoryChanged" -> {
                        val trackId = ev.optJSONObject("entry")?.optString("trackId")?.takeIf { it.isNotBlank() }
                        if (trackId != null) historyUpdates += trackId
                    }
                }
            }
        }

        val next = page.getLong("cursor")
        val hasMore = page.getBoolean("hasMore")
        check(next > cursor || !hasMore)
        val serverMax = if (page.has("serverMaxCursor") && !page.isNull("serverMaxCursor")) {
            page.optLong("serverMaxCursor", 0L)
        } else null
        val boundaryCursor = when {
            serverMax != null -> maxOf(next, serverMax)
            !hasMore -> next
            else -> null
        }
        val pageMaxCursor = maxOf(next, serverMax ?: 0L)
        val nextCursor = if (hasMore) next else pageMaxCursor
        val persistCursor = if (!commitCursor || (full && hasMore)) 0L else nextCursor

        val priorMeta = mutableMapOf<String, PriorTrackMeta>()
        val upsertIds = pageUpserts.map { it.getString("id") }.distinct()
        for (chunk in upsertIds.chunked(900)) {
            val placeholders = chunk.joinToString(",") { "?" }
            db.rawQuery("SELECT id, data FROM tracks WHERE id IN ($placeholders)", chunk.toTypedArray()).use { rows ->
                while (rows.moveToNext()) {
                    val rowId = rows.getString(0)
                    runCatching {
                        val obj = JSONObject(rows.getString(1))
                        val prevUpdated = obj.optLong("updatedAtMs")
                        val prevAudioUpdated = if (obj.isNull("audioUpdatedAtMs")) prevUpdated else obj.optLong("audioUpdatedAtMs", prevUpdated)
                        priorMeta[rowId] = PriorTrackMeta(
                            updated = prevUpdated,
                            audioUpdated = prevAudioUpdated,
                            bytes = obj.optLong("sizeBytes"),
                            cover = obj.optString("coverHash")
                        )
                    }
                }
            }
        }

        val metadataChangedIds = mutableSetOf<String>()
        db.beginTransaction()
        try {
            if (pageUpserts.isNotEmpty()) {
                val stmt = db.compileStatement("INSERT OR REPLACE INTO tracks VALUES(?,?)")
                try {
                    for (track in pageUpserts) {
                        changed = true
                        val id = track.getString("id")
                        val parsed = track.song()
                        val prev = priorMeta[id]
                        val audioFile = file(id)
                        val audioChanged = (prev != null && (prev.audioUpdated != parsed.audioUpdated || prev.bytes != parsed.bytes)) ||
                            (audioFile.exists() && audioFile.length() != parsed.bytes)
                        if (audioChanged) {
                            invalidatedPins += id
                        } else if (prev != null && (prev.updated != parsed.updated || prev.cover != parsed.cover)) {
                            metadataChangedIds += id
                            metadataChangedTracks += parsed to prev.cover
                        }
                        stmt.clearBindings()
                        stmt.bindString(1, id)
                        stmt.bindString(2, track.toString())
                        stmt.executeInsert()
                        upsertedSongs[id] = parsed
                        removedIds -= id
                    }
                } finally {
                    stmt.close()
                }
            }
            for (id in pageRemovals) {
                changed = true
                removedIds += id
                upsertedSongs.remove(id)
                db.delete("tracks", "id=?", arrayOf(id))
            }
            db.execSQL("INSERT OR REPLACE INTO meta VALUES('cursor', ?)", arrayOf(persistCursor))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }

        pendingPrefsCursor = null
        currentCursor = persistCursor
        writingCursorPref = true
        prefs.edit().putLong("cursor", persistCursor).apply()
        writingCursorPref = false

        for (id in invalidatedPins + removedIds) {
            file(id).delete()
            pinnedLyricsFile(id).delete()
            cachedLyricsFile(id).delete()
            cachedLyricsEtagFile(id).delete()
        }
        for (id in metadataChangedIds) {
            pinnedLyricsFile(id).delete()
            cachedLyricsFile(id).delete()
            cachedLyricsEtagFile(id).delete()
        }

        val droppedTrackCovers = mutableMapOf<String, String>()
        for (id in invalidatedPins + removedIds) {
            val prevCover = songMap[id]?.cover
            if (!prevCover.isNullOrBlank()) {
                droppedTrackCovers[id] = prevCover
            }
        }
        if (changed) {
            removedIds.forEach { songMap.remove(it) }
            songMap.putAll(upsertedSongs)
        }

        return SyncPageOutcome(
            result = SyncResult(
                changed = changed,
                invalidatedPins = invalidatedPins,
                removedIds = removedIds,
                upsertedSongs = upsertedSongs,
                wasColdBootstrap = full,
                latestFavorites = latestFavorites,
                latestQueue = latestQueue,
                historyUpdates = historyUpdates,
                metadataChangedIds = metadataChangedIds,
                latestQueueStatePatch = latestQueueStatePatch
            ),
            nextCursor = next,
            pageMaxCursor = pageMaxCursor,
            boundaryCursor = boundaryCursor,
            hasMore = hasMore,
            metadataChangedTracks = metadataChangedTracks,
            droppedTrackCovers = droppedTrackCovers
        )
    }

    fun refresh() = refresh(automatic = false)

    internal fun refresh(automatic: Boolean) {
        if (syncing) { refreshAgain = true; return }
        syncing = true
        scope.launch {
            runCatching {
                val initial = queue
                val stars = favorites
                val recent = history
                var cursor = readCursor()
                val full = cursor == 0L
                val batch = CatalogSyncBatch()

                suspend fun publishPendingCatalog() {
                    if (batch.catalogDirty || batch.pinDropIds.isNotEmpty() || batch.removedIds.isNotEmpty() || batch.droppedCovers.isNotEmpty()) {
                        val unusedCovers = publishCatalog(batch, deleteCoversImmediately = false)
                        if (unusedCovers.isNotEmpty()) {
                            withContext(io) {
                                unusedCovers.forEach { deletePinnedCoverFiles(it) }
                            }
                        }
                    } else {
                        batch.pendingRemoteQueue?.let { remoteQ ->
                            batch.pendingRemoteQueue = null
                            if (!hasPendingQueueMutation()) applyRemoteQueue(remoteQ)
                        }
                    }
                    batch.pendingRemoteQueueStatePatch?.let { patchObj ->
                        batch.pendingRemoteQueueStatePatch = null
                        applyRemoteQueueStatePatchSuspend(patchObj)
                    }
                }

                if (full) {
                    bootstrapMaxHintCursor = 0L
                    var boundaryCursor: Long? = null
                    var maxObservedCursor = 0L
                    try {
                        val page1 = withContext(io) { syncOnePage(0L, full = true, commitCursor = false) }
                        recordSyncOutcome(batch, page1, deferQueue = true)
                        boundaryCursor = page1.boundaryCursor
                        maxObservedCursor = maxOf(page1.pageMaxCursor, bootstrapMaxHintCursor)
                        cursor = page1.nextCursor
                        var hasMore = page1.hasMore
                        while (hasMore) {
                            if (batch.catalogDirty && batch.opsSincePublish >= BATCH_PUBLISH_THRESHOLD) {
                                publishPendingCatalog()
                            }
                            val outcome = withContext(io) { syncOnePage(cursor, full = true, commitCursor = false) }
                            recordSyncOutcome(batch, outcome, deferQueue = true)
                            maxObservedCursor = maxOf(maxObservedCursor, outcome.pageMaxCursor, bootstrapMaxHintCursor)
                            if (boundaryCursor == null && !outcome.hasMore) {
                                boundaryCursor = outcome.nextCursor
                            }
                            cursor = outcome.nextCursor
                            hasMore = outcome.hasMore
                        }
                        publishPendingCatalog()
                        withContext(io) {
                            writer.withLock { flush() }
                            val remote = api.call("queue")
                            val ids = api.call("favorites").getJSONArray("trackIds").strings().toSet()
                            val plays = api.call("history?limit=50").getJSONArray("entries").objects().map { it.getString("trackId") }
                            withContext(Dispatchers.Main) {
                                if (initial == null && queue == null) {
                                    if (remote.getJSONArray("trackIds").length() > 0) {
                                        applyRemoteQueue(remote)
                                    } else if (!hasPendingQueueMutation()) {
                                        recordSyncedQueueMembership(remote)
                                    }
                                }
                                if (favorites === stars) replaceFavorites(ids)
                                if (history === recent) {
                                    history = plays
                                    prefs.edit().putString("recent", JSONArray(plays).toString()).apply()
                                }
                            }
                        }
                        val finalBoundary = boundaryCursor ?: cursor
                        withContext(io) { commitCursorValue(finalBoundary) }
                        val latestObserved = maxOf(maxObservedCursor, bootstrapMaxHintCursor)
                        if (latestObserved > finalBoundary) {
                            var evCursor = finalBoundary
                            do {
                                if (batch.catalogDirty && batch.opsSincePublish >= BATCH_PUBLISH_THRESHOLD) {
                                    publishPendingCatalog()
                                }
                                val evOutcome = withContext(io) { syncOnePage(evCursor, full = false, commitCursor = true) }
                                recordSyncOutcome(batch, evOutcome, deferQueue = true)
                                evCursor = evOutcome.nextCursor
                            } while (evOutcome.hasMore)
                        }
                    } finally {
                        publishPendingCatalog()
                    }
                } else {
                    try {
                        do {
                            if (batch.catalogDirty && batch.opsSincePublish >= BATCH_PUBLISH_THRESHOLD) {
                                publishPendingCatalog()
                            }
                            val outcome = withContext(io) { syncOnePage(cursor, full = false, commitCursor = true) }
                            recordSyncOutcome(batch, outcome, deferQueue = true)
                            cursor = outcome.nextCursor
                        } while (outcome.hasMore)
                    } finally {
                        publishPendingCatalog()
                    }
                    withContext(io) {
                        writer.withLock { flush() }
                        if (!automatic) {
                            val remote = api.call("queue")
                            val ids = api.call("favorites").getJSONArray("trackIds").strings().toSet()
                            val plays = api.call("history?limit=50").getJSONArray("entries").objects().map { it.getString("trackId") }
                            withContext(Dispatchers.Main) {
                                if (initial == null && queue == null) {
                                    if (remote.getJSONArray("trackIds").length() > 0) {
                                        applyRemoteQueue(remote)
                                    } else if (!hasPendingQueueMutation()) {
                                        recordSyncedQueueMembership(remote)
                                    }
                                }
                                if (favorites === stars) replaceFavorites(ids)
                                if (history === recent) {
                                    history = plays
                                    prefs.edit().putString("recent", JSONArray(plays).toString()).apply()
                                }
                            }
                        }
                    }
                }
                lastSyncElapsedMs = nowElapsedMs()
                status = ""
                if (visible && socket == null) startListening()
            }.onFailure { status = "Offline · Tap to retry" }
            syncing = false
            if (refreshAgain && visible) { refreshAgain = false; refresh(automatic = automatic) }
        }
    }

    internal fun handleWsMessage(text: String) {
        val msg = runCatching { JSONObject(text) }.getOrNull() ?: return
        when (msg.optString("_tag")) {
            "Hello" -> {
                msg.optJSONObject("queue")?.let { remoteQueue ->
                    val remoteLen = remoteQueue.optJSONArray("trackIds")?.length() ?: 0
                    if (!hasPendingQueueMutation() && (queue == null || remoteLen > 0)) {
                        applyRemoteQueue(remoteQueue)
                    }
                }
                val serverCursor = msg.optLong("syncCursor", -1L)
                if (serverCursor > bootstrapMaxHintCursor) {
                    bootstrapMaxHintCursor = serverCursor
                }
                val localCursor = readCursor()
                if (serverCursor > localCursor) {
                    refresh(automatic = true)
                }
            }
            "QueueUpdated" -> {
                msg.optJSONObject("queue")?.let { remoteQueue ->
                    if (!hasPendingQueueMutation()) {
                        applyRemoteQueue(remoteQueue)
                    }
                }
            }
            "QueueStateUpdated" -> {
                msg.optJSONObject("state")?.let { state ->
                    applyRemoteQueueStatePatch(state)
                }
            }
            "FavoritesUpdated" -> {
                msg.optJSONArray("trackIds")?.strings()?.toSet()?.let { ids ->
                    replaceFavorites(ids)
                }
            }
            "HistoryUpdated" -> {
                val trackId = msg.optJSONObject("entry")?.optString("trackId")?.takeIf { it.isNotBlank() }
                if (trackId != null) {
                    prependHistory(trackId)
                }
            }
            "LibraryUpdated" -> {
                val serverCursor = msg.optLong("syncCursor", Long.MAX_VALUE)
                if (serverCursor != Long.MAX_VALUE && serverCursor > bootstrapMaxHintCursor) {
                    bootstrapMaxHintCursor = serverCursor
                }
                val localCursor = readCursor()
                if (serverCursor > localCursor) {
                    refresh(automatic = true)
                }
            }
            "SyncHint" -> {
                val hintCursor = if (msg.has("syncCursor")) msg.optLong("syncCursor", -1L) else msg.optLong("cursor", -1L)
                if (hintCursor > bootstrapMaxHintCursor) {
                    bootstrapMaxHintCursor = hintCursor
                }
                val localCursor = readCursor()
                if (hintCursor > localCursor) {
                    refresh(automatic = true)
                }
            }
        }
    }

    internal fun startListening() {
        if (!visible || !networkAvailable || socket != null) return
        if (connectJob?.isActive == true) return
        reconnectJob?.cancel()
        reconnectJob = null
        connectJob = scope.launch {
            try {
                listen()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                if (connectJob === coroutineContext[Job]) connectJob = null
                if (visible && networkAvailable && socket == null) {
                    scheduleReconnect()
                }
            } finally {
                if (connectJob === coroutineContext[Job]) connectJob = null
            }
        }
    }

    private suspend fun listen() {
        if (!visible || !networkAvailable || socket != null) return
        val ticket = withContext(Dispatchers.IO) { api.call("auth/ws-ticket", JSONObject()).getString("ticket") }
        if (!visible || !networkAvailable || socket != null) return
        reconnectJob?.cancel()
        reconnectJob = null
        socket = api.client.newWebSocket(api.request("ws?ticket=${Uri.encode(ticket)}").build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                scope.launch {
                    if (socket === webSocket) {
                        reconnectAttempt = 0
                        reconnectJob?.cancel()
                        reconnectJob = null
                    }
                }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                scope.launch {
                    if (socket === webSocket) handleWsMessage(text)
                }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                scope.launch {
                    if (socket === webSocket) {
                        socket = null
                        scheduleReconnect()
                    }
                }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                scope.launch {
                    if (socket === webSocket) {
                        socket = null
                        scheduleReconnect()
                    }
                }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                scope.launch {
                    if (socket === webSocket) {
                        socket = null
                        scheduleReconnect()
                    }
                }
            }
        })
    }

    private fun cancelReconnectAndSocket() {
        connectJob?.cancel()
        connectJob = null
        reconnectJob?.cancel()
        reconnectJob = null
        reconnectAttempt = 0
        val dead = socket
        socket = null
        dead?.cancel()
    }

    internal fun scheduleReconnectForTest() = scheduleReconnect()

    internal fun hasActiveReconnectJob(): Boolean = reconnectJob?.isActive == true

    internal fun hasActiveConnectJob(): Boolean = connectJob?.isActive == true

    internal fun setTestSocket(ws: WebSocket?) {
        socket = ws
    }

    private fun scheduleReconnect() {
        if (!networkAvailable || !visible || socket != null || reconnectJob?.isActive == true || connectJob?.isActive == true) return
        val delayMs = jitteredReconnectDelayMs(reconnectAttempt)
        reconnectAttempt++
        reconnectJob = scope.launch {
            delay(delayMs)
            reconnectJob = null
            if (!networkAvailable || !visible || socket != null) return@launch
            startListening()
        }
    }

    fun start() {
        visible = true
        stopCloseJob?.cancel()
        stopCloseJob = null
        if (networkAvailable && offlinePolicy != OfflinePolicy.Custom && policyReconcileJob?.isActive != true) {
            reconcileOfflinePolicy()
        }
        if (networkAvailable && !networkMetered) {
            schedulePinnedCoverUpgrade()
        }
        reconnectJob?.cancel()
        reconnectJob = null
        reconnectAttempt = 0
        val socketLive = socket != null
        val recentlySynced = lastSyncElapsedMs > 0L && (nowElapsedMs() - lastSyncElapsedMs) < 30_000L
        if (socketLive && recentlySynced) return
        refresh(automatic = true)
    }

    fun stop(isPlaying: Boolean = isPlayingProvider?.invoke() ?: false) {
        visible = false
        connectJob?.cancel()
        connectJob = null
        reconnectJob?.cancel()
        reconnectJob = null
        reconnectAttempt = 0
        stopCloseJob?.cancel()
        stopCloseJob = null
        policyReconcileJob?.cancel()
        policyReconcileJob = null
        coverUpgradeJob?.cancel()
        coverUpgradeJob = null
        if (!isPlaying) {
            socket?.cancel()
            socket = null
            return
        }
        stopCloseJob = scope.launch {
            delay(5_000L)
            stopCloseJob = null
            if (!visible) {
                socket?.cancel()
                socket = null
            }
        }
    }

    fun ensureMemoriesLoaded() {
        if (memoriesLoaded) return
        loadMemories()
    }

    fun loadMemories() {
        scope.launch {
            runCatching { api.memories() }
                .onSuccess {
                    memoriesLoaded = true
                    memories = it
                }
        }
    }

    suspend fun saveMemory(song: Song, place: String, note: String): Boolean =
        runCatching { api.saveMemory(song, place, note) }
            .onSuccess { created ->
                memories = listOf(created) + memories.filterNot { it.id == created.id }
                status = "Saved memory for ${created.title}."
            }
            .onFailure { status = "Could not save memory." }
            .isSuccess

    fun deleteMemory(id: String) {
        scope.launch {
            runCatching { api.deleteMemory(id) }
                .onSuccess {
                    memories = memories.filterNot { it.id == id }
                    status = "Memory deleted."
                }
                .onFailure { status = "Could not delete memory." }
        }
    }

    suspend fun similarTracks(song: Song, limit: Int = 25): Pair<String, List<Song>>? {
        status = "Tuning sonic radio for ${song.title}..."
        return runCatching { api.similarTracks(song.id, limit) }
            .map { (source, fetched) ->
                val resolved = fetched.mapNotNull { candidate ->
                    if (candidate.id == song.id) null else index[candidate.id] ?: candidate
                }
                source to resolved
            }
            .onSuccess { (source, resolved) ->
                status = when {
                    resolved.isEmpty() -> "No similar songs found yet."
                    source == "audiomuse" -> "Sonic radio queued ${resolved.size} ${if (resolved.size == 1) "song" else "songs"}."
                    else -> "Queued ${resolved.size} similar ${if (resolved.size == 1) "song" else "songs"}."
                }
            }
            .onFailure { status = "Sonic radio is unavailable right now." }
            .getOrNull()
    }

    fun close() {
        unregisterNetworkCallback()
        prefs.unregisterOnSharedPreferenceChangeListener(prefsListener)
        visible = false
        stopCloseJob?.cancel()
        stopCloseJob = null
        policyReconcileJob?.cancel()
        policyReconcileJob = null
        coverUpgradeJob?.cancel()
        coverUpgradeJob = null
        connectJob?.cancel()
        connectJob = null
        reconnectJob?.cancel()
        reconnectJob = null
        reconnectAttempt = 0
        socket?.cancel()
        socket = null
        scope.cancel()
        images.shutdown()
        val pendingCursor = pendingPrefsCursor
        app.scope.launch(Dispatchers.IO) {
            scope.coroutineContext.job.join()
            if (pendingCursor != null) {
                runCatching {
                    db.execSQL("INSERT OR REPLACE INTO meta VALUES('cursor', ?)", arrayOf(pendingCursor))
                }
            }
            db.close()
        }
    }

    companion object {
        private const val PART_RETENTION_MS = 24L * 60 * 60 * 1000L
        private const val BATCH_PUBLISH_THRESHOLD = 1000
    }
}
