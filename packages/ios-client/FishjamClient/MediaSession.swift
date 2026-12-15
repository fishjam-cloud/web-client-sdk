import AVFoundation
import Foundation
import WebRTC

enum MediaError: LocalizedError, Equatable {
    case cameraPermission
    case microphonePermission
    case noCamera
    case cameraFailed(String)
    case screenShareFailed(String)

    var errorDescription: String? {
        switch self {
        case .cameraPermission:
            return "CAMERA permission is required"
        case .microphonePermission:
            return "RECORD_AUDIO permission is required"
        case .noCamera:
            return "No camera found"
        case .cameraFailed(let message), .screenShareFailed(let message):
            return message
        }
    }
}

struct OpenedCamera {
    let track: VideoTrack
    let device: CameraDevice
}

final class MediaSession: NSObject, RTCPeerConnectionDelegate {
    let queue = DispatchQueue(label: "fishjam-pc")
    let mediaLock = NSLock()
    /// `nil` once the client is closed.
    let core: () -> FishjamCoreClient?
    let onMediaChanged: () -> Void
    let onScreenCaptureEnded: (() -> Void)?
    let dataChannels: DataChannels?

    var media: [String: RTCMediaStreamTrack] = [:]
    var senderByTrackId: [String: RTCRtpSender] = [:]
    var receiverByTrackId: [String: RTCRtpReceiver] = [:]
    var fishjamIdByWebrtcId: [String: String] = [:]
    var midToTrackId: [String: String] = [:]
    var pendingRemote: [String: RTCMediaStreamTrack] = [:]
    var pendingReceiver: [String: RTCRtpReceiver] = [:]
    private var factory: RTCPeerConnectionFactory?
    var connection: RTCPeerConnection?
    private var capturer: RTCCameraVideoCapturer?
    /// Read and written on `queue`.
    private var pictureInPictureCameraAccess = false
    private var currentDeviceId: String?
    var localVideo: RTCVideoTrack?
    var localAudio: RTCAudioTrack?
    var screenCapturer: ScreenCapturer?
    var localScreen: RTCVideoTrack?
    var customTracks = Set<ObjectIdentifier>()
    private let generationLock = NSLock()
    private var acceptedGeneration = 0
    var audioActive = false
    /// Latest microphone request. Written only on `queue`.
    var audioWanted = false
    var stopped = false

    init(
        core: @escaping () -> FishjamCoreClient?,
        onMediaChanged: @escaping () -> Void,
        onScreenCaptureEnded: (() -> Void)? = nil,
        dataChannels: DataChannels? = nil
    ) {
        self.core = core
        self.onMediaChanged = onMediaChanged
        self.onScreenCaptureEnded = onScreenCaptureEnded
        self.dataChannels = dataChannels
        super.init()
    }

    /// WebRTC stats for the connection, or for the sender or receiver that
    /// owns `trackId`. An empty list means there is no connection, the track
    /// is unknown, or the stats call failed.
    func statistics(trackId: String?) async -> [RtcStats] {
        await withCheckedContinuation { continuation in
            queue.async {
                guard !self.stopped, let connection = self.connection else {
                    continuation.resume(returning: [])
                    return
                }
                let finish: (RTCStatisticsReport) -> Void = { report in
                    continuation.resume(returning: rtcStats(from: report))
                }
                if let trackId {
                    self.mediaLock.lock()
                    let track = self.media[trackId]
                    let sender = self.senderByTrackId[trackId]
                    let receiver = self.receiverByTrackId[trackId]
                    self.mediaLock.unlock()
                    guard track != nil || sender != nil || receiver != nil else {
                        continuation.resume(returning: [])
                        return
                    }
                    let deliver: (RTCStatisticsReport) -> Void = { report in
                        let stats = rtcStats(from: report)
                        if stats.isEmpty {
                            connection.statistics(completionHandler: finish)
                        } else {
                            continuation.resume(returning: stats)
                        }
                    }
                    if let sender {
                        connection.statistics(for: sender, completionHandler: deliver)
                    } else if let receiver {
                        connection.statistics(for: receiver, completionHandler: deliver)
                    } else if let track,
                              let sender = connection.senders.first(where: { $0.track?.trackId == track.trackId }) {
                        connection.statistics(for: sender, completionHandler: deliver)
                    } else if let track,
                              let receiver = connection.receivers.first(where: { $0.track?.trackId == track.trackId }) {
                        connection.statistics(for: receiver, completionHandler: deliver)
                    } else {
                        connection.statistics(completionHandler: finish)
                    }
                } else {
                    connection.statistics(completionHandler: finish)
                }
            }
        }
    }

