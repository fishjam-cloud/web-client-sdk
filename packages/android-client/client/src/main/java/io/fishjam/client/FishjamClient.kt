package io.fishjam.client

import android.Manifest
import android.content.Context
import android.util.Log
import fishjam.sdk.SdkApi
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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

/**
 * @param reconnect How to reconnect after the connection to the room is lost.
 * Reconnection is on by default; pass `ReconnectConfig(enabled = false)` to turn it off.
 */
class FishjamClient(
    context: Context,
    fishjamId: String,
    debug: Boolean = false,
    reconnect: ReconnectConfig = ReconnectConfig(),
    private val bandwidthLimits: BandwidthLimits = BandwidthLimits(),
    private val videoConfig: VideoConfig = VideoConfig.Simulcast()
) : AutoCloseable {
    private val appContext = context.applicationContext

    /**
     * When set, [joinRoom] starts this foreground service while the app is still visible,
     * and the client stops it when the room goes idle or errors, and in [close].
     * A reconnect does not start it again.
     * Leave this unset for a VoIP call, which runs its own phone-call service.
     * [ForegroundService.start] and [ForegroundService.stop] stay available for screen sharing
     * and for starting the service yourself.
     */
    var foregroundServiceConfig: ForegroundServiceConfig? = null

    private val foregroundServiceStarted = AtomicBoolean(false)
    private val _peerStatus = MutableStateFlow<PeerStatus>(PeerStatus.Idle)
    val peerStatus: StateFlow<PeerStatus> = _peerStatus.asStateFlow()

    private val _reconnectionStatus = MutableStateFlow(ReconnectionStatus.Idle)

    /** Current reconnection status: idle, reconnecting, or the error that ended reconnection. */
    val reconnectionStatus: StateFlow<ReconnectionStatus> = _reconnectionStatus.asStateFlow()

    private val _roomState = MutableStateFlow(RoomState.Empty)
    val roomState: StateFlow<RoomState> = _roomState.asStateFlow()

    val isCameraOn: StateFlow<Boolean> get() = camera.isOn
    val currentCamera: StateFlow<CameraDevice?> get() = camera.currentCamera
    val isMicrophoneOn: StateFlow<Boolean> get() = microphone.isOn
    val isScreenSharing: StateFlow<Boolean> get() = screenShare.isOn

    val cameraDeviceError: StateFlow<DeviceError?> get() = camera.error
    val microphoneDeviceError: StateFlow<DeviceError?> get() = microphone.error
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

    private val session =
        MediaSession(
            context = context,
            call = { request ->
                runCatching { send(request) }
            },
            onMediaChanged = ::refreshMedia,
            onScreenCaptureStopped = { screenShare.onSystemStopped() }
        )

    private val nativeEvents =
        NativeEvents { payload ->
            val event = SdkApi.SdkEvent.parseFrom(payload)
            scope.launch {
                if (closed.get()) return@launch
                dispatch(event)
            }
        }

    private val handle: Long

    private val networkMonitor =
        NetworkMonitor(context) { online, networkId ->
            scope.launch {
                if (closed.get()) return@launch
                send(
                    SdkApi.SdkRequest
                        .newBuilder()
                        .setNetworkStatusChanged(
                            SdkApi.NetworkStatusChanged
                                .newBuilder()
                                .setOnline(online)
                                .setNetworkId(networkId)
                        ).build()
                )
            }
        }

    init {
        NativeCore.nativeInstallLogger(debug)
        handle =
            NativeCore.nativeCreate(
                SdkApi.ClientConfig
                    .newBuilder()
                    .setFishjamId(fishjamId)
                    .setDebug(debug)
                    .setClientType("android")
                    .setReconnectConfig(reconnect.toProto())
                    .setBandwidthLimits(bandwidthLimits.toProto())
                    .setVideoConfig(videoConfig.toProto())
                    .build()
                    .toByteArray(),
                nativeEvents
            )
        check(handle != 0L) { "fishjam_client_new returned null" }
        networkMonitor.start()
        audioOutput.startObserving()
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
     * [peerMetadata] is metadata available to the other peers.
     */
    suspend fun joinRoom(peerToken: String, peerMetadata: JsonObject = JsonObject(emptyMap())) {
        startOwnedForegroundService()
        val waiter = CompletableDeferred<Unit>()
        synchronized(joinLock) { joinResult = waiter }
        try {
            val response =
                call(
                    SdkApi.SdkRequest
                        .newBuilder()
                        .setJoinRoom(
                            SdkApi.JoinRoom
                                .newBuilder()
                                .setPeerToken(peerToken)
                                .setPeerMetadataJson(peerMetadata.toString())
                        ).build()
                )
            if (response.code != 0) {
                throw IllegalStateException(SdkApi.SdkResponse.parseFrom(response.payload).error.message)
            }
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
        throwIfBandwidthRejected(
            call(
                SdkApi.SdkRequest
                    .newBuilder()
                    .setSetTrackBandwidth(limit.toRequest(trackId))
                    .build()
            )
        )
        eventHub.emit(FishjamEvent.LocalTrackBandwidthSet(trackId, limit))
    }

    /**
     * Sets one simulcast layer's limit for [trackId].
     * Throws [BandwidthException] when the track is missing or [variant] is not a simulcast layer.
     */
    fun setEncodingBandwidth(trackId: String, variant: Variant, kbps: Int) {
        throwIfBandwidthRejected(
            call(
                SdkApi.SdkRequest
                    .newBuilder()
                    .setSetEncodingBandwidth(
                        SdkApi.SetEncodingBandwidth
                            .newBuilder()
                            .setTrackId(trackId)
                            .setVariant(variant.toProto())
                            .setKbps(kbps.coerceAtLeast(0))
                    ).build()
            )
        )
        eventHub.emit(FishjamEvent.LocalTrackEncodingBandwidthSet(trackId, variant, kbps))
    }

    /**
     * Asks the server to send [variant] for the remote track [trackId].
     * A missing track, a track that is not simulcast, or a variant the server
     * is not sending is logged and ignored.
     */
    fun setReceivedQuality(trackId: String, variant: Variant) {
        try {
            send(
                SdkApi.SdkRequest
                    .newBuilder()
                    .setSetTargetTrackVariant(
                        SdkApi.SetTargetTrackVariant
                            .newBuilder()
                            .setTrackId(trackId)
                            .setVariant(variant.toProto())
                    ).build()
            )
        } catch (error: IllegalStateException) {
            Log.w("FishjamClient", "setReceivedQuality ignored: ${error.message}")
        }
    }

    /** Replaces this peer's metadata. Other peers get a peer update when it changed. */
    fun updatePeerMetadata(peerMetadata: JsonObject) {
        send(
            SdkApi.SdkRequest
                .newBuilder()
                .setUpdatePeerMetadata(
                    SdkApi.UpdatePeerMetadata
                        .newBuilder()
                        .setPeerMetadataJson(peerMetadata.toString())
                ).build()
        )
        eventHub.emit(FishjamEvent.LocalPeerMetadataChanged(peerMetadata))
    }

    fun leaveRoom() {
        synchronized(joinLock) {
            joinResult?.cancel()
            joinResult = null
        }
        val generation = captureGeneration.incrementAndGet()
        camera.reset()
        microphone.reset()
        screenShare.reset()
        liveLocalTrackIds().forEach { trackId -> localTrackRemoved(trackId) }
        session.releaseLocalDevices(generation)
        localVoiceActivity.stop()
        resetLocalVad()
        publishRoom(RoomState.Empty)
        if (handle == 0L || closed.get()) return
        send(
            SdkApi.SdkRequest
                .newBuilder()
                .setLeaveRoom(SdkApi.LeaveRoom.getDefaultInstance())
                .build()
        )
    }

    private val captureGeneration = AtomicInteger(0)

    private val host: DeviceHost = ClientHost()
    private val camera = CameraController(scope, host)
    private val microphone = MicrophoneController(scope, host)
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

    fun cameraDevices(): List<CameraDevice> = camera.devices()

    /**
     * Routes call audio to [deviceId] from [availableAudioOutputs].
     * Completes when the system reports that device as current.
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

    suspend fun startCamera() = camera.start()

    suspend fun stopCamera() = camera.stop()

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

    suspend fun startMicrophone() = microphone.start()

    suspend fun stopMicrophone() = microphone.stop()

    suspend fun toggleMicrophone() = microphone.toggle()

    /**
     * Asks for screen capture consent, then publishes a `screenShareVideo` track.
     * Start [ForegroundService] with [ForegroundServiceConfig.enableScreenSharing] set first.
     */
    suspend fun startScreenShare() = screenShare.start()

    suspend fun stopScreenShare() = screenShare.stop()

    suspend fun toggleScreenShare() = screenShare.toggle()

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

    private fun removePublishedTrack(trackId: String) {
        val response =
            call(
                SdkApi.SdkRequest
                    .newBuilder()
                    .setRemoveTrack(
                        SdkApi.RemoveTrack.newBuilder().setTrackId(trackId)
                    ).build()
            )
        if (response.code == 0) return
        val message = SdkApi.SdkResponse.parseFrom(response.payload).error.message
        if (message != "Cannot find track") throw IllegalStateException(message)
    }

    private var localCamera: org.webrtc.VideoTrack? = null

    private fun setLocalCamera(track: org.webrtc.VideoTrack?) {
        localCamera = track
        publishRoom(withLocalCamera(_roomState.value))
    }

    private fun publishedMicrophoneTrackId(): String? {
        if (_peerStatus.value != PeerStatus.Connected || !microphone.isOn.value) return null
        return _roomState.value.localPeer?.microphoneTrack?.trackId?.takeIf { it.isNotEmpty() }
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
        if (current.localPeer?.cameraTrack?.videoTrack != null) return current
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

        override suspend fun publish(kind: SdkApi.TrackKind, type: SdkApi.TrackType): String =
            this@FishjamClient.publish(kind, type)

        override fun isAudioOnly(): Boolean = this@FishjamClient.audioOnly.get()

        override fun removePublishedTrack(trackId: String) = this@FishjamClient.removePublishedTrack(trackId)

        override fun setLocalCamera(track: org.webrtc.VideoTrack?) = this@FishjamClient.setLocalCamera(track)

        override fun localTrackAdded(trackId: String, type: SdkApi.TrackType) =
            this@FishjamClient.localTrackAdded(trackId, trackTypeName(type))

        override fun localTrackRemoved(trackId: String) = this@FishjamClient.localTrackRemoved(trackId)

        override fun localTracksReplaced(type: SdkApi.TrackType) =
            this@FishjamClient.localTracksReplaced(trackTypeName(type))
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
        stopOwnedForegroundService()
        audioOutput.stopObserving()
        networkMonitor.stop()
        synchronized(joinLock) {
            joinResult?.cancel()
            joinResult = null
        }
        session.close()
        scope.cancel()
        NativeCore.nativeDestroy(handle)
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

    private fun stopOwnedForegroundService() {
        val config = foregroundServiceConfig
        val step =
            foregroundServiceOwnerStep(
                config,
                foregroundServiceStarted.get(),
                status = PeerStatus.Idle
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
            Log.w("FishjamClient", "Audio communication mode not changed", error)
        }
    }

    private fun dispatch(event: SdkApi.SdkEvent) {
        val media = session.mediaSnapshot()
        applyState(event, media)
        eventHub.emit(eventMapper.map(event, media))
    }

    private fun applyState(event: SdkApi.SdkEvent, media: Map<String, org.webrtc.MediaStreamTrack>) {
        peerTrackEventOf(event, media)?.let { peerTrack ->
            publishRoom(withLocalCamera(_roomState.value.applying(peerTrack)))
            return
        }
        when (event.contentCase) {
            SdkApi.SdkEvent.ContentCase.AUTHENTICATED -> {
                audioOnly.set(event.authenticated.audioOnly)
            }
            SdkApi.SdkEvent.ContentCase.PEER_STATUS_CHANGED -> {
                val update = peerStatusUpdate(event) ?: return
                val modeChange = communicationModeChange(_peerStatus.value, update.peerStatus)
                _peerStatus.value = update.peerStatus
                if (update.peerStatus == PeerStatus.Idle) {
                    audioOnly.set(false)
                }
                if (update.peerStatus == PeerStatus.Idle || update.peerStatus is PeerStatus.Error) {
                    stopOwnedForegroundService()
                }
                applyCommunicationMode(modeChange)
                val waiter = synchronized(joinLock) { joinResult }
                when {
                    update.peerStatus == PeerStatus.Connected -> waiter?.complete(Unit)
                    else -> joinFailure(update)?.let { waiter?.completeExceptionally(it) }
                }
            }
            SdkApi.SdkEvent.ContentCase.RECONNECTION_STATUS_CHANGED -> {
                reconnectionStatusUpdate(event)?.let { _reconnectionStatus.value = it }
            }
            SdkApi.SdkEvent.ContentCase.ROOM_STATE_CHANGED -> {
                if (event.roomStateChanged.hasRoomState()) {
                    publishRoom(withLocalCamera(roomStateOf(event.roomStateChanged.roomState).attach(media)))
                }
            }
            SdkApi.SdkEvent.ContentCase.VOICE_ACTIVITY_CHANGED -> {
                val changed = event.voiceActivityChanged
                publishRoom(
                    _roomState.value.withVoiceActivity(
                        peerId = changed.peerId,
                        trackId = changed.trackId,
                        status = vadStatusOf(changed.vadStatus)
                    )
                )
            }
            else -> session.handle(event)
        }
    }

    private suspend fun publish(kind: SdkApi.TrackKind, type: SdkApi.TrackType): String {
        if (peerStatus.value != PeerStatus.Connected) {
            peerStatus.first { status ->
                status == PeerStatus.Connected || status is PeerStatus.Error || status == PeerStatus.Idle
            }
        }
        if (peerStatus.value != PeerStatus.Connected) {
            throw IllegalStateException("Cannot add tracks before being accepted by the server")
        }
        val response =
            call(
                SdkApi.SdkRequest
                    .newBuilder()
                    .setAddTrack(
                        SdkApi.AddTrack
                            .newBuilder()
                            .setKind(kind)
                            .setMetadata(
                                SdkApi.TrackMetadata
                                    .newBuilder()
                                    .setType(type)
                                    .setPaused(false)
                            )
                    ).build()
            )
        val parsed = SdkApi.SdkResponse.parseFrom(response.payload)
        if (response.code != 0) throw exceptionForCallError(parsed.error)
        return parsed.addTrack.trackId
    }

    private fun refreshMedia() {
        scope.launch {
            if (closed.get()) return@launch
            publishRoom(withLocalCamera(_roomState.value.attach(session.mediaSnapshot())))
        }
    }

    private fun send(request: SdkApi.SdkRequest) {
        val response = call(request)
        if (response.code != 0) {
            throw IllegalStateException(SdkApi.SdkResponse.parseFrom(response.payload).error.message)
        }
    }

    private fun throwIfBandwidthRejected(response: NativeCallResult) {
        if (response.code == 0) return
        val error = SdkApi.SdkResponse.parseFrom(response.payload).error
        val reason = when (error.bandwidthErrorReason) {
            SdkApi.BandwidthErrorReason.BANDWIDTH_ERROR_REASON_TRACK_NOT_FOUND ->
                BandwidthErrorReason.TrackNotFound
            SdkApi.BandwidthErrorReason.BANDWIDTH_ERROR_REASON_SINGLE_LIMIT_EXPECTED ->
                BandwidthErrorReason.SingleLimitExpected
            SdkApi.BandwidthErrorReason.BANDWIDTH_ERROR_REASON_NOT_A_SIMULCAST_VARIANT ->
                BandwidthErrorReason.NotASimulcastVariant
            else -> null
        }
        if (reason == null) throw IllegalStateException(error.message)
        throw BandwidthException(reason, error.message)
    }

    private fun call(request: SdkApi.SdkRequest): NativeCallResult {
        if (closed.get()) return NativeCallResult(0, ByteArray(0))
        return NativeCore.nativeCall(handle, request.toByteArray())
    }
}
