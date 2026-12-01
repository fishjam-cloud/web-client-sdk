import Foundation
import WebRTC
import os

/// Fishjam SDK logs. Nothing is written unless `enabled` is true.
/// The last `FishjamClient`, `LivestreamViewer`, or `LivestreamStreamer` created sets it.
enum FishjamLog {
    private static let gate = NSLock()
    private static var isEnabled = false
    private static var recorded: ((String) -> Void)?

    static var enabled: Bool {
        get {
            gate.lock()
            defer { gate.unlock() }
            return isEnabled
        }
        set {
            gate.lock()
            isEnabled = newValue
            gate.unlock()
            applyWebRTCLogging()
        }
    }

    static func debug(_ message: String) {
        write("DEBUG", message)
    }

    static func warn(_ message: String) {
        write("WARN", message)
    }

    static func error(_ message: String) {
        write("ERROR", message)
    }

    /// WebRTC internal logs. Info when `enabled` is true, otherwise off.
    static func applyWebRTCLogging() {
        RTCSetMinDebugLogLevel(enabled ? .info : .none)
    }

    /// Test hook. While set, lines are stored here instead of the console.
    static func record(_ sink: ((String) -> Void)?) {
        gate.lock()
        recorded = sink
        gate.unlock()
    }

    private static func write(_ level: String, _ message: String) {
        gate.lock()
        let logging = isEnabled
        let sink = recorded
        gate.unlock()
        guard logging else { return }
        let line = "[FISHJAM] \(level) \(message)"
        if let sink {
            sink(line)
            return
        }
        os_log("%{public}@", line)
    }
}
