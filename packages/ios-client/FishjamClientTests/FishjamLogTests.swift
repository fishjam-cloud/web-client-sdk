import XCTest
@testable import FishjamClient

final class FishjamLogTests: XCTestCase {
    override func tearDown() {
        FishjamLog.enabled = false
        FishjamLog.record(nil)
        super.tearDown()
    }

    func testDisabledWritesNothing() {
        var lines: [String] = []
        FishjamLog.record { lines.append($0) }
        FishjamLog.enabled = false
        FishjamLog.error("hidden")
        XCTAssertTrue(lines.isEmpty)
    }

    func testEnabledWritesTheLine() {
        var lines: [String] = []
        FishjamLog.record { lines.append($0) }
        FishjamLog.enabled = true
        FishjamLog.warn("shown")
        XCTAssertEqual(lines, ["[FISHJAM] WARN shown"])
    }
}
