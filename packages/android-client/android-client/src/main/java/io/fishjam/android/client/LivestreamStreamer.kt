package io.fishjam.android.client

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.webrtc.AudioTrack
import org.webrtc.PeerConnection
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.SessionDescription
import org.webrtc.VideoTrack

private const val PUBLISH_ICE_GATHERING_TIMEOUT_MS = 3_000L
private const val NEGOTIATION_CLOSE_WAIT_MS = 2_000L
private const val STREAMER_TAG = "FishjamLivestream"
private const val DISCONNECTED_WHILE_CONNECTING = "The livestream was disconnected while connecting."

/**
 * Publishes a WHIP livestream from tracks created by [client], independent of any room connection.
 *
 * Start the camera or microphone on [client], then call [connect] with those tracks and a streamer token.
 * At least one of [video] or [audio] is required. Calling [connect] again starts a new stream and viewers
 * disconnect. Use [replaceVideoTrack] to switch the video of the live stream. If the connection drops
 * after it was established, the streamer disconnects. [disconnect] does not stop the camera or microphone:
 * [client] owns those tracks.
 */
class LivestreamStreamer(
    private val client: FishjamClient,
    debug: Boolean = false
) : AutoCloseable {
    init {
        FishjamLog.enabled = debug
    }

    private val whipUrl = livestreamWhipUrl(client.fishjamId)
    private val signaling = WebRtcHttpSignaling(errorForStatus = ::livestreamPublishErrorForStatus)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val connectLock = Mutex()
    private val lock = Any()
    private val closed = AtomicBoolean(false)
    private var session: Session? = null
    private var lastStop: Job? = null

    private val _isConnected = MutableStateFlow(false)

    /** `true` while the peer connection is connected. */
    val isConnected: StateFlow<Boolean> = _isConnected.asStateFlow()

    private val _error = MutableStateFlow<LivestreamError?>(null)

    /**
     * The error of the last [connect], or [LivestreamError.ConnectionLost] when a drop ended the stream.
     * `null` after a connect that succeeded. Cleared when the next [connect] starts.
     */
    val error: StateFlow<LivestreamError?> = _error.asStateFlow()

    /**
     * Starts publishing and returns once the server has accepted the offer. Any stream published before is
     * disconnected first. [url] replaces the WHIP endpoint of [client].
     *
     * Throws [IllegalArgumentException] when both [video] and [audio] are null.
     * Throws [LivestreamException] and also publishes it in [error]. A [disconnect] during connecting
     * cancels the call with a [CancellationException].
     */
    suspend fun connect(video: VideoTrack? = null, audio: AudioTrack? = null, token: String, url: String? = null) {
        if (video == null && audio == null) {
            throw IllegalArgumentException(
                "To publish a livestream with WHIP, you need to supply at least one video or audio track."
            )
        }
        connectLock.withLock {
            check(!closed.get()) { "The LivestreamStreamer is closed." }
            stopCurrent()
            _error.value = null
            val target = openSession(token)
            try {
                negotiate(target, url ?: whipUrl, video, audio)
                target.established = true
                client.livestreamConnected()
                if (target.stopped.get()) client.livestreamEnded()
            } catch (error: TimeoutCancellationException) {
                fail(target, LivestreamException(LivestreamError.UnknownError, cause = error))
            } catch (error: CancellationException) {
                stop(target)
                throw error
            } catch (error: LivestreamException) {
                fail(target, error)
            } catch (error: Exception) {
                fail(target, LivestreamException(LivestreamError.UnknownError, cause = error))
            }
        }
    }

    /** Stops publishing. Does nothing when nothing is publishing. The tracks keep running. */
    fun disconnect() {
        stopCurrent()
    }

    /**
     * Switches the video of the live stream. Viewers stay connected. `null` pauses the video.
     * Does nothing when the streamer is not connected.
     *
     * Throws [IllegalStateException] when this stream started without video. WHIP cannot add a track
     * without a new negotiation.
     */
    fun replaceVideoTrack(track: VideoTrack?) {
        val sender =
            synchronized(lock) {
                val current = session ?: return
                if (!_isConnected.value) return
                current.videoSender
            } ?: throw IllegalStateException(
                "This livestream started without video. WHIP cannot add a track without a new negotiation."
            )
        sender.setTrack(track, false)
    }

    /** WebRTC stats of the connection. Empty when not connected. */
    suspend fun getStatistics(): List<RtcStats> {
        val connection = synchronized(lock) { session?.connection } ?: return emptyList()
        return suspendCancellableCoroutine { continuation ->
            try {
                connection.getStats { report ->
                    if (continuation.isActive) continuation.resume(report.toRtcStats())
                }
            } catch (error: RuntimeException) {
                FishjamLog.e(STREAMER_TAG, "getStats failed", error)
                if (continuation.isActive) continuation.resume(emptyList())
            }
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        val current = synchronized(lock) { session }
        stopCurrent()
        // MediaSession.close() waits the same amount of time. Negotiate disposes on the way out,
        // so the caller's client.close() is not disposing tracks a live connection is still sending.
        current?.negotiationDone?.await(NEGOTIATION_CLOSE_WAIT_MS, TimeUnit.MILLISECONDS)
        val previousStop = synchronized(lock) { lastStop }
        scope.launch {
            previousStop?.join()
            scope.cancel()
        }
    }

    private fun log(message: String) {
        FishjamLog.d(STREAMER_TAG, message)
    }

    private suspend fun openSession(token: String): Session {
        val factory = client.peerConnectionFactory()
        val target = Session(token)
        val config =
            PeerConnection.RTCConfiguration(emptyList()).apply {
                bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            }
        val connection =
            factory.createPeerConnection(config, target.observer)
                ?: throw LivestreamException(LivestreamError.UnknownError)
        target.connection = connection
        synchronized(lock) {
            target.negotiating = true
            session = target
        }
        return target
    }

    private suspend fun negotiate(target: Session, url: String, video: VideoTrack?, audio: AudioTrack?) {
        // Runs off the caller's thread so close() can wait for it without blocking the resume.
        withContext(Dispatchers.IO) {
            try {
                val connection = checkNotNull(target.connection)
                val sendOnly =
                    RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY)
                if (video != null) target.videoSender = connection.addTransceiver(video, sendOnly).sender
                if (audio != null) connection.addTransceiver(audio, sendOnly)

                connection.setLocalDescriptionAwait(connection.createOfferAwait())
                if (connection.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE) {
                    target.gathered.complete(Unit)
                }
                val completed = withTimeoutOrNull(PUBLISH_ICE_GATHERING_TIMEOUT_MS) { target.gathered.await() }
                if (target.stopped.get()) throw CancellationException(DISCONNECTED_WHILE_CONNECTING)
                if (completed == null) {
                    log("ICE gathering did not finish in time; sending the candidates found so far")
                }
                val offer =
                    connection.localDescription?.description
                        ?: throw LivestreamException(LivestreamError.UnknownError)

                val answer = signaling.postOffer(url, target.token, offer)
                val deleteNow = target.resources.publishOrTake(answer.resource)
                if (target.stopped.get()) {
                    deleteInBackground(deleteNow, target.token)
                    throw CancellationException(DISCONNECTED_WHILE_CONNECTING)
                }
                connection.setRemoteDescriptionAwait(
                    SessionDescription(SessionDescription.Type.ANSWER, answer.sdp)
                )
                if (target.stopped.get()) throw CancellationException(DISCONNECTED_WHILE_CONNECTING)
            } finally {
                releaseNegotiation(target)
            }
        }
    }

    /** A [disconnect] while connecting is not an error: it cancels the call instead. */
    private fun fail(target: Session, error: LivestreamException): Nothing {
        val stoppedByCaller = target.stopped.get()
        stop(target)
        if (stoppedByCaller) throw CancellationException(DISCONNECTED_WHILE_CONNECTING)
        _error.value = error.error
        throw error
    }

    private fun stopCurrent() {
        val target = synchronized(lock) { session } ?: return
        stop(target)
    }

    private fun stop(target: Session): Boolean {
        if (!target.stopped.compareAndSet(false, true)) return false
        synchronized(lock) {
            if (session === target) {
                session = null
                _isConnected.value = false
            }
        }
        target.gathered.complete(Unit)
        val endStream = target.established
        val resource = target.resources.markStoppedAndTake()
        // Close before returning so the caller can dispose the tracks. Dispose now only when
        // negotiate() is not using the connection; otherwise it disposes as it exits.
        target.connection?.close()
        val disposeNow =
            synchronized(lock) {
                target.connectionClosed = true
                val dispose = !target.negotiating && !target.disposed
                if (dispose) target.disposed = true
                dispose
            }
        if (disposeNow) {
            target.connection?.dispose()
            target.negotiationDone.countDown()
        }
        deleteInBackground(resource, target.token)
        if (endStream) client.livestreamEnded()
        return true
    }

    private fun releaseNegotiation(target: Session) {
        val disposeNow =
            synchronized(lock) {
                target.negotiating = false
                val dispose = target.stopped.get() && target.connectionClosed && !target.disposed
                if (dispose) target.disposed = true
                dispose
            }
        try {
            if (disposeNow) target.connection?.dispose()
        } finally {
            target.negotiationDone.countDown()
        }
    }

    private fun deleteInBackground(resource: String?, token: String) {
        if (resource == null) return
        val job = scope.launch { signaling.delete(resource, token) }
        synchronized(lock) { lastStop = job }
    }

    private inner class Session(val token: String) {
        val gathered = CompletableDeferred<Unit>()
        val stopped = AtomicBoolean(false)
        val resources = LivestreamPublishResources()
        val negotiationDone = CountDownLatch(1)

        @Volatile
        var established = false
        var negotiating = false
        var disposed = false
        var connectionClosed = false

        @Volatile
        var connection: PeerConnection? = null

        @Volatile
        var videoSender: RtpSender? = null

        @Volatile
        private var wasConnected = false

        val observer =
            object : PeerConnection.Observer {
                override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit

                override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit

                override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit

                override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
                    if (state == PeerConnection.IceGatheringState.COMPLETE) gathered.complete(Unit)
                }

                override fun onIceCandidate(candidate: org.webrtc.IceCandidate?) = Unit

                override fun onIceCandidatesRemoved(candidates: Array<out org.webrtc.IceCandidate>) = Unit

                override fun onAddStream(stream: org.webrtc.MediaStream) = Unit

                override fun onRemoveStream(stream: org.webrtc.MediaStream) = Unit

                override fun onDataChannel(channel: org.webrtc.DataChannel) = Unit

                override fun onRenegotiationNeeded() = Unit

                override fun onTrack(transceiver: RtpTransceiver) = Unit

                override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                    if (stopped.get()) return
                    log("Peer connection state: $state")
                    val connected = isLivestreamConnected(state)
                    val dropped = wasConnected && !connected
                    wasConnected = connected
                    if (dropped) {
                        if (stop(this@Session)) _error.value = LivestreamError.ConnectionLost
                        return
                    }
                    synchronized(lock) { if (session === this@Session) _isConnected.value = connected }
                }
            }
    }
}

/**
 * One WHIP resource is deleted by either [markStoppedAndTake] or [publishOrTake], never both.
 * [publishOrTake] returns the resource when the session is already stopped, so the caller deletes it.
 */
internal class LivestreamPublishResources {
    private val lock = Any()
    private var held: String? = null
    private var stopped = false

    fun markStoppedAndTake(): String? = synchronized(lock) {
        stopped = true
        val current = held
        held = null
        current
    }

    fun publishOrTake(resource: String?): String? = synchronized(lock) {
        if (stopped) {
            resource
        } else {
            held = resource
            null
        }
    }
}
