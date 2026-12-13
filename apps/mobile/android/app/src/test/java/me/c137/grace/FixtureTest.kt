package me.c137.grace

import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.UUID

// Opt-in only. Target an isolated fixture database with GRACE_DEV_USER enabled.
class FixtureTest {
    @Test fun readAndWriteNativeWireContracts() {
        assumeTrue(System.getenv("GRACE_ANDROID_FIXTURE") == "1")
        val api = Api("http://127.0.0.1:38793", "")
        api.call("health")
        val user = api.call("me").getString("id")
        api.call("scan", json())
        val page = api.call("sync?cursor=0&limit=200")
        val songs = page.getJSONArray("upsertedTracks").objects().map { it.song() }
        assertEquals(2, songs.size)
        val song = songs.first()
        assertTrue(api.call("tracks/${song.id}/lyrics").getJSONArray("lines").length() > 0)
        api.client.newCall(api.request("tracks/${song.id}/stream").header("Range", "bytes=0-3").build())
            .execute().use { assertEquals("fLaC", it.body!!.string()) }
        val edit = json("_tag" to "SetFavorite", "favorite" to true, "trackId" to song.id)
        val envelope = json("version" to 1, "mutationId" to UUID.randomUUID().toString(),
            "userId" to user, "issuedAtMs" to System.currentTimeMillis(),
            "mutation" to json("_tag" to "Favorite", "mutation" to edit))
        api.mutate(envelope)
        api.mutate(envelope)
        assertTrue(song.id in api.call("favorites").getJSONArray("trackIds").strings())
        assertTrue(api.call("sync/events?cursor=${page.getLong("cursor")}").getJSONArray("events").length() > 0)
        assertTrue(api.call("queue").has("trackIds"))
        assertTrue(api.call("history").has("entries"))
    }
}
