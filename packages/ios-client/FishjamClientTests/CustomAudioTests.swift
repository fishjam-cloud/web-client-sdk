import WebRTC
import XCTest

@testable import FishjamClient

final class CustomAudioTests: XCTestCase {
    func testAnAudioTrackIsSentToTheCoreAsCustomAudio() throws {
        let core = FakeLocalSourceCore()
        let controller = makeController(core)
        try controller.set(sourceId: "tone", track: makeAudioTrack(id: "tone"))
        XCTAssertEqual(core.set.first?.kind, .audio)
        XCTAssertEqual(core.set.first?.type, .customAudio)
    }

    func testAudioAndVideoShareTheSourceIdSpace() throws {
        let core = FakeLocalSourceCore()
        let controller = makeController(core)
        try controller.set(sourceId: "shared", track: makeAudioTrack(id: "a"))
        try controller.set(sourceId: "shared", track: makeVideoTrack(id: "v"))
        XCTAssertEqual(core.set.map(\.kind), [.audio, .video])
        try controller.set(sourceId: "shared", track: nil)
        XCTAssertEqual(core.removed, ["shared"])
    }

    func testTheAudioTrackSetForASourceCanBeReadBack() throws {
        let controller = makeController(FakeLocalSourceCore())
        let audio = makeAudioTrack(id: "tone")
        try controller.set(sourceId: "tone", track: audio)
        XCTAssertTrue(controller.track(sourceId: "tone") === audio)
    }

    func testBuiltInSourceIdsAreRejectedForAudioToo() {
        let core = FakeLocalSourceCore()
        let controller = makeController(core)
        XCTAssertThrowsError(try controller.set(sourceId: cameraSourceId, track: makeAudioTrack(id: "a")))
        XCTAssertEqual(core.set.count, 0)
    }

    func testTrackSettingsAreCheckedByTheCore() {
        XCTAssertNoThrow(
            try requireValidAudioConfig(sampleRateHz: 48000, channelCount: 1, maxBufferedDurationMs: 60000)
        )
        XCTAssertNoThrow(
            try requireValidAudioConfig(sampleRateHz: 16000, channelCount: 2, maxBufferedDurationMs: 10)
        )
        assertInvalid(sampleRateHz: 44150, channelCount: 1, bufferMs: 100, mentions: "sampleRateHz")
        assertInvalid(sampleRateHz: 0, channelCount: 1, bufferMs: 100, mentions: "sampleRateHz")
        assertInvalid(sampleRateHz: -48000, channelCount: 1, bufferMs: 100, mentions: "sampleRateHz")
        assertInvalid(sampleRateHz: 48000, channelCount: 3, bufferMs: 100, mentions: "channelCount")
        assertInvalid(sampleRateHz: 48000, channelCount: 1, bufferMs: 9, mentions: "maxBufferedDurationMs")
    }

    func testSamplesBecomeLittleEndianBytes() {
        // 1.0 is 0x3F800000 and -0.5 is 0xBF000000.
        let floats = sampleBytes([Float(1.0), Float(-0.5)])
        XCTAssertEqual(Array(floats), [0x00, 0x00, 0x80, 0x3F, 0x00, 0x00, 0x00, 0xBF])
        let shorts = sampleBytes([Int16(1), Int16(-2), Int16(0x1234)])
        XCTAssertEqual(Array(shorts), [0x01, 0x00, 0xFE, 0xFF, 0x34, 0x12])
    }

    func testPushedSamplesComeOutOfTheCoreAsOneFramePerTick() throws {
        let sink = RecordingSink()
        let scheduler = try CoreAudioFrameScheduler(
            sampleRateHz: 48000,
            channelCount: 1,
            maxBufferedDurationMs: 1000,
            sink: sink
        )
        scheduler.pushF32le(bytes: sampleBytes([Float](repeating: 0.5, count: 480 * 2)))
        scheduler.pushS16le(bytes: sampleBytes([Int16](repeating: 1000, count: 480)))
        scheduler.start()
        Thread.sleep(forTimeInterval: 0.2)
        scheduler.stop()
        let frames = sink.frames
        XCTAssertGreaterThanOrEqual(frames.count, 4)
        XCTAssertTrue(frames.allSatisfy { $0.frames == 480 && $0.samples.count == 480 })
        XCTAssertTrue(frames[0].samples.allSatisfy { abs(Int($0) - 16384) <= 1 })
        XCTAssertTrue(frames[2].samples.allSatisfy { $0 == 1000 })
        XCTAssertTrue(frames[3].samples.allSatisfy { $0 == 0 })
    }

    private func assertInvalid(
        sampleRateHz: Int,
        channelCount: Int,
        bufferMs: Int,
        mentions: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        XCTAssertThrowsError(
            try requireValidAudioConfig(
                sampleRateHz: sampleRateHz,
                channelCount: channelCount,
                maxBufferedDurationMs: bufferMs
            ),
            file: file,
            line: line
        ) { error in
            XCTAssertTrue((error as? CustomAudioError)?.message.contains(mentions) == true, file: file, line: line)
        }
    }

    private func makeController(_ core: FakeLocalSourceCore) -> CustomSourceController {
        let sources = LocalSources(core: core, sink: FakeLocalSourceSink())
        return CustomSourceController(sources: sources, isOpen: { true }, captureGeneration: { 1 })
    }
}

private func makeAudioTrack(id: String) -> AudioTrack {
    RTCPeerConnectionFactory.initialize()
    let factory = RTCPeerConnectionFactory()
    return factory.audioTrack(withTrackId: id)
}

private final class RecordingSink: CoreAudioFrameSink, @unchecked Sendable {
    struct Frame {
        let samples: [Int16]
        let frames: UInt32
    }

    private let lock = NSLock()
    private var recorded: [Frame] = []

    var frames: [Frame] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }

    func onFrame(bytes: Data, frames: UInt32) {
        var samples = [Int16](repeating: 0, count: bytes.count / MemoryLayout<Int16>.size)
        _ = samples.withUnsafeMutableBytes { bytes.copyBytes(to: $0) }
        lock.lock()
        recorded.append(Frame(samples: samples, frames: frames))
        lock.unlock()
    }
}
