import ExpoModulesCore
import Foundation

/**
 Signaling WebSocket that sends a protocol ping every 15 s and closes when a pong
 does not arrive within that same interval.
 */
public class SignalingSocketModule: Module {
  private var connections: [String: SocketConnection] = [:]

  private let pingInterval: TimeInterval = 15

  public func definition() -> ModuleDefinition {
    Name("FishjamSignalingSocket")

    Events("open", "message", "close", "error")

    Function("connect") { (socketId: String, url: String) in
      self.closeSocket(socketId: socketId, code: 1000, reason: "replaced")

      guard let socketURL = URL(string: url) else {
        self.sendEvent("error", [
          "socketId": socketId,
          "message": "Invalid URL: \(url)",
        ])
        self.sendEvent("close", [
          "socketId": socketId,
          "code": 1006,
          "reason": "",
          "wasClean": false,
        ])
        return
      }

      let connection = SocketConnection(
        socketId: socketId,
        url: socketURL,
        pingInterval: self.pingInterval,
        onEvent: { name, body in
          self.sendEvent(name, body)
        },
        onClosed: { closedId in
          self.connections.removeValue(forKey: closedId)
        }
      )
      self.connections[socketId] = connection
      connection.start()
    }

    Function("send") { (socketId: String, dataBase64: String) in
      self.connections[socketId]?.send(dataBase64: dataBase64)
    }

    Function("close") { (socketId: String, code: Int?, reason: String?) in
      self.closeSocket(socketId: socketId, code: code ?? 1000, reason: reason ?? "")
    }

    OnDestroy {
      for socketId in Array(self.connections.keys) {
        self.closeSocket(socketId: socketId, code: 1000, reason: "module destroyed")
      }
    }
  }

  private func closeSocket(socketId: String, code: Int, reason: String) {
    guard let connection = connections.removeValue(forKey: socketId) else { return }
    connection.close(code: code, reason: reason)
  }
}

private final class SocketConnection: NSObject, URLSessionWebSocketDelegate {
  private let socketId: String
  private let url: URL
  private let pingInterval: TimeInterval
  private let onEvent: (String, [String: Any]) -> Void
  private let onClosed: (String) -> Void

  private var session: URLSession!
  private var task: URLSessionWebSocketTask!
  private var pingTimer: Timer?
  private var pongTimeout: DispatchWorkItem?
  private var didClose = false
  private var didOpen = false

  init(
    socketId: String,
    url: URL,
    pingInterval: TimeInterval,
    onEvent: @escaping (String, [String: Any]) -> Void,
    onClosed: @escaping (String) -> Void
  ) {
    self.socketId = socketId
    self.url = url
    self.pingInterval = pingInterval
    self.onEvent = onEvent
    self.onClosed = onClosed
    super.init()
  }

  func start() {
    session = URLSession(configuration: .default, delegate: self, delegateQueue: OperationQueue.main)
    task = session.webSocketTask(with: url)
    task.resume()
    receiveLoop()
  }

  func send(dataBase64: String) {
    guard let data = Data(base64Encoded: dataBase64) else { return }
    task.send(.data(data)) { [weak self] error in
      guard let self, let error else { return }
      self.onEvent("error", [
        "socketId": self.socketId,
        "message": error.localizedDescription,
      ])
    }
  }

  func close(code: Int, reason: String) {
    stopPing()
    let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .goingAway
    task.cancel(with: closeCode, reason: reason.data(using: .utf8))
    finishClose(code: code, reason: reason, wasClean: code == 1000)
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    guard !didOpen else { return }
    didOpen = true
    onEvent("open", ["socketId": socketId])
    startPing()
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let reasonString = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    finishClose(code: closeCode.rawValue, reason: reasonString, wasClean: closeCode == .normalClosure)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let error else { return }
    onEvent("error", [
      "socketId": socketId,
      "message": error.localizedDescription,
    ])
    finishClose(code: 1006, reason: "", wasClean: false)
  }

  private func startPing() {
    stopPing()
    let timer = Timer.scheduledTimer(withTimeInterval: pingInterval, repeats: true) { [weak self] _ in
      self?.sendPing()
    }
    RunLoop.main.add(timer, forMode: .common)
    pingTimer = timer
    sendPing()
  }

  private func sendPing() {
    pongTimeout?.cancel()
    let timeout = DispatchWorkItem { [weak self] in
      guard let self, !self.didClose else { return }
      self.onEvent("error", [
        "socketId": self.socketId,
        "message": "WebSocket pong timeout",
      ])
      self.close(code: 1006, reason: "")
    }
    pongTimeout = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + pingInterval, execute: timeout)

    task.sendPing { [weak self] error in
      guard let self else { return }
      self.pongTimeout?.cancel()
      self.pongTimeout = nil
      if let error {
        self.onEvent("error", [
          "socketId": self.socketId,
          "message": error.localizedDescription,
        ])
        self.close(code: 1006, reason: "")
      }
    }
  }

  private func stopPing() {
    pingTimer?.invalidate()
    pingTimer = nil
    pongTimeout?.cancel()
    pongTimeout = nil
  }

  private func receiveLoop() {
    task.receive { [weak self] result in
      guard let self, !self.didClose else { return }
      switch result {
      case .failure(let error):
        self.onEvent("error", [
          "socketId": self.socketId,
          "message": error.localizedDescription,
        ])
        self.finishClose(code: 1006, reason: "", wasClean: false)
      case .success(let message):
        if case .data(let data) = message {
          self.onEvent("message", [
            "socketId": self.socketId,
            "data": data.base64EncodedString(),
          ])
        }
        self.receiveLoop()
      }
    }
  }

  private func finishClose(code: Int, reason: String, wasClean: Bool) {
    guard !didClose else { return }
    didClose = true
    stopPing()
    session.invalidateAndCancel()
    onEvent("close", [
      "socketId": socketId,
      "code": code,
      "reason": reason,
      "wasClean": wasClean,
    ])
    onClosed(socketId)
  }
}
