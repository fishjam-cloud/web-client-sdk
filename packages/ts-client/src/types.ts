import type {
  EncodingReason,
  Endpoint,
  SimulcastConfig,
  TrackBandwidthLimit,
  VadStatus,
  Variant,
  WebRTCEndpointEvents,
} from '@fishjam-cloud/webrtc-client';
import type TypedEmitter from 'typed-emitter';

import type { AuthErrorReason } from './auth';
import type { JoinErrorReason } from './guards';
import type { ReconnectConfig } from './reconnection';

/**
 * Metadata attached to a track published by a peer.
 * Sent over the signaling channel so other peers know what kind of track they're receiving.
 * @category Tracks
 */
export type TrackMetadata = {
  /** The kind of media this track carries. */
  type: 'camera' | 'microphone' | 'screenShareVideo' | 'screenShareAudio' | 'customVideo' | 'customAudio';
  /** Whether the track is currently muted/disabled. */
  paused: boolean;
  /** The peer's display name, used in recordings. */
  displayName?: string;
};

export type GenericMetadata = Record<string, unknown> | undefined;

/**
 *
 * @category Connection
 * @typeParam PeerMetadata Type of metadata set by peer while connecting to a room.
 * @typeParam ServerMetadata Type of metadata set by the server while creating a peer.
 */
export type Metadata<PeerMetadata = GenericMetadata, ServerMetadata = GenericMetadata> = {
  peer: PeerMetadata;
  server: ServerMetadata;
};

export type TrackContextEvents = {
  encodingChanged: (context: FishjamTrackContext) => void;
  voiceActivityChanged: (context: FishjamTrackContext) => void;
};

export interface FishjamTrackContext extends TypedEmitter<TrackContextEvents> {
  readonly track: MediaStreamTrack | null;
  readonly stream: MediaStream | null;
  readonly endpoint: Endpoint;
  readonly trackId: string;
  readonly simulcastConfig?: SimulcastConfig;
  readonly metadata?: TrackMetadata;
  readonly maxBandwidth?: TrackBandwidthLimit;
  readonly vadStatus: VadStatus;
  readonly encoding?: Variant;
  readonly encodingReason?: EncodingReason;
}

export type Peer<PeerMetadata = GenericMetadata, ServerMetadata = GenericMetadata> = {
  id: string;
  type: string;
  metadata?: Metadata<PeerMetadata, ServerMetadata>;
  tracks: Map<string, FishjamTrackContext>;
};

export type Component = Omit<Endpoint, 'type'> & {
  type: 'recording' | 'hls' | 'file' | 'rtsp' | 'sip';
};

/**
 * Events emitted by the client with their arguments.
 */
