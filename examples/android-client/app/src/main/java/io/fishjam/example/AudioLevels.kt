package io.fishjam.example

import android.os.Handler
import android.os.Looper
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import io.fishjam.android.client.PeerWithTracks
import io.fishjam.android.client.Track
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.log10
import kotlin.math.sqrt
import org.webrtc.AudioTrack
import org.webrtc.AudioTrackSink

/** The loudness of one remote audio track over its last 100 ms. */
data class AudioLevel(
    val leftDbfs: Double,
    val rightDbfs: Double,
    val sampleRate: Int,
    val channels: Int,
    val updates: Int
) {
    /** For example `L -13 dBFS  R -90 dBFS  48000 Hz  2 ch  updates 42`. */
    fun text(): String = "L %.0f dBFS  R %.0f dBFS  %d Hz  %d ch  updates %d".format(
        leftDbfs,
        rightDbfs,
        sampleRate,
        channels,
        updates
    )
}

/**
 * Measures the loudness of the remote audio tracks, microphone and custom audio, by room track id.
 * It reads the audio that WebRTC decodes for each track, so it needs nothing from the SDK.
 * The audio arrives on a WebRTC thread. The levels are updated on the main thread.
 */
class AudioLevels {
    val levels = mutableStateMapOf<String, AudioLevel>()
    private val main = Handler(Looper.getMainLooper())
    private val running = HashMap<String, Pair<AudioTrack, LevelSink>>()

    /** Measures every audio track of [peers] and stops measuring the others. Call it on the main thread. */
    fun listenTo(peers: List<PeerWithTracks>) {
        val wanted =
            peers
                .flatMap { listOfNotNull(it.microphoneTrack) + it.customAudioTracks }
                .mapNotNull { track -> track.audioTrack?.let { audio -> track.trackId to audio } }
                .toMap()
        running.keys.filter { it !in wanted }.forEach { stop(it) }
        wanted.forEach { (trackId, audio) -> if (trackId !in running) start(trackId, audio) }
    }

    fun stopAll() {
        running.keys.toList().forEach { stop(it) }
    }

    private fun start(trackId: String, audio: AudioTrack) {
        val sink = LevelSink { level -> main.post { if (trackId in running) levels[trackId] = level } }
        running[trackId] = audio to sink
        audio.addSink(sink)
    }

    private fun stop(trackId: String) {
        running.remove(trackId)?.let { (audio, sink) -> runCatching { audio.removeSink(sink) } }
        levels.remove(trackId)
    }
}

/** Adds up the squares of the 16-bit samples WebRTC hands over, and reports once for each 100 ms. */
private class LevelSink(private val report: (AudioLevel) -> Unit) : AudioTrackSink {
    private var sumLeft = 0.0
    private var sumRight = 0.0
    private var frames = 0
    private var updates = 0

    override fun onData(
        audioData: ByteBuffer,
        bitsPerSample: Int,
        sampleRate: Int,
        numberOfChannels: Int,
        numberOfFrames: Int,
        absoluteCaptureTimestampMs: Long
    ) {
        if (bitsPerSample != 16 || sampleRate <= 0 || numberOfChannels <= 0 || numberOfFrames <= 0) return
        val samples = audioData.duplicate().order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        val available = minOf(numberOfFrames, samples.remaining() / numberOfChannels)
        for (frame in 0 until available) {
            val left = samples.get(frame * numberOfChannels) / FULL_SCALE
            val right = if (numberOfChannels > 1) samples.get(frame * numberOfChannels + 1) / FULL_SCALE else left
            sumLeft += left * left
            sumRight += right * right
        }
        frames += available
        if (frames < sampleRate / REPORTS_PER_SECOND) return
        updates++
        report(AudioLevel(dbfs(sumLeft, frames), dbfs(sumRight, frames), sampleRate, numberOfChannels, updates))
        sumLeft = 0.0
        sumRight = 0.0
        frames = 0
    }

    private fun dbfs(sumOfSquares: Double, count: Int): Double {
        val rms = if (count == 0) 0.0 else sqrt(sumOfSquares / count)
        return if (rms <= MIN_RMS) FLOOR_DBFS else maxOf(FLOOR_DBFS, 20 * log10(rms))
    }

    private companion object {
        const val FULL_SCALE = 32768.0
        const val REPORTS_PER_SECOND = 10
        const val FLOOR_DBFS = -90.0
        const val MIN_RMS = 3.2e-5
    }
}

/** One line for each audio track of [peer]: its microphone, then its custom audio tracks. */
@Composable
fun AudioLevelLines(audioLevels: AudioLevels, peer: PeerWithTracks) {
    peer.microphoneTrack?.let { AudioLevelLine("Microphone", it, audioLevels, "microphone-level") }
    peer.customAudioTracks.forEach { AudioLevelLine("Custom audio", it, audioLevels, "custom-audio-level") }
}

@Composable
private fun AudioLevelLine(name: String, track: Track, audioLevels: AudioLevels, tag: String) {
    Text(
        text = "$name: ${audioLevels.levels[track.trackId]?.text() ?: "no audio yet"}",
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.testTag(tag)
    )
}
