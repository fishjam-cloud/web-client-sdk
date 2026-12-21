package io.fishjam.android.client

import java.util.concurrent.ConcurrentHashMap

/**
 * Fishjam track id to the WebRTC track id captured when the track was registered.
 * Later lookups use this id. [org.webrtc.MediaStreamTrack.id] throws once the track is disposed.
 */
internal class LocalTrackIds {
    private val fishjamIdByWebrtcId = ConcurrentHashMap<String, String>()
    private val webrtcIdByFishjamId = ConcurrentHashMap<String, String>()

    fun remember(trackId: String, webrtcId: String) {
        val previous = webrtcIdByFishjamId.put(trackId, webrtcId)
        if (previous != null && previous != webrtcId) {
            fishjamIdByWebrtcId.remove(previous, trackId)
        }
        fishjamIdByWebrtcId[webrtcId] = trackId
    }

    /** Drops both directions. Returns the WebRTC id that was stored, if any. */
    fun forget(trackId: String): String? {
        val webrtcId = webrtcIdByFishjamId.remove(trackId) ?: return null
        fishjamIdByWebrtcId.remove(webrtcId, trackId)
        return webrtcId
    }

    fun webrtcId(trackId: String): String? = webrtcIdByFishjamId[trackId]

    fun fishjamId(webrtcId: String): String? = fishjamIdByWebrtcId[webrtcId]

    fun fishjamIds(): Set<String> = fishjamIdByWebrtcId.values.toSet()
}
