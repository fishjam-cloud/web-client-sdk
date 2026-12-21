package io.fishjam.android.client

import android.Manifest
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.webrtc.VideoTrack
import uniffi.fishjam_core.CoreTrackKind
import uniffi.fishjam_core.CoreTrackType

/** Owns the camera: start, stop, switch, its source in the room, and its error. */
internal class CameraController(private val host: DeviceHost) {
    private val _isOn = MutableStateFlow(false)
    val isOn: StateFlow<Boolean> = _isOn.asStateFlow()

    private val _currentCamera = MutableStateFlow<CameraDevice?>(null)
    val currentCamera: StateFlow<CameraDevice?> = _currentCamera.asStateFlow()

    private val _error = MutableStateFlow<DeviceError?>(null)
    val error: StateFlow<DeviceError?> = _error.asStateFlow()

    private val _middleware = MutableStateFlow<TrackMiddleware?>(null)
    val middleware: StateFlow<TrackMiddleware?> = _middleware.asStateFlow()

    private var preferredCameraId: String? = null

    // Set by select while the camera is off. A start that is already opening the camera switches to it.
    private var selectedWhileOffCameraId: String? = null

    // Each start or stop takes the next value. The call that still owns that
    // value after the device work is the one that keeps the camera.
    private val epoch = AtomicInteger(0)
    private var runningTrack: VideoTrack? = null
    private val trackMiddleware = CameraTrackMiddleware<VideoTrack>()

    fun devices(): List<CameraDevice> = host.session.cameraDevices()

    /**
     * Switches to [deviceId] from [devices].
     * An open camera stays the same video track, so the room and the published track stay.
     * When the camera is off, it stays off and the next [start] opens [deviceId].
     */
    suspend fun select(deviceId: String) {
        val devices = devices()
        try {
            val device = requireListedCamera(devices, deviceId)
            if (!_isOn.value) {
                preferredCameraId = device.deviceId
                selectedWhileOffCameraId = device.deviceId
                _error.value = null
                return
            }
            if (_currentCamera.value?.deviceId == device.deviceId) {
                _error.value = null
                return
            }
            val generation = host.captureGeneration()
            host.session.switchCamera(generation, device.deviceId)
            if (!isCurrentCapture(generation) || !_isOn.value) return
            preferredCameraId = device.deviceId
            _currentCamera.value = device
            _error.value = null
            host.localTracksReplaced(CoreTrackType.CAMERA)
        } catch (error: CancellationException) {
            throw error
        } catch (error: TrackTypeError) {
            throw error
        } catch (error: Throwable) {
            _error.value = deviceErrorForCameraFailure(error)
            throw error
        }
    }

    suspend fun start(): VideoTrack {
        val preferred = preferredCameraId
        val deviceId = preferred?.takeIf { id -> devices().any { camera -> camera.deviceId == id } }
        return start(deviceId) ?: throw IllegalStateException("The camera stopped before it started.")
    }

    /**
     * Sets the middleware for the camera. It runs on the open camera now, and again on each later start.
     * Passing null publishes the camera track as it is.
     */
    suspend fun setMiddleware(next: TrackMiddleware?) {
        val previous = _middleware.value
        _middleware.value = next
        try {
            trackMiddleware.update(next?.asOutput(), runningTrack) { track ->
                showAndPublish(track, host.captureGeneration())
            }
        } catch (error: Throwable) {
            _middleware.value = previous
            throw error
        }
    }

    suspend fun stop() {
        val epochValue = epoch.incrementAndGet()
        val generation = host.captureGeneration()
        host.muteLocalSource(CAMERA_SOURCE_ID)
        // The mute event is queued before muteLocalSource returns. Clear the middleware after the sender
        // has dropped the track, then stop the camera, so onClear does not stop a track still being sent.
        host.awaitCoreEvents()
        trackMiddleware.release()
        host.session.stopCamera(generation)
        if (epoch.get() != epochValue) return
        runningTrack = null
        host.setLocalCamera(null)
        _isOn.value = false
        _currentCamera.value = null
    }

