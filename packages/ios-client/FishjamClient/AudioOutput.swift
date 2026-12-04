import AVFoundation
import AVKit
import UIKit
import WebRTC

/// One audio output device. `id` identifies it in the route list.
public struct AudioDevice: Equatable {
    /// Normalized device category.
    public let type: AudioDeviceType
    /// Platform-specific device type string, such as an `AVAudioSession` port type.
    public let nativeType: String
    /// Human-readable device name.
    public let name: String
    /// Unique device identifier.
    public let id: String

    public init(type: AudioDeviceType, nativeType: String, name: String, id: String) {
        self.type = type
        self.nativeType = nativeType
        self.name = name
        self.id = id
    }
}

/// Normalized audio device categories. The same names are used on Android.
public enum AudioDeviceType: String, Equatable {
    case earpiece
    case speaker
    case bluetooth
    case wiredHeadset
    case usb
    case hdmi
    case airplay
    case carAudio
    case hearingAid
    case lineOut
    case unknown
}

/// Which built-in route `overrideAudioOutput` forces.
public enum AudioOutputOverride {
    /// The built-in speaker.
    case speaker
    /// The earpiece, which is the default route.
    case none
}

/// Why an audio-output call failed.
///
/// `overrideAudioOutput` throws `override`. The other cases match Android's
/// `selectAudioOutput` and are not thrown on iOS. `superseded` means a newer
/// call replaced the one in progress, and callers can ignore it. Android waits
/// 3000 ms before throwing `timeout`.
public enum AudioOutputErrorCode: String, Equatable {
    /// Invalid device id, the device is unavailable, or the platform call failed.
    case select
    /// A newer selection started before this one finished.
    case superseded
    /// The system did not confirm the route within 3000 ms.
    case timeout
    /// Observing stopped before the route change finished.
    case cancelled
    /// `overrideAudioOutput` could not change the route.
    case `override`
}

/// Failure from an audio-output call. `code` says which case happened.
public struct AudioOutputException: LocalizedError, Equatable {
    public let code: AudioOutputErrorCode
    public let message: String

    public var errorDescription: String? {
        message
    }
}

/// `true` when the room connects, `false` when it ends, and `nil` while it is connecting.
/// A reconnect attempt reports `.connecting` while the room stays joined, so `nil` keeps
/// the communication mode and CallKit session as they are during retries.
func communicationModeChange(to next: PeerStatus) -> Bool? {
    switch next {
    case .connected:
        return true
    case .connecting:
        return nil
    case .idle, .error:
        return false
    }
}

private let audioDeviceTypes: [AVAudioSession.Port: AudioDeviceType] = [
    .builtInReceiver: .earpiece,
    .builtInSpeaker: .speaker,
    .bluetoothHFP: .bluetooth,
    .bluetoothA2DP: .bluetooth,
    .bluetoothLE: .bluetooth,
    .headphones: .wiredHeadset,
    .headsetMic: .wiredHeadset,
    .usbAudio: .usb,
    .HDMI: .hdmi,
    .airPlay: .airplay,
    .carAudio: .carAudio,
    .lineOut: .lineOut
]

private let audioDeviceNativeTypes: [AVAudioSession.Port: String] = [
    .builtInMic: "builtInMic",
    .headsetMic: "headsetMic",
    .lineIn: "lineIn",
    .lineOut: "lineOut",
    .headphones: "headphones",
    .bluetoothA2DP: "bluetoothA2DP",
    .builtInReceiver: "builtInReceiver",
    .builtInSpeaker: "builtInSpeaker",
    .HDMI: "HDMI",
    .airPlay: "airPlay",
    .bluetoothLE: "bluetoothLE",
    .bluetoothHFP: "bluetoothHFP",
    .usbAudio: "usbAudio",
    .carAudio: "carAudio"
]

func audioDeviceType(for port: AVAudioSession.Port) -> AudioDeviceType {
    audioDeviceTypes[port] ?? .unknown
}

