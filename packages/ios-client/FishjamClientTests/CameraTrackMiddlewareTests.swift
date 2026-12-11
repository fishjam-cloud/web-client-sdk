@testable import FishjamClient
import XCTest

private final class FakeTrack {
    let name: String

    init(_ name: String) {
        self.name = name
    }
}

/// Opens once, so a middleware can be held until the test decides it finished.
private final class Gate {
    private var isOpen = false
    private var continuation: CheckedContinuation<Void, Never>?

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { continuation in
            self.continuation = continuation
        }
    }

    func open() {
        isOpen = true
        continuation?.resume()
        continuation = nil
    }
}

private struct TestError: Error {}

@MainActor
final class CameraTrackMiddlewareTests: XCTestCase {
    private var events: [String] = []
    private let raw = FakeTrack("raw")

    private func record(_ track: FakeTrack) async {
        events.append("publish:\(track.name)")
    }

    private func middleware(_ name: String) -> (FakeTrack) async throws -> MiddlewareOutput<FakeTrack> {
        { _ in
            MiddlewareOutput(track: FakeTrack(name), onClear: { self.events.append("clear:\(name)") })
        }
    }

    func testPublishesTheOutputInsteadOfTheRawTrack() async throws {
        let sut = CameraTrackMiddleware<FakeTrack>()
        try await sut.update(middleware("blur"), raw: raw, publish: record)
        XCTAssertEqual(events, ["publish:blur"])
    }

    func testWithoutACameraOnlyTheOldOutputIsCleared() async throws {
        let sut = CameraTrackMiddleware<FakeTrack>()
        try await sut.update(middleware("blur"), raw: raw, publish: record)
        try await sut.update(middleware("gray"), raw: nil, publish: record)
        XCTAssertEqual(events, ["publish:blur", "clear:blur"])
    }

    func testReleaseRunsTheCleanupOnce() async throws {
        let sut = CameraTrackMiddleware<FakeTrack>()
        try await sut.update(middleware("blur"), raw: raw, publish: record)
        sut.release()
        sut.release()
        XCTAssertEqual(events, ["publish:blur", "clear:blur"])
    }

    func testReplacingPublishesTheNewTrackBeforeClearingTheOld() async throws {
        let sut = CameraTrackMiddleware<FakeTrack>()
        try await sut.update(middleware("blur"), raw: raw, publish: record)
        try await sut.update(middleware("gray"), raw: raw, publish: record)
        XCTAssertEqual(events, ["publish:blur", "publish:gray", "clear:blur"])
    }

    func testASlowMiddlewareReplacedWhileRunningIsClearedWhenItFinishes() async throws {
        let sut = CameraTrackMiddleware<FakeTrack>()
        let gate = Gate()
        let slow: (FakeTrack) async throws -> MiddlewareOutput<FakeTrack> = { _ in
            await gate.wait()
            return MiddlewareOutput(track: FakeTrack("slow"), onClear: { self.events.append("clear:slow") })
        }
        let slowUpdate = Task { try await sut.update(slow, raw: raw, publish: record) }
        await Task.yield()
        try await sut.update(middleware("fast"), raw: raw, publish: record)
        gate.open()
        try await slowUpdate.value
        XCTAssertEqual(events, ["publish:fast", "clear:slow"])
    }

    func testASlowMiddlewareReleasedWhileRunningIsClearedWhenItFinishes() async throws {
        let sut = CameraTrackMiddleware<FakeTrack>()
        let gate = Gate()
        let slow: (FakeTrack) async throws -> MiddlewareOutput<FakeTrack> = { _ in
            await gate.wait()
            return MiddlewareOutput(track: FakeTrack("slow"), onClear: { self.events.append("clear:slow") })
        }
        let slowUpdate = Task { try await sut.update(slow, raw: raw, publish: record) }
        await Task.yield()
        sut.release()
        gate.open()
        try await slowUpdate.value
        XCTAssertEqual(events, ["clear:slow"])
    }

    func testAMiddlewareThatThrowsKeepsTheOldOutput() async throws {
        let sut = CameraTrackMiddleware<FakeTrack>()
        try await sut.update(middleware("blur"), raw: raw, publish: record)
        let failing: (FakeTrack) async throws -> MiddlewareOutput<FakeTrack> = { _ in throw TestError() }
        do {
            try await sut.update(failing, raw: raw, publish: record)
            XCTFail("Expected the middleware error to be thrown")
        } catch is TestError {
            // expected
        }
        sut.release()
        XCTAssertEqual(events, ["publish:blur", "clear:blur"])
    }
}
