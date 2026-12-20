package me.c137.grace

import java.text.Normalizer
import java.util.Locale
import kotlin.math.pow

private val accents = Regex("\\p{M}+")
fun fold(text: String) = Normalizer.normalize(text.lowercase(Locale.ROOT).replace('đ', 'd'),
    Normalizer.Form.NFD).replace(accents, "")

fun clock(ms: Long) = "%d:%02d".format(Locale.ROOT, ms / 60000, ms / 1000 % 60)
fun durationLabel(ms: Long): String = if (ms > 0L) clock(ms) else "--:--"

internal fun splitSemicolonArtists(raw: String): List<String> {
    val seen = LinkedHashSet<String>()
    val out = ArrayList<String>()
    for (part in raw.split(';')) {
        val trimmed = part.trim()
        if (trimmed.isEmpty()) continue
        if (seen.add(trimmed.lowercase(Locale.ROOT))) {
            out.add(trimmed)
        }
    }
    return out
}

data class Song(
    val id: String, val title: String, val artist: String, val album: String,
    val cover: String, val duration: Long, val bytes: Long, val quality: String,
    val trackGain: Double?, val albumGain: Double?, val trackPeak: Double?, val albumPeak: Double?,
    val disc: Int, val number: Int, val updated: Long, val hasLyrics: Boolean = false,
    val audioUpdated: Long = updated, val artists: List<String> = emptyList()
) {
    val artistList: List<String> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        if (artists.isNotEmpty()) artists else splitSemicolonArtists(artist).ifEmpty { listOf(artist) }
    }
    val titleKey: String by lazy(LazyThreadSafetyMode.PUBLICATION) { fold(title) }
    val artistKey: String by lazy(LazyThreadSafetyMode.PUBLICATION) { fold(artist) }
    val albumKey: String by lazy(LazyThreadSafetyMode.PUBLICATION) { fold(album) }
    val key: String by lazy(LazyThreadSafetyMode.PUBLICATION) { "$titleKey $artistKey $albumKey" }
    fun volume(mode: String): Float {
        if (mode == "Off") return 1f
        val album = mode == "Album" && albumGain != null
        val db = (if (album) albumGain else trackGain) ?: return 1f
        val peak = (if (album) albumPeak else trackPeak) ?: 1.0
        return minOf(10.0.pow(db / 20), 1 / peak.coerceAtLeast(1.0)).toFloat()
    }
}

data class WordPart(val start: Long, val end: Long, val text: String)
data class Word(val start: Long, val end: Long, val text: String, val roman: String,
                val spaceBefore: Boolean? = null, val parts: List<WordPart> = emptyList())
data class Verse(val start: Long, val text: String, val roman: String, val translation: String, val words: List<Word>, val voice: String = "lead")
data class Memory(
    val id: String,
    val trackId: String?,
    val title: String,
    val artist: String,
    val heardAtMs: Long,
    val place: String?,
    val note: String?,
    val source: String
) {
    val titleKey: String by lazy(LazyThreadSafetyMode.PUBLICATION) { fold(title) }
    val artistKey: String by lazy(LazyThreadSafetyMode.PUBLICATION) { fold(artist) }
}
data class TopTrackStat(
    val trackId: String?,
    val title: String,
    val artist: String,
    val album: String,
    val playCount: Int,
    val durationMs: Long
)
data class TopArtistStat(
    val artist: String,
    val playCount: Int,
    val durationMs: Long,
    val uniqueTracks: Int
)
data class ListeningStats(
    val range: String,
    val totalPlays: Int,
    val totalDurationMs: Long,
    val uniqueTracks: Int,
    val uniqueArtists: Int,
    val streakDays: Int,
    val topTracks: List<TopTrackStat>,
    val topArtists: List<TopArtistStat>
)
data class CatalogTrack(
    val id: String,
    val title: String,
    val artist: String,
    val album: String,
    val durationMs: Long,
    val artworkUrl: String? = null,
    val artworkThumbUrl: String? = null,
    val releaseYear: Int? = null
) {
    fun toVirtualSong(): Song = Song(
        id = "od_$id",
        title = title,
        artist = artist,
        album = album,
        cover = artworkUrl ?: artworkThumbUrl ?: "",
        duration = durationMs,
        bytes = 0L,
        quality = "OPUS",
        trackGain = null,
        albumGain = null,
        trackPeak = null,
        albumPeak = null,
        disc = 0,
        number = 0,
        updated = 0L,
        hasLyrics = true,
        audioUpdated = 0L,
        artists = splitSemicolonArtists(artist)
    )
}
data class YoutubeCandidate(
    val id: String,
    val title: String,
    val channel: String,
    val durationMs: Long = 0L,
    val thumbnailUrl: String? = null
)
data class UpgradeJobState(
    val trackId: String,
    val status: String,
    val codec: String? = null,
    val importedTrackId: String? = null,
    val importedTrack: Song? = null,
    val error: String? = null
)
data class OnDemandTrackState(
    val catalog: CatalogTrack,
    val youtubeVideoId: String? = null,
    val youtubeCandidates: List<YoutubeCandidate> = emptyList(),
    val streamCodec: String = "OPUS",
    val upgradeStatus: String = "searching",
    val upgradeCodec: String? = null,
    val upgradedTrack: Song? = null,
    val upgradeError: String? = null
)
fun Song.isOnDemand(): Boolean = id.startsWith("od_")
fun activeVerse(lines: List<Verse>, time: Long): Int {
    var low = 0
    var high = lines.size
    while (low < high) {
        val mid = (low + high) ushr 1
        if (lines[mid].start <= time) low = mid + 1 else high = mid
    }
    return low - 1
}

fun <T> List<T>.moved(from: Int, to: Int) = toMutableList().apply {
    if (from in indices && to in indices) add(to, removeAt(from))
}

fun nextCue(lines: List<Verse>, time: Long, includeParts: Boolean = false): Long? {
    val index = activeVerse(lines, time)
    var word: Long? = null
    val current = lines.getOrNull(index)
    if (current != null) {
        for (item in current.words) {
            if (item.start > time && (word == null || item.start < word)) word = item.start
            if (includeParts) {
                for (part in item.parts) {
                    if (part.start > time && (word == null || part.start < word)) word = part.start
                }
            }
        }
    }
    val next = lines.getOrNull(index + 1)?.start
    return if (word == null || (next != null && next < word)) next else word
}
