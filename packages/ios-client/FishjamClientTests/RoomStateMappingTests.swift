@testable import FishjamClient
import WebRTC
import XCTest

final class RoomStateMappingTests: XCTestCase {
    func testMapsLocalMicrophoneAndRemoteCamera() {
        var local = Fishjam_Sdk_PeerState()
        local.id = "local"
        local.metadataJson = #"{"peer":{"name":"me"}}"#
        local.microphoneTrack = track("local:mic", .microphone)

        var remote = Fishjam_Sdk_PeerState()
        remote.id = "remote"
        remote.cameraTrack = track("remote:cam", .camera)

        var proto = Fishjam_Sdk_RoomState()
        proto.localPeer = local
        proto.remotePeers = [remote]

        let room = makeRoomState(proto)

        XCTAssertEqual(room.localPeer?.id, "local")
        let peer = jsonObject(room.localPeer?.metadata?.peer)
        XCTAssertEqual(peer?["name"], .string("me"))
        XCTAssertNil(room.localPeer?.metadata?.server)
        XCTAssertEqual(room.localPeer?.microphoneTrack?.metadata?.type, "microphone")
        XCTAssertEqual(room.localPeer?.microphoneTrack?.metadata?.paused, false)
        XCTAssertNil(room.localPeer?.cameraTrack)
        XCTAssertEqual(room.remotePeers.count, 1)
        XCTAssertEqual(room.remotePeers.first?.id, "remote")
        XCTAssertEqual(room.remotePeers.first?.cameraTrack?.metadata?.type, "camera")
        XCTAssertNil(room.remotePeers.first?.metadata)
    }

    func testPeerJoinedAddsRemotePeerSplitByTrackType() {
        var camera = track("remote:cam", .camera)
        var custom = track("remote:custom", .customVideo)
        var peer = Fishjam_Sdk_PeerState()
        peer.id = "remote"
        peer.cameraTrack = camera
        peer.customVideoTracks = [custom]
        peer.tracks = [camera, custom]
        var joined = Fishjam_Sdk_PeerJoined()
        joined.peer = peer
        var event = Fishjam_Sdk_SdkEvent()
        event.peerJoined = joined

        let mapped = peerTrackEvent(of: event, media: [:])
        guard case let .peerJoined(joinedPeer)? = mapped else {
            return XCTFail("expected peerJoined")
        }
        let room = applying(mapped!, to: .empty)

        XCTAssertEqual(joinedPeer.cameraTrack?.trackId, "remote:cam")
        XCTAssertEqual(joinedPeer.customVideoTracks.map(\.trackId), ["remote:custom"])
        XCTAssertEqual(room.remotePeers.map(\.id), ["remote"])
        XCTAssertEqual(room.remotePeers[0].cameraTrack?.metadata?.type, "camera")
    }

    func testTrackReadyThenRemovedUpdatesThePeer() {
        var peer = Fishjam_Sdk_PeerState()
        peer.id = "remote"
        peer.cameraTrack = track("remote:cam", .camera)
        peer.tracks = [peer.cameraTrack]
        var joined = Fishjam_Sdk_PeerJoined()
        joined.peer = peer
        var joinedEvent = Fishjam_Sdk_SdkEvent()
        joinedEvent.peerJoined = joined
        var room = applying(peerTrackEvent(of: joinedEvent, media: [:])!, to: .empty)

        var ready = Fishjam_Sdk_TrackReady()
        ready.peerID = "remote"
        ready.track = track("remote:cam", .camera)
        var readyEvent = Fishjam_Sdk_SdkEvent()
        readyEvent.trackReady = ready
        guard case let .trackReady(peerId, readyTrack)? = peerTrackEvent(of: readyEvent, media: [:]) else {
            return XCTFail("expected trackReady")
        }
        room = applying(.trackReady(peerId: peerId, track: readyTrack), to: room)
        XCTAssertEqual(room.remotePeers[0].cameraTrack?.trackId, "remote:cam")

        room = applying(.trackRemoved(peerId: "remote", track: readyTrack), to: room)
        XCTAssertNil(room.remotePeers[0].cameraTrack)
        XCTAssertTrue(room.remotePeers[0].tracks.isEmpty)

        room = applying(.peerLeft(room.remotePeers[0]), to: room)
        XCTAssertTrue(room.remotePeers.isEmpty)
    }

