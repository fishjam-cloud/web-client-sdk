import Foundation
import WebRTC

/// One entry from an [RTCStatsReport](https://developer.mozilla.org/en-US/docs/Web/API/RTCStatsReport).
/// Array and map fields are dropped. Numbers are `Double`.
public struct RtcStats: Equatable {
    public let id: String
    public let type: String
    public let timestampUs: Int64
    public let members: [String: RtcStatMember]

    public init(id: String, type: String, timestampUs: Int64, members: [String: RtcStatMember]) {
        self.id = id
        self.type = type
        self.timestampUs = timestampUs
        self.members = members
    }
}

/// One value from an [RTCStatsReport](https://developer.mozilla.org/en-US/docs/Web/API/RTCStatsReport) member.
/// Array and map values are dropped. Numbers are `Double`.
public enum RtcStatMember: Equatable {
    case bool(Bool)
    case number(Double)
    case text(String)
}

/// `audioLevel` of the first audio `media-source` report, from 0.0 to 1.0.
func audioLevel(_ stats: [RtcStats]) -> Double? {
    stats.first {
        $0.type == "media-source" && $0.text("kind") == "audio" && $0.number("audioLevel") != nil
    }?.number("audioLevel")
}

func rtcStats(from report: RTCStatisticsReport) -> [RtcStats] {
    report.statistics.values.map { stat in
        var members: [String: RtcStatMember] = [:]
        for (key, value) in stat.values {
            if let member = rtcStatMember(value) {
                members[key] = member
            }
        }
        return RtcStats(
            id: stat.id,
            type: stat.type,
            timestampUs: Int64(stat.timestamp_us),
            members: members
        )
    }
}

private func rtcStatMember(_ value: NSObject) -> RtcStatMember? {
    if let text = value as? String {
        return .text(text)
    }
    if let number = value as? NSNumber {
        if CFGetTypeID(number) == CFBooleanGetTypeID() {
            return .bool(number.boolValue)
        }
        return .number(number.doubleValue)
    }
    return nil
}

private extension RtcStats {
    func number(_ key: String) -> Double? {
        if case let .number(value) = members[key] { return value }
        return nil
    }

    func text(_ key: String) -> String? {
        if case let .text(value) = members[key] { return value }
        return nil
    }
}
