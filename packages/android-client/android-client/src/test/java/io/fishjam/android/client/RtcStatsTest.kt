package io.fishjam.android.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RtcStatsTest {
    @Test
    fun audioLevelIsTheFirstAudioMediaSource() {
        val stats =
            listOf(
                stat(
                    "media-source",
                    "video-source",
                    "kind" to RtcStatMember.Text("video"),
                    "audioLevel" to RtcStatMember.Number(0.9)
                ),
                stat(
                    "media-source",
                    "mic",
                    "kind" to RtcStatMember.Text("audio"),
                    "audioLevel" to RtcStatMember.Number(0.42)
                )
            )

        assertEquals(0.42, audioLevel(stats)!!, 0.0)
        assertNull(audioLevel(listOf(stat("inbound-rtp", "in", "kind" to RtcStatMember.Text("audio")))))
    }

    private fun stat(type: String, id: String, vararg members: Pair<String, RtcStatMember>): RtcStats =
        RtcStats(id = id, type = type, timestampUs = 0L, members = members.toMap())
}
