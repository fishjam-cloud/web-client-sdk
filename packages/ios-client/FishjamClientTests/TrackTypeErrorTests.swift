import XCTest
@testable import FishjamClient

final class TrackTypeErrorTests: XCTestCase {
    func testTrackTypeReasonMapsToTrackTypeError() {
        XCTAssertTrue(isTrackTypeError(CoreError.TrackType(detail: "video in an audio-only room")))
        XCTAssertTrue(TrackTypeError().errorDescription?.contains("audio-only") == true)
    }

    func testAnotherReasonIsNotTrackTypeError() {
        XCTAssertFalse(isTrackTypeError(coreFailure("Cannot add tracks before being accepted by the server")))
    }

    func testConnectedAudioOnlyRejectsBeforeTheCameraOpens() {
        XCTAssertTrue(rejectsVideo(connected: true, audioOnly: true))
    }

    func testNotConnectedOpensTheCameraAndPublishesInTheBackground() {
        XCTAssertFalse(rejectsVideo(connected: false, audioOnly: true))
        XCTAssertFalse(rejectsVideo(connected: true, audioOnly: false))
        XCTAssertFalse(rejectsVideo(connected: false, audioOnly: false))
    }
}
