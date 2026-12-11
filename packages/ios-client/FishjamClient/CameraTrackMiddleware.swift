import Foundation

/// The track a middleware made for one input, and the cleanup for it.
struct MiddlewareOutput<Track: AnyObject> {
    let track: Track
    let onClear: (() -> Void)?
}

/// Runs the camera middleware and keeps the output it made, so the output can be swapped and cleaned up.
/// Used on the main actor, like the rest of `CameraController`.
///
/// A request replaced while its middleware is still running is cleaned up when that middleware finishes.
/// `Track` is generic so tests can use fakes.
@MainActor
final class CameraTrackMiddleware<Track: AnyObject> {
    private var running: MiddlewareOutput<Track>?
    private var latest: Int?
    private var nextRequest = 0

    /// Nothing runs here, so it can be created from the nonisolated `CameraController.init`.
    nonisolated init() {}

    /// Applies `next` to `raw`, the open camera track, and gives `publish` the track to send.
    /// `publish` finishes before the old output is cleared, so the room keeps sending a track.
    /// With no `raw`, the camera is off: only the old output is cleared.
    /// Throws when `next` throws. The old output keeps running then.
    func update(
        _ next: ((Track) async throws -> MiddlewareOutput<Track>)?,
        raw: Track?,
        publish: @MainActor (Track) async throws -> Void
    ) async throws {
        nextRequest += 1
        let request = nextRequest
        latest = request
        guard let raw else {
            clearRunning()
            return
        }
        let output = try await next?(raw)
        guard latest == request else {
            clear(output)
            return
        }
        try await publish(output?.track ?? raw)
        let previous = running
        running = output
        clear(previous)
    }

    /// The camera stopped or the client was released. Clears the running output and drops requests in progress.
    func release() {
        latest = nil
        clearRunning()
    }

    private func clearRunning() {
        let old = running
        running = nil
        clear(old)
    }

    private func clear(_ output: MiddlewareOutput<Track>?) {
        output?.onClear?()
    }
}
