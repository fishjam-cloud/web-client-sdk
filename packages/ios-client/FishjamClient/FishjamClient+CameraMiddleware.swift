import Foundation

extension FishjamClient {
    /// The middleware set by `setCameraTrackMiddleware(_:)`, or nil.
    public var currentCameraMiddleware: TrackMiddleware? { camera.middleware }

    /// Sets the middleware that changes the camera track before it is published, or removes it with nil.
    /// It runs on the open camera now, and on each later start. Setting it again replaces the previous one,
    /// and the previous one's `onClear` runs after the new track has replaced the old one in the room,
    /// or after the camera is muted.
    /// `startCamera()` still returns the raw camera track; show `roomState.localPeer.cameraTrack` to preview
    /// what is published.
    public func setCameraTrackMiddleware(_ middleware: TrackMiddleware?) async throws {
        try await camera.setMiddleware(middleware)
    }
}
