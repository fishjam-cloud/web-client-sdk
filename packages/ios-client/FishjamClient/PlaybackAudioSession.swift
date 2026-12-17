import AVFoundation
import Foundation
import WebRTC

/// Who is currently using the shared call audio session.
enum PlaybackAudioUser {
    case room
    case livestream
}

/// Owns `RTCAudioSession` for a room and a livestream.
/// The first user sets the category and turns audio on. The last user turns it off.
final class PlaybackAudioSession {
    static let shared = PlaybackAudioSession()

    private let queue = DispatchQueue(label: "io.fishjam.playback-audio")
    private var users = Set<PlaybackAudioUser>()

    func add(_ user: PlaybackAudioUser) {
        queue.sync {
            let first = users.isEmpty
            users.insert(user)
            guard first else { return }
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
            let last = users.isEmpty
            guard removed, last else { return }
            deactivate()
        }
    }

    private func activate() {
        #if targetEnvironment(simulator)
        // The simulator voice-processing audio unit aborts inside AudioUnitInitialize.
        #else
        let session = RTCAudioSession.sharedInstance()
        session.useManualAudio = true
        session.lockForConfiguration()
        do {
            try session.setCategory(
                AVAudioSession.Category.playAndRecord,
                mode: .voiceChat,
                // No .defaultToSpeaker: playback starts on the earpiece, and .none returns there.
                options: [.allowBluetoothHFP]
            )
            try session.setActive(true)
        } catch {
            FishjamLog.error("Fishjam audio session failed: \(error.localizedDescription)")
        }
        session.unlockForConfiguration()
        session.isAudioEnabled = true
        #endif
    }

    private func deactivate() {
        #if targetEnvironment(simulator)
        #else
        let session = RTCAudioSession.sharedInstance()
        session.lockForConfiguration()
        session.isAudioEnabled = false
        do {
            try session.setActive(false)
        } catch {
            FishjamLog.error("Fishjam audio session failed: \(error.localizedDescription)")
        }
        session.unlockForConfiguration()
        #endif
    }
}
