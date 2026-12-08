import type { PeerMessage_SdkDeprecation } from '@fishjam-cloud/protobufs/fishjamPeer';
import {
  PeerMessage,
  PeerMessage_RoomType,
  PeerMessage_SdkDeprecation_Status,
} from '@fishjam-cloud/protobufs/fishjamPeer';
import { MediaEvent as PeerMediaEvent } from '@fishjam-cloud/protobufs/peer';
import { MediaEvent as ServerMediaEvent } from '@fishjam-cloud/protobufs/server';
import { ChannelMessage } from '@fishjam-cloud/protobufs/shared';
import type {
  BandwidthLimit,
  DataCallback,
  DataChannelMessagePayload,
  DataChannelOptions,
  Endpoint,
  SimulcastConfig,
  TrackBandwidthLimit,
  TrackContext,
  Variant,
} from '@fishjam-cloud/webrtc-client';
import { getLogger, WebRTCEndpoint } from '@fishjam-cloud/webrtc-client';
import { EventEmitter } from 'events';
import type TypedEmitter from 'typed-emitter';

import { isAuthError, normalizeCloseReason } from './auth';
import { connectEventsHandler } from './connectEventsHandler';
import { TrackTypeError } from './errors';
import { isComponent, isJoinError, isPeer } from './guards';
import { MessageQueue } from './messageQueue';
import type { NetworkChange } from './networkChangeDetector';
import { ReconnectManager } from './reconnection';
import type {
  ClientType,
  Component,
  ConnectConfig,
  CreateConfig,
  FishjamTrackContext,
  GenericMetadata,
  MessageEvents,
  Peer,
  SignalingSocket,
  TrackMetadata,
} from './types';
import { packageVersion } from './version';

const STATISTICS_INTERVAL = 10_000;

/** Opening the socket (TCP, TLS and upgrade) gives up after this long. */
const WEBSOCKET_CONNECT_TIMEOUT_MS = 10_000;

const WEBSOCKET_PATH = 'socket/peer/websocket';

/**
 * FishjamClient is the main class to interact with Fishjam.
 *
 * @example
 * ```typescript
 * const client = new FishjamClient<PeerMetadata>();
 * const peerToken = "YOUR_PEER_TOKEN";
 *
 * // You can listen to events emitted by the client
 * client.on("joined", (peerId, peersInRoom) => {
 *  console.log("join success");
 * });
 *
 * // Start the peer connection
 * client.connect({
 *  peerMetadata: {},
 *  isSimulcastOn: false,
 *  token: peerToken
 * });
 *
 * // Close the peer connection
 * client.disconnect();
 * ```
 *
 * You can register callbacks to handle the events emitted by the Client.
 *
 * @example
 * ```typescript
 *
 * client.on("trackReady", (ctx) => {
 *  console.log("On track ready");
 * });
 * ```
 */
