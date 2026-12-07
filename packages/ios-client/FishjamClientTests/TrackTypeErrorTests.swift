import XCTest
@testable import FishjamClient

final class TrackTypeErrorTests: XCTestCase {
    func testTrackTypeReasonMapsToTrackTypeError() {
        var error = Fishjam_Sdk_Error()
        error.callErrorReason = .trackType
        XCTAssertTrue(isTrackTypeError(error))
        XCTAssertTrue(TrackTypeError().errorDescription?.contains("audio-only") == true)
    }

    func testAnotherReasonIsNotTrackTypeError() {
        var error = Fishjam_Sdk_Error()
        error.message = "Cannot add tracks before being accepted by the server"
        XCTAssertFalse(isTrackTypeError(error))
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