func audioDeviceNativeType(for port: AVAudioSession.Port) -> String {
    audioDeviceNativeTypes[port] ?? port.rawValue
}

func audioDeviceId(port: AVAudioSession.Port, uid: String) -> String {
    switch port {
    case .builtInSpeaker:
        return "speaker"
    case .builtInReceiver:
        return "receiver"
    default:
        return uid
    }
}

/// Lists, reads and switches the iOS audio route. Route changes are delivered
/// through [onChange].
final class AudioOutputManager {
    var onChange: ((AudioDevice?, [AudioDevice]) -> Void)?

    private var routeObserver: NSObjectProtocol?
    private var routePickerView: AVRoutePickerView?

    deinit {
        stopObserving()
        if let picker = routePickerView {
            DispatchQueue.main.async { picker.removeFromSuperview() }
        }
    }

    func snapshot() -> (current: AudioDevice?, available: [AudioDevice]) {
        (currentDevice(), availableDevices())
    }

    func startObserving() {
        guard routeObserver == nil else { return }
        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.publish()
        }
    }

    func stopObserving() {
        if let observer = routeObserver {
            NotificationCenter.default.removeObserver(observer)
            routeObserver = nil
        }
    }

    func showAudioRoutePicker() {
        let present = { [weak self] in
            guard let self else { return }
            guard let keyWindow = UIApplication.shared.connectedScenes
                .compactMap({ $0 as? UIWindowScene })
                .flatMap(\.windows)
                .first(where: \.isKeyWindow)
            else { return }

            // On iOS 27 the picker must stay on screen after the tap, or it never opens.
            // So keep one hidden picker attached to the key window and reuse it.
            let picker = self.routePickerView ?? AVRoutePickerView(frame: .zero)
            picker.alpha = 0
            if picker.window !== keyWindow {
                picker.removeFromSuperview()
                keyWindow.addSubview(picker)
            }
            self.routePickerView = picker

            // AVRoutePickerView has no API to open itself; tapping its button does.
            picker.subviews
                .compactMap { $0 as? UIButton }
                .first?
                .sendActions(for: .touchUpInside)
        }
        if Thread.isMainThread {
            present()
        } else {
            DispatchQueue.main.async(execute: present)
        }
    }

    func overrideAudioOutput(_ output: AudioOutputOverride) throws {
        let port: AVAudioSession.PortOverride = output == .speaker ? .speaker : .none
        let session = RTCAudioSession.sharedInstance()
        session.lockForConfiguration()
        defer { session.unlockForConfiguration() }
        do {
            try session.overrideOutputAudioPort(port)
        } catch {
            throw AudioOutputException(code: .override, message: error.localizedDescription)
        }
    }

    private func publish() {
        onChange?(currentDevice(), availableDevices())
    }

    private func availableDevices() -> [AudioDevice] {
        var devices = [Self.builtInSpeaker, Self.builtInReceiver]
        let inputs = AVAudioSession.sharedInstance().availableInputs ?? []
        for port in inputs where port.portType != .builtInMic {
            devices.append(audioDevice(from: port))
        }
        return devices
    }

    private func currentDevice() -> AudioDevice? {
        guard let port = AVAudioSession.sharedInstance().currentRoute.outputs.first else {
            return nil
        }
        return audioDevice(from: port)
    }

    private func audioDevice(from port: AVAudioSessionPortDescription) -> AudioDevice {
        AudioDevice(
            type: audioDeviceType(for: port.portType),
            nativeType: audioDeviceNativeType(for: port.portType),
            name: port.portName,
            id: audioDeviceId(port: port.portType, uid: port.uid)
        )
    }

    private static let builtInSpeaker = AudioDevice(
        type: .speaker,
        nativeType: "builtInSpeaker",
        name: "Speaker",
        id: "speaker"
    )

    private static let builtInReceiver = AudioDevice(
        type: .earpiece,
        nativeType: "builtInReceiver",
        name: "iPhone",
        id: "receiver"
    )
}
