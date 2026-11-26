import Foundation
import WebRTC

/// Everything that happens to a `FishjamClient`, delivered in order through `FishjamClient.events`.
public enum FishjamEvent {
    // MARK: Connection and auth

    /// `joinRoom` started connecting.
    case connectionStarted
    /// The server accepted the peer token. `audioOnly` is true for an audio-only room.
    case authSuccess(audioOnly: Bool)
    /// The server rejected the peer token. `disconnected` follows.
    case authError(AuthErrorReason)
    /// The peer is in the room. Sent again after every successful reconnection.
    case joined(peerId: String, peers: [PeerWithTracks])
    /// The server refused the join. `disconnected` follows.
    case joinError(JoinErrorReason)
    /// The connection failed for a reason that is not an auth or join error. `disconnected` follows.
    case connectionError(message: String)
    /// The client left the room or lost the connection for good. Never sent while reconnecting.
    case disconnected

    // MARK: Reconnection

    case reconnectionStarted
    /// Sent after `joined` once a reconnection succeeded.
    case reconnected
    /// Every reconnection attempt failed. `disconnected` follows.
    case reconnectionRetriesLimitReached

    // MARK: Remote peers and tracks

    /// A remote peer joined. Its tracks are listed, but their media is not ready yet.
    case peerJoined(PeerWithTracks)
    /// A remote peer left.
    /// Also sent for every remote peer after `reconnectionStarted`, and after `leaveRoom()`.
    case peerLeft(PeerWithTracks)
    /// A remote peer's metadata or tracks changed.
    case peerUpdated(PeerWithTracks)
    /// A remote track was added. Its media is not ready to show yet.
    case trackAdded(peerId: String, track: Track)
    /// A remote track's media can be shown.
    case trackReady(peerId: String, track: Track)
    /// A remote track was removed.
    case trackRemoved(peerId: String, track: Track)
    /// A remote track changed: its metadata, or which simulcast layer is active.
    /// Speaking state uses `voiceActivityChanged`.
    case trackUpdated(peerId: String, track: Track)
    /// A peer started or stopped speaking. Remote peers come from the server. The local peer is polled on the device.
    case voiceActivityChanged(peerId: String, trackId: String, vadStatus: VadStatus)

    // MARK: Local peer and tracks

    /// A local track was published. `type` is `camera` or `microphone`.
    case localTrackAdded(trackId: String, type: String)
    case localTrackRemoved(trackId: String)
    /// The camera was switched to another device. The track id stays.
    case localTrackReplaced(trackId: String)
    /// The camera or microphone was turned off. The track stays in the room, paused.
    case localTrackMuted(trackId: String)
    /// The camera or microphone was turned on again. The same track id carries the new media.
    case localTrackUnmuted(trackId: String)
    case localTrackBandwidthSet(trackId: String, limit: BandwidthLimit)
    case localTrackEncodingBandwidthSet(trackId: String, variant: Variant, kbps: Int)
    case localPeerMetadataChanged(metadata: [String: JSONValue])
}

extension FishjamEvent: @unchecked Sendable {}

/// Turns each core event into zero or more `FishjamEvent`s.
/// It remembers the last status, the room, and whether a reconnection is running.
/// Call it on the main thread, in the order the core sent the events.
struct FishjamEventMapper {
    private var peerStatus = PeerStatus.idle
    private var reconnecting = false
    private var retriesExhausted = false
    /// The status went from connected to connecting: a reconnection retry, not a new join.
    private var retrying = false
    private var room = RoomState.empty

    mutating func map(
        _ event: CoreEvent,
        media: [String: RTCMediaStreamTrack]
    ) -> [FishjamEvent] {
        if let remote = peerTrackEvent(of: event, media: media) {
            room = applying(remote, to: room)
            return [remote]
        }
        switch event {
        case let .authenticated(audioOnly):
            return [.authSuccess(audioOnly: audioOnly)]
        case .peerStatusChanged:
            guard let update = peerStatusUpdate(event) else { return [] }
            return mapStatus(update.peerStatus)
        case .reconnectionStatusChanged:
            guard let status = reconnectionStatusUpdate(event) else { return [] }
            return mapReconnection(status)
        case let .roomStateChanged(roomState):
            return mapRoom(makeRoomState(roomState).attaching(media))
        case let .voiceActivityChanged(peerId, trackId, status):
            return [
                .voiceActivityChanged(
                    peerId: peerId,
                    trackId: trackId,
                    vadStatus: vadStatus(of: status)
                )
            ]
        default:
            return []
        }
    }

