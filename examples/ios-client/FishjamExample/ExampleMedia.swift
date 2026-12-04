import FishjamClient
import SwiftUI
import UIKit

struct ReceivedRate: View {
    let client: FishjamClient
    let trackId: String
    @State private var label = "Measuring..."

    var body: some View {
        Text(label)
            .font(.caption)
            .accessibilityIdentifier("received-kbps")
            .task(id: trackId) {
                var previousBytes: Double?
                var previousAt = Date()
                while !Task.isCancelled {
                    let stats = await client.getStatistics(trackId: trackId)
                    let now = Date()
                    if stats.isEmpty {
                        label = "No stats yet"
                    } else if let bytes = inboundVideoBytesReceived(stats) {
                        if let previous = previousBytes,
                           let rate = receivedKilobitsPerSecond(
                               previousBytes: previous,
                               bytes: bytes,
                               elapsedSeconds: now.timeIntervalSince(previousAt)
                           ) {
                            label = "\(rate) kb/s"
                        } else {
                            label = "Measuring..."
                        }
                        previousBytes = bytes
                        previousAt = now
                    } else {
                        label = "No video stats"
                    }
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                }
            }
    }
}

func peerDisplayName(_ peer: PeerWithTracks) -> String {
    if case .object(let object) = peer.metadata?.peer,
       case .string(let name) = object["name"],
       !name.isEmpty {
        return name
    }
    return peer.id
}

func inboundVideoBytesReceived(_ stats: [RtcStats]) -> Double? {
    stats.first { stat in
        stat.type == "inbound-rtp" &&
            statMemberText(stat, "kind") == "video" &&
            statMemberNumber(stat, "bytesReceived") != nil
    }.flatMap { statMemberNumber($0, "bytesReceived") }
}

func receivedKilobitsPerSecond(previousBytes: Double, bytes: Double, elapsedSeconds: Double) -> Int64? {
    guard elapsedSeconds > 0, bytes >= previousBytes else { return nil }
    return Int64((bytes - previousBytes) * 8 / elapsedSeconds / 1024)
}

private func statMemberNumber(_ stat: RtcStats, _ key: String) -> Double? {
    if case let .number(value) = stat.members[key] { return value }
    return nil
}

private func statMemberText(_ stat: RtcStats, _ key: String) -> String? {
    if case let .text(value) = stat.members[key] { return value }
    return nil
}
