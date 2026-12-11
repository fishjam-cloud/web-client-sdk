import Foundation
import WebRTC

/// What a `TrackMiddleware` returns: the track to publish, and an optional cleanup.
/// `onClear` runs once, after the new track has replaced the old one in the room, or after the camera is muted.
/// The SDK does not stop `track`: stop it in `onClear` when you made it with `createCustomVideoTrack()`.
public struct MiddlewareResult {
    public let track: VideoTrack
    public let onClear: (() -> Void)?

    public init(track: VideoTrack, onClear: (() -> Void)? = nil) {
        self.track = track
        self.onClear = onClear
    }
}

/// Changes the camera track before it is published, for example to blur the background or apply a filter.
/// It runs each time the camera starts, and when it is set while the camera is on.
/// Return the camera track itself, or a track made with `createCustomVideoTrack()`.
public typealias TrackMiddleware = (VideoTrack) async throws -> MiddlewareResult
