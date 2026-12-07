import Foundation
import WebRTC

/// Thrown when a custom source id uses the prefix that the built-in devices own.
struct InvalidSourceIdError: LocalizedError {
    var errorDescription: String? {
        "Source ids that start with \(builtInSourcePrefix) belong to the built-in devices"
    }
}

/// Thrown when a custom source track is neither an audio track nor a video track.
public struct InvalidCustomTrackError: LocalizedError {
    public var errorDescription: String? {
        "A custom source must be an AudioTrack or a VideoTrack"
    }
}

/// The core keeps audio and video apart. Anything else cannot be published.
func customKindAndType(_ track: RTCMediaStreamTrack) throws -> (CoreTrackKind, CoreTrackType) {
    if track is RTCAudioTrack { return (.audio, .customAudio) }
    if track is RTCVideoTrack { return (.video, .customVideo) }
    throw InvalidCustomTrackError()
}

/// One custom track per source id, video or audio. The core publishes it, republishes it after a reconnect,
/// and replaces it on the same track id. This class keeps the track for each source id.
/// Setting nil unpublishes the track and does not stop it.
/// Call it on the main thread.
final class CustomSourceController {
    private let sources: LocalSources
    private let isOpen: () -> Bool
    private let captureGeneration: () -> Int
    private let onAudioPublished: () -> Void
    private var tracks: [String: RTCMediaStreamTrack] = [:]

    init(
        sources: LocalSources,
        isOpen: @escaping () -> Bool,
        captureGeneration: @escaping () -> Int,
        onAudioPublished: @escaping () -> Void = {}
    ) {
        self.sources = sources
        self.isOpen = isOpen
        self.captureGeneration = captureGeneration
        self.onAudioPublished = onAudioPublished
    }

    func track(sourceId: String) -> RTCMediaStreamTrack? {
        tracks[sourceId]
    }

    func set(sourceId: String, track: RTCMediaStreamTrack?) throws {
        guard !sourceId.hasPrefix(builtInSourcePrefix) else { throw InvalidSourceIdError() }
        guard isOpen() else { return }
        guard let track else {
            guard tracks.removeValue(forKey: sourceId) != nil else { return }
            sources.remove(sourceId: sourceId)
            return
        }
        if tracks[sourceId] === track { return }
        let (kind, type) = try customKindAndType(track)
        try sources.set(
            sourceId: sourceId,
            track: track,
            kind: kind,
            type: type,
            generation: captureGeneration()
        )
        tracks[sourceId] = track
        // A custom audio track does not start the audio session by itself. Remote audio does, so do the same here.
        if kind == .audio { onAudioPublished() }
    }

    func close() {
        tracks.removeAll()
    }
}