    func testSplitsPeerAndServerMetadata() {
        var local = Fishjam_Sdk_PeerState()
        local.id = "local"
        local.metadataJson = #"{"peer":{"name":"me"},"server":{"role":"host"}}"#

        var raw = Fishjam_Sdk_PeerState()
        raw.id = "raw"
        raw.metadataJson = #"{"name":"raw"}"#

        var blank = Fishjam_Sdk_PeerState()
        blank.id = "blank"
        blank.metadataJson = ""

        var proto = Fishjam_Sdk_RoomState()
        proto.localPeer = local
        proto.remotePeers = [raw, blank]

        let room = makeRoomState(proto)
        let peer = jsonObject(room.localPeer?.metadata?.peer)
        let server = jsonObject(room.localPeer?.metadata?.server)
        XCTAssertEqual(peer?["name"], .string("me"))
        XCTAssertEqual(server?["role"], .string("host"))

        let rawPeer = jsonObject(room.remotePeers[0].metadata?.peer)
        XCTAssertEqual(rawPeer?["name"], .string("raw"))
        XCTAssertNil(room.remotePeers[0].metadata?.server)
        XCTAssertNil(room.remotePeers[1].metadata)
    }

    func testJSONValueRoundTrip() throws {
        let value = JSONValue.object([
            "name": .string("me"),
            "n": .number(1),
            "ok": .bool(true),
            "gone": .null,
            "list": .array([.string("a")])
        ])
        let data = try JSONEncoder().encode(value)
        XCTAssertEqual(try JSONDecoder().decode(JSONValue.self, from: data), value)
        XCTAssertThrowsError(try JSONEncoder().encode(JSONValue.number(.nan)))
    }

    func testMapsSimulcastConfigAndCurrentEncoding() {
        var camera = track("remote:cam", .camera)
        var simulcast = Fishjam_Sdk_SimulcastConfig()
        simulcast.enabled = true
        simulcast.enabledVariants = [.low, .medium]
        simulcast.disabledVariants = [.high]
        camera.simulcastConfig = simulcast
        camera.encoding = .medium

        var remote = Fishjam_Sdk_PeerState()
        remote.id = "remote"
        remote.cameraTrack = camera
        remote.tracks = [camera]
        var proto = Fishjam_Sdk_RoomState()
        proto.remotePeers = [remote]

        let mapped = makeRoomState(proto).remotePeers[0].cameraTrack
        XCTAssertEqual(mapped?.simulcastConfig.enabled, true)
        XCTAssertEqual(mapped?.simulcastConfig.enabledVariants, [.low, .medium])
        XCTAssertEqual(mapped?.simulcastConfig.disabledVariants, [.high])
        XCTAssertEqual(mapped?.encoding, .medium)
        XCTAssertNil(mapped?.videoTrack)
    }

    func testRoomSnapshotKeepsTheAttachedMediaTrack() {
        var first = track("remote:cam", .camera)
        first.encoding = .low
        var firstPeer = Fishjam_Sdk_PeerState()
        firstPeer.id = "remote"
        firstPeer.cameraTrack = first
        firstPeer.tracks = [first]
        var firstRoom = Fishjam_Sdk_RoomState()
        firstRoom.remotePeers = [firstPeer]

        let factory = RTCPeerConnectionFactory()
        let video = factory.videoTrack(with: factory.videoSource(), trackId: "remote-video")
        let attached = makeRoomState(firstRoom).attaching(["remote:cam": video])
        XCTAssertTrue(attached.remotePeers[0].cameraTrack?.videoTrack === video)

        var next = track("remote:cam", .camera)
        next.encoding = .high
        var simulcast = Fishjam_Sdk_SimulcastConfig()
        simulcast.enabled = true
        simulcast.enabledVariants = [.high]
        next.simulcastConfig = simulcast
        var nextPeer = Fishjam_Sdk_PeerState()
        nextPeer.id = "remote"
        nextPeer.cameraTrack = next
        nextPeer.tracks = [next]
        var nextRoom = Fishjam_Sdk_RoomState()
        nextRoom.remotePeers = [nextPeer]

        let refreshed = makeRoomState(nextRoom).attaching(["remote:cam": video])
        XCTAssertTrue(refreshed.remotePeers[0].cameraTrack?.videoTrack === video)
        XCTAssertEqual(refreshed.remotePeers[0].cameraTrack?.encoding, .high)
        XCTAssertEqual(refreshed.remotePeers[0].cameraTrack?.simulcastConfig.enabledVariants, [.high])
    }

