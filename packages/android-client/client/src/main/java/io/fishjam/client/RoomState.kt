package io.fishjam.client

import fishjam.sdk.SdkApi
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.webrtc.AudioTrack
import org.webrtc.MediaStreamTrack
import org.webrtc.VideoTrack

data class TrackMetadata(
    val type: String,
    val paused: Boolean,
    val displayName: String?
)

enum class VadStatus {
    Silence,
    Speech
}

data class Track(
    val trackId: String,
    val metadata: TrackMetadata?,
    val videoTrack: VideoTrack?,
    val audioTrack: AudioTrack?,
    /** Layers this track may send or receive. [SimulcastConfig.Disabled] when the track is not simulcast. */
    val simulcastConfig: SimulcastConfig = SimulcastConfig.Disabled,
    /** The simulcast layer currently received. Null until the server reports one, and for a track that is not simulcast. */
    val encoding: Variant? = null,
    val vadStatus: VadStatus = VadStatus.Silence
)

/** Peer metadata from the app, and server metadata attached to the same peer. */
data class Metadata(
    /** Set by the peer while connecting to a room. */
    val peer: JsonElement? = null,
    /** Set by the server while creating the peer. */
    val server: JsonElement? = null
)

data class PeerWithTracks(
    val id: String,
    /** [Metadata.peer] set by the peer, and [Metadata.server] set by the server. */
    val metadata: Metadata?,
    val tracks: List<Track>,
    val cameraTrack: Track?,
    val microphoneTrack: Track?,
    val screenShareVideoTrack: Track?,
    val screenShareAudioTrack: Track?,
    val customVideoTracks: List<Track>,
    val customAudioTracks: List<Track>
)

data class RoomState(
    val localPeer: PeerWithTracks?,
    val remotePeers: List<PeerWithTracks>
) {
    companion object {
        val Empty = RoomState(localPeer = null, remotePeers = emptyList())
    }
}

internal fun roomStateOf(proto: SdkApi.RoomState): RoomState = RoomState(
    localPeer = if (proto.hasLocalPeer()) peerOf(proto.localPeer) else null,
    remotePeers = proto.remotePeersList.map(::peerOf)
)

internal fun RoomState.attach(media: Map<String, MediaStreamTrack>): RoomState = copy(
    localPeer = localPeer?.attach(media),
    remotePeers = remotePeers.map { peer -> peer.attach(media) }
)

private fun PeerWithTracks.attach(media: Map<String, MediaStreamTrack>): PeerWithTracks = copy(
    tracks = tracks.map { track -> track.attach(media) },
    cameraTrack = cameraTrack?.attach(media),
    microphoneTrack = microphoneTrack?.attach(media),
    screenShareVideoTrack = screenShareVideoTrack?.attach(media),
    screenShareAudioTrack = screenShareAudioTrack?.attach(media),
    customVideoTracks = customVideoTracks.map { track -> track.attach(media) },
    customAudioTracks = customAudioTracks.map { track -> track.attach(media) }
)

private fun Track.attach(media: Map<String, MediaStreamTrack>): Track {
    val stream = media[trackId] ?: return this
    return when (stream) {
        is VideoTrack -> copy(videoTrack = stream)
        is AudioTrack -> copy(audioTrack = stream)
        else -> this
    }
}

/** The peer and track events of [FishjamEvent]. `null` for every other core event. */
internal fun peerTrackEventOf(event: SdkApi.SdkEvent, media: Map<String, MediaStreamTrack>): FishjamEvent? =
    when (event.contentCase) {
        SdkApi.SdkEvent.ContentCase.PEER_JOINED ->
            event.peerJoined.takeIf { it.hasPeer() }?.let { FishjamEvent.PeerJoined(peerOf(it.peer).attach(media)) }
        SdkApi.SdkEvent.ContentCase.PEER_LEFT ->
            event.peerLeft.takeIf { it.hasPeer() }?.let { FishjamEvent.PeerLeft(peerOf(it.peer).attach(media)) }
        SdkApi.SdkEvent.ContentCase.PEER_UPDATED ->
            event.peerUpdated.takeIf { it.hasPeer() }?.let { FishjamEvent.PeerUpdated(peerOf(it.peer).attach(media)) }
        SdkApi.SdkEvent.ContentCase.TRACK_ADDED ->
            event.trackAdded.takeIf { it.hasTrack() }?.let {
                FishjamEvent.TrackAdded(it.peerId, trackOf(it.track).attach(media))
            }
        SdkApi.SdkEvent.ContentCase.TRACK_READY ->
            event.trackReady.takeIf { it.hasTrack() }?.let {
                FishjamEvent.TrackReady(it.peerId, trackOf(it.track).attach(media))
            }
        SdkApi.SdkEvent.ContentCase.TRACK_REMOVED ->
            event.trackRemoved.takeIf { it.hasTrack() }?.let {
                FishjamEvent.TrackRemoved(it.peerId, trackOf(it.track).attach(media))
            }
        SdkApi.SdkEvent.ContentCase.TRACK_UPDATED ->
            event.trackUpdated.takeIf { it.hasTrack() }?.let {
                FishjamEvent.TrackUpdated(it.peerId, trackOf(it.track).attach(media))
            }
        else -> null
    }

