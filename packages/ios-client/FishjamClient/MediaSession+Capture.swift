import AVFoundation
import CoreMedia
import Foundation
import WebRTC

extension MediaSession {
    /// Asks for the room microphone. Applied on the session queue, so a Leave that
    /// already queued its shutdown cannot turn the microphone off after this.
    func enableAudio() {
        enqueue { self.setAudioWanted(true) }
    }

    func disableAudio() {
        enqueue { self.setAudioWanted(false) }
    }

    /// Applies the latest request again. Used when CallKit refuses to start and the
    /// microphone still has to come on through the playback session.
    func reapplyAudio() {
        enqueue { self.applyAudioWanted() }
    }

    private func setAudioWanted(_ wanted: Bool) {
        audioWanted = wanted
        applyAudioWanted()
    }

    private func applyAudioWanted() {
        if audioWanted {
            if playbackAudioShouldStart() {
                PlaybackAudioSession.shared.add(.room)
            }
            audioActive = true
        } else if audioActive {
            audioActive = false
            PlaybackAudioSession.shared.remove(.room)
        }
    }

    /// CallKit starts the audio unit in `didActivate`. Starting it here as well fails
    /// on a phone, and that later activation then never runs. The simulator does not
    /// deliver `didActivate`, so the playback session has to start there.
    private func playbackAudioShouldStart() -> Bool {
        if CallKit.shared.isCallAudioActive { return false }
        if !CallKit.shared.hasActiveSession { return true }
        #if targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }

    func cameraDevices() -> [CameraDevice] {
        listedCameras(from: captureDeviceList().map { device in
            DiscoveredCamera(
                deviceId: device.uniqueID,
                name: device.localizedName,
                front: device.position == .front
            )
        })
    }

    func captureDeviceList() -> [AVCaptureDevice] {
        var types: [AVCaptureDevice.DeviceType] = [
            .builtInWideAngleCamera,
            .builtInUltraWideCamera,
            .builtInTelephotoCamera,
            .builtInDualCamera,
            .builtInDualWideCamera,
            .builtInTripleCamera
        ]
        if #available(iOS 17.0, *) {
            types.append(.external)
            types.append(.continuityCamera)
        }
        let discovered = AVCaptureDevice.DiscoverySession(
            deviceTypes: types,
            mediaType: .video,
            position: .unspecified
        ).devices.filter { !$0.uniqueID.isEmpty }
        if !discovered.isEmpty {
            return discovered
        }
        return RTCCameraVideoCapturer.captureDevices().filter { !$0.uniqueID.isEmpty }
    }

    func resolveCamera(deviceId: String?) throws -> AVCaptureDevice {
        let devices = captureDeviceList()
        if let deviceId {
            guard !deviceId.isEmpty, let device = devices.first(where: { $0.uniqueID == deviceId }) else {
                throw MediaError.noCamera
            }
            return device
        }
        guard let device = devices.first(where: { $0.position == .front }) ?? devices.first else {
            throw MediaError.noCamera
        }
        return device
    }

    func beginCapture(on capturer: RTCCameraVideoCapturer, device: AVCaptureDevice) throws {
        let formats = RTCCameraVideoCapturer.supportedFormats(for: device)
        guard let format = cameraFormat(from: formats) else {
            throw MediaError.noCamera
        }
        let done = DispatchSemaphore(value: 0)
        let captureError = ErrorBox()
        capturer.startCapture(with: device, format: format.format, fps: format.fps) { error in
            captureError.error = error
            done.signal()
        }
        if done.wait(timeout: .now() + 5) == .timedOut {
            throw MediaError.cameraFailed("Camera switch timed out")
        }
        if let error = captureError.error {
            throw MediaError.cameraFailed(error.localizedDescription)
        }
    }

    func cameraFormat(from formats: [AVCaptureDevice.Format]) -> (format: AVCaptureDevice.Format, fps: Int)? {
        let match = formats.first { format in
            let dimensions = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
            return dimensions.width == 1280 && dimensions.height == 720
        }
        guard let chosen = match ?? formats.last else {
            return nil
        }
        let maxFps = chosen.videoSupportedFrameRateRanges.map { Int($0.maxFrameRate) }.max() ?? 30
        return (chosen, min(30, maxFps))
    }
}

/// A camera from `FishjamClient.cameraDevices()`.
public struct CameraDevice: Equatable {
    public let deviceId: String
    public let label: String
    public let front: Bool

    public init(deviceId: String, label: String, front: Bool) {
        self.deviceId = deviceId
        self.label = label
        self.front = front
    }
}

struct DiscoveredCamera: Equatable {
    let deviceId: String
    let name: String
    let front: Bool
}

func listedCameras(from discovered: [DiscoveredCamera]) -> [CameraDevice] {
    discovered.compactMap { camera in
        guard !camera.deviceId.isEmpty else {
            return nil
        }
        let name = camera.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = name.isEmpty ? "Unknown video device" : name
        return CameraDevice(deviceId: camera.deviceId, label: label, front: camera.front)
    }
}

func applyMultitaskingCameraAccess(_ enabled: Bool, to capturer: RTCCameraVideoCapturer) {
    guard #available(iOS 16.0, *) else { return }
    let session = capturer.captureSession
    guard session.isMultitaskingCameraAccessSupported else {
        if enabled {
            FishjamLog.warn(
                "Fishjam: the camera pauses in Picture in Picture because multitasking camera "
                    + "access is not supported. Add voip to UIBackgroundModes; on iOS 16 and 17 also "
                    + "add the multitasking camera access entitlement."
            )
        }
        return
    }
    guard session.isMultitaskingCameraAccessEnabled != enabled else { return }
    session.beginConfiguration()
    session.isMultitaskingCameraAccessEnabled = enabled
    session.commitConfiguration()
}

private final class ErrorBox {
    var error: Error?
}

func requireListedCamera(_ devices: [CameraDevice], deviceId: String) throws -> CameraDevice {
    guard !deviceId.isEmpty, let device = devices.first(where: { $0.deviceId == deviceId }) else {
        throw MediaError.noCamera
    }
    return device
}
