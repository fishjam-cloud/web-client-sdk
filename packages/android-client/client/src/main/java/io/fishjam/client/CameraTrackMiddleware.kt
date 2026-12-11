package io.fishjam.client

import android.util.Log

/** The track a middleware made for one input, and the cleanup for it. */
internal class MiddlewareOutput<T : Any>(val track: T, val onClear: (() -> Unit)?)

/**
 * Runs the camera middleware and keeps the output it made, so the output can be swapped and cleaned up.
 * Like [CameraController], it is used on the main thread only.
 *
 * A request replaced while its middleware is still running is cleaned up when that middleware finishes.
 * [T] is the track type, so tests can use fakes.
 */
internal class CameraTrackMiddleware<T : Any> {
    private var running: MiddlewareOutput<T>? = null
    private var latest: Any? = null

    /**
     * Applies [next] to [raw], the open camera track, and gives [publish] the track to send.
     * [publish] finishes before the old output is cleared, so the room keeps sending a track.
     * With no [raw], the camera is off: only the old output is cleared.
     * Throws when [next] throws. The old output keeps running then.
     */
    suspend fun update(next: (suspend (T) -> MiddlewareOutput<T>)?, raw: T?, publish: suspend (T) -> Unit) {
        val request = Any()
        latest = request
        if (raw == null) {
            clearRunning()
            return
        }
        val output = next?.invoke(raw)
        if (latest !== request) {
            clear(output)
            return
        }
        publish(output?.track ?: raw)
        val previous = running
        running = output
        clear(previous)
    }

    /** The camera stopped or the client closed. Clears the running output and drops requests still in progress. */
    fun release() {
        latest = null
        clearRunning()
    }

    private fun clearRunning() {
        val old = running ?: return
        running = null
        clear(old)
    }

    private fun clear(output: MiddlewareOutput<T>?) {
        val onClear = output?.onClear ?: return
        try {
            onClear()
        } catch (error: Exception) {
            Log.w(TAG, "Camera middleware cleanup failed", error)
        }
    }

    private companion object {
        const val TAG = "FishjamClient"
    }
}
