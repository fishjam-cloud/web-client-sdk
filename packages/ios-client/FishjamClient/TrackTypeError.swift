import Foundation

/// Thrown when a video track is added in an audio-only room.
public struct TrackTypeError: Error, LocalizedError, Equatable, Sendable {
    public init() {}

    public var errorDescription: String? {
        "Attempted to add video track to audio-only room. "
            + "Please refer to the docs at https://docs.fishjam.io/how-to/backend/audio-only-calls"
    }
}

/// The peer is connected to an audio-only room, so the camera must not open.
func rejectsVideo(connected: Bool, audioOnly: Bool) -> Bool {
    connected && audioOnly
}

func isTrackTypeError(_ error: Error) -> Bool {
    if case .TrackType? = error as? CoreError {
        return true
    }
    return false
}
