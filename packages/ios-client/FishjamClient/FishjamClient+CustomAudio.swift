import Foundation
import WebRTC

extension FishjamClient {
    /// Creates an audio track that you fill with raw PCM audio. It does not use the microphone and does not
    /// need the microphone permission.
    ///
    /// Send audio with `CustomAudioTrack.pushAudioSamples`. Publish the track with
    /// `setCustomSource(sourceId:track:)`.
    /// `sampleRateHz` must be a positive multiple of 100, `channelCount` 1 or 2, and `maxBufferedDurationMs`
    /// at least 10. When you push audio faster than real time, the oldest audio beyond
    /// `maxBufferedDurationMs` is dropped.
    ///
    /// - Throws: `CustomAudioError` for other values.
    public func createCustomAudioTrack(
        sampleRateHz: Int = 48000,
        channelCount: Int = 1,
        maxBufferedDurationMs: Int = 60000
    ) throws -> CustomAudioTrack {
        try customAudio.create(
            sampleRateHz: sampleRateHz,
            channelCount: channelCount,
            maxBufferedDurationMs: maxBufferedDurationMs
        )
    }
}
