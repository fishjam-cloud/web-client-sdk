@testable import FishjamClient
import XCTest

final class RtcStatsTests: XCTestCase {
    func testAudioLevelIsTheFirstAudioMediaSource() {
        let stats = [
            stat("media-source", "video-source", ["kind": .text("video"), "audioLevel": .number(0.9)]),
            stat("media-source", "mic", ["kind": .text("audio"), "audioLevel": .number(0.42)]),
        ]

        XCTAssertEqual(audioLevel(stats), 0.42)
        XCTAssertNil(audioLevel([stat("inbound-rtp", "in", ["kind": .text("audio")])]))
    }

    private func stat(_ type: String, _ id: String, _ members: [String: RtcStatMember] = [:]) -> RtcStats {
        RtcStats(id: id, type: type, timestampUs: 0, members: members)
    }
}
