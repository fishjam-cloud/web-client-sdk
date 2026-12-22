import AVFoundation
import Foundation
import WebRTC

/// Who is currently using the shared audio session.
enum PlaybackAudioUser {
    case room
    case livestream
}

/// Owns `RTCAudioSession` for a room and a livestream.
/// A livestream with no room plays as media. A room keeps call audio.
/// The first user sets the category and turns audio on. The last user turns it off.
final class PlaybackAudioSession {
    static let shared = PlaybackAudioSession()

    private let queue = DispatchQueue(label: "io.fishjam.playback-audio")
    private var users = Set<PlaybackAudioUser>()
    /// The WebRTC audio session configuration replaced while only a livestream is open.
    private var callConfiguration: RTCAudioSessionConfiguration?

    func add(_ user: PlaybackAudioUser) {
        queue.sync {
            let needsStart = users.isEmpty || !RTCAudioSession.sharedInstance().isAudioEnabled
            users.insert(user)
            applyConfiguration()
            guard needsStart else { return }
            activate()
        }
    }

    /// True while a room or a livestream holds the session. Other code must not turn audio off then.
    var isInUse: Bool {
        queue.sync { !users.isEmpty }
    }

    func remove(_ user: PlaybackAudioUser) {
        queue.sync {
            let removed = users.remove(user) != nil
            guard removed else { return }
            if users.isEmpty {
                deactivate()
            } else {
                applyConfiguration()
            }
        }
    }

    /// True while a livestream is open and no room is. Accessed only on [queue].
    private var receiveOnly: Bool {
        users.contains(.livestream) && !users.contains(.room)
    }

    /// While only a livestream is open, WebRTC uses a playback audio session, so received
    /// audio plays as media instead of as a call. The previous configuration comes back as
    /// soon as a room opens or the last user leaves. Must be called on [queue].
    private func applyConfiguration() {
        if receiveOnly == (callConfiguration != nil) {
            return
        }

        let configuration: RTCAudioSessionConfiguration
        if receiveOnly {
            callConfiguration = RTCAudioSessionConfiguration.webRTC()
            configuration = RTCAudioSessionConfiguration()
            configuration.category = AVAudioSession.Category.playback.rawValue
            configuration.categoryOptions = []
            configuration.mode = AVAudioSession.Mode.default.rawValue
        } else {
            guard let saved = callConfiguration else { return }
            configuration = saved
            callConfiguration = nil
        }
        RTCAudioSessionConfiguration.setWebRTC(configuration)

        // WebRTC applies its configuration only when audio first starts, so apply it now.
        // This sets category and mode without activating the session.
        let session = RTCAudioSession.sharedInstance()
        session.lockForConfiguration()
        do {
            try session.setConfiguration(configuration)
        } catch {
            FishjamLog.error("Fishjam audio session failed: \(error.localizedDescription)")
        }
        session.unlockForConfiguration()
    }

    private func activate() {
        let session = RTCAudioSession.sharedInstance()
        session.useManualAudio = true
        session.lockForConfiguration()
        do {
            if receiveOnly {
                try session.setCategory(
                    AVAudioSession.Category.playback,
                    mode: .default,
                    options: []
                )
            } else {
                try session.setCategory(
                    AVAudioSession.Category.playAndRecord,
                    mode: .voiceChat,
                    // No .defaultToSpeaker: playback starts on the earpiece, and .none returns there.
                    options: [.allowBluetoothHFP]
                )
            }
            try session.setActive(true)
        } catch {
            FishjamLog.error("Fishjam audio session failed: \(error.localizedDescription)")
        }
        session.unlockForConfiguration()
        session.isAudioEnabled = true
    }

    private func deactivate() {
        if callConfiguration != nil {
            applyConfiguration()
        }
        let session = RTCAudioSession.sharedInstance()
        session.lockForConfiguration()
        session.isAudioEnabled = false
        do {
            try session.setActive(false)
        } catch {
            FishjamLog.error("Fishjam audio session failed: \(error.localizedDescription)")
        }
        session.unlockForConfiguration()
    }
}