export type MessageEvents<P, S> = {
  /**
   * Emitted when connect method invoked
   *
   */
  connectionStarted: () => void;

  /**
   * Emitted when the websocket connection is closed
   *
   * @param {CloseEvent} event - Close event object from the websocket
   */
  socketClose: (event: CloseEvent) => void;

  /**
   * Emitted when occurs an error in the websocket connection
   *
   * @param {Event} event - Event object from the websocket
   */
  socketError: (event: Event) => void;

  /**
   * Emitted when the websocket connection is opened
   *
   * @param {Event} event - Event object from the websocket
   */
  socketOpen: (event: Event) => void;

  /** Emitted when authentication is successful */
  authSuccess: () => void;

  /** Emitted when authentication fails */
  authError: (reason: AuthErrorReason) => void;

  /** Emitted when the connection is closed */
  disconnected: () => void;

  /** Emitted when the process of reconnection starts */
  reconnectionStarted: () => void;

  /** Emitted on successful reconnection */
  reconnected: () => void;

  /** Emitted when the maximum number of reconnection retries is reached */
  reconnectionRetriesLimitReached: () => void;

  /**
   * Called when peer was accepted.
   */
  joined: (peerId: string, peers: Peer<P, S>[], components: Component[]) => void;

  /**
   * Called when peer was not accepted
   * @param metadata - Pass through for client application to communicate further actions to frontend
   */
  joinError: (metadata: JoinErrorReason | unknown) => void;

  /**
   * Called when data in a new track arrives.
   *
   * This callback is always called after {@link MessageEvents.trackAdded}.
   * It informs user that data related to the given track arrives and can be played or displayed.
   */
  trackReady: (ctx: FishjamTrackContext) => void;

  /**
   * Called each time the peer which was already in the room, adds new track. Fields track and stream will be set to null.
   * These fields will be set to non-null value in {@link MessageEvents.trackReady}
   */
  trackAdded: (ctx: FishjamTrackContext) => void;

  /**
   * Called when some track will no longer be sent.
   *
   * It will also be called before {@link MessageEvents.peerLeft} for each track of this peer.
   */
  trackRemoved: (ctx: FishjamTrackContext) => void;

  /**
   * Called each time peer has its track metadata updated.
   */
  trackUpdated: (ctx: FishjamTrackContext) => void;

  /**
   * Called each time new peer joins the room.
   */
  peerJoined: (peer: Peer<P, S>) => void;

  /**
   * Called each time peer leaves the room.
   */
  peerLeft: (peer: Peer<P, S>) => void;

  /**
   * Called each time peer has its metadata updated.
   */
  peerUpdated: (peer: Peer<P, S>) => void;

  /**
   * Called each time new peer joins the room.
   */
  componentAdded: (peer: Component) => void;

  /**
   * Called each time peer leaves the room.
   */
  componentRemoved: (peer: Component) => void;

  /**
   * Called each time peer has its metadata updated.
   */
  componentUpdated: (peer: Component) => void;

  /**
   * Called in case of errors related to multimedia session e.g. ICE connection.
   */
  connectionError: (error: { message: string; event?: Event }) => void;

  /**
   * Currently, this callback is only invoked when DisplayManager in RTC Engine is
   * enabled and simulcast is disabled.
   *
   * Called when priority of video tracks have changed.
   * @param enabledTracks - list of tracks which will be sent to client from SFU
   * @param disabledTracks - list of tracks which will not be sent to client from SFU
   */
  tracksPriorityChanged: (enabledTracks: FishjamTrackContext[], disabledTracks: FishjamTrackContext[]) => void;

  /**
   * Called every time the server estimates client's bandwidth.
   *
   * @param {bigint} estimation - client's available incoming bitrate estimated
   * by the server. It's measured in bits per second.
   */
  bandwidthEstimationChanged: (estimation: bigint) => void;

  encodingChanged: TrackContextEvents['encodingChanged'];
  targetTrackEncodingRequested: (event: Parameters<WebRTCEndpointEvents['targetTrackEncodingRequested']>[0]) => void;
  localTrackAdded: (event: Parameters<WebRTCEndpointEvents['localTrackAdded']>[0]) => void;
  localTrackRemoved: (event: Parameters<WebRTCEndpointEvents['localTrackRemoved']>[0]) => void;
  localTrackReplaced: (event: Parameters<WebRTCEndpointEvents['localTrackReplaced']>[0]) => void;
  localTrackMuted: (event: Parameters<WebRTCEndpointEvents['localTrackMuted']>[0]) => void;
  localTrackUnmuted: (event: Parameters<WebRTCEndpointEvents['localTrackUnmuted']>[0]) => void;
  localTrackBandwidthSet: (event: Parameters<WebRTCEndpointEvents['localTrackBandwidthSet']>[0]) => void;
  localTrackEncodingBandwidthSet: (
    event: Parameters<WebRTCEndpointEvents['localTrackEncodingBandwidthSet']>[0],
  ) => void;
  localTrackEncodingEnabled: (event: Parameters<WebRTCEndpointEvents['localTrackEncodingEnabled']>[0]) => void;
  localTrackEncodingDisabled: (event: Parameters<WebRTCEndpointEvents['localTrackEncodingDisabled']>[0]) => void;
  localPeerMetadataChanged: (event: Parameters<WebRTCEndpointEvents['localEndpointMetadataChanged']>[0]) => void;
  localTrackMetadataChanged: (event: Parameters<WebRTCEndpointEvents['localTrackMetadataChanged']>[0]) => void;
  disconnectRequested: (event: Parameters<WebRTCEndpointEvents['disconnectRequested']>[0]) => void;

  /**
   * Emitted when data channel publishers (both reliable and lossy) are created and ready to send data.
   */
  dataChannelsReady: () => void;
  /**
   * Emitted when data channel publishers (both reliable or lossy) fail.
   */
  dataChannelsError: (error: Error) => void;
};
/**
 * Represents the type of client used.
 * @category Connection
 */
export type ClientType = 'web' | 'mobile';

/** Configuration object for the client */
export interface ConnectConfig<PeerMetadata> {
  /** Metadata for the peer */
  peerMetadata: PeerMetadata;

  /** Token for authentication */
  token: string;

  /** Fishjam url */
  url: string;
}

/**
 * Minimal socket surface used for signaling. React Native can supply a socket that sends
 * WebSocket protocol pings; the browser uses `globalThis.WebSocket`.
 */
export type SignalingSocket = Pick<
  WebSocket,
  'readyState' | 'binaryType' | 'send' | 'close' | 'addEventListener' | 'removeEventListener'
>;

export type CreateConfig = {
  reconnect?: ReconnectConfig | boolean;
  /**
   * Enables Fishjam SDK's debug logs in the console.
   */
  debug?: boolean;

  /** Type of client used */
  clientType?: ClientType;

  /**
   * Opens the signaling socket. Defaults to `new WebSocket(url)`.
   * React Native passes a socket that pings every 15 s and closes when a pong is missing.
   */
  createWebSocket?: (url: string) => SignalingSocket;
};