/** Applies a peer or track event to the remote peers. Other events change nothing. */
internal fun RoomState.applying(event: FishjamEvent): RoomState {
    val remote = remotePeers.toMutableList()
    when (event) {
        is FishjamEvent.PeerJoined -> upsert(remote, event.peer)
        is FishjamEvent.PeerUpdated -> upsert(remote, event.peer)
        is FishjamEvent.PeerLeft -> remote.removeAll { it.id == event.peer.id }
        is FishjamEvent.TrackAdded -> updateTrack(remote, event.peerId) { it.replacing(event.track) }
        is FishjamEvent.TrackReady -> updateTrack(remote, event.peerId) { it.replacing(event.track) }
        is FishjamEvent.TrackUpdated -> updateTrack(remote, event.peerId) { it.replacing(event.track) }
        is FishjamEvent.TrackRemoved -> updateTrack(remote, event.peerId) { it.removing(event.track.trackId) }
        else -> return this
    }
    return copy(remotePeers = remote)
}

private fun upsert(remote: MutableList<PeerWithTracks>, peer: PeerWithTracks) {
    val index = remote.indexOfFirst { it.id == peer.id }
    if (index >= 0) remote[index] = peer else remote += peer
}

private fun updateTrack(
    remote: MutableList<PeerWithTracks>,
    peerId: String,
    change: (PeerWithTracks) -> PeerWithTracks
) {
    val index = remote.indexOfFirst { it.id == peerId }
    if (index >= 0) {
        remote[index] = change(remote[index])
    } else {
        remote += change(emptyPeer(peerId))
    }
}

private fun emptyPeer(id: String) = PeerWithTracks(
    id = id,
    metadata = null,
    tracks = emptyList(),
    cameraTrack = null,
    microphoneTrack = null,
    screenShareVideoTrack = null,
    screenShareAudioTrack = null,
    customVideoTracks = emptyList(),
    customAudioTracks = emptyList()
)

private fun PeerWithTracks.replacing(track: Track): PeerWithTracks =
    splitPeer(id, metadata, tracks.filter { it.trackId != track.trackId } + track)

private fun PeerWithTracks.removing(trackId: String): PeerWithTracks =
    splitPeer(id, metadata, tracks.filter { it.trackId != trackId })

private fun splitPeer(id: String, metadata: Metadata?, tracks: List<Track>): PeerWithTracks = PeerWithTracks(
    id = id,
    metadata = metadata,
    tracks = tracks,
    cameraTrack = tracks.firstOrNull { it.metadata?.type == "camera" },
    microphoneTrack = tracks.firstOrNull { it.metadata?.type == "microphone" },
    screenShareVideoTrack = tracks.firstOrNull { it.metadata?.type == "screenShareVideo" },
    screenShareAudioTrack = tracks.firstOrNull { it.metadata?.type == "screenShareAudio" },
    customVideoTracks = tracks.filter { it.metadata?.type == "customVideo" },
    customAudioTracks = tracks.filter { it.metadata?.type == "customAudio" }
)

