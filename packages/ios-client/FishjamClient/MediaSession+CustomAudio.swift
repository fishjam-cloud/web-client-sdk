import Foundation
import WebRTC

extension MediaSession {
    /// The source takes raw audio from the app and does not use the microphone.
    func createCustomAudioTrack(sampleRateHz: Int, channelCount: Int) -> (RTCExternalAudioSource, RTCAudioTrack) {
        queue.sync {
            let source = ensureFactory().externalAudioSource(
                withSampleRateHz: Int32(sampleRateHz),
                channelCount: channelCount
            )
            let track = ensureFactory().audioTrack(with: source, trackId: UUID().uuidString)
            track.isEnabled = true
            customTracks.insert(ObjectIdentifier(track))
            return (source, track)
        }
    }
}