    func testMapsSpeechOnTheMicrophoneAndSilenceByDefault() {
        let quiet = track("local:mic", .microphone)
        var speech = track("remote:mic", .microphone)
        speech.vadStatus = .speech
        var local = Fishjam_Sdk_PeerState()
        local.id = "local"
        local.microphoneTrack = quiet
        local.tracks = [quiet]
        var remote = Fishjam_Sdk_PeerState()
        remote.id = "remote"
        remote.microphoneTrack = speech
        remote.tracks = [speech]
        var proto = Fishjam_Sdk_RoomState()
        proto.localPeer = local
        proto.remotePeers = [remote]

        let room = makeRoomState(proto)

        XCTAssertEqual(room.localPeer?.microphoneTrack?.vadStatus, .silence)
        XCTAssertEqual(room.remotePeers[0].microphoneTrack?.vadStatus, .speech)
        XCTAssertEqual(voiceActivityMap(of: room), ["local": false, "remote": true])
    }

    func testTrackUpdatedAppliesVadStatus() {
        let quiet = track("remote:mic", .microphone)
        var peer = Fishjam_Sdk_PeerState()
        peer.id = "remote"
        peer.microphoneTrack = quiet
        peer.tracks = [quiet]
        var joinedMessage = Fishjam_Sdk_PeerJoined()
        joinedMessage.peer = peer
        var joined = Fishjam_Sdk_SdkEvent()
        joined.peerJoined = joinedMessage

        var speech = quiet
        speech.vadStatus = .speech
        var updatedMessage = Fishjam_Sdk_TrackUpdated()
        updatedMessage.peerID = "remote"
        updatedMessage.track = speech
        var updatedEvent = Fishjam_Sdk_SdkEvent()
        updatedEvent.trackUpdated = updatedMessage

        let updated = peerTrackEvent(of: updatedEvent, media: [:])
        let room = applying(updated!, to: applying(peerTrackEvent(of: joined, media: [:])!, to: .empty))

        if case let .trackUpdated(_, track) = updated {
            XCTAssertEqual(track.vadStatus, .speech)
        } else {
            XCTFail("expected trackUpdated")
        }
        XCTAssertEqual(room.remotePeers[0].microphoneTrack?.vadStatus, .speech)
        XCTAssertEqual(voiceActivityMap(of: room), ["remote": true])
    }

    func testVoiceActivityChangedSetsTheRemoteMicrophone() {
        let quiet = track("remote:mic", .microphone)
        var peer = Fishjam_Sdk_PeerState()
        peer.id = "remote"
        peer.microphoneTrack = quiet
        peer.tracks = [quiet]
        var proto = Fishjam_Sdk_RoomState()
        proto.remotePeers = [peer]
        let room = makeRoomState(proto)

        let speaking = room.withVoiceActivity(peerId: "remote", trackId: "remote:mic", status: .speech)
        let otherPeer = room.withVoiceActivity(peerId: "someone-else", trackId: "remote:mic", status: .speech)
        let otherTrack = room.withVoiceActivity(peerId: "remote", trackId: "remote:cam", status: .speech)

        XCTAssertEqual(speaking.remotePeers[0].microphoneTrack?.vadStatus, .speech)
        XCTAssertEqual(voiceActivityMap(of: speaking), ["remote": true])
        XCTAssertEqual(otherPeer.remotePeers[0].microphoneTrack?.vadStatus, .silence)
        XCTAssertEqual(otherTrack.remotePeers[0].microphoneTrack?.vadStatus, .silence)
    }

    private func track(_ id: String, _ type: Fishjam_Sdk_TrackType) -> Fishjam_Sdk_TrackState {
        var metadata = Fishjam_Sdk_TrackMetadata()
        metadata.type = type
        metadata.paused = false
        var state = Fishjam_Sdk_TrackState()
        state.trackID = id
        state.metadata = metadata
        return state
    }

    private func jsonObject(_ value: JSONValue?) -> [String: JSONValue]? {
        if case .object(let object) = value {
            return object
        }
        return nil
    }
}