private fun peerOf(proto: SdkApi.PeerState): PeerWithTracks = PeerWithTracks(
    id = proto.id,
    metadata = peerMetadata(proto.metadataJson),
    tracks = proto.tracksList.map(::trackOf),
    cameraTrack = proto.takeIf { it.hasCameraTrack() }?.cameraTrack?.let(::trackOf),
    microphoneTrack = proto.takeIf { it.hasMicrophoneTrack() }?.microphoneTrack?.let(::trackOf),
    screenShareVideoTrack = proto.takeIf { it.hasScreenShareVideoTrack() }?.screenShareVideoTrack?.let(::trackOf),
    screenShareAudioTrack = proto.takeIf { it.hasScreenShareAudioTrack() }?.screenShareAudioTrack?.let(::trackOf),
    customVideoTracks = proto.customVideoTracksList.map(::trackOf),
    customAudioTracks = proto.customAudioTracksList.map(::trackOf)
)

private fun trackOf(proto: SdkApi.TrackState): Track = Track(
    trackId = proto.trackId,
    metadata = if (proto.hasMetadata()) metadataOf(proto.metadata) else null,
    videoTrack = null,
    audioTrack = null,
    simulcastConfig = if (proto.hasSimulcastConfig()) simulcastOf(proto.simulcastConfig) else SimulcastConfig.Disabled,
    encoding = variantOf(proto.encoding),
    vadStatus = vadStatusOf(proto.vadStatus)
)

internal fun vadStatusOf(status: SdkApi.VadStatus): VadStatus = when (status) {
    SdkApi.VadStatus.VAD_STATUS_SPEECH -> VadStatus.Speech
    else -> VadStatus.Silence
}

internal fun RoomState.withVoiceActivity(peerId: String, trackId: String, status: VadStatus): RoomState {
    val local = localPeer?.updatingVoiceActivity(peerId, trackId, status)
    val remotes = remotePeers.map { peer -> peer.updatingVoiceActivity(peerId, trackId, status) }
    if (local == localPeer && remotes == remotePeers) return this
    return copy(localPeer = local, remotePeers = remotes)
}

private fun PeerWithTracks.updatingVoiceActivity(peerId: String, trackId: String, status: VadStatus): PeerWithTracks {
    if (id != peerId) return this
    val mic = microphoneTrack ?: return this
    if (mic.trackId != trackId) return this
    return withMicrophoneVad(status)
}

/** Local peer first, then remote peers. A peer with no microphone is silent. */
internal fun voiceActivityOf(room: RoomState): Map<String, Boolean> {
    val speaking = linkedMapOf<String, Boolean>()
    room.localPeer?.let { peer -> speaking[peer.id] = peer.microphoneTrack?.vadStatus == VadStatus.Speech }
    room.remotePeers.forEach { peer -> speaking[peer.id] = peer.microphoneTrack?.vadStatus == VadStatus.Speech }
    return speaking
}

internal fun PeerWithTracks.withMicrophoneVad(status: VadStatus): PeerWithTracks {
    val mic = microphoneTrack ?: return this
    if (mic.vadStatus == status) return this
    val updated = mic.copy(vadStatus = status)
    return copy(
        microphoneTrack = updated,
        tracks = tracks.map { track -> if (track.trackId == updated.trackId) updated else track }
    )
}

private fun metadataOf(proto: SdkApi.TrackMetadata): TrackMetadata = TrackMetadata(
    type = trackTypeName(proto.type),
    paused = proto.paused,
    displayName = proto.displayName.takeIf { proto.hasDisplayName() && it.isNotEmpty() }
)

private fun peerMetadata(json: String): Metadata? {
    if (json.isBlank()) return null
    val value = runCatching { Json.parseToJsonElement(json) }.getOrNull() ?: return null
    val obj = value as? JsonObject
    if (obj != null && obj.keys.all { it == "peer" || it == "server" }) {
        return Metadata(peer = obj["peer"], server = obj["server"])
    }
    return Metadata(peer = value)
}

internal fun trackTypeName(type: SdkApi.TrackType): String = when (type) {
    SdkApi.TrackType.TRACK_TYPE_CAMERA -> "camera"
    SdkApi.TrackType.TRACK_TYPE_MICROPHONE -> "microphone"
    SdkApi.TrackType.TRACK_TYPE_SCREEN_SHARE_VIDEO -> "screenShareVideo"
    SdkApi.TrackType.TRACK_TYPE_SCREEN_SHARE_AUDIO -> "screenShareAudio"
    SdkApi.TrackType.TRACK_TYPE_CUSTOM_VIDEO -> "customVideo"
    SdkApi.TrackType.TRACK_TYPE_CUSTOM_AUDIO -> "customAudio"
    else -> ""
}
