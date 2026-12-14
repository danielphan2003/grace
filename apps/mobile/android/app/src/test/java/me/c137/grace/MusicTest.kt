package me.c137.grace

import org.junit.Assert.*
import org.junit.Test

class MusicTest {
    @Test fun foldedKeysKeepOriginalScripts() {
        assertEquals("dang thi diem", fold("Đặng Thị Điểm"))
        assertEquals("東京 hello", fold("東京 HELLO"))
        assertEquals(fold("Ánh"), fold("A\u0301nh"))
    }

    @Test fun reorderedQueueKeepsBothOccurrences() {
        val tracks = listOf("a", "b", "a", "c")
        assertEquals(listOf("c", "a", "b", "a"), tracks.moved(3, 0))
        assertEquals(listOf("b", "a", "a", "c"), tracks.moved(0, 2))
        assertEquals(tracks, tracks.moved(-1, 0))
        assertEquals(tracks, tracks.moved(3, 4))
    }

    @Test fun lyricClockStopsAtWordsAndLines() {
        val lines = listOf(Verse(100, "Hello", "", "", listOf(Word(110, 130, "Hello", ""))),
            Verse(200, "World", "", "", emptyList()))
        assertEquals(100L, nextCue(lines, 0))
        assertEquals(110L, nextCue(lines, 100))
        assertEquals(200L, nextCue(lines, 110))
        assertNull(nextCue(lines, 200))
    }

    @Test fun timestampBoundariesAndSeeks() {
        val lines = listOf(100L, 300L, 800L).map { Verse(it, "", "", "", emptyList()) }
        assertEquals(-1, activeVerse(lines, 99))
        assertEquals(1, activeVerse(lines, 300))
        assertEquals(2, activeVerse(lines, 1700))
        assertEquals(0, activeVerse(lines, 290))
        assertEquals(-1, activeVerse(emptyList(), 0))
        assertEquals("62:03", clock(3723000))
    }

    @Test fun replayGainRespectsPeakAndAlbumFallback() {
        val s = Song("a", "", "", "", "", 0, 0, "", -6.0, 2.0, 1.0, 1.25, 1, 2, 0)
        assertEquals(1f, s.volume("Off"), 0f)
        assertEquals(.501f, s.volume("Track"), .001f)
        assertEquals(.8f, s.volume("Album"), .001f)
        assertEquals(s.volume("Track"), s.copy(albumGain = null).volume("Album"), 0f)
    }

    @Test fun pkceS256MatchesRfc7636() {
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            digest("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
    }

    @Test fun onlyLoopbackCanUseHttp() {
        assertEquals("http://127.0.0.1:8900", serverUrl("http://127.0.0.1:8900/"))
        assertEquals("http://localhost", serverUrl("http://localhost/"))
        assertEquals("https://example.org/grace", serverUrl("https://example.org/grace/"))
        listOf("http://localhost.example.org", "http://192.168.0.1", "https://user@example.org",
            "https://example.org?x=1", "file:///tmp").forEach {
            assertTrue(runCatching { serverUrl(it) }.isFailure)
        }
    }

    @Test fun songJsonParsesHasLyricsAndPrecomputesTitleKey() {
        val withLyrics = json(
            "id" to "1", "title" to "Đêm Nay", "artist" to "A", "album" to "B",
            "durationMs" to 1000L, "sizeBytes" to 100L, "codec" to "flac",
            "updatedAtMs" to 1L, "hasLyrics" to true
        ).song()
        assertTrue(withLyrics.hasLyrics)
        assertEquals("dem nay", withLyrics.titleKey)

        val withoutLyrics = json(
            "id" to "2", "title" to "Ánh", "artist" to "A", "album" to "B",
            "durationMs" to 1000L, "sizeBytes" to 100L, "codec" to "flac",
            "updatedAtMs" to 1L
        ).song()
        assertFalse(withoutLyrics.hasLyrics)
        assertEquals("anh", withoutLyrics.titleKey)
        assertEquals(1L, withoutLyrics.audioUpdated)

        val sidecarUpdated = json(
            "id" to "3", "title" to "Song", "artist" to "A", "album" to "B",
            "durationMs" to 1000L, "sizeBytes" to 100L, "codec" to "flac",
            "updatedAtMs" to 5000L, "audioUpdatedAtMs" to 1200L
        ).song()
        assertEquals(5000L, sidecarUpdated.updated)
        assertEquals(1200L, sidecarUpdated.audioUpdated)

        val nullAudioUpdated = json(
            "id" to "4", "title" to "Song", "artist" to "A", "album" to "B",
            "durationMs" to 1000L, "sizeBytes" to 100L, "codec" to "flac",
            "updatedAtMs" to 5000L, "audioUpdatedAtMs" to org.json.JSONObject.NULL
        ).song()
        assertEquals(5000L, nullAudioUpdated.audioUpdated)
    }

    @Test fun memoryJsonParsesOptionalFields() {
        val full = json(
            "id" to "mem_1",
            "userId" to "usr_danie",
            "trackId" to "trk_1",
            "recognizedTitle" to "Grace Note",
            "recognizedArtist" to "Grace Quartet",
            "heardAtMs" to 1_700_000_000_000L,
            "placeLabel" to "Da Nang train",
            "note" to "Late night rain",
            "source" to "playback"
        ).memory()
        assertEquals("mem_1", full.id)
        assertEquals("trk_1", full.trackId)
        assertEquals("Da Nang train", full.place)
        assertEquals("Late night rain", full.note)

        val minimal = json(
            "id" to "mem_2",
            "userId" to "usr_danie",
            "recognizedTitle" to "Tau Ceti Dawn",
            "recognizedArtist" to "Grace Quartet",
            "heardAtMs" to 1_700_000_100_000L,
            "placeLabel" to org.json.JSONObject.NULL,
            "note" to "   ",
            "source" to "listen"
        ).memory()
        assertNull(minimal.trackId)
        assertNull(minimal.place)
        assertNull(minimal.note)
        assertEquals("listen", minimal.source)
    }

    @Test fun cellularProfilePrefersHardwareDspOffload() {
        val opusOffload = selectCellularProfile(supportsOpusOffload = true, supportsAacOffload = true)
        assertEquals("opus", opusOffload.format)
        assertEquals(128, opusOffload.bitrateKbps)
        assertTrue(opusOffload.hardwareOffload)

        val aacOffload = selectCellularProfile(supportsOpusOffload = false, supportsAacOffload = true)
        assertEquals("aac", aacOffload.format)
        assertEquals(128, aacOffload.bitrateKbps)
        assertTrue(aacOffload.hardwareOffload)

        val fallback = selectCellularProfile(supportsOpusOffload = false, supportsAacOffload = false)
        assertEquals("opus", fallback.format)
        assertEquals(128, fallback.bitrateKbps)
        assertFalse(fallback.hardwareOffload)
    }
}