export class FishjamClient<PeerMetadata = GenericMetadata, ServerMetadata = GenericMetadata> extends (EventEmitter as {
  new <P, S>(): TypedEmitter<MessageEvents<P, S>>;
})<PeerMetadata, ServerMetadata> {
  private websocket: SignalingSocket | null = null;
  private webrtc: WebRTCEndpoint | null = null;
  private removeEventListeners: (() => void) | null = null;
  private debug: boolean;
  private logger: ReturnType<typeof getLogger>;
  private clientType: ClientType;
  private readonly createWebSocket: (url: string) => SignalingSocket;
  private connectTimeoutId: ReturnType<typeof setTimeout> | null = null;

  public status: 'new' | 'initialized' = 'new';

  private connectConfig: ConnectConfig<PeerMetadata> | null = null;
  private isAudioOnlyConnection: boolean = false;
  /** Whether the current WebRTC session has reached `connected` (the room was joined). */
  private isJoined: boolean = false;

  private reconnectManager: ReconnectManager<PeerMetadata, ServerMetadata>;
  private peerMessageQueue: MessageQueue;

  private sendStatisticsInterval: NodeJS.Timeout | undefined = undefined;

  private cameraStream = new MediaStream();
  private screenShareStream = new MediaStream();
  private trackIdToTrack: Map<string, [MediaStreamTrack | null, MediaStream]> = new Map();
  /** Local track ids the app was told about (`localTrackAdded` without a matching remove). */
  private announcedLocalTrackIds = new Set<string>();
  /**
   * Remotes of a session given up for reconnection. Reported as gone before the next `joined`
   * so that snapshot is the only source of truth.
   */
  private staleRemote: {
    peers: Peer<PeerMetadata, ServerMetadata>[];
    components: Component[];
  } | null = null;

  constructor(config?: CreateConfig) {
    super();

    this.debug = !!config?.debug;
    this.logger = getLogger(this.debug);
    this.clientType = config?.clientType ?? 'web';
    this.createWebSocket = config?.createWebSocket ?? ((url) => new WebSocket(url));

    this.reconnectManager = new ReconnectManager<PeerMetadata, ServerMetadata>(
      this,
      (peerMetadata) => this.initConnection(peerMetadata),
      config?.reconnect ?? true,
    );

    this.peerMessageQueue = new MessageQueue({
      sendMessage: (event: Uint8Array) => this.websocket?.send(event),
      checkIsReconnecting: () => this.reconnectManager.isReconnecting(),
    });

    this.on('reconnected', () => this.peerMessageQueue.attemptToSendAll());
  }

  /**
   * Uses the WebSocket connection and {@link !WebRTCEndpoint | WebRTCEndpoint} to join to the room. Registers the callbacks to
   * handle the events emitted by the {@link !WebRTCEndpoint | WebRTCEndpoint}. Make sure that peer metadata is serializable.
   *
   * @example
   * ```typescript
   * const client = new FishjamClient<PeerMetadata>();
   *
   * client.connect({
   *  peerMetadata: {},
   *  token: peerToken
   * });
   * ```
   *
   * @param {ConnectConfig} config - Configuration object for the client
   */
  public async connect(config: ConnectConfig<PeerMetadata>): Promise<void> {
    this.emit('connectionStarted');
    const result = connectEventsHandler(this);

    this.staleRemote = null;
    this.reconnectManager.reset(config.peerMetadata);
    this.connectConfig = config;

    this.initConnection(config.peerMetadata);

    return result;
  }

  private async initConnection(peerMetadata: PeerMetadata): Promise<void> {
    if (this.status === 'initialized') {
      // A reconnect attempt tears the old session down without `disconnected`; the app
      // only hears that when the client leaves or reconnection gives up.
      this.teardownSession({ emitDisconnected: !this.reconnectManager.isReconnecting() });
    }

    this.webrtc = new WebRTCEndpoint({
      debug: this.debug,
    });

    this.initWebsocket(peerMetadata);
    this.setupCallbacks();
    this.status = 'initialized';
  }

  private getUrl(url: string) {
    if (url.endsWith('/')) return `${url}${WEBSOCKET_PATH}`;
    return `${url}/${WEBSOCKET_PATH}`;
  }

  private clearConnectTimeout() {
    if (this.connectTimeoutId) clearTimeout(this.connectTimeoutId);
    this.connectTimeoutId = null;
  }

  private initWebsocket(peerMetadata: PeerMetadata) {
    if (!this.connectConfig) throw Error('ConnectConfig is null');

    const { token, url } = this.connectConfig;

    const websocketUrl = this.getUrl(url);

    this.websocket = this.createWebSocket(websocketUrl);
    this.websocket.binaryType = 'arraybuffer';

    const socketOpenHandler = (event: Event) => {
      this.clearConnectTimeout();
      this.emit('socketOpen', event);

      const sdkVersion = `${this.clientType}-${packageVersion}`;
      const message = PeerMessage.encode({ authRequest: { token, sdkVersion } }).finish();
      this.websocket?.send(message);
    };

    const socketErrorHandler = (event: Event) => {
      this.clearConnectTimeout();
      this.emit('socketError', event);
    };

    const socketCloseHandler = (event: CloseEvent) => {
      this.clearConnectTimeout();
      const reason = normalizeCloseReason(event.reason);

      if (isAuthError(reason)) {
        this.emit('authError', reason);
      }

      if (isJoinError(reason)) {
        this.emit('joinError', reason);
      }

      this.logger.warn(`Socket closed with reason: ${event.reason}`);

      this.emit('socketClose', event);
    };

    this.websocket.addEventListener('open', socketOpenHandler);
    this.websocket.addEventListener('error', socketErrorHandler);
    this.websocket.addEventListener('close', socketCloseHandler);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const messageHandler = (event: MessageEvent<any>) => {
      const uint8Array = new Uint8Array(event.data);
      try {
        const data = PeerMessage.decode(uint8Array);
        const serverMediaEvent = data.serverMediaEvent;
        if (data.authenticated) {
          this.isAudioOnlyConnection = data.authenticated.roomType === PeerMessage_RoomType.ROOM_TYPE_AUDIO_ONLY;
          if (data.authenticated.sdkDeprecation) {
            this.handleSdkDeprecation(data.authenticated.sdkDeprecation);
          }

          this.emit('authSuccess');
          this.webrtc?.connect(peerMetadata);
        } else if (data.authRequest) {
          this.logger.warn('Received unexpected control message: authRequest');
        } else if (serverMediaEvent) {
          this.webrtc?.receiveMediaEvent(ServerMediaEvent.encode(serverMediaEvent).finish());
        }
      } catch (e) {
        this.logger.warn(`Received invalid control message, error: ${e}`);
      }
    };

    this.websocket.addEventListener('message', messageHandler);

    this.connectTimeoutId = setTimeout(() => {
      this.connectTimeoutId = null;
      const socket = this.websocket;
      // Still opening: abort so the attempt fails instead of hanging on a dead network.
      if (socket && socket.readyState === WebSocket.CONNECTING) {
        this.logger.warn(`Socket connect timed out after ${WEBSOCKET_CONNECT_TIMEOUT_MS} ms`);
        socket.close();
      }
    }, WEBSOCKET_CONNECT_TIMEOUT_MS);

    this.removeEventListeners = () => {
      this.clearConnectTimeout();
      this.websocket?.removeEventListener('open', socketOpenHandler);
      this.websocket?.removeEventListener('error', socketErrorHandler);
      this.websocket?.removeEventListener('close', socketCloseHandler);
      this.websocket?.removeEventListener('message', messageHandler);
    };
  }

  public handleSdkDeprecation(sdkDeprecation: PeerMessage_SdkDeprecation) {
    switch (sdkDeprecation.status) {
      case PeerMessage_SdkDeprecation_Status.STATUS_UNSUPPORTED:
        this.logger.error(sdkDeprecation.message);
        break;
      case PeerMessage_SdkDeprecation_Status.STATUS_DEPRECATED:
        this.logger.warn(sdkDeprecation.message);
        break;
      default:
        break;
    }
  }

  /**
   * Retrieves statistics related to the RTCPeerConnection.
   * These statistics provide insights into the performance and status of the connection.
   *
   * @return {Promise<RTCStatsReport>}
   *
   * @see {@link https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/getStats | MDN Web Docs: RTCPeerConnection.getStats()}
   */
  public async getStatistics(selector?: MediaStreamTrack | null): Promise<RTCStatsReport> {
    return (await this.webrtc?.getStatistics(selector)) ?? new Map();
  }

  /**
   * Returns a snapshot of currently received remote tracks.
   *
   * @example
   * if (client.getRemoteTracks()[trackId]?.simulcastConfig?.enabled) {
   *   client.setTargetTrackEncoding(trackId, encoding);
   * }
   */
  getRemoteTracks(): Readonly<Record<string, FishjamTrackContext>> {
    return (this.webrtc?.getRemoteTracks() as Record<string, FishjamTrackContext>) ?? {};
  }

  /**
   * Returns a snapshot of currently received remote peers.
   */
  public getRemotePeers(): Record<string, Peer<PeerMetadata, ServerMetadata>> {
    return Object.entries(this.webrtc?.getRemoteEndpoints() ?? {}).reduce(
      (acc, [id, peer]) => (isPeer(peer) ? { ...acc, [id]: peer } : acc),
      {},
    );
  }

  public getRemoteComponents(): Record<string, Component> {
    return Object.entries(this.webrtc?.getRemoteEndpoints() ?? {}).reduce(
      (acc, [id, component]) => (isComponent(component) ? { ...acc, [id]: component } : acc),
      {},
    );
  }

  public getLocalPeer(): Peer<PeerMetadata, ServerMetadata> | null {
    return (this.webrtc?.getLocalEndpoint() as Peer<PeerMetadata, ServerMetadata>) || null;
  }

  public getBandwidthEstimation(): bigint {
    if (!this.webrtc) throw Error('Webrtc not initialized');

    return this.webrtc?.getBandwidthEstimation();
  }

  private isConnectingRelatedEvent(mediaEvent: PeerMediaEvent) {
    return Boolean(mediaEvent.connect || mediaEvent.renegotiateTracks || mediaEvent.sdpOffer || mediaEvent.candidate);
  }

  private setupCallbacks() {
    this.webrtc?.on('sendMediaEvent', (mediaEvent) => {
      const peerMediaEvent = PeerMediaEvent.decode(mediaEvent);
      const serializedMessage = PeerMessage.encode({ peerMediaEvent }).finish();

      if (this.isConnectingRelatedEvent(peerMediaEvent)) {
        this.websocket?.send(serializedMessage);
      } else {
        this.peerMessageQueue.enqueueMessage(serializedMessage);
      }
    });

    this.webrtc?.on('connected', async (peerId: string, endpointsInRoom: Endpoint[]) => {
      this.isJoined = true;

      const peers = endpointsInRoom
        .filter((endpoint) => isPeer(endpoint))
        .map((peer) => peer as Peer<PeerMetadata, ServerMetadata>);

      const components = endpointsInRoom
        .filter((endpoint) => isComponent(endpoint))
        .map((component) => component as Component);

      const wasReconnecting = this.reconnectManager.isReconnecting();

      // Lost-session remotes first, then `joined` as the source of truth.
      this.reportStaleRemoteGone();
      this.emit('joined', peerId, peers, components);

      if (wasReconnecting) {
        // Old local track ids belonged to the lost session; report them gone before restore.
        for (const trackId of [...this.announcedLocalTrackIds]) {
          this.announcedLocalTrackIds.delete(trackId);
          this.trackIdToTrack.delete(trackId);
          this.emit('localTrackRemoved', { trackId });
        }
      }

      this.sendStatisticsInterval = setInterval(() => this.sendStatistics(), STATISTICS_INTERVAL);

      // Restore live tracks (if configured), then emit `reconnected`.
      await this.reconnectManager.handleReconnect();
    });

    this.webrtc?.on('disconnected', () => {
      // Server removed the local peer. Not a reconnect teardown.
      this.emit('disconnected');

      clearInterval(this.sendStatisticsInterval);
    });
    this.webrtc?.on('endpointAdded', (endpoint: Endpoint) => {
      if (isPeer(endpoint)) {
        this.emit('peerJoined', endpoint as Peer<PeerMetadata, ServerMetadata>);
      }
      if (isComponent(endpoint)) {
        this.emit('componentAdded', endpoint);
      }
    });
    this.webrtc?.on('endpointRemoved', (endpoint: Endpoint) => {
      if (isPeer(endpoint)) {
        this.emit('peerLeft', endpoint as Peer<PeerMetadata, ServerMetadata>);
      }
      if (isComponent(endpoint)) {
        this.emit('componentRemoved', endpoint);
      }
    });
    this.webrtc?.on('endpointUpdated', (endpoint: Endpoint) => {
      if (isPeer(endpoint)) {
        this.emit('peerUpdated', endpoint as Peer<PeerMetadata, ServerMetadata>);
      }
      if (isComponent(endpoint)) {
        this.emit('componentUpdated', endpoint);
      }
    });
    this.webrtc?.on('trackReady', (ctx: TrackContext) => {
      if (!isPeer(ctx.endpoint)) return;

      this.emit('trackReady', ctx as FishjamTrackContext);
    });
    this.webrtc?.on('trackAdded', (ctx: TrackContext) => {
      if (!isPeer(ctx.endpoint)) return;

      ctx.on('encodingChanged', (trackCtx) => {
        this.emit('encodingChanged', trackCtx as FishjamTrackContext);
      });

      this.emit('trackAdded', ctx as FishjamTrackContext);
    });
    this.webrtc?.on('trackRemoved', (ctx: TrackContext) => {
      if (!isPeer(ctx.endpoint)) return;

      this.emit('trackRemoved', ctx as FishjamTrackContext);
      ctx.removeAllListeners();
    });
    this.webrtc?.on('trackUpdated', (ctx: TrackContext) => {
      if (!isPeer(ctx.endpoint)) return;

      this.emit('trackUpdated', ctx as FishjamTrackContext);
    });
    this.webrtc?.on('tracksPriorityChanged', (enabledTracks, disabledTracks) => {
      this.emit(
        'tracksPriorityChanged',
        enabledTracks as FishjamTrackContext[],
        disabledTracks as FishjamTrackContext[],
      );
    });
    this.webrtc?.on('signalingError', (error) => {
      this.emit('joinError', error);
    });
    this.webrtc?.on('connectionError', (error) => {
      this.emit('connectionError', error);
    });
    this.webrtc?.on('bandwidthEstimationChanged', (estimation: bigint) => {
      this.emit('bandwidthEstimationChanged', estimation);
    });
    this.webrtc?.on('targetTrackEncodingRequested', (event) => {
      this.emit('targetTrackEncodingRequested', event);
    });
    this.webrtc?.on('localTrackAdded', (event) => {
      this.trackIdToTrack.set(event.trackId, [event.track, event.stream]);
      this.announcedLocalTrackIds.add(event.trackId);
      this.emit('localTrackAdded', event);
    });
    this.webrtc?.on('localTrackRemoved', (event) => {
      const entry = this.trackIdToTrack.get(event.trackId);
      if (entry) {
        const [track, stream] = entry;
        if (track) stream.removeTrack(track);
        this.trackIdToTrack.delete(event.trackId);
      }

      this.announcedLocalTrackIds.delete(event.trackId);
      this.emit('localTrackRemoved', event);
    });
    this.webrtc?.on('localTrackReplaced', (event) => {
      const [oldTrack, stream] = this.trackIdToTrack.get(event.trackId)!;

      if (oldTrack) stream.removeTrack(oldTrack);
      if (event.track) stream.addTrack(event.track);

      this.trackIdToTrack.set(event.trackId, [event.track, stream]);
      this.emit('localTrackReplaced', event);
    });
    this.webrtc?.on('localTrackBandwidthSet', (event) => {
      this.emit('localTrackBandwidthSet', event);
    });
    this.webrtc?.on('localTrackMuted', (event) => {
      this.emit('localTrackMuted', event);
    });
    this.webrtc?.on('localTrackUnmuted', (event) => {
      this.emit('localTrackUnmuted', event);
    });
    this.webrtc?.on('localTrackBandwidthSet', (event) => {
      this.emit('localTrackBandwidthSet', event);
    });
    this.webrtc?.on('localTrackEncodingEnabled', (event) => {
      this.emit('localTrackEncodingEnabled', event);
    });
    this.webrtc?.on('localTrackEncodingDisabled', (event) => {
      this.emit('localTrackEncodingDisabled', event);
    });
    this.webrtc?.on('localEndpointMetadataChanged', (event) => {
      this.emit('localPeerMetadataChanged', event);
    });
    this.webrtc?.on('localTrackMetadataChanged', (event) => {
      this.emit('localTrackMetadataChanged', event);
    });
    this.webrtc?.on('disconnectRequested', (event) => {
      this.emit('disconnectRequested', event);
    });
    this.webrtc?.on('dataChannelsReady', () => {
      this.emit('dataChannelsReady');
    });
    this.webrtc?.on('dataChannelsError', (error) => {
      this.emit('dataChannelsError', error);
    });
  }

  private async sendStatistics() {
    const statistics = await this.getStatistics();

    const tracksStatistics: Record<string, RTCInboundRtpStreamStats | RTCOutboundRtpStreamStats> = {};

    statistics.forEach((report, key) => {
      if (report.type === 'inbound-rtp' || report.type === 'outbound-rtp') tracksStatistics[key] = report;
    });

    const message = PeerMessage.encode({
      rtcStatsReport: { data: JSON.stringify(tracksStatistics) },
    }).finish();

    this.peerMessageQueue.enqueueMessage(message);
  }

  /**
   * Register a callback to be called when the event is emitted.
   * Full list of callbacks can be found here {@link MessageEvents}.
   *
   * @example
   * ```ts
   * const callback = ()=>{  };
   *
   * client.on("onJoinSuccess", callback);
   * ```
   *
   * @param event - Event name from {@link MessageEvents}
   * @param listener - Callback function to be called when the event is emitted
   * @returns This
   */
  public on<E extends keyof MessageEvents<PeerMetadata, ServerMetadata>>(
    event: E,
    listener: MessageEvents<PeerMetadata, ServerMetadata>[E],
  ): this {
    return super.on(event, listener);
  }

  /**
   * Remove a callback from the list of callbacks to be called when the event is emitted.
   *
   * @example
   * ```ts
   * const callback = ()=>{  };
   *
   * client.on("onJoinSuccess", callback);
   *
   * client.off("onJoinSuccess", callback);
   * ```
   *
   * @param event - Event name from {@link MessageEvents}
   * @param listener - Reference to function to be removed from called callbacks
   * @returns This
   */
  public off<E extends keyof MessageEvents<PeerMetadata, ServerMetadata>>(
    event: E,
    listener: MessageEvents<PeerMetadata, ServerMetadata>[E],
  ): this {
    return super.off(event, listener);
  }

  private handleWebRTCNotInitialized() {
    return new Error('WebRTC is not initialized');
  }

  /**
   * Adds track that will be sent to the RTC Engine.
   *
   * @example
   * ```ts
   * const localStream: MediaStream = new MediaStream();
   * try {
   *   const localAudioStream = await navigator.mediaDevices.getUserMedia(
   *     { audio: true }
   *   );
   *   localAudioStream
   *     .getTracks()
   *     .forEach((track) => localStream.addTrack(track));
   * } catch (error) {
   *   console.error("Couldn't get microphone permission:", error);
   * }
   *
   * try {
   *   const localVideoStream = await navigator.mediaDevices.getUserMedia(
   *     { video: true }
   *   );
   *   localVideoStream
   *     .getTracks()
   *     .forEach((track) => localStream.addTrack(track));
   * } catch (error) {
   *  console.error("Couldn't get camera permission:", error);
   * }
   *
   * localStream
   *  .getTracks()
   *  .forEach((track) => client.addTrack(track, localStream));
   * ```
   *
   * @param track - Audio or video track e.g. from your microphone or camera.
   * @param trackMetadata - Any information about this track that other peers will receive in
   * {@link MessageEvents.peerJoined}. E.g. this can source of the track - wheather it's screensharing, webcam or some
   * other media device.
   * @param simulcastConfig - Simulcast configuration. By default, simulcast is disabled. For more information refer to
   * {@link !SimulcastConfig | SimulcastConfig}.
   * @param maxBandwidth - Maximal bandwidth this track can use. Defaults to 0 which is unlimited. This option has no
   * effect for simulcast and audio tracks. For simulcast tracks use {@link FishjamClient.setTrackBandwidth}.
   * @returns {string} Returns id of added track
   */
  public addTrack(
    track: MediaStreamTrack,
    trackMetadata?: TrackMetadata,
    simulcastConfig: SimulcastConfig = {
      enabled: false,
      enabledVariants: [],
      disabledVariants: [],
    },
    maxBandwidth: TrackBandwidthLimit = 0,
  ): Promise<string> {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();
    if (this.isAudioOnlyConnection && track.kind !== 'audio') throw new TrackTypeError();

    let stream: MediaStream | undefined;

    switch (trackMetadata?.type) {
      case 'camera':
      case 'microphone':
        stream = this.cameraStream;
        break;
      case 'screenShareVideo':
      case 'screenShareAudio':
        stream = this.screenShareStream;
    }

    stream?.addTrack(track);
    return this.webrtc.addTrack(track, trackMetadata, simulcastConfig, maxBandwidth, stream);
  }

  /**
   * Replaces a track that is being sent to the RTC Engine.
   *
   * @example
   * ```ts
   * // setup camera
   * let localStream: MediaStream = new MediaStream();
   * try {
   *   localVideoStream = await navigator.mediaDevices.getUserMedia(
   *     VIDEO_CONSTRAINTS
   *   );
   *   localVideoStream
   *     .getTracks()
   *     .forEach((track) => localStream.addTrack(track));
   * } catch (error) {
   *   console.error("Couldn't get camera permission:", error);
   * }
   * let oldTrackId;
   * localStream
   *  .getTracks()
   *  .forEach((track) => trackId = webrtc.addTrack(track, localStream));
   *
   * // change camera
   * const oldTrack = localStream.getVideoTracks()[0];
   * let videoDeviceId = "abcd-1234";
   * navigator.mediaDevices.getUserMedia({
   *      video: {
   *        ...(VIDEO_CONSTRAINTS as {}),
   *        deviceId: {
   *          exact: videoDeviceId,
   *        },
   *      }
   *   })
   *   .then((stream) => {
   *     let videoTrack = stream.getVideoTracks()[0];
   *     webrtc.replaceTrack(oldTrackId, videoTrack);
   *   })
   *   .catch((error) => {
   *     console.error('Error switching camera', error);
   *   })
   * ```
   *
   * @param {string} trackId - Id of audio or video track to replace.
   * @param {MediaStreamTrack} newTrack - New audio or video track.
   * @returns {Promise<boolean>} Success
   */
  public async replaceTrack(trackId: string, newTrack: MediaStreamTrack | null): Promise<void> {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    return this.webrtc.replaceTrack(trackId, newTrack);
  }

  /**
   * Updates maximum bandwidth for the track identified by trackId. This value directly translates to quality of the
   * stream and, in case of video, to the amount of RTP packets being sent.
   * Same rules as the `maxBandwidth` argument of {@link addTrack}: a number is a budget for the whole track (split
   * across simulcast layers proportionally to their resolution), a Map holds per-layer simulcast limits, and every
   * video value is clamped to `MAX_BANDWIDTH_LIMITS`; 0 means "use the cap(s)".
   *
   * @param {string} trackId
   * @param {TrackBandwidthLimit} bandwidth In kbps
   * @returns {Promise<boolean>} Success
   */
  public async setTrackBandwidth(trackId: string, bandwidth: TrackBandwidthLimit): Promise<boolean> {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();
    await this.webrtc.setTrackBandwidth(trackId, bandwidth);
    return true;
  }

  /**
   * Updates maximum bandwidth for the given simulcast encoding of the given track.
   *
   * @param {string} trackId - Id of the track
   * @param {string} rid - Rid of the encoding
   * @param {BandwidthLimit} bandwidth - Desired max bandwidth used by the encoding (in kbps), clamped to
   * `MAX_BANDWIDTH_LIMITS.simulcast[rid]`; 0 means "use the cap"
   * @returns
   */
  public async setEncodingBandwidth(
    trackId: string,
    rid: Variant,
    bandwidth: BandwidthLimit,
    // todo change type to Promise<void>
  ): Promise<boolean> {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();
    await this.webrtc.setEncodingBandwidth(trackId, rid, bandwidth);
    return true;
  }

  /**
   * Removes a track from connection that was being sent to the RTC Engine.
   *
   * @example
   * ```ts
   * // setup camera
   * let localStream: MediaStream = new MediaStream();
   * try {
   *   localVideoStream = await navigator.mediaDevices.getUserMedia(
   *     VIDEO_CONSTRAINTS
   *   );
   *   localVideoStream
   *     .getTracks()
   *     .forEach((track) => localStream.addTrack(track));
   * } catch (error) {
   *   console.error("Couldn't get camera permission:", error);
   * }
   *
   * let trackId
   * localStream
   *  .getTracks()
   *  .forEach((track) => trackId = webrtc.addTrack(track, localStream));
   *
   * // remove track
   * webrtc.removeTrack(trackId)
   * ```
   *
   * @param {string} trackId - Id of audio or video track to remove.
   */
  public removeTrack(trackId: string) {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    return this.webrtc.removeTrack(trackId);
  }

  /**
   * Sets track encoding that server should send to the client library.
   *
   * The encoding will be sent whenever it is available. If chosen encoding is temporarily unavailable, some other
   * encoding will be sent until chosen encoding becomes active again.
   *
   * @example
   * ```ts
   * webrtc.setTargetTrackEncoding(incomingTrackCtx.trackId, "l")
   * ```
   *
   * @param {string} trackId - Id of track
   * @param {Encoding} encoding - Encoding to receive
   */
  public setTargetTrackEncoding(trackId: string, encoding: Variant) {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    return this.webrtc.setTargetTrackEncoding(trackId, encoding);
  }

  /**
   * Enables track encoding so that it will be sent to the server.
   *
   * @example
   * ```ts
   * const trackId = webrtc.addTrack(track, stream, {}, {enabled: true, active_encodings: ["l", "m", "h"]});
   * webrtc.disableTrackEncoding(trackId, "l");
   * // wait some time
   * webrtc.enableTrackEncoding(trackId, "l");
   * ```
   *
   * @param {string} trackId - Id of track
   * @param {Encoding} encoding - Encoding that will be enabled
   */
  public enableTrackEncoding(trackId: string, encoding: Variant) {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    return this.webrtc.enableTrackEncoding(trackId, encoding);
  }

  /**
   * Disables track encoding so that it will be no longer sent to the server.
   *
   * @example
   * ```ts
   * const trackId = webrtc.addTrack(track, stream, {}, {enabled: true, active_encodings: ["l", "m", "h"]});
   * webrtc.disableTrackEncoding(trackId, "l");
   * ```
   *
   * @param {string} trackId - Id of track
   * @param {Encoding} encoding - Encoding that will be disabled
   */
  public disableTrackEncoding(trackId: string, encoding: Variant) {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    return this.webrtc.disableTrackEncoding(trackId, encoding);
  }

  /**
   * Updates the metadata for the current peer.
   *
   * @param peerMetadata - Data about this peer that other peers will receive upon joining.
   *
   * If the metadata is different from what is already tracked in the room, the event {@link MessageEvents.peerUpdated} will
   * be emitted for other peers in the room.
   */
  public updatePeerMetadata = (peerMetadata: PeerMetadata): void => {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    this.webrtc.updateEndpointMetadata(peerMetadata);
  };

  /**
   * Updates the metadata for a specific track.
   *
   * @param trackId - TrackId (generated in addTrack) of audio or video track.
   * @param trackMetadata - Data about this track that other peers will receive upon joining.
   *
   * If the metadata is different from what is already tracked in the room, the event {@link MessageEvents.trackUpdated} will
   * be emitted for other peers in the room.
   */
  public updateTrackMetadata = (trackId: string, trackMetadata: TrackMetadata): void => {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    this.webrtc.updateTrackMetadata(trackId, trackMetadata);
  };

  public isReconnecting() {
    return this.reconnectManager.isReconnecting();
  }

  /** Whether the client re-publishes live local tracks after a successful reconnection. */
  public getAddTracksOnReconnect() {
    return this.reconnectManager.getAddTracksOnReconnect();
  }

  /**
   * Tells the client that the device lost, regained or switched its network, so it can react at once instead of
   * waiting for the socket or ICE to fail. Does nothing when reconnection is disabled.
   *
   * - `lost`: while joined starts a reconnection that waits for the network; while reconnecting, waits for it.
   * - `changed` / `available`: while reconnecting, starts a new attempt now; `changed` while joined starts a reconnection.
   *
   * React Native calls this for you; you only need it to feed your own network source.
   */
  public handleNetworkChange(change: NetworkChange) {
    this.logger.debug(`Network ${change}`);
    this.reconnectManager.handleNetworkChange(change, this.isJoined);
  }

  /**
   * Saves remotes of the current session so they can be reported as gone before the next `joined`.
   * Called when a reconnection starts, while the WebRTC endpoint is still up.
   */
  private snapshotStaleRemote() {
    if (!this.isJoined || this.staleRemote) return;
    this.staleRemote = {
      peers: Object.values(this.getRemotePeers()),
      components: Object.values(this.getRemoteComponents()),
    };
  }

  /** Emits `trackRemoved` / `peerLeft` / `componentRemoved` for the lost session's remotes. */
  private reportStaleRemoteGone() {
    const stale = this.staleRemote;
    if (!stale) return;
    this.staleRemote = null;

    for (const peer of stale.peers) {
      for (const track of peer.tracks.values()) {
        this.emit('trackRemoved', track);
      }
      this.emit('peerLeft', peer);
    }
    for (const component of stale.components) {
      for (const track of component.tracks.values()) {
        this.emit('trackRemoved', track as FishjamTrackContext);
      }
      this.emit('componentRemoved', component);
    }
  }

  public getDataChannelsReadiness() {
    return this.webrtc?.getDataChannelsReadiness() ?? false;
  }

  /**
   * Leaves the room. This function should be called when user leaves the room in a clean way e.g. by clicking a
   * dedicated, custom button `disconnect`. As a result there will be generated one more media event that should be sent
   * to the RTC Engine. Thanks to it each other peer will be notified that peer left in {@link MessageEvents.peerLeft},
   */
  public leave = () => {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    this.webrtc.disconnect();
  };

  // https://developer.mozilla.org/en-US/docs/Web/API/WebSocket/readyState
  private isOpen(websocket: SignalingSocket | null) {
    return websocket?.readyState === 1;
  }

  /**
   * Create both reliable and lossy data channel publishers.
   * This method must be called before publishData() can be used (unless negotiateOnConnect is enabled).
   * Emits the 'dataChannelsReady' event when both channels are open and ready.
   *
   * @throws Error if data channels are not enabled in the constructor config
   *
   * @example
   * ```typescript
   * const client = new FishjamClient({ dataChannels: {} });
   *
   * client.on('dataChannelsReady', () => {
   *   console.log('Data channels ready, can now send data');
   *   client.publishData(new TextEncoder().encode('Hello'), { reliable: true });
   * });
   *
   * client.createDataChannels();
   * ```
   */
  public createDataChannels(): Promise<void> {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();
    return this.webrtc.connectDataChannels();
  }

  /**
   * Publish data through a data channel.
   * The data channels must be created first by calling createDataChannels() or enabling negotiateOnConnect.
   * Throws an error if the channel doesn't exist or isn't ready yet.
   *
   * @param data - The data to send as Uint8Array
   * @param options - Options specifying which channel to use (reliable or lossy)
   * @throws Error if the channel doesn't exist or isn't ready, or if webrtc is not initialized
   *
   * @example
   * ```typescript
   * client.on('dataChannelsReady', () => {
   *   // Send reliable data
   *   const data = new TextEncoder().encode('Hello World');
   *   client.publishData(data, { reliable: true });
   *
   *   // Send lossy data for low-latency updates
   *   const gameState = new Uint8Array([1, 2, 3, 4, 5]);
   *   client.publishData(gameState, { reliable: false });
   * });
   *
   * client.createDataChannels();
   * ```
   */
  public publishData(data: Uint8Array, options: DataChannelOptions): void {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    const message = ChannelMessage.encode({
      source: 'mock',
      destinations: ['*'],
      binary: { data },
    }).finish();

    this.webrtc.publishData(message, options);
  }

  /**
   * Subscribe to data from a specific channel type.
   * Can be called before or after creating the data channels.
   * If called before, the callback will be applied when the channel is created.
   *
   * @param callback - Function to call when data is received
   * @param options - Options specifying which channel to subscribe to (reliable or lossy)
   * @throws Error if webrtc is not initialized
   *
   * @example
   * ```typescript
   * // Subscribe to reliable channel
   * client.subscribeData((data) => {
   *   const message = new TextDecoder().decode(data);
   *   console.log('Received:', message);
   * }, { reliable: true });
   *
   * // Subscribe to lossy channel
   * client.subscribeData((data) => {
   *   console.log('Received game state:', data);
   * }, { reliable: false });
   *
   * // Then create publishers
   * client.createDataChannels();
   * ```
   */
  public subscribeData(callback: DataCallback, options: DataChannelOptions): () => void {
    if (!this.webrtc) throw this.handleWebRTCNotInitialized();

    const publisherCb = ({ channelType, data }: DataChannelMessagePayload) => {
      if (options.reliable && channelType !== 'reliable') return;
      if (!options.reliable && channelType !== 'lossy') return;

      try {
        const { binary } = ChannelMessage.decode(data);
        if (binary) {
          callback(binary.data);
        }
      } catch (e) {
        this.logger.warn(`Received invalid channel message, error: ${e}`);
      }
    };

    this.webrtc.on('dataChannelPayload', publisherCb);

    return () => this.webrtc?.off('dataChannelPayload', publisherCb);
  }

  /**
   * Disconnect from the room, and close the websocket connection. Tries to leave the room gracefully, but if it fails,
   * it will close the websocket anyway.
   *
   * @example
   * ```typescript
   * const client = new FishjamClient<PeerMetadata>();
   *
   * client.connect({ ... });
   *
   * client.disconnect();
   * ```
   */
  public disconnect() {
    this.staleRemote = null;
    this.teardownSession({ emitDisconnected: true });
  }

  /**
   * Tears down the current socket and peer connection.
   * @param emitDisconnected - false while a reconnection attempt replaces the session (no `disconnected` event).
   */
  private teardownSession({ emitDisconnected }: { emitDisconnected: boolean }) {
    if (!emitDisconnected) {
      this.snapshotStaleRemote();
    }

    clearInterval(this.sendStatisticsInterval);
    this.sendStatisticsInterval = undefined;
    this.clearConnectTimeout();

    try {
      this.webrtc?.removeAllListeners();
      if (emitDisconnected) {
        this.webrtc?.disconnect();
      }
      this.webrtc?.cleanUp();
    } catch (e) {
      this.logger.warn(e);
    }
    this.isJoined = false;
    this.removeEventListeners?.();
    this.removeEventListeners = null;
    if (this.isOpen(this.websocket || null)) {
      this.websocket?.close();
    }
    this.websocket = null;
    this.webrtc = null;
    this.cameraStream = new MediaStream();
    this.screenShareStream = new MediaStream();
    this.trackIdToTrack.clear();
    if (emitDisconnected) {
      this.announcedLocalTrackIds.clear();
      this.emit('disconnected');
    }
  }

  public cleanup() {
    this.reconnectManager.cleanup();
  }

  /**
   * Returns the current audio level for a local track.
   *
   * The `level` represents a normalized audio level in the range 0.0–1.0,
   * derived from WebRTC statistics for the given local audio track.
   *
   * This method returns `null` when the WebRTC layer is not initialized, when the track
   * cannot be found among local tracks, or when audio statistics are not yet or no longer
   * available for the track.
   *
   * @param trackId - The ID of the local track to query.
   * @returns A promise resolving to an object containing the audio `level`, or `null`
   *          if the track is unknown or stats are not available.
   */
  public getLocalTrackAudioLevel(trackId: string): Promise<{ level: number } | null> {
    return this.webrtc?.getLocalTrackAudioLevel(trackId) ?? Promise.resolve(null);
  }
}
