package io.fishjam.android.client

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.runBlocking
import org.webrtc.AudioTrack
import org.webrtc.ExternalAudioSource
import uniffi.fishjam_core.CoreAudioException
import uniffi.fishjam_core.CoreAudioFrameScheduler
import uniffi.fishjam_core.CoreAudioFrameSink
import uniffi.fishjam_core.coreAudioValidateTrackConfig

/**
 * A custom audio track the app fills with raw PCM audio. It does not use the microphone and does not
 * need the microphone permission.
 *
 * Publish [track] with `FishjamClient.setCustomSource`.
 */
class CustomAudioTrack internal constructor(
    val track: AudioTrack,
    private val source: ExternalAudioSource,
    private val scheduler: CoreAudioFrameScheduler,
    private val onStopped: suspend (AudioTrack) -> Unit
) {
    @Volatile
    private var stopped = false

    /**
     * Sends [samples], one value per channel per instant, channels interleaved. Values are in the range
     * -1 to 1 and are clamped to it.
     *
     * The chunk can have any size. The SDK sends the audio in real time, in 10 ms steps. When you push
     * less than that, the gap plays as silence. A stereo push with an odd number of values drops the last value.
     * Pushes after [stop] are dropped.
     */
    fun pushAudioSamples(samples: FloatArray) {
        if (stopped) return
        push { scheduler.pushF32le(floatSamplesToBytes(samples)) }
    }

    /** Same as the [FloatArray] version, with 16-bit integer samples (-32768 to 32767). */
    fun pushAudioSamples(samples: ShortArray) {
        if (stopped) return
        push { scheduler.pushS16le(shortSamplesToBytes(samples)) }
    }

    /**
     * Ends this track for good. Audio stops, and the track cannot be restarted.
     * To send again, create a new track.
     * Unpublish it first with `setCustomSource(sourceId, null)`, then stop it.
     */
    suspend fun stop() {
        if (stopped) return
        stopped = true
        // The scheduler waits for its thread, so no frame reaches the source after this.
        scheduler.stop()
        runCatching { track.setEnabled(false) }
        runCatching { source.dispose() }
        // The session stored the WebRTC id at registration, so dropping the track is safe after dispose.
        onStopped(track)
        runCatching { track.dispose() }
        runCatching { scheduler.close() }
    }

    private inline fun push(action: () -> Unit) {
        try {
            action()
        } catch (_: IllegalStateException) {
            // A stop on another thread closed the scheduler between the check and the call.
        }
    }
}

/** Passes each 10 ms frame from the core to the WebRTC source, in one reused direct buffer. */
internal class ExternalAudioFrameSink(private val source: ExternalAudioSource) : CoreAudioFrameSink {
    private var buffer: ByteBuffer? = null

    override fun onFrame(bytes: ByteArray, frames: UInt) {
        var target = buffer
        if (target == null || target.capacity() != bytes.size) {
            target = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.LITTLE_ENDIAN)
            buffer = target
        }
        target.clear()
        target.put(bytes)
        target.position(0)
        source.pushAudioFrame(target, frames.toInt())
    }
}

internal class CustomAudioFactory(private val session: MediaSession) {
    private val tracks = mutableListOf<CustomAudioTrack>()

    suspend fun create(sampleRateHz: Int, channelCount: Int, maxBufferedDurationMs: Int): CustomAudioTrack {
        requireValidAudioConfig(sampleRateHz, channelCount, maxBufferedDurationMs)
        val (source, track) = session.createCustomAudioTrack(sampleRateHz, channelCount)
        val scheduler =
            try {
                CoreAudioFrameScheduler(
                    sampleRateHz.toUInt(),
                    channelCount.toUInt(),
                    maxBufferedDurationMs.toUInt(),
                    ExternalAudioFrameSink(source)
                )
            } catch (error: Throwable) {
                session.unregisterCustomTrack(track)
                runCatching { source.dispose() }
                runCatching { track.dispose() }
                throw error
            }
        scheduler.start()
        val created = CustomAudioTrack(track, source, scheduler) { stopped -> session.unregisterCustomTrack(stopped) }
        synchronized(tracks) { tracks += created }
        return created
    }

    fun close() {
        val open = synchronized(tracks) { tracks.toList().also { tracks.clear() } }
        runBlocking { open.forEach { track -> runCatching { track.stop() } } }
    }
}

/**
 * The checks and messages come from the core, so Android and iOS match. Throws [IllegalArgumentException].
 * A negative number becomes 0, which the core refuses too.
 */
internal fun requireValidAudioConfig(sampleRateHz: Int, channelCount: Int, maxBufferedDurationMs: Int) {
    try {
        coreAudioValidateTrackConfig(
            sampleRateHz.coerceAtLeast(0).toUInt(),
            channelCount.coerceAtLeast(0).toUInt(),
            maxBufferedDurationMs.coerceAtLeast(0).toUInt()
        )
    } catch (error: CoreAudioException) {
        throw IllegalArgumentException(error.detailText, error)
    }
}

internal val CoreAudioException.detailText: String
    get() =
        when (this) {
            is CoreAudioException.InvalidConfig -> detail
        }
