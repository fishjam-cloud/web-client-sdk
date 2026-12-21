import type { Endpoint } from '@fishjam-cloud/webrtc-client';

import { isAuthError, normalizeCloseReason } from './auth';
import type { FishjamClient } from './FishjamClient';
import { isJoinError } from './guards';
import type { MessageEvents, TrackMetadata } from './types';

export type ReconnectionStatus = 'reconnecting' | 'idle' | 'error';

export type ReconnectConfig = {
  /*
   + default: 3
   */
  maxAttempts?: number;
  /*
   * unit: milliseconds
   * default: 500
   */
  initialDelay?: number;
  /*
   * unit: milliseconds
   * default: 500
   */
  delay?: number;
  /*
   * default: false
   */
  addTracksOnReconnect?: boolean;
};

const DISABLED_RECONNECT_CONFIG: Required<ReconnectConfig> = {
  maxAttempts: 0,
  initialDelay: 0,
  delay: 0,
  addTracksOnReconnect: false,
};

const DEFAULT_RECONNECT_CONFIG: Required<ReconnectConfig> = {
  maxAttempts: 3,
  initialDelay: 500,
  delay: 500,
  addTracksOnReconnect: false,
};

export class ReconnectManager<PeerMetadata, ServerMetadata> {
  private readonly reconnectConfig: Required<ReconnectConfig>;

  private readonly connect: (metadata: PeerMetadata) => void;
  private readonly client: FishjamClient<PeerMetadata, ServerMetadata>;
  private peerMetadata: PeerMetadata | undefined | null = undefined;

  private reconnectAttempt: number = 0;
  private reconnectTimeoutId: NodeJS.Timeout | null = null;
  private status: ReconnectionStatus = 'idle';
  private lastLocalEndpoint: Endpoint | null = null;
  private removeEventListeners: () => void = () => {};

  constructor(
    client: FishjamClient<PeerMetadata, ServerMetadata>,
    connect: (metadata: PeerMetadata) => Promise<void>,
    config?: ReconnectConfig | boolean,
  ) {
    this.client = client;
    this.connect = connect;
    this.reconnectConfig = createReconnectConfig(config);

    const onSocketError: MessageEvents<PeerMetadata, ServerMetadata>['socketError'] = () => {
      this.reconnect();
    };
    this.client.on('socketError', onSocketError);

    const onConnectionError: MessageEvents<PeerMetadata, ServerMetadata>['connectionError'] = () => {
      this.reconnect();
    };
    this.client.on('connectionError', onConnectionError);

    const onSocketClose: MessageEvents<PeerMetadata, ServerMetadata>['socketClose'] = (event) => {
      const reason = normalizeCloseReason(event.reason);
      if (isAuthError(reason) || isJoinError(reason)) {
        this.abortReconnection();
        return;
      }
      this.reconnect();
    };
    this.client.on('socketClose', onSocketClose);

    this.removeEventListeners = () => {
      this.client.off('socketError', onSocketError);
      this.client.off('connectionError', onConnectionError);
      this.client.off('socketClose', onSocketClose);
    };
  }

  public isReconnecting(): boolean {
    return this.status === 'reconnecting';
  }

  public reset(peerMetadata: PeerMetadata) {
    this.peerMetadata = peerMetadata;
    this.reconnectAttempt = 0;
    if (this.reconnectTimeoutId) clearTimeout(this.reconnectTimeoutId);
    this.reconnectTimeoutId = null;
    this.status = 'idle';
  }

  private abortReconnection() {
    if (this.status !== 'reconnecting') return;
    if (this.reconnectTimeoutId) clearTimeout(this.reconnectTimeoutId);
    this.reconnectTimeoutId = null;
    this.lastLocalEndpoint = null;
    this.reconnectAttempt = 0;
    this.status = 'error';
  }

  public updatePeerMetadata(peerMetadata: PeerMetadata) {
    this.peerMetadata = peerMetadata;
  }

  private reconnect() {
    if (this.status === 'error') return;
    if (this.reconnectTimeoutId) return;

    if (this.reconnectAttempt >= this.reconnectConfig.maxAttempts) {
      if (this.status === 'reconnecting') {
        this.status = 'error';

        this.client.emit('reconnectionRetriesLimitReached');
      }
      return;
    }

    if (this.status !== 'reconnecting') {
      this.status = 'reconnecting';
      this.client.emit('reconnectionStarted');

      this.lastLocalEndpoint = this.client.getLocalPeer() || null;
    }

    const timeout = this.reconnectConfig.initialDelay + this.reconnectAttempt * this.reconnectConfig.delay;

    this.reconnectAttempt += 1;

    this.reconnectTimeoutId = setTimeout(() => {
      this.reconnectTimeoutId = null;

      this.connect(this.peerMetadata!);
    }, timeout);
  }

  public async handleReconnect() {
    if (this.status !== 'reconnecting') return;
    if (this.lastLocalEndpoint && this.reconnectConfig.addTracksOnReconnect) {
      for await (const element of this.lastLocalEndpoint.tracks) {
        const [_, track] = element;
        if (!track.track || track.track.readyState !== 'live') return;

        await this.client.addTrack(
          track.track,
          track.metadata as TrackMetadata,
          track.simulcastConfig,
          track.maxBandwidth,
        );
      }
    }

    // A retry scheduled in the meantime means this connection dropped while joining: let the retry run.
    if (this.reconnectTimeoutId) return;

    this.lastLocalEndpoint = null;
    // Refill the retry budget only once a retry has joined, not on `authSuccess`: a socket that keeps
    // failing between auth and join would otherwise retry forever.
    this.reset(this.peerMetadata!);

    this.client.emit('reconnected');
  }

  public cleanup() {
    this.removeEventListeners();
    this.removeEventListeners = () => {};
  }
}

export const createReconnectConfig = (config?: ReconnectConfig | boolean): Required<ReconnectConfig> => {
  if (!config) return DISABLED_RECONNECT_CONFIG;
  if (config === true) return DEFAULT_RECONNECT_CONFIG;

  return {
    maxAttempts: config?.maxAttempts ?? DEFAULT_RECONNECT_CONFIG.maxAttempts,
    initialDelay: config?.initialDelay ?? DEFAULT_RECONNECT_CONFIG.initialDelay,
    delay: config?.delay ?? DEFAULT_RECONNECT_CONFIG.delay,
    addTracksOnReconnect: config?.addTracksOnReconnect ?? DEFAULT_RECONNECT_CONFIG.addTracksOnReconnect,
  };
};
