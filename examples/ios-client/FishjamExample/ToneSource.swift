import FishjamClient
import Foundation

/// Pushes a 440 Hz sine into `track` in real time: 20 ms chunks at 48 kHz, mono.
final class ToneSource {
    static let sampleRateHz = 48000
    private static let frequencyHz = 440.0
    private static let amplitude = 0.3
    private static let framesPerChunk = sampleRateHz / 50
    private static let chunkSeconds = 0.02

    private let track: CustomAudioTrack
    private let lock = NSLock()
    private var running = false
    private var thread: Thread?

    init(track: CustomAudioTrack) {
        self.track = track
    }

    func start() {
        lock.lock()
        defer { lock.unlock() }
        guard !running else { return }
        running = true
        let thread = Thread { [weak self] in self?.run() }
        thread.name = "fishjam-tone"
        self.thread = thread
        thread.start()
    }

    func stop() {
        lock.lock()
        let wasRunning = running
        running = false
        lock.unlock()
        guard wasRunning else { return }
        // The thread ends within one chunk. Stopping the track first would only drop its last pushes.
        track.stop()
    }

    private var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return running
    }

    private func run() {
        var phase = 0.0
        var deadline = ProcessInfo.processInfo.systemUptime
        while isRunning {
            var chunk = [Float](repeating: 0, count: Self.framesPerChunk)
            for frame in 0 ..< Self.framesPerChunk {
                chunk[frame] = Float(Self.amplitude * sin(phase))
                phase += 2 * Double.pi * Self.frequencyHz / Double(Self.sampleRateHz)
            }
            track.pushAudioSamples(chunk)
            deadline += Self.chunkSeconds
            let wait = deadline - ProcessInfo.processInfo.systemUptime
            if wait > 0 { Thread.sleep(forTimeInterval: wait) }
        }
    }
}
