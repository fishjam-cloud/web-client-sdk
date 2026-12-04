import FishjamClient
import SwiftUI
import UIKit

enum Field {
    case room
    case peer
    case token
    case lowKbps
    case mediumKbps
    case highKbps
}

extension View {
    func exampleTextField(
        focused: FocusState<Field?>.Binding,
        field: Field,
        identifier: String
    ) -> some View {
        textFieldStyle(.roundedBorder)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .focused(focused, equals: field)
            .accessibilityIdentifier(identifier)
    }
}

extension View {
    /// Makes the video tile one element in the accessibility tree, so a test can find it.
    func videoTileAccessibility(label: String, identifier: String) -> some View {
        accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityIdentifier(identifier)
    }
}

final class DeviceSetup {
    var requestedPermissions = false
    var devicesReady = false
    var preparing = false
}

@MainActor
func prepareDevices(
    client: FishjamClient,
    setup: DeviceSetup,
    notice: Binding<String>,
    permissionsDenied: Binding<Bool>,
    initStatus: Binding<String>
) async -> VideoTrack? {
    if setup.devicesReady || setup.preparing { return nil }
    // A VoIP call uses the same shared audio session. Starting the room microphone
    // while a call is up leaves the call with a silent sender.
    if VoIP.shared.callStatus != .available { return nil }
    setup.preparing = true
    defer { setup.preparing = false }
    var camera = client.queryCameraPermission()
    var microphone = client.queryMicrophonePermission()
    if !setup.requestedPermissions {
        setup.requestedPermissions = true
        notice.wrappedValue = "Requesting permissions..."
        permissionsDenied.wrappedValue = false
        if camera != .granted { camera = await client.requestCameraPermission() }
        if microphone != .granted { microphone = await client.requestMicrophonePermission() }
    }
    guard camera == .granted, microphone == .granted else {
        notice.wrappedValue = "Permissions denied. Please grant camera and microphone access in settings."
        initStatus.wrappedValue = "permission denied"
        permissionsDenied.wrappedValue = true
        return nil
    }
    notice.wrappedValue = "Initializing camera..."
    permissionsDenied.wrappedValue = false
    let result = await client.initializeDevices(enableVideo: true, enableAudio: true)
    if let text = initStatusText(result) {
        initStatus.wrappedValue = text
    }
    setup.devicesReady = true
    if notice.wrappedValue == "Initializing camera..." {
        notice.wrappedValue = ""
    }
    return try? await client.startCamera()
}

private func deviceStatusText(_ name: String, _ error: DeviceError?) -> String {
    switch error {
    case nil: return "\(name) ok"
    case .notAllowed: return "\(name) permission denied"
    case .notFound: return "\(name) not found"
    case .unknown: return "\(name) failed"
    }
}

/// Text for the init-status element, or nil when the devices were already set up before.
func initStatusText(_ result: InitializeDevicesResult) -> String? {
    if result.status == .alreadyInitialized { return nil }
    let camera = deviceStatusText("camera", result.errors?.video)
    let microphone = deviceStatusText("microphone", result.errors?.audio)
    return "\(camera), \(microphone)"
}

func setCamera(client: FishjamClient, notice: Binding<String>, video: Binding<VideoTrack?>) async {
    if client.isCameraOn {
        do {
            try await client.stopCamera()
            video.wrappedValue = nil
        } catch {
            notice.wrappedValue = error.localizedDescription
        }
        return
    }
    var status = client.queryCameraPermission()
    if status != .granted {
        status = await client.requestCameraPermission()
    }
    guard status == .granted else {
        notice.wrappedValue = "camera permission denied"
        return
    }
    do {
        video.wrappedValue = try await client.startCamera()
    } catch {
        notice.wrappedValue = error.localizedDescription
    }
}

func nextCamera(in cameras: [CameraDevice], current: CameraDevice?) -> CameraDevice? {
    guard let current else { return cameras.first }
    if let opposite = cameras.first(where: { $0.front != current.front }) {
        return opposite
    }
    return cameras.first { $0.deviceId != current.deviceId }
}

func switchCamera(client: FishjamClient, notice: Binding<String>) async {
    do {
        let cameras = client.cameraDevices()
        guard let next = nextCamera(in: cameras, current: client.currentCamera) else {
            notice.wrappedValue = "No camera found"
            return
        }
        try await client.selectCamera(deviceId: next.deviceId)
    } catch {
        notice.wrappedValue = error.localizedDescription
    }
}

func setMicrophone(client: FishjamClient, notice: Binding<String>) async {
    if client.isMicrophoneOn {
        do {
            try await client.stopMicrophone()
        } catch {
            notice.wrappedValue = error.localizedDescription
        }
        return
    }
    var status = client.queryMicrophonePermission()
    if status != .granted {
        status = await client.requestMicrophonePermission()
    }
    guard status == .granted else {
        notice.wrappedValue = "microphone permission denied"
        return
    }
    do {
        try await client.startMicrophone()
    } catch {
        notice.wrappedValue = error.localizedDescription
    }
}

@MainActor
func setScreenShare(client: FishjamClient, notice: Binding<String>, video: Binding<VideoTrack?>) async {
    do {
        if client.isScreenSharing {
            // Prefer the system Stop sheet so the extension does not show an error dialog.
            _ = presentBroadcastPicker(
                extensionBundleId: client.screenShareConfig?.extensionBundleId
            )
        } else {
            video.wrappedValue = try await client.startScreenShare()
        }
    } catch {
        notice.wrappedValue = error.localizedDescription
    }
}
