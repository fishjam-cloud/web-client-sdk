import Foundation
import WebRTC

/// Thrown when a custom audio setting is not valid. The text says which one.
public struct CustomAudioError: LocalizedError, Equatable {
    public let message: String

    public var errorDescription: String? {
        message
    }
}

func customAudioError(_ error: CoreAudioError) -> CustomAudioError {
    switch error {
    case let .InvalidConfig(detail):
        return CustomAudioError(message: detail)
    }
}

/// A custom audio track the app fills with raw PCM audio. It does not use the microphone and does not
/// need the microphone permission.
///
/// Publish `track` with `FishjamClient.setCustomSource(sourceId:track:)`.
public final class CustomAudioTrack {
    public let track: AudioTrack
    private let source: RTCExternalAudioSource
    private let scheduler: CoreAudioFrameScheduler
    private let onStopped: (AudioTrack) -> Void
    private let lock = NSLock()
    private var stopped = false

    init(
        track: AudioTrack,
        source: RTCExternalAudioSource,
        scheduler: CoreAudioFrameScheduler,
        onStopped: @escaping (AudioTrack) -> Void
    ) {
        self.track = track
        self.source = source
        self.scheduler = scheduler
        self.onStopped = onStopped
    }

    /// Sends `samples`, one value per channel per instant, channels interleaved. Values are in the range
    /// -1 to 1 and are clamped to it.
    ///
    /// The chunk can have any size. The SDK sends the audio in real time, in 10 ms steps. When you push
    /// less than that, the gap plays as silence. A stereo push with an odd number of values drops the last value.
    /// Pushes after `stop()` are dropped.
    public func pushAudioSamples(_ samples: [Float]) {
        guard isRunning else { return }
        scheduler.pushF32le(bytes: sampleBytes(samples))
    }

    /// Same as the `[Float]` version, with 16-bit integer samples.
    public func pushAudioSamples(_ samples: [Int16]) {
        guard isRunning else { return }
        scheduler.pushS16le(bytes: sampleBytes(samples))
    }

    /// Ends this track for good. Audio stops, and the track cannot be restarted.
    /// To send again, create a new track.
    /// Unpublish it first with `setCustomSource(sourceId:track:)` using nil, then stop it.
    public func stop() {
        lock.lock()
        let alreadyStopped = stopped
        stopped = true
        lock.unlock()
        guard !alreadyStopped else { return }
        // The scheduler waits for its thread, so no frame reaches the source after this.
        scheduler.stop()
        track.isEnabled = false
        onStopped(track)
    }

    private var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return !stopped
    }
}

/// The bytes of `samples` as the core takes them. iOS devices are little-endian, as the core expects.
func sampleBytes<Sample: Numeric>(_ samples: [Sample]) -> Data {
    samples.withUnsafeBytes { Data($0) }
}

/// Passes each 10 ms frame from the core to the WebRTC source.
final class ExternalAudioFrameSink: CoreAudioFrameSink, @unchecked Sendable {
    private let source: RTCExternalAudioSource
    private var samples: [Int16] = []

    init(source: RTCExternalAudioSource) {
        self.source = source
    }

    func onFrame(bytes: Data, frames: UInt32) {
        let count = bytes.count / MemoryLayout<Int16>.size
        if samples.count != count {
            samples = [Int16](repeating: 0, count: count)
        }
        samples.withUnsafeMutableBytes { destination in
            _ = bytes.copyBytes(to: destination, count: count * MemoryLayout<Int16>.size)
        }
        samples.withUnsafeBufferPointer { pointer in
            guard let base = pointer.baseAddress else { return }
            source.pushAudioFrame(withSamples: base, numberOfFrames: Int(frames))
        }
    }
}

final class CustomAudioFactory {
    private let session: MediaSession
    private let lock = NSLock()
    private var tracks: [CustomAudioTrack] = []

    init(session: MediaSession) {
        self.session = session
    }

    func create(sampleRateHz: Int, channelCount: Int, maxBufferedDurationMs: Int) throws -> CustomAudioTrack {
        try requireValidAudioConfig(
            sampleRateHz: sampleRateHz,
            channelCount: channelCount,
            maxBufferedDurationMs: maxBufferedDurationMs
        )
        let (source, track) = session.createCustomAudioTrack(sampleRateHz: sampleRateHz, channelCount: channelCount)
        let scheduler: CoreAudioFrameScheduler
        do {
            scheduler = try CoreAudioFrameScheduler(
                sampleRateHz: UInt32(sampleRateHz),
                channelCount: UInt32(channelCount),
                maxBufferedDurationMs: UInt32(maxBufferedDurationMs),
                sink: ExternalAudioFrameSink(source: source)
            )
        } catch let error as CoreAudioError {
            session.unregisterCustomTrack(track)
            throw customAudioError(error)
        }
        scheduler.start()
        let created = CustomAudioTrack(track: track, source: source, scheduler: scheduler) { [weak self] stopped in
            self?.session.unregisterCustomTrack(stopped)
        }
        lock.lock()
        tracks.append(created)
        lock.unlock()
        return created
    }

    func close() {
        lock.lock()
        let open = tracks
        tracks.removeAll()
        lock.unlock()
        open.forEach { $0.stop() }
    }
}

/// The checks and messages come from the core, so Android and iOS match. Throws `CustomAudioError`.
/// A negative number becomes 0, which the core refuses too.
func requireValidAudioConfig(sampleRateHz: Int, channelCount: Int, maxBufferedDurationMs: Int) throws {
    do {
        try coreAudioValidateTrackConfig(
            sampleRateHz: UInt32(clamping: max(sampleRateHz, 0)),
            channelCount: UInt32(clamping: max(channelCount, 0)),
            maxBufferedDurationMs: UInt32(clamping: max(maxBufferedDurationMs, 0))
        )
    } catch let error as CoreAudioError {
        throw customAudioError(error)
    }
}
