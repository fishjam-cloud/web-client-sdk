package io.fishjam.android.client

import android.util.Log
import androidx.annotation.RestrictTo

/**
 * Fishjam SDK logs. Nothing is written unless [enabled] is true.
 * The last [FishjamClient], [LivestreamViewer], or [LivestreamStreamer] created sets it.
 * Visible to `client-voip`, not to apps.
 */
@RestrictTo(RestrictTo.Scope.LIBRARY_GROUP)
object FishjamLog {
    @Volatile
    var enabled: Boolean = false

    private val lock = Any()
    private var recorded: MutableList<String>? = null

    fun d(tag: String, message: String, error: Throwable? = null) = write(Log.DEBUG, tag, message, error)

    fun i(tag: String, message: String, error: Throwable? = null) = write(Log.INFO, tag, message, error)

    fun w(tag: String, message: String, error: Throwable? = null) = write(Log.WARN, tag, message, error)

    fun e(tag: String, message: String, error: Throwable? = null) = write(Log.ERROR, tag, message, error)

    /** Test hook. While set, lines are stored here instead of Logcat. */
    internal fun startRecording(): MutableList<String> {
        val lines = mutableListOf<String>()
        synchronized(lock) { recorded = lines }
        return lines
    }

    internal fun stopRecording() {
        synchronized(lock) { recorded = null }
    }

    private fun write(priority: Int, tag: String, message: String, error: Throwable?) {
        if (!enabled) return
        val captured = synchronized(lock) { recorded }
        if (captured != null) {
            synchronized(captured) {
                captured.add("$priority $tag $message")
            }
            return
        }
        if (error == null) {
            Log.println(priority, tag, message)
        } else {
            when (priority) {
                Log.DEBUG -> Log.d(tag, message, error)
                Log.INFO -> Log.i(tag, message, error)
                Log.WARN -> Log.w(tag, message, error)
                else -> Log.e(tag, message, error)
            }
        }
    }
}