    private mutating func mapStatus(_ status: PeerStatus) -> [FishjamEvent] {
        let previous = peerStatus
        peerStatus = status
        let wasActive = previous == .connecting || previous == .connected
        switch status {
        case .connecting:
            retrying = previous == .connected
            retriesExhausted = false
            // A retry is announced by reconnectionStarted, not by connectionStarted.
            return retrying ? [] : [.connectionStarted]
        case .connected:
            reconnecting = false
            // After a retry, the reconnection status reports joined and reconnected.
            let rejoined = retrying
            retrying = false
            return rejoined ? [] : [.joined(peerId: room.localPeer?.id ?? "", peers: room.remotePeers)]
        case let .error(failure):
            reconnecting = false
            retrying = false
            let skipError = retriesExhausted
            retriesExhausted = false
            var events: [FishjamEvent] = []
            if !skipError {
                events.append(failureEvent(failure))
            }
            if wasActive {
                events.append(.disconnected)
            }
            return events
        case .idle:
            reconnecting = false
            retrying = false
            retriesExhausted = false
            return wasActive ? [.disconnected] : []
        }
    }

    private func failureEvent(_ failure: ConnectionFailure) -> FishjamEvent {
        if let reason = failure.authReason {
            return .authError(reason)
        }
        if let reason = failure.joinReason {
            return .joinError(reason)
        }
        return .connectionError(message: failure.message)
    }

    private mutating func mapReconnection(_ status: ReconnectionStatus) -> [FishjamEvent] {
        switch status {
        case .reconnecting:
            guard !reconnecting else { return [] }
            reconnecting = true
            return [.reconnectionStarted]
        case .error:
            reconnecting = false
            retriesExhausted = true
            return [.reconnectionRetriesLimitReached]
        case .idle:
            guard reconnecting else { return [] }
            reconnecting = false
            guard let localPeer = room.localPeer else { return [] }
            return [
                .joined(peerId: localPeer.id, peers: room.remotePeers),
                .reconnected
            ]
        }
    }

    /// The core clears the remote peers on a connection loss without sending `peerLeft`.
    /// Report the peers that are gone from the new room, so the events match the room state.
    private mutating func mapRoom(_ next: RoomState) -> [FishjamEvent] {
        let remaining = Set(next.remotePeers.map(\.id))
        var events: [FishjamEvent] = []
        for peer in room.remotePeers where !remaining.contains(peer.id) {
            for track in peer.tracks {
                events.append(.trackRemoved(peerId: peer.id, track: track))
            }
            events.append(.peerLeft(peer))
        }
        room = RoomState(localPeer: next.localPeer, remotePeers: next.remotePeers)
        return events
    }
}

/// Fans events out to every stream made by `stream()`. Safe to use from any thread.
final class EventHub<Event>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuations: [UUID: AsyncStream<Event>.Continuation] = [:]

    func stream() -> AsyncStream<Event> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1024)) { continuation in
            let id = UUID()
            lock.lock()
            continuations[id] = continuation
            lock.unlock()
            continuation.onTermination = { [weak self] _ in
                self?.remove(id)
            }
        }
    }

    func emit(_ events: [Event]) {
        guard !events.isEmpty else { return }
        lock.lock()
        let targets = Array(continuations.values)
        lock.unlock()
        for event in events {
            targets.forEach { $0.yield(event) }
        }
    }

    func emit(_ event: Event) {
        emit([event])
    }

    func finish() {
        lock.lock()
        let targets = Array(continuations.values)
        continuations.removeAll()
        lock.unlock()
        targets.forEach { $0.finish() }
    }

    private func remove(_ id: UUID) {
        lock.lock()
        continuations.removeValue(forKey: id)
        lock.unlock()
    }
}