    /** Called when the client closes. Runs the middleware cleanup, as [stop] does. */
    fun release() {
        trackMiddleware.release()
    }

    suspend fun toggle() {
        if (_isOn.value) stop() else start()
    }

    /**
     * Used by initializeDevices. Asks for permission, then starts the camera.
     * Returns the error, or null when the camera is on.
     */
    suspend fun startRequested(): DeviceError? {
        if (_isOn.value) {
            _error.value = null
            return null
        }
        val permission =
            if (OsPermissions.query(host.appContext, Manifest.permission.CAMERA) == PermissionStatus.Granted) {
                PermissionStatus.Granted
            } else {
                OsPermissions.request(host.appContext, Manifest.permission.CAMERA)
            }
        if (permission != PermissionStatus.Granted) {
            _error.value = DeviceError.NotAllowed
            return DeviceError.NotAllowed
        }
        return try {
            start()
            if (_isOn.value) {
                null
            } else {
                _error.value ?: DeviceError.Unknown.also { _error.value = it }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: TrackTypeError) {
            throw error
        } catch (error: Throwable) {
            _error.value ?: deviceErrorForCameraFailure(error)
        }
    }

    private suspend fun start(deviceId: String?): VideoTrack? {
        if (_isOn.value) {
            _error.value = null
            return runningTrack
        }
        if (
            rejectsVideo(
                connected = host.peerStatus.value == PeerStatus.Connected,
                audioOnly = host.isAudioOnly()
            )
        ) {
            throw TrackTypeError()
        }
        val epochValue = epoch.incrementAndGet()
        val generation = host.captureGeneration()
        var selected: String? = null
        val track =
            try {
                val opened = host.session.startCamera(generation, deviceId) { epoch.get() == epochValue } ?: return null
                if (!isCurrentDevice(generation, epochValue)) return null
                selected = selectedWhileOffCameraId?.takeIf { id -> id != opened.device.deviceId }
                selectedWhileOffCameraId = null
                _isOn.value = true
                preferredCameraId = opened.device.deviceId
                _currentCamera.value = opened.device
                runningTrack = opened.track
                _error.value = null
                try {
                    trackMiddleware.update(_middleware.value?.asOutput(), opened.track) { track ->
                        showAndPublish(track, generation)
                    }
                } catch (error: Throwable) {
                    // The middleware failed, so the camera stays off and nothing is published.
                    stop()
                    throw error
                }
                if (isCurrentDevice(generation, epochValue)) opened.track else return null
            } catch (error: CancellationException) {
                throw error
            } catch (error: Throwable) {
                _error.value = deviceErrorForCameraFailure(error)
                throw error
            }
        val switchTo = selected
        if (switchTo != null && devices().any { camera -> camera.deviceId == switchTo }) {
            select(switchTo)
        }
        return track
    }

    /** Shows [track] as the local preview and publishes it. Returns after that publish has been handled. */
    private suspend fun showAndPublish(track: VideoTrack, generation: Int) {
        host.setLocalCamera(track)
        try {
            host.setLocalSource(CAMERA_SOURCE_ID, track, CoreTrackKind.VIDEO, CoreTrackType.CAMERA, generation)
        } catch (_: TrackTypeError) {
            // Audio-only room: the camera stays on, unpublished.
            return
        }
        host.awaitCoreEvents()
    }

    private fun TrackMiddleware.asOutput(): suspend (VideoTrack) -> MiddlewareOutput<VideoTrack> = { raw ->
        val result = this(raw)
        MiddlewareOutput(result.track, result.onClear)
    }

    private fun isCurrentCapture(generation: Int): Boolean = host.isOpen() && generation == host.captureGeneration()

    private fun isCurrentDevice(generation: Int, epochValue: Int): Boolean =
        isCurrentCapture(generation) && epoch.get() == epochValue
}
