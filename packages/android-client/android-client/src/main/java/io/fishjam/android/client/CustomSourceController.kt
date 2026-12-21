package io.fishjam.android.client

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.webrtc.AudioTrack
import org.webrtc.MediaStreamTrack
import org.webrtc.VideoTrack
import uniffi.fishjam_core.CoreTrackKind
import uniffi.fishjam_core.CoreTrackType

/**
 * One custom track per source id, video or audio. The core publishes it, republishes it after a
 * reconnect, and replaces it on the same track id. This class keeps the track for each source id.
 * Setting null unpublishes the track and does not stop it.
 */
internal class CustomSourceController(
    private val sources: LocalSources,
    private val isOpen: () -> Boolean,
    private val captureGeneration: () -> Int
) {
    private val mutex = Mutex()
    private val tracks = LinkedHashMap<String, MediaStreamTrack>()

    fun track(sourceId: String): MediaStreamTrack? = tracks[sourceId]

    suspend fun set(sourceId: String, track: MediaStreamTrack?) = mutex.withLock {
        require(!sourceId.startsWith(BUILT_IN_SOURCE_PREFIX)) {
            "Source ids that start with $BUILT_IN_SOURCE_PREFIX belong to the built-in devices"
        }
        if (!isOpen()) return
        if (track == null) {
            if (tracks.remove(sourceId) == null) return
            sources.remove(sourceId)
            return
        }
        if (tracks[sourceId] === track) return
        val (kind, type) = customKindAndType(track)
        sources.set(sourceId, track, kind, type, captureGeneration())
        tracks[sourceId] = track
    }

    fun close() {
        tracks.clear()
    }
}

/** Audio and video tracks are different kinds in the core. Anything else cannot be published. */
internal fun customKindAndType(track: MediaStreamTrack): Pair<CoreTrackKind, CoreTrackType> = when (track) {
    is AudioTrack -> CoreTrackKind.AUDIO to CoreTrackType.CUSTOM_AUDIO
    is VideoTrack -> CoreTrackKind.VIDEO to CoreTrackType.CUSTOM_VIDEO
    else -> throw IllegalArgumentException("A custom source must be an AudioTrack or a VideoTrack")
}
