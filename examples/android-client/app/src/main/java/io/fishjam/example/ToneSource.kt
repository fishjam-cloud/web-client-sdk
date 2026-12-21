package io.fishjam.example

import io.fishjam.android.client.CustomAudioTrack
import kotlin.math.PI
import kotlin.math.sin

/** Pushes a 440 Hz sine into [track] in real time: 20 ms chunks at 48 kHz, mono. */
class ToneSource(private val track: CustomAudioTrack) {
    @Volatile
    private var running = false
    private var thread: Thread? = null

    fun start() {
        if (running) return
        running = true
        thread = Thread({ run() }, "fishjam-tone").also { it.start() }
    }

    suspend fun stop() {
        if (!running) return
        running = false
        thread?.join()
        thread = null
        track.stop()
    }

    private fun run() {
        var phase = 0.0
        var deadline = System.nanoTime()
        while (running) {
            val chunk = FloatArray(FRAMES_PER_CHUNK)
            for (frame in 0 until FRAMES_PER_CHUNK) {
                chunk[frame] = (AMPLITUDE * sin(phase)).toFloat()
                phase += 2.0 * PI * FREQUENCY_HZ / SAMPLE_RATE_HZ
            }
            track.pushAudioSamples(chunk)
            deadline += CHUNK_NS
            val wait = deadline - System.nanoTime()
            if (wait > 0) Thread.sleep(wait / 1_000_000, (wait % 1_000_000).toInt())
        }
    }

    companion object {
        const val SAMPLE_RATE_HZ = 48_000
        private const val FREQUENCY_HZ = 440.0
        private const val AMPLITUDE = 0.3
        private const val FRAMES_PER_CHUNK = SAMPLE_RATE_HZ / 50
        private const val CHUNK_NS = 20_000_000L
    }
}
