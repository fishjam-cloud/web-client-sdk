import FishjamClient
import SwiftUI
import WebRTC

/// The loudness of one remote audio track over its last 100 ms.
struct AudioLevel {
    let leftDbfs: Double
    let rightDbfs: Double
    let sampleRate: Int
    let channels: Int
    let updates: Int

    /// For example `L -13 dBFS  R -90 dBFS  48000 Hz  2 ch  updates 42`.
    var text: String {
        String(
            format: "L %.0f dBFS  R %.0f dBFS  %d Hz  %d ch  updates %d",
            leftDbfs,
            rightDbfs,
            sampleRate,
            channels,
            updates
        )
    }
}

/// Measures the loudness of the remote audio tracks, microphone and custom audio, by room track id.
/// It reads the audio that WebRTC decodes for each track, so it needs nothing from the SDK.
/// The audio arrives on a WebRTC thread. The levels are updated on the main thread.
final class AudioLevels: ObservableObject {
    @Published private(set) var levels: [String: AudioLevel] = [:]
    private var running: [String: (track: AudioTrack, renderer: LevelRenderer)] = [:]

    /// Measures every audio track in `peers` and stops measuring the others.
    func listen(to peers: [PeerWithTracks]) {
        var wanted: [String: AudioTrack] = [:]
        for peer in peers {
            for track in [peer.microphoneTrack].compactMap({ $0 }) + peer.customAudioTracks {
                if let audio = track.audioTrack { wanted[track.trackId] = audio }
            }
        }
        for trackId in running.keys where wanted[trackId] == nil { stop(trackId) }
        for (trackId, audio) in wanted where running[trackId] == nil { start(trackId, audio) }
    }

    func stopAll() {
        for trackId in Array(running.keys) { stop(trackId) }
    }

    private func start(_ trackId: String, _ audio: AudioTrack) {
        let renderer = LevelRenderer { [weak self] level in
            DispatchQueue.main.async {
                guard let self, self.running[trackId] != nil else { return }
                self.levels[trackId] = level
            }
        }
        running[trackId] = (audio, renderer)
        audio.add(renderer)
    }

    private func stop(_ trackId: String) {
        if let entry = running.removeValue(forKey: trackId) {
            entry.track.remove(entry.renderer)
        }
        levels.removeValue(forKey: trackId)
    }
}

/// Adds up the squares of the 16-bit samples WebRTC hands over, and reports once for each 100 ms.
private final class LevelRenderer: NSObject, RTCAudioRenderer {
    private let report: (AudioLevel) -> Void
    private var sumLeft = 0.0
    private var sumRight = 0.0
    private var frames = 0
    private var updates = 0

    init(report: @escaping (AudioLevel) -> Void) {
        self.report = report
    }

    func renderPCMBuffer(
        _ audioData: UnsafeRawPointer,
        bitsPerSample: Int32,
        sampleRate: Int32,
        numberOfChannels: Int,
        numberOfFrames: Int
    ) {
        guard bitsPerSample == 16, sampleRate > 0, numberOfChannels > 0, numberOfFrames > 0 else { return }
        let samples = audioData.assumingMemoryBound(to: Int16.self)
        for frame in 0 ..< numberOfFrames {
            let left = Double(samples[frame * numberOfChannels]) / Self.fullScale
            let right = numberOfChannels > 1 ? Double(samples[frame * numberOfChannels + 1]) / Self.fullScale : left
            sumLeft += left * left
            sumRight += right * right
        }
        frames += numberOfFrames
        guard frames >= Int(sampleRate) / Self.reportsPerSecond else { return }
        updates += 1
        report(AudioLevel(
            leftDbfs: Self.dbfs(sumLeft, frames),
            rightDbfs: Self.dbfs(sumRight, frames),
            sampleRate: Int(sampleRate),
            channels: numberOfChannels,
            updates: updates
        ))
        sumLeft = 0
        sumRight = 0
        frames = 0
    }

    private static func dbfs(_ sumOfSquares: Double, _ count: Int) -> Double {
        let rms = count == 0 ? 0 : (sumOfSquares / Double(count)).squareRoot()
        return rms <= 3.2e-5 ? floorDbfs : max(floorDbfs, 20 * log10(rms))
    }

    private static let fullScale = 32768.0
    private static let reportsPerSecond = 10
    private static let floorDbfs = -90.0
}

extension JoinView {
    var customAudioButton: some View {
        prominentButton(toneSource == nil ? "Custom audio off" : "Custom audio on", identifier: "custom-audio") {
            notice = ""
            if let toneSource {
                self.toneSource = nil
                Task {
                    try? await client.setCustomSource(sourceId: "audio", track: nil)
                    toneSource.stop()
                }
                return
            }
            do {
                let created = try client.createCustomAudioTrack(sampleRateHz: ToneSource.sampleRateHz)
                let source = ToneSource(track: created)
                source.start()
                toneSource = source
                Task {
                    do {
                        try await client.setCustomSource(sourceId: "audio", track: created.track)
                    } catch {
                        notice = error.localizedDescription
                    }
                }
            } catch {
                notice = error.localizedDescription
            }
        }
    }

    /// The tracks to measure change when a peer joins, leaves, or its audio track becomes ready.
    var audioLevelsKey: [String] {
        client.roomState.remotePeers.flatMap { peer in
            [peer.microphoneTrack].compactMap { $0 } + peer.customAudioTracks
        }
        .map { "\($0.trackId)-\($0.audioTrack != nil)" }
    }

    func applyAudioLevels() {
        if showAudioLevels {
            audioLevels.listen(to: client.roomState.remotePeers)
        } else {
            audioLevels.stopAll()
        }
    }

    /// A button that shows or hides one line for each audio track of `peer`, like the camera limits.
    @ViewBuilder
    func remoteAudioLevels(_ peer: PeerWithTracks) -> some View {
        if peer.microphoneTrack != nil || !peer.customAudioTracks.isEmpty {
            Button(showAudioLevels ? "Hide audio levels" : "Show audio levels") {
                showAudioLevels.toggle()
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("audio-levels-toggle")
            if showAudioLevels {
                if let microphone = peer.microphoneTrack {
                    audioLevelLine("Microphone", microphone, identifier: "microphone-level")
                }
                ForEach(peer.customAudioTracks, id: \.trackId) { track in
                    audioLevelLine("Custom audio", track, identifier: "custom-audio-level")
                }
            }
        }
    }

    private func audioLevelLine(_ name: String, _ track: Track, identifier: String) -> some View {
        Text("\(name): \(audioLevels.levels[track.trackId]?.text ?? "no audio yet")")
            .font(.caption)
            .accessibilityIdentifier(identifier)
    }
}
