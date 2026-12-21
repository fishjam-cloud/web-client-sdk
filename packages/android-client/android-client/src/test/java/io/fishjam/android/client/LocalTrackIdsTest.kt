package io.fishjam.android.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import org.webrtc.VideoTrack

class LocalTrackIdsTest {
    @Test
    fun forgetUsesTheIdStoredAtRegistration() {
        val ids = LocalTrackIds()
        ids.remember("fishjam-1", "webrtc-1")
        assertEquals("webrtc-1", ids.forget("fishjam-1"))
        assertNull(ids.fishjamId("webrtc-1"))
        assertNull(ids.webrtcId("fishjam-1"))
    }

    @Test
    fun aNewTrackDropsThePreviousWebRtcId() {
        val ids = LocalTrackIds()
        ids.remember("fishjam-1", "webrtc-1")
        ids.remember("fishjam-1", "webrtc-2")
        assertNull(ids.fishjamId("webrtc-1"))
        assertEquals("fishjam-1", ids.fishjamId("webrtc-2"))
        assertEquals("webrtc-2", ids.webrtcId("fishjam-1"))
    }

    @Test
    fun disposedTrackIdThrowsButTheStoredIdStillForgets() {
        val track = TrackId("webrtc-1")
        val ids = LocalTrackIds()
        ids.remember("fishjam-1", track.id())
        track.dispose()
        val thrown = assertThrows(IllegalStateException::class.java) { track.id() }
        assertEquals("MediaStreamTrack has been disposed.", thrown.message)
        assertEquals("webrtc-1", ids.webrtcId("fishjam-1"))
        assertEquals("webrtc-1", ids.forget("fishjam-1"))
        assertNull(ids.fishjamId("webrtc-1"))
    }
}

/** Same failure [org.webrtc.MediaStreamTrack.id] raises after dispose. */
private class TrackId(private val webrtcId: String) : VideoTrack(1) {
    private var disposed = false

    override fun id(): String {
        if (disposed) throw IllegalStateException("MediaStreamTrack has been disposed.")
        return webrtcId
    }

    override fun dispose() {
        disposed = true
    }
}
