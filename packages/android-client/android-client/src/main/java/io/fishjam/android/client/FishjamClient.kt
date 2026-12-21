package io.fishjam.android.client

import android.Manifest
import android.content.Context
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import org.webrtc.AudioTrack
import org.webrtc.MediaStreamTrack
import org.webrtc.VideoTrack
import uniffi.fishjam_core.CoreBandwidthErrorReason
import uniffi.fishjam_core.CoreClientConfig
import uniffi.fishjam_core.CoreEvent
import uniffi.fishjam_core.CoreEventListener
import uniffi.fishjam_core.CoreException
import uniffi.fishjam_core.CoreTrackKind
import uniffi.fishjam_core.CoreTrackType
import uniffi.fishjam_core.FishjamCoreClient
import uniffi.fishjam_core.decodeDataMessage
import uniffi.fishjam_core.installLogger

/**
 * Connects to one Fishjam room, publishes local media, and exposes the room to the app.
 *
 * @param reconnect How to reconnect after the connection to the room is lost.
 * Reconnection is on by default; pass `ReconnectConfig(enabled = false)` to turn it off.
 */
class FishjamClient(
    context: Context,
    internal val fishjamId: String,
    debug: Boolean = false,
    reconnect: ReconnectConfig = ReconnectConfig(),
    private val bandwidthLimits: BandwidthLimits = BandwidthLimits(),
    private val videoConfig: VideoConfig = VideoConfig.Simulcast()
) : AutoCloseable {
    private val appContext = context.applicationContext

    /**
     * When set, [joinRoom] starts this foreground service while the app is still visible,
     * and a connected livestream starts it too.
     * The client stops it when neither a room nor a livestream is active, and in [close].
     * A reconnect does not start it again.
     * Leave this unset for a VoIP call, which runs its own phone-call service.
     * [ForegroundService.start] and [ForegroundService.stop] stay available for screen sharing
     * and for starting the service yourself.
     */
    var foregroundServiceConfig: ForegroundServiceConfig? = null

    private val foregroundServiceStarted = AtomicBoolean(false)
    private val livestreamActive = AtomicBoolean(false)
    private val livestreamEpoch = AtomicInteger(0)
    private val _peerStatus = MutableStateFlow<PeerStatus>(PeerStatus.Idle)

    /** Idle, connecting, connected, or the error that stopped the join. */
    val peerStatus: StateFlow<PeerStatus> = _peerStatus.asStateFlow()

    private val _reconnectionStatus = MutableStateFlow(ReconnectionStatus.Idle)

    /** Current reconnection status: idle, reconnecting, or the error that ended reconnection. */
    val reconnectionStatus: StateFlow<ReconnectionStatus> = _reconnectionStatus.asStateFlow()

    private val _roomState = MutableStateFlow(RoomState.Empty)

    /**
     * Local peer and remote peers. Before join and after [leaveRoom], only the camera preview while the camera is on.
     */
    val roomState: StateFlow<RoomState> = _roomState.asStateFlow()

    /** `true` while the camera is started, including before the peer is connected. */
    val isCameraOn: StateFlow<Boolean> get() = camera.isOn

    /** The camera in use, or null when the camera is off. */
    val currentCamera: StateFlow<CameraDevice?> get() = camera.currentCamera

    /** The middleware applied to the camera track, or null. */
    val currentCameraMiddleware: StateFlow<TrackMiddleware?> get() = camera.middleware

    /** `true` while the microphone is started. */
    val isMicrophoneOn: StateFlow<Boolean> get() = microphone.isOn

    /** `true` while screen sharing is started. */
    val isScreenSharing: StateFlow<Boolean> get() = screenShare.isOn

    /** The last camera failure. Cleared by the next successful start. */
    val cameraDeviceError: StateFlow<DeviceError?> get() = camera.error

    /** The last microphone failure. Cleared by the next successful start. */
    val microphoneDeviceError: StateFlow<DeviceError?> get() = microphone.error

    /** The last screen-share failure. Cleared by the next successful start. */
    val screenShareError: StateFlow<DeviceError?> get() = screenShare.error

    private val audioOutput = AudioOutputManager(appContext)

    /** The audio output the system is using, or null before one is chosen. */
    val currentAudioOutput: StateFlow<AudioDevice?> = audioOutput.currentAudioOutput

    /** Outputs the app can pass to [selectAudioOutput]. */
    val availableAudioOutputs: StateFlow<List<AudioDevice>> = audioOutput.availableAudioOutputs

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    /** Peer id to speaking. Remote peers follow the server. The local peer follows the microphone level. */
    val voiceActivity: StateFlow<Map<String, Boolean>> =
        _roomState.map(::voiceActivityOf).stateIn(scope, SharingStarted.Eagerly, emptyMap())

    private var localVad = VadStatus.Silence
    private val closed = AtomicBoolean(false)
    private val audioOnly = AtomicBoolean(false)
    private val joinLock = Any()
    private var joinResult: CompletableDeferred<Unit>? = null
    private val eventHub = EventHub()
    private val eventMapper = FishjamEventMapper()
    private val liveLocalTracks = LinkedHashMap<String, String>()

    /**
     * Every connection, auth, reconnection, peer, track and local-track event, in order.
     * A collector sees the events from the moment it starts collecting.
     * It keeps the newest 1024 events when it is slow.
     */
    val events: SharedFlow<FishjamEvent> = eventHub.events

    private val dataChannels =
        DataChannels(
            encode = { payload -> activeCore?.encodeDataMessage(payload) ?: payload },
            decode = ::decodeDataMessage,
            deliver = { block ->
                scope.launch {
                    if (!closed.get()) block()
                }
            }
        )

    /** `true` when both the reliable and the lossy data channel are open. */
    val dataChannelReady: StateFlow<Boolean> = dataChannels.ready

    /** `true` while [initializeDataChannel] is setting up the channels. */
    val dataChannelLoading: StateFlow<Boolean> = dataChannels.loading

    /** The last data channel setup or publish error. Cleared by the next [initializeDataChannel]. */
    val dataChannelError: StateFlow<Throwable?> = dataChannels.error

    private val session =
        MediaSession(
            context = context,
            core = { activeCore },
            onMediaChanged = ::refreshMedia,
            onScreenCaptureStopped = { screenShare.onSystemStopped() },
            dataChannels = dataChannels
        )

    /** Core events waiting for the main thread, in the order the core sent them. */
    private val coreEvents = Channel<CoreEventQueueItem>(Channel.UNLIMITED)

    /** Called by the core on its own thread. It only queues the event, so the core never waits on the app. */
    private val coreListener =
        object : CoreEventListener {
            override fun onEvent(event: CoreEvent) {
                coreEvents.trySend(CoreEventQueueItem.Event(event))
            }
        }

    private val core: FishjamCoreClient

    /** `null` once the client is closed, so late WebRTC callbacks do nothing. */
    private val activeCore: FishjamCoreClient?
        get() = if (closed.get()) null else core

    private val networkMonitor =
        NetworkMonitor(context) { online, networkId ->
            scope.launch {
                if (closed.get()) return@launch
                activeCore?.networkStatusChanged(online, networkId)
            }
        }

    init {
        FishjamLog.enabled = debug
        FishjamLog.i("FISHJAM", "debug logs on")
        installLogger(debug)
        core =
            FishjamCoreClient(
                CoreClientConfig(
                    fishjamId = fishjamId,
                    debug = debug,
                    clientType = "android",
                    reconnectConfig = reconnect.toCore(),
                    bandwidthLimits = bandwidthLimits.toCore(),
                    videoConfig = videoConfig.toCore()
                ),
                coreListener
            )
        networkMonitor.start()
        audioOutput.startObserving()
        // One handler at a time, in order. A handler that suspends, such as binding a track, makes the
        // events behind it wait, so they never run out of order. A barrier runs after the events queued
        // before it, which is how the camera waits until a publish or mute has reached the sender.
        scope.launch(Dispatchers.Main) {
            for (item in coreEvents) {
                when (item) {
                    is CoreEventQueueItem.Event -> if (!closed.get()) dispatch(item.event)
                    is CoreEventQueueItem.Barrier -> item.done.complete(Unit)
                }
            }
        }
    }

    internal suspend fun peerConnectionFactory() = session.peerConnectionFactory()

    /** A livestream finished negotiating. Starts [foregroundServiceConfig] unless it is already running. */
    internal suspend fun livestreamConnected() {
        val epoch = livestreamEpoch.get()
        livestreamActive.set(true)
        if (livestreamEpoch.get() != epoch) {
            livestreamActive.set(false)
            return
        }
        startOwnedForegroundService()
        if (livestreamEpoch.get() != epoch) {
            livestreamActive.set(false)
            stopOwnedForegroundService()
        }
    }

    /** A livestream ended. Stops [foregroundServiceConfig] when no room is active either. */
    internal fun livestreamEnded() {
        livestreamEpoch.incrementAndGet()
        if (!livestreamActive.compareAndSet(true, false)) return
        stopOwnedForegroundService()
    }

    /** WebRTC stats for the connection, or for one track when [trackId] is set. */
    suspend fun getStatistics(trackId: String? = null): List<RtcStats> = session.statistics(trackId)

    /**
     * Local microphone level from 0.0 to 1.0.
     * `null` when the track is unknown, has no sender, or the stats have no audio level.
     */
    suspend fun getLocalTrackAudioLevel(trackId: String): Double? = audioLevel(session.statistics(trackId))

    /**
     * Connects with [peerToken]. Returns when the server accepts the peer.
     * Throws [JoinRoomException] when auth or join fails, or the socket closes first.
     * [peerMetadata] is metadata available to the other peers.
     */
    suspend fun joinRoom(peerToken: String, peerMetadata: JsonObject = JsonObject(emptyMap())) {
        startOwnedForegroundService()
        val waiter = CompletableDeferred<Unit>()
        synchronized(joinLock) { joinResult = waiter }
        try {
            send { it.joinRoom(peerToken, peerMetadata.toString()) }
            waiter.await()
        } catch (error: Throwable) {
            stopOwnedForegroundService()
            throw error
        } finally {
            synchronized(joinLock) {
                if (joinResult === waiter) joinResult = null
            }
        }
    }

    /**
     * Sets the outgoing limit for [trackId].
     * Throws [BandwidthException] when the track is missing, or a layer list is
     * passed for a track that sends one encoding.
     */
    fun setTrackBandwidth(trackId: String, limit: BandwidthLimit) {
        sendBandwidth { it.setTrackBandwidth(trackId, limit.singleKbps, limit.layers) }
        eventHub.emit(FishjamEvent.LocalTrackBandwidthSet(trackId, limit))
    }

    /**
     * Sets one simulcast layer's limit for [trackId].
     * Throws [BandwidthException] when the track is missing or [variant] is not a simulcast layer.
     */
    fun setEncodingBandwidth(trackId: String, variant: Variant, kbps: Int) {
        sendBandwidth { it.setEncodingBandwidth(trackId, variant.toCore(), nonNegativeKbps(kbps)) }
        eventHub.emit(FishjamEvent.LocalTrackEncodingBandwidthSet(trackId, variant, kbps))
    }

    /**
     * Asks the server to send [variant] for the remote track [trackId].
     * A missing track, a track that is not simulcast, or a variant the server
     * is not sending is logged and ignored.
     */
    fun setReceivedQuality(trackId: String, variant: Variant) {
        try {
            send { it.setTargetTrackVariant(trackId, variant.toCore()) }
        } catch (error: IllegalStateException) {
            FishjamLog.w("FishjamClient", "setReceivedQuality ignored: ${error.message}")
        }
    }

    /** Replaces this peer's metadata. Other peers get a peer update when it changed. */
    fun updatePeerMetadata(peerMetadata: JsonObject) {
        send { it.updatePeerMetadata(peerMetadata.toString()) }
        eventHub.emit(FishjamEvent.LocalPeerMetadataChanged(peerMetadata))
    }

    /**
     * Opens the `reliable` (ordered) and `lossy` (unordered, no retransmits) data channels.
     * Messages on them go to every peer in the room. Returns when the channels are ready or setup failed;
     * failures go to [dataChannelError] instead of being thrown. Does nothing while ready or loading.
     * The channels close when the peer leaves, disconnects or reconnects; call this again afterwards.
     */
    suspend fun initializeDataChannel() {
        if (dataChannels.ready.value || dataChannels.loading.value) return
        if (peerStatus.value != PeerStatus.Connected) {
            dataChannels.reportError(IllegalStateException("Peer is not connected"))
            return
        }
        val core = activeCore ?: return
        if (!dataChannels.start()) return
        try {
            core.createDataChannels()
        } catch (error: CoreException) {
            dataChannels.fail(IllegalStateException(error.detail))
            return
        }
        dataChannels.loading.first { loading -> !loading }
    }

    /**
     * Sends [payload] to every other peer, on the reliable channel when [reliable] is `true`,
     * otherwise on the lossy one. When the channel is not open, or the encoded message is over
     * 64 KB (65,536 bytes, including a few bytes of framing), the error goes to [dataChannelError]
     * and the channel stays open.
     */
    fun publishData(payload: ByteArray, reliable: Boolean) {
        try {
            dataChannels.publish(payload, reliable)
        } catch (error: IllegalStateException) {
            dataChannels.reportError(error)
        }
    }

    /**
     * Calls [callback] on the main thread with every payload received on the chosen channel.
     * Works before the channels exist and keeps working after a reconnect. Returns the unsubscribe function.
     */
    fun subscribeData(reliable: Boolean, callback: (ByteArray) -> Unit): () -> Unit =
        dataChannels.subscribe(reliable, callback)

    /**
     * Leaves the room. The camera and microphone stay on and are published again on the next join.
     * Screen share ends. Custom sources stay set and are published again on the next join.
     */
    suspend fun leaveRoom() {
        synchronized(joinLock) {
            joinResult?.cancel()
            joinResult = null
        }
        screenShare.reset()
        liveLocalTrackIds().forEach { trackId -> localTrackRemoved(trackId) }
        session.closeConnection()
        localVoiceActivity.stop()
        resetLocalVad()
        // The camera is still on, so its preview stays in the room state.
        publishRoom(withLocalCamera(RoomState.Empty))
        activeCore?.leaveRoom()
    }

    private val captureGeneration = AtomicInteger(0)

    private val host: DeviceHost = ClientHost()
    private val localSources = LocalSources(LocalSourceCoreAdapter(), LocalSourceSinkAdapter())
    private val customSources =
        CustomSourceController(
            sources = localSources,
            isOpen = { !closed.get() },
            captureGeneration = { captureGeneration.get() }
        )
    private val customVideo = CustomVideoFactory(session)
    private val customAudio = CustomAudioFactory(session)
    private val camera = CameraController(host)
    private val microphone = MicrophoneController(host)
    private val screenShare = ScreenShareController(scope, host)
    private val localVoiceActivity =
        LocalVoiceActivity(
            scope = scope,
            running = { !closed.get() },
            trackId = { publishedMicrophoneTrackId() },
            level = { trackId -> audioLevel(session.statistics(trackId)) },
            onStatus = ::applyLocalVad
        )
    private val initializeLock = Mutex()

    private var devicesInitialized = false

    /**
     * Starts polling the local microphone for speaking state.
     * Off until the app calls this. Calling it again does nothing.
     * Remote speaking state does not depend on this.
     */
    fun startLocalVoiceActivity() {
        localVoiceActivity.start()
    }

    /** Stops local speaking detection and reports silence once. */
    fun stopLocalVoiceActivity() {
        localVoiceActivity.stop()
        resetLocalVad()
    }

    /** Cameras on this device. Call it after the camera permission is granted. */
    fun cameraDevices(): List<CameraDevice> = camera.devices()

    /**
     * Routes call audio to [deviceId] from [availableAudioOutputs].
     * Completes when the system reports that device as current.
     * During a VoIP call, Telecom owns the route: the listed ids are Telecom endpoints,
     * and this request is sent to Telecom instead of `AudioManager`.
     *
     * Throws [AudioOutputException]. The system has 3000 ms to confirm the route.
     * [AudioOutputErrorCode.Superseded] can be ignored: a newer call replaced this one.
     *
     * - [AudioOutputErrorCode.Select] — invalid id, the device is gone, or `AudioManager` failed.
     * - [AudioOutputErrorCode.Superseded] — a newer [selectAudioOutput] started first.
     * - [AudioOutputErrorCode.Timeout] — the route was not confirmed within 3000 ms.
     * - [AudioOutputErrorCode.Cancelled] — observing stopped before the route change finished.
     */
    suspend fun selectAudioOutput(deviceId: String) {
        withContext(Dispatchers.Main.immediate) {
            suspendCancellableCoroutine { continuation ->
                audioOutput.selectAudioOutput(deviceId) { error ->
                    if (!continuation.isActive) return@selectAudioOutput
                    if (error == null) {
                        continuation.resume(Unit)
                    } else {
                        continuation.resumeWithException(error)
                    }
                }
            }
        }
    }

    /**
     * Switches to [deviceId] from [cameraDevices].
     * An open camera stays the same video track, so the room and the published track stay.
     * When the camera is off, it stays off and the next [startCamera] opens [deviceId].
     */
    suspend fun selectCamera(deviceId: String) = camera.select(deviceId)

    /**
     * Sets the middleware that changes the camera track before it is published, or removes it with null.
     * It runs on the open camera now, and on each later start. Setting it again replaces the previous one,
     * and the previous one's [MiddlewareResult.onClear] runs after the new track has replaced the old one
     * in the room, or after the camera is muted.
     * [startCamera] still returns the raw camera track; show `roomState.localPeer.cameraTrack` to preview
     * what is published.
     */
    suspend fun setCameraTrackMiddleware(middleware: TrackMiddleware?) = camera.setMiddleware(middleware)

    /** Starts the camera and returns its video track. Returns the running track when the camera is already on. */
    suspend fun startCamera(): VideoTrack = camera.start()

    /** Stops the camera. Its published track stays in the room, paused, until the next [startCamera]. */
    suspend fun stopCamera() = camera.stop()

    /** Starts the camera when it is off, and stops it when it is on. */
    suspend fun toggleCamera() = camera.toggle()

    /** Checks the camera permission without showing a dialog. */
    fun queryCameraPermission(): PermissionStatus = OsPermissions.query(appContext, Manifest.permission.CAMERA)

    /**
     * Shows the camera permission dialog when the system still allows it.
     * Returns [PermissionStatus.Granted], [PermissionStatus.Denied], or [PermissionStatus.Prompt].
     */
    suspend fun requestCameraPermission(): PermissionStatus =
        OsPermissions.request(appContext, Manifest.permission.CAMERA)

    /** Checks the microphone permission without showing a dialog. */
    fun queryMicrophonePermission(): PermissionStatus =
        OsPermissions.query(appContext, Manifest.permission.RECORD_AUDIO)

    /**
     * Shows the microphone permission dialog when the system still allows it.
     * Returns [PermissionStatus.Granted], [PermissionStatus.Denied], or [PermissionStatus.Prompt].
     */
    suspend fun requestMicrophonePermission(): PermissionStatus =
        OsPermissions.request(appContext, Manifest.permission.RECORD_AUDIO)

    /**
     * Starts the microphone and returns its audio track.
     * Returns the running track when the microphone is already on.
     */
    suspend fun startMicrophone(): AudioTrack = microphone.start()

    /** Stops the microphone. Its published track stays in the room, paused, until the next [startMicrophone]. */
    suspend fun stopMicrophone() = microphone.stop()

    /** Starts the microphone when it is off, and stops it when it is on. */
    suspend fun toggleMicrophone() = microphone.toggle()

    /**
     * Asks for screen capture consent, then returns the screen-share video track.
     * Returns the running track when screen sharing is already on.
     * Start [ForegroundService] with [ForegroundServiceConfig.enableScreenSharing] set first.
     */
    suspend fun startScreenShare(): VideoTrack = screenShare.start()

    /** Stops screen sharing and unpublishes it. */
    suspend fun stopScreenShare() = screenShare.stop()

    /** Starts screen sharing when it is off, and stops it when it is on. */
    suspend fun toggleScreenShare() = screenShare.toggle()

    /**
     * Creates [poolSize] memory slots, each [width] by [height] pixels, that you draw frames into.
     *
     * Use a pool only when you draw each frame yourself (for example a clock or graphics).
     * For frames that already exist, such as from a video file or camera, call [createCustomVideoTrack]
     * with no arguments instead.
     *
     * Pass the pool to [createCustomVideoTrack]. Draw into `pool.buffers[i].buffer`, then call
     * [PooledVideoTrack.pushFrame] with index `i`. Use 3 slots as a default: while the SDK sends one
     * slot, you can draw into another.
     *
     * Throws [UnsupportedOperationException] before Android 8.
     */
    fun createCustomVideoBufferPool(width: Int, height: Int, poolSize: Int): CustomVideoBufferPool =
        customVideo.createPool(width, height, poolSize)

    /**
     * Creates a video track that you draw into [pool]. Send each frame with [PooledVideoTrack.pushFrame].
     * A pool can be used by only one track.
     * Publish the track with [setCustomSource].
     */
    suspend fun createCustomVideoTrack(pool: CustomVideoBufferPool): PooledVideoTrack = customVideo.createPooled(pool)

    /**
     * Creates a video track for frames that already exist, such as from a video file or camera.
     * Send each frame with [ForwardVideoTrack.forwardFrame].
     * Publish the track with [setCustomSource].
     */
    suspend fun createCustomVideoTrack(): ForwardVideoTrack = customVideo.createForward()

    /**
     * Creates an audio track that you fill with raw PCM audio. It does not use the microphone and does not
     * need the microphone permission.
     *
     * Send audio with [CustomAudioTrack.pushAudioSamples]. Publish the track with [setCustomSource].
     * [sampleRateHz] must be a positive multiple of 100, [channelCount] 1 or 2, and [maxBufferedDurationMs]
     * at least 10. When you push audio faster than real time, the oldest audio beyond
     * [maxBufferedDurationMs] is dropped. Throws [IllegalArgumentException] for other values.
     */
    suspend fun createCustomAudioTrack(
        sampleRateHz: Int = 48_000,
        channelCount: Int = 1,
        maxBufferedDurationMs: Int = 60_000
    ): CustomAudioTrack = customAudio.create(sampleRateHz, channelCount, maxBufferedDurationMs)

    /**
     * Publishes [track] to the room under [sourceId], so other peers see it as a custom video or a custom
     * audio. Pass the track of a [CustomAudioTrack] for audio, or a video track for video. Source ids are
     * shared between audio and video.
     *
     * A custom audio track can be published in an audio-only room. A custom video track cannot.
     *
     * You can call it before or after joining. It publishes once you are connected, and again after a reconnect.
     * Passing null removes the track from the room. It does not stop the track: call
     * [ForwardVideoTrack.stop], [PooledVideoTrack.stop], or [CustomAudioTrack.stop] for that.
     * Setting the same track again does nothing. Calls run one at a time.
     */
    suspend fun setCustomSource(sourceId: String, track: MediaStreamTrack?) = customSources.set(sourceId, track)

    /** The track currently set for [sourceId], or null. */
    fun customSource(sourceId: String): MediaStreamTrack? = customSources.track(sourceId)

    /**
     * Starts the camera and microphone in one call.
     * Shows the permission dialog for each requested device that is not granted yet.
     * A later call returns [InitializeDevicesStatus.AlreadyInitialized].
     */
    suspend fun initializeDevices(enableVideo: Boolean = true, enableAudio: Boolean = true): InitializeDevicesResult =
        initializeLock.withLock {
            if (devicesInitialized) {
                return@withLock InitializeDevicesResult(InitializeDevicesStatus.AlreadyInitialized, null)
            }
            val generation = captureGeneration.get()
            val videoError =
                if (enableVideo) {
                    try {
                        camera.startRequested()
                    } catch (_: TrackTypeError) {
                        null
                    }
                } else {
                    null
                }
            val audioError = if (enableAudio) microphone.startRequested() else null
            val finished = !closed.get() && captureGeneration.get() == generation
            if (!finished) {
                return@withLock interruptedInitializeDevicesResult(enableVideo, enableAudio)
            }
            devicesInitialized = true
            initializeDevicesResult(enableVideo, enableAudio, videoError, audioError)
        }

    private var localCamera: org.webrtc.VideoTrack? = null

    private fun setLocalCamera(track: org.webrtc.VideoTrack?) {
        localCamera = track
        publishRoom(withLocalCamera(_roomState.value))
    }

    /** The microphone track to poll. Null when the peer is not connected, the microphone is off, or it is muted. */
    private fun publishedMicrophoneTrackId(): String? {
        if (_peerStatus.value != PeerStatus.Connected || !microphone.isOn.value) return null
        val track = _roomState.value.localPeer?.microphoneTrack ?: return null
        if (track.metadata?.paused == true) return null
        return track.trackId.takeIf { it.isNotEmpty() }
    }

    private fun publishRoom(room: RoomState) {
        _roomState.value = withLocalMicrophoneVad(room)
    }

    private fun withLocalMicrophoneVad(current: RoomState): RoomState {
        val local = current.localPeer ?: return current
        val updated = local.withMicrophoneVad(localVad)
        return if (updated == local) current else current.copy(localPeer = updated)
    }

    private fun applyLocalVad(status: VadStatus) {
        val unchanged = status == localVad && _roomState.value.localPeer?.microphoneTrack?.vadStatus == status
        if (unchanged) return
        val previous = localVad
        localVad = status
        publishRoom(withLocalCamera(_roomState.value))
        if (previous == status) return
        val peer = _roomState.value.localPeer ?: return
        val trackId = peer.microphoneTrack?.trackId?.takeIf { it.isNotEmpty() } ?: return
        eventHub.emit(FishjamEvent.VoiceActivityChanged(peer.id, trackId, status))
    }

    private fun resetLocalVad() {
        val previous = localVad
        localVad = VadStatus.Silence
        val peer = _roomState.value.localPeer ?: return
        val trackId = peer.microphoneTrack?.trackId?.takeIf { it.isNotEmpty() } ?: return
        if (previous != VadStatus.Silence) {
            eventHub.emit(FishjamEvent.VoiceActivityChanged(peer.id, trackId, VadStatus.Silence))
        }
    }

    private fun withLocalCamera(current: RoomState): RoomState {
        val track = localCamera ?: return withoutLocalCameraPreview(current)
        if (current.localPeer?.cameraTrack?.videoTrack === track) return current
        val existing = current.localPeer?.cameraTrack
        val camera =
            Track(
                trackId = existing?.trackId.orEmpty(),
                metadata = TrackMetadata(type = "camera", paused = false, displayName = null),
                videoTrack = track,
                audioTrack = null,
                simulcastConfig = existing?.simulcastConfig ?: SimulcastConfig.Disabled,
                encoding = existing?.encoding
            )
        val otherTracks = current.localPeer?.tracks?.filter { it.metadata?.type != "camera" } ?: emptyList()
        val local =
            (current.localPeer ?: emptyPeer()).copy(
                cameraTrack = camera,
                tracks = listOf(camera) + otherTracks
            )
        return current.copy(localPeer = local)
    }

    private fun withoutLocalCameraPreview(current: RoomState): RoomState {
        val local = current.localPeer ?: return current
        val camera = local.cameraTrack
        val hasPreview =
            camera?.videoTrack != null ||
                local.tracks.any { track -> track.metadata?.type == "camera" && track.videoTrack != null }
        if (!hasPreview) return current
        return current.copy(
            localPeer = local.copy(
                cameraTrack = camera?.copy(videoTrack = null),
                tracks = local.tracks.map { track ->
                    if (track.metadata?.type == "camera") track.copy(videoTrack = null) else track
                }
            )
        )
    }

    private fun emptyPeer(): PeerWithTracks = PeerWithTracks(
        id = "",
        metadata = null,
        tracks = emptyList(),
        cameraTrack = null,
        microphoneTrack = null,
        screenShareVideoTrack = null,
        screenShareAudioTrack = null,
        customVideoTracks = emptyList(),
        customAudioTracks = emptyList()
    )

    private inner class ClientHost : DeviceHost {
        override val appContext: Context get() = this@FishjamClient.appContext
        override val session: MediaSession get() = this@FishjamClient.session
        override val peerStatus: StateFlow<PeerStatus> get() = _peerStatus

        override fun captureGeneration(): Int = this@FishjamClient.captureGeneration.get()

        override fun isOpen(): Boolean = !closed.get()

        override fun isAudioOnly(): Boolean = this@FishjamClient.audioOnly.get()

        override fun setLocalSource(
            sourceId: String,
            track: org.webrtc.MediaStreamTrack,
            kind: CoreTrackKind,
            type: CoreTrackType,
            generation: Int
        ) = localSources.set(sourceId, track, kind, type, generation)

        override fun muteLocalSource(sourceId: String) = localSources.mute(sourceId)

        override suspend fun awaitCoreEvents() {
            val done = CompletableDeferred<Unit>()
            if (coreEvents.trySend(CoreEventQueueItem.Barrier(done)).isFailure) return
            done.await()
        }

        override fun removeLocalSource(sourceId: String) = localSources.remove(sourceId)

        override fun setLocalCamera(track: org.webrtc.VideoTrack?) = this@FishjamClient.setLocalCamera(track)

        override fun localTracksReplaced(type: CoreTrackType) =
            this@FishjamClient.localTracksReplaced(trackTypeName(type))
    }

    /** Hands source changes to the core. Core errors that the app can act on keep their type. */
    private inner class LocalSourceCoreAdapter : LocalSourceCore {
        override fun setLocalSource(sourceId: String, mediaId: String, kind: CoreTrackKind, type: CoreTrackType) {
            val core = activeCore ?: return
            try {
                core.setLocalSource(sourceId, mediaId, kind, type)
            } catch (error: CoreException) {
                throw exceptionForCallError(error)
            }
        }

        override fun muteLocalSource(sourceId: String) {
            activeCore?.muteLocalSource(sourceId)
        }

        override fun removeLocalSource(sourceId: String) {
            activeCore?.removeLocalSource(sourceId)
        }
    }

    /** Core events about local tracks, turned into WebRTC binds and [FishjamEvent]s. */
    private inner class LocalSourceSinkAdapter : LocalSourceSink {
        override suspend fun bind(trackId: String, track: org.webrtc.MediaStreamTrack, generation: Int) {
            session.bind(trackId, track, generation)
        }

        override suspend fun replace(trackId: String, track: org.webrtc.MediaStreamTrack) {
            session.replaceMedia(trackId, track)
        }

        override suspend fun mute(trackId: String) {
            session.muteMedia(trackId)
        }

        override fun localTrackAdded(trackId: String, type: CoreTrackType) {
            this@FishjamClient.localTrackAdded(trackId, trackTypeName(type))
        }

        override fun localTrackRemoved(trackId: String) = this@FishjamClient.localTrackRemoved(trackId)

        override fun localTrackReplaced(trackId: String) {
            eventHub.emit(FishjamEvent.LocalTrackReplaced(trackId))
        }

        override fun localTrackMuted(trackId: String) {
            eventHub.emit(FishjamEvent.LocalTrackMuted(trackId))
        }

        override fun localTrackUnmuted(trackId: String) {
            eventHub.emit(FishjamEvent.LocalTrackUnmuted(trackId))
        }
    }

    private fun localTrackAdded(trackId: String, type: String) {
        val added = synchronized(liveLocalTracks) { liveLocalTracks.putIfAbsent(trackId, type) == null }
        if (added) eventHub.emit(FishjamEvent.LocalTrackAdded(trackId, type))
    }

    /** Does nothing for an id that is not published, so a track is reported removed once. */
    private fun localTrackRemoved(trackId: String) {
        val removed = synchronized(liveLocalTracks) { liveLocalTracks.remove(trackId) != null }
        if (removed) eventHub.emit(FishjamEvent.LocalTrackRemoved(trackId))
    }

    private fun localTracksReplaced(type: String) {
        val ids = synchronized(liveLocalTracks) { liveLocalTracks.filterValues { it == type }.keys.toList() }
        ids.forEach { trackId -> eventHub.emit(FishjamEvent.LocalTrackReplaced(trackId)) }
    }

    private fun liveLocalTrackIds(): List<String> = synchronized(liveLocalTracks) { liveLocalTracks.keys.toList() }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        livestreamActive.set(false)
        livestreamEpoch.incrementAndGet()
        stopOwnedForegroundService(force = true)
        audioOutput.stopObserving()
        networkMonitor.stop()
        synchronized(joinLock) {
            joinResult?.cancel()
            joinResult = null
        }
        camera.release()
        customSources.close()
        customVideo.close()
        customAudio.close()
        session.close()
        scope.cancel()
        core.close()
    }

    private suspend fun startOwnedForegroundService() {
        val config = foregroundServiceConfig ?: return
        if (foregroundServiceOwnerStep(config, foregroundServiceStarted.get(), joining = true) !=
            ForegroundServiceOwnerStep.Start
        ) {
            return
        }
        ForegroundService.start(appContext, config)
        foregroundServiceStarted.set(true)
    }

    private fun stopOwnedForegroundService(force: Boolean = false) {
        val config = foregroundServiceConfig
        val step =
            foregroundServiceOwnerStep(
                config,
                foregroundServiceStarted.get(),
                status = if (force) PeerStatus.Idle else _peerStatus.value,
                streamActive = !force && livestreamActive.get()
            )
        if (step != ForegroundServiceOwnerStep.Stop) return
        foregroundServiceStarted.set(false)
        ForegroundService.stop(appContext)
    }

    private fun applyCommunicationMode(on: Boolean?) {
        if (on == null) return
        try {
            if (on) audioOutput.enterCommunicationMode() else audioOutput.exitCommunicationMode()
        } catch (error: Exception) {
            FishjamLog.w("FishjamClient", "Audio communication mode not changed", error)
        }
    }

    private suspend fun dispatch(event: CoreEvent) {
        val media = session.mediaSnapshot()
        applyState(event, media)
        eventHub.emit(eventMapper.map(event, media))
    }

    private suspend fun applyState(event: CoreEvent, media: Map<String, org.webrtc.MediaStreamTrack>) {
        peerTrackEventOf(event, media)?.let { peerTrack ->
            publishRoom(withLocalCamera(_roomState.value.applying(peerTrack)))
            return
        }
        when (event) {
            is CoreEvent.Authenticated -> {
                audioOnly.set(event.audioOnly)
            }
            is CoreEvent.PeerStatusChanged -> {
                val update = peerStatusUpdate(event) ?: return
                val modeChange = communicationModeChange(_peerStatus.value, update.peerStatus)
                _peerStatus.value = update.peerStatus
                if (update.peerStatus == PeerStatus.Idle) {
                    audioOnly.set(false)
                }
                if (update.peerStatus == PeerStatus.Idle || update.peerStatus is PeerStatus.Error) {
                    stopOwnedForegroundService()
                }
                if (update.peerStatus != PeerStatus.Connected) {
                    dataChannels.reset()
                }
                applyCommunicationMode(modeChange)
                val waiter = synchronized(joinLock) { joinResult }
                when {
                    update.peerStatus == PeerStatus.Connected -> waiter?.complete(Unit)
                    else -> joinFailure(update)?.let { waiter?.completeExceptionally(it) }
                }
            }
            is CoreEvent.ReconnectionStatusChanged -> {
                reconnectionStatusUpdate(event)?.let { _reconnectionStatus.value = it }
            }
            is CoreEvent.RoomStateChanged -> {
                publishRoom(withLocalCamera(roomStateOf(event.roomState).attach(media)))
            }
            is CoreEvent.VoiceActivityChanged -> {
                publishRoom(
                    _roomState.value.withVoiceActivity(
                        peerId = event.peerId,
                        trackId = event.trackId,
                        status = vadStatusOf(event.vadStatus)
                    )
                )
            }
            is CoreEvent.LocalSourcePublished -> localSources.published(event.mediaId, event.trackId)
            is CoreEvent.LocalSourceReplaced -> localSources.replaced(event.mediaId, event.trackId)
            is CoreEvent.LocalSourceMuted -> localSources.muted(event.trackId)
            is CoreEvent.LocalSourceUnpublished -> localSources.unpublished(event.trackId)
            is CoreEvent.LocalSourceRejected -> localSources.rejected(event.mediaId)
            else -> session.handle(event)
        }
    }

    private fun refreshMedia() {
        scope.launch {
            if (closed.get()) return@launch
            publishRoom(withLocalCamera(_roomState.value.attach(session.mediaSnapshot())))
        }
    }

    /** Runs a core call. A core error becomes an [IllegalStateException] with its text. */
    private fun send(body: (FishjamCoreClient) -> Unit) {
        val core = activeCore ?: return
        try {
            body(core)
        } catch (error: CoreException) {
            throw IllegalStateException(error.detail)
        }
    }

    private fun sendBandwidth(body: (FishjamCoreClient) -> Unit) {
        val core = activeCore ?: return
        try {
            body(core)
        } catch (error: CoreException.Bandwidth) {
            throw BandwidthException(bandwidthReason(error.reason), error.detail)
        } catch (error: CoreException) {
            throw IllegalStateException(error.detail)
        }
    }
}

/** An item in [FishjamClient]'s core event queue: an event from the core, or a waiter behind those events. */
private sealed interface CoreEventQueueItem {
    data class Event(val event: CoreEvent) : CoreEventQueueItem

    class Barrier(val done: CompletableDeferred<Unit>) : CoreEventQueueItem
}

private fun bandwidthReason(reason: CoreBandwidthErrorReason): BandwidthErrorReason = when (reason) {
    CoreBandwidthErrorReason.TRACK_NOT_FOUND -> BandwidthErrorReason.TrackNotFound
    CoreBandwidthErrorReason.SINGLE_LIMIT_EXPECTED -> BandwidthErrorReason.SingleLimitExpected
    CoreBandwidthErrorReason.NOT_A_SIMULCAST_VARIANT -> BandwidthErrorReason.NotASimulcastVariant
}