    func handle(_ event: CoreEvent) {
        enqueue { self.handleOnQueue(event) }
    }

    func startCamera(
        generation: Int,
        deviceId: String?,
        isCurrent: @escaping () -> Bool
    ) async throws -> OpenedCamera? {
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
            throw MediaError.cameraPermission
        }
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard !self.stopped, generation == self.readGeneration(), isCurrent() else {
                    continuation.resume(returning: nil)
                    return
                }
                do {
                    continuation.resume(returning: try self.startCameraOnQueue(deviceId: deviceId))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// Changes the open camera. The same video track stays on the sender.
    /// A finished capture generation is ignored, including a switch error.
    func switchCamera(generation: Int, deviceId: String) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            queue.async {
                guard !self.stopped, generation == self.readGeneration() else {
                    continuation.resume()
                    return
                }
                do {
                    try self.switchCameraOnQueue(generation: generation, deviceId: deviceId)
                    continuation.resume()
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func startMicrophone(generation: Int, isCurrent: @escaping () -> Bool) async throws -> AudioTrack? {
        guard AVAudioSession.sharedInstance().recordPermission == .granted else {
            throw MediaError.microphonePermission
        }
        // The recorder does not start for a track created before CallKit activates
        // audio. Wait, then create the track while recording is allowed.
        if CallKit.shared.hasActiveSession, !CallKit.shared.isCallAudioActive {
            _ = await CallKit.shared.waitUntilCallAudioActive(timeout: 3)
        }
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard !self.stopped, generation == self.readGeneration(), isCurrent() else {
                    continuation.resume(returning: nil)
                    return
                }
                do {
                    continuation.resume(returning: try self.startMicrophoneOnQueue())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func stopCamera(generation: Int) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            queue.async {
                if !self.stopped, generation == self.readGeneration() {
                    self.stopCameraOnQueue()
                }
                continuation.resume()
            }
        }
    }

    func stopMicrophone(generation: Int) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            queue.async {
                if !self.stopped, generation == self.readGeneration() {
                    self.releaseMicrophoneTrackOnQueue()
                }
                continuation.resume()
            }
        }
    }

    /// Closes the peer connection when the room is left. The camera and microphone keep running, and their
    /// tracks stay in `media`, so the next connection sends them again. Screen share ends.
    func closeConnection() {
        queue.async {
            guard !self.stopped else { return }
            self.closePeerConnection()
            self.stopScreenShareOnQueue()
        }
    }

    func close() {
        queue.sync {
            stopped = true
            writeGeneration(-1)
            stopCameraOnQueue()
            stopMicrophoneOnQueue()
            stopScreenShareOnQueue()
            dataChannels?.reset()
            connection?.close()
            connection = nil
            mediaLock.lock()
            media.removeAll()
            fishjamIdByWebrtcId.removeAll()
            senderByTrackId.removeAll()
            receiverByTrackId.removeAll()
            mediaLock.unlock()
            midToTrackId.removeAll()
            pendingRemote.removeAll()
            pendingReceiver.removeAll()
        }
    }

    private func stopCameraOnQueue() {
        let current = capturer
        capturer = nil
        if let current {
            let done = DispatchSemaphore(value: 0)
            current.stopCapture {
                done.signal()
            }
            _ = done.wait(timeout: .now() + 2)
        }
        if let track = localVideo {
            detachSender(track)
            track.isEnabled = false
            removeLocalTrack(track)
        }
        localVideo = nil
        currentDeviceId = nil
    }

    private func stopMicrophoneOnQueue() {
        releaseMicrophoneTrackOnQueue()
        disableAudio()
    }

    private func releaseMicrophoneTrackOnQueue() {
        if let track = localAudio {
            detachSender(track)
            track.isEnabled = false
            removeLocalTrack(track)
        }
        localAudio = nil
    }

    /// Takes `track` off its sender and leaves the transceiver sendonly.
    func detachSender(_ track: RTCMediaStreamTrack) {
        guard let connection else { return }
        for transceiver in connection.transceivers where transceiver.sender.track?.trackId == track.trackId {
            transceiver.sender.track = nil
        }
    }

    func stopSender(_ track: RTCMediaStreamTrack) {
        guard let connection else { return }
        for transceiver in connection.transceivers where transceiver.sender.track?.trackId == track.trackId {
            connection.removeTrack(transceiver.sender)
        }
    }

    func readGeneration() -> Int {
        generationLock.lock()
        defer { generationLock.unlock() }
        return acceptedGeneration
    }

    func writeGeneration(_ generation: Int) {
        generationLock.lock()
        acceptedGeneration = generation
        generationLock.unlock()
    }

    func removeLocalTrack(_ track: RTCMediaStreamTrack) {
        mediaLock.lock()
        let ids = media.compactMap { key, value in value === track ? key : nil }
        for id in ids {
            media.removeValue(forKey: id)
        }
        fishjamIdByWebrtcId.removeValue(forKey: track.trackId)
        mediaLock.unlock()
    }

    /// Drops received tracks. Local tracks stay: a reconnect closes this
    /// connection and opens another, and the new one still sends those tracks.
    func dropRemoteMediaOnQueue() {
        mediaLock.lock()
        let localIds = Set(fishjamIdByWebrtcId.values)
        media = media.filter { localIds.contains($0.key) }
        receiverByTrackId = receiverByTrackId.filter { localIds.contains($0.key) }
        senderByTrackId = senderByTrackId.filter { localIds.contains($0.key) }
        mediaLock.unlock()
        midToTrackId.removeAll()
        pendingRemote.removeAll()
        pendingReceiver.removeAll()
        onMediaChanged()
    }

    func enqueue(_ work: @escaping () -> Void) {
        queue.async {
            guard !self.stopped else { return }
            work()
        }
    }

    private func handleOnQueue(_ event: CoreEvent) {
        switch event {
        case let .createPeerConnection(iceServers):
            openPeerConnection(iceServers: iceServers)
        case let .updateRecvonlyTransceivers(videoToAdd, audioToAdd, midsToStop):
            updateRecvonly(videoToAdd: videoToAdd, audioToAdd: audioToAdd, midsToStop: midsToStop)
        case let .addSendonlyTransceiver(trackId, _, sendEncodings):
            addSendonly(trackId: trackId, sendEncodings: sendEncodings)
        case let .updateSendEncodings(trackId, sendEncodings):
            updateSendEncodings(trackId: trackId, sendEncodings: sendEncodings)
        case let .removeSendTrack(trackId):
            removeSend(trackId)
        case .createOffer:
            createOffer()
        case let .setLocalDescription(sdpType, sdp):
            setLocal(type: sdpType, sdp: sdp)
        case let .setRemoteDescription(sdpType, sdp, midToTrackId):
            setRemote(type: sdpType, sdp: sdp, midToTrackId: midToTrackId)
        case let .addIceCandidate(candidate, sdpMid, sdpMLineIndex, _):
            addRemoteCandidate(candidate, sdpMid: sdpMid, sdpMLineIndex: sdpMLineIndex)
        case .closePeerConnection:
            closePeerConnection()
        default:
            return
        }
    }

    func ensureFactory() -> RTCPeerConnectionFactory {
        if let factory {
            return factory
        }
        let audioSession = RTCAudioSession.sharedInstance()
        audioSession.useManualAudio = true
        // A livestream may already be playing. Only turn audio off when nothing else holds the session.
        if !PlaybackAudioSession.shared.isInUse {
            audioSession.isAudioEnabled = false
        }
        RTCPeerConnectionFactory.initialize()
        FishjamLog.applyWebRTCLogging()
        let encoder = RTCDefaultVideoEncoderFactory()
        let decoder = RTCDefaultVideoDecoderFactory()
        let created = RTCPeerConnectionFactory(encoderFactory: encoder, decoderFactory: decoder)
        factory = created
        // CallKit can activate call audio before the first factory exists. Turning audio
        // off above would then leave the whole call silent, so turn it back on.
        if CallKit.shared.isCallAudioActive {
            audioSession.isAudioEnabled = true
        }
        return created
    }

    private func startCameraOnQueue(deviceId: String?) throws -> OpenedCamera {
        if let localVideo {
            guard let device = currentCameraDevice() else {
                throw MediaError.noCamera
            }
            return OpenedCamera(track: localVideo, device: device)
        }
        let device = try resolveCamera(deviceId: deviceId)
        let source = ensureFactory().videoSource()
        let created = RTCCameraVideoCapturer(delegate: source)
        try beginCapture(on: created, device: device)
        let track = ensureFactory().videoTrack(with: source, trackId: UUID().uuidString)
        track.isEnabled = true
        capturer = created
        applyMultitaskingCameraAccess(CallKit.isVideoCallActive || pictureInPictureCameraAccess, to: created)
        localVideo = track
        currentDeviceId = device.uniqueID
        return OpenedCamera(track: track, device: try requireListedCamera(cameraDevices(), deviceId: device.uniqueID))
    }

    /// Keeps the camera running in Picture in Picture and iPad multitasking, during a CallKit video call
    /// or while Picture in Picture asks for it.
    func setMultitaskingCameraAccess(_ enabled: Bool) {
        queue.async {
            guard let capturer = self.capturer else { return }
            applyMultitaskingCameraAccess(enabled || self.pictureInPictureCameraAccess, to: capturer)
        }
    }

    func setPictureInPictureCameraAccess(_ enabled: Bool) {
        queue.async {
            self.pictureInPictureCameraAccess = enabled
            guard let capturer = self.capturer else { return }
            applyMultitaskingCameraAccess(CallKit.isVideoCallActive || enabled, to: capturer)
        }
    }

    private func switchCameraOnQueue(generation: Int, deviceId: String) throws {
        let device = try requireListedCamera(cameraDevices(), deviceId: deviceId)
        guard let capturer else {
            throw MediaError.noCamera
        }
        if currentDeviceId == device.deviceId {
            return
        }
        guard let captureDevice = captureDeviceList().first(where: { $0.uniqueID == device.deviceId }) else {
            throw MediaError.noCamera
        }
        do {
            try beginCapture(on: capturer, device: captureDevice)
        } catch {
            if generation != readGeneration() || stopped {
                return
            }
            throw error
        }
        guard generation == readGeneration(), !stopped else {
            return
        }
        currentDeviceId = device.deviceId
    }

    private func currentCameraDevice() -> CameraDevice? {
        guard let currentDeviceId else {
            return nil
        }
        return cameraDevices().first { $0.deviceId == currentDeviceId }
    }

    private func startMicrophoneOnQueue() throws -> AudioTrack {
        if let localAudio {
            return localAudio
        }
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        let source = ensureFactory().audioSource(with: constraints)
        let track = ensureFactory().audioTrack(with: source, trackId: UUID().uuidString)
        track.isEnabled = true
        localAudio = track
        enableAudio()
        return track
    }
}

extension MediaSession {
    func mediaSnapshot() -> [String: RTCMediaStreamTrack] {
        mediaLock.lock()
        defer { mediaLock.unlock() }
        return media
    }
}
