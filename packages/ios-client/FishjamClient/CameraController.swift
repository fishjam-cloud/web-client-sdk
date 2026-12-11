import Combine
import Foundation
import WebRTC

private enum CameraSelection {
    case same
    case running(Int)
    case stopped
}

/// Owns the camera: start, stop, switch, its source in the room, and its error.
final class CameraController: ObservableObject {
    @Published private(set) var isOn = false
    @Published private(set) var currentCamera: CameraDevice?
    @Published private(set) var deviceError: DeviceError?

    private let host: DeviceHost
    private let epoch = DeviceEpoch()
    private var preferredCameraId: String?
    /// Set by `select` while the camera is off. A start that is already opening the camera switches to it.
    private var selectedWhileOffCameraId: String?
    private var runningTrack: VideoTrack?
    @Published private(set) var middleware: TrackMiddleware?
    private let trackMiddleware = CameraTrackMiddleware<VideoTrack>()

    init(host: DeviceHost) {
        self.host = host
    }

    func devices() -> [CameraDevice] {
        host.session.cameraDevices()
    }

    /// Switches to `deviceId` from `devices()`.
    /// An open camera stays the same video track, so the room and the published track stay.
    /// When the camera is off, it stays off and the next `start()` opens `deviceId`.
    func select(deviceId: String) async throws {
        let devices = devices()
        do {
            let device = try requireListedCamera(devices, deviceId: deviceId)
            let selection = await MainActor.run { () -> CameraSelection in
                guard self.isOn else { return .stopped }
                if self.currentCamera?.deviceId == device.deviceId {
                    return .same
                }
                return .running(self.host.captureGeneration)
            }
            switch selection {
            case .same:
                await MainActor.run { self.deviceError = nil }
            case .running(let generation):
                try await host.session.switchCamera(generation: generation, deviceId: device.deviceId)
                await MainActor.run {
                    guard self.host.captureGeneration == generation, self.isOn else { return }
                    self.preferredCameraId = device.deviceId
                    self.currentCamera = device
                    self.deviceError = nil
                    self.host.localTracksReplaced(type: .camera)
                }
            case .stopped:
                await MainActor.run {
                    self.preferredCameraId = device.deviceId
                    self.selectedWhileOffCameraId = device.deviceId
                    self.deviceError = nil
                }
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch is TrackTypeError {
            throw TrackTypeError()
        } catch {
            let mapped = deviceErrorForCameraFailure(error)
            await MainActor.run { self.deviceError = mapped }
            throw error
        }
    }

    func start() async throws -> VideoTrack {
        let deviceId = await MainActor.run { () -> String? in
            guard let preferredCameraId = self.preferredCameraId else { return nil }
            let listed = self.devices().contains { $0.deviceId == preferredCameraId }
            return listed ? preferredCameraId : nil
        }
        guard let track = try await start(deviceId: deviceId) else {
            throw DeviceStopped()
        }
        return track
    }

    func stop() async throws {
        let (generation, epochValue) = await MainActor.run { () -> (Int, Int) in
            (self.host.captureGeneration, self.epoch.advance())
        }
        await MainActor.run { self.host.muteLocalSource(sourceId: cameraSourceId) }
        // The mute event is queued on the main queue before muteLocalSource returns. Clear the middleware
        // after that turn, then stop the camera, so onClear does not stop a track still being sent.
        await waitForMainQueue()
        await trackMiddleware.release()
        await host.session.stopCamera(generation: generation)
        await MainActor.run {
            guard self.epoch.current() == epochValue else { return }
            self.runningTrack = nil
            self.host.setLocalCamera(nil)
            self.isOn = false
            self.currentCamera = nil
        }
    }

    func toggle() async throws {
        if await MainActor.run(body: { self.isOn }) {
            try await stop()
        } else {
            try await start()
        }
    }

    /// Used by `initializeDevices`. Asks for camera permission, then starts the camera.
    /// Returns the error, or nil when the camera is on.
    func startRequested() async throws -> DeviceError? {
        if await MainActor.run(body: { self.isOn }) {
            await MainActor.run { self.deviceError = nil }
            return nil
        }
        var status = queryPermission(for: .video)
        if status != .granted {
            status = await requestPermission(for: .video)
        }
        guard status == .granted else {
            await MainActor.run { self.deviceError = .notAllowed }
            return .notAllowed
        }
        do {
            try await start()
        } catch is CancellationError {
            throw CancellationError()
        } catch is TrackTypeError {
            throw TrackTypeError()
        } catch {
            let stored = await MainActor.run { self.deviceError }
            if let stored { return stored }
            return deviceErrorForCameraFailure(error)
        }
        let cameraIsOn = await MainActor.run { self.isOn }
        if cameraIsOn { return nil }
        let stored = await MainActor.run { self.deviceError }
        if let stored { return stored }
        await MainActor.run { self.deviceError = .unknown }
        return .unknown
    }

    private func start(deviceId: String?) async throws -> VideoTrack? {
        if await MainActor.run(body: { self.isOn }) {
            await MainActor.run { self.deviceError = nil }
            return await MainActor.run { self.runningTrack }
        }
        let rejectVideo = await MainActor.run {
            rejectsVideo(connected: self.host.peerStatus == .connected, audioOnly: self.host.audioOnly)
        }
        if rejectVideo {
            throw TrackTypeError()
        }
        let (generation, epochValue) = await MainActor.run {
            (self.host.captureGeneration, self.epoch.advance())
        }
        let epoch = self.epoch
        let opened: OpenedCamera
        do {
            guard let started = try await host.session.startCamera(
                generation: generation,
                deviceId: deviceId,
                isCurrent: { epoch.current() == epochValue }
            ) else { return nil }
            opened = started
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            let mapped = deviceErrorForCameraFailure(error)
            await MainActor.run { self.deviceError = mapped }
            throw error
        }
        let (isStarted, selected) = await MainActor.run { () -> (Bool, String?) in
            guard self.isCurrentDevice(generation, epochValue) else { return (false, nil) }
            let selected = self.takeSelectedWhileOff(opened: opened.device)
            self.isOn = true
            self.preferredCameraId = opened.device.deviceId
            self.currentCamera = opened.device
            self.runningTrack = opened.track
            self.deviceError = nil
            return (true, selected)
        }
        guard isStarted else { return nil }
        do {
            let next = await MainActor.run { self.middleware }
            try await applyMiddleware(next, raw: opened.track, generation: generation)
        } catch {
            // The middleware failed, so the camera stays off and nothing is published.
            try? await stop()
            throw error
        }
        guard await MainActor.run(body: { self.isCurrentDevice(generation, epochValue) }) else { return nil }
        try await switchIfListed(selected)
        return opened.track
    }

    /// Sets the middleware for the camera. It runs on the open camera now, and again on each later start.
    /// Passing nil publishes the camera track as it is.
    func setMiddleware(_ next: TrackMiddleware?) async throws {
        let (previous, raw) = await MainActor.run { () -> (TrackMiddleware?, VideoTrack?) in
            let previous = self.middleware
            self.middleware = next
            return (previous, self.runningTrack)
        }
        let generation = await MainActor.run { self.host.captureGeneration }
        do {
            try await applyMiddleware(next, raw: raw, generation: generation)
        } catch {
            await MainActor.run { self.middleware = previous }
            throw error
        }
    }

    /// Called when the client is released. Clears the middleware output, as `stop()` does.
    func release() {
        let middleware = trackMiddleware
        Task { @MainActor in middleware.release() }
    }

    private func applyMiddleware(_ next: TrackMiddleware?, raw: VideoTrack?, generation: Int) async throws {
        try await trackMiddleware.update(next.map(Self.asOutput), raw: raw) { track in
            try await showAndPublish(track, generation: generation)
        }
    }

    /// Shows `track` as the local preview and publishes it as the camera.
    /// Returns after the main queue has handled the core event for that publish.
    @MainActor
    private func showAndPublish(_ track: VideoTrack, generation: Int) async throws {
        host.setLocalCamera(track)
        try host.publishSource(
            cameraSourceId,
            track: track,
            kind: .video,
            type: .camera,
            generation: generation
        )
        await waitForMainQueue()
    }

    /// One turn of the main queue. The core queues its event there before `setLocalSource` and
    /// `muteLocalSource` return, so that event runs before this returns.
    @MainActor
    private func waitForMainQueue() async {
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async {
                continuation.resume()
            }
        }
    }

    private static func asOutput(
        _ middleware: @escaping TrackMiddleware
    ) -> (VideoTrack) async throws -> MiddlewareOutput<VideoTrack> {
        { raw in
            let result = try await middleware(raw)
            return MiddlewareOutput(track: result.track, onClear: result.onClear)
        }
    }

    /// Takes the camera selected while the camera was off. Nil when it is the `opened` one.
    private func takeSelectedWhileOff(opened: CameraDevice) -> String? {
        let selected = selectedWhileOffCameraId
        selectedWhileOffCameraId = nil
        return selected == opened.deviceId ? nil : selected
    }

    private func switchIfListed(_ deviceId: String?) async throws {
        guard let deviceId, devices().contains(where: { $0.deviceId == deviceId }) else { return }
        try await select(deviceId: deviceId)
    }

    private func isCurrentDevice(_ generation: Int, _ epochValue: Int) -> Bool {
        host.isCurrentCapture(generation) && epoch.current() == epochValue
    }
}
