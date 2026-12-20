package me.c137.grace

import org.junit.Assert.*
import org.junit.Test

class MusicCoreTest {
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

    @Test fun onDemandCatalogTrackCreatesVirtualSong() {
        val catalog = CatalogTrack(
            id = "903770033",
            title = "Love Options",
            artist = "BESTie",
            album = "Hot Baby",
            durationMs = 192070L,
            artworkUrl = "https://is1-ssl.mzstatic.com/image/thumb/600x600bb.jpg",
            artworkThumbUrl = "https://is1-ssl.mzstatic.com/image/thumb/120x120bb.jpg"
        )
        val song = catalog.toVirtualSong()
        assertEquals("od_903770033", song.id)
        assertEquals(true, song.isOnDemand())
        assertEquals("OPUS", song.quality)
        assertEquals("https://is1-ssl.mzstatic.com/image/thumb/600x600bb.jpg", song.cover)
        assertEquals(true, song.hasLyrics)
    }
}
