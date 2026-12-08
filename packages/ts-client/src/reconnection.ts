import type { Endpoint } from '@fishjam-cloud/webrtc-client';

import { isAuthError, normalizeCloseReason } from './auth';
import type { FishjamClient } from './FishjamClient';
import { isJoinError, isSessionEnded } from './guards';
import type { NetworkChange } from './networkChangeDetector';
import type { MessageEvents, Metadata, TrackMetadata } from './types';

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
   * default: true
   */
  addTracksOnReconnect?: boolean;
  /*
   * How long to wait for the network to come back while reconnecting and the device is offline,
   * before giving up and emitting `reconnectionRetriesLimitReached`.
   * Used only when the SDK watches the network (React Native).
   * unit: milliseconds
   * default: 60000
   */
  offlineTimeout?: number;
};

const DISABLED_RECONNECT_CONFIG: Required<ReconnectConfig> = {
  maxAttempts: 0,
  initialDelay: 0,
  delay: 0,
  addTracksOnReconnect: false,
  offlineTimeout: 0,
};

const DEFAULT_RECONNECT_CONFIG: Required<ReconnectConfig> = {
  maxAttempts: 3,
  initialDelay: 500,
  delay: 500,
  addTracksOnReconnect: true,
  offlineTimeout: 60_000,
};

/** One reconnection makes at most this many attempts per `maxAttempts`, so a network that keeps changing cannot keep it going forever. */
const MAX_TOTAL_ATTEMPTS_FACTOR = 3;

export class ReconnectManager<PeerMetadata, ServerMetadata> {
  private readonly reconnectConfig: Required<ReconnectConfig>;

  private readonly connect: (metadata: PeerMetadata) => void;
  private readonly client: FishjamClient<PeerMetadata, ServerMetadata>;
  private initialPeerMetadata: PeerMetadata | undefined | null = undefined;

  /** Number of attempts started on the current network in the current reconnection (the budget of `maxAttempts`). */
  private reconnectAttempt: number = 0;
  /** Number of attempts started in the current reconnection on any network. */
  private totalAttempts: number = 0;
  private reconnectTimeoutId: NodeJS.Timeout | null = null;
  /** Runs while reconnecting offline; gives up after `offlineTimeout`. */
  private offlineTimeoutId: NodeJS.Timeout | null = null;
  /** While offline no attempt starts, and a loss waits for the network instead of using up the budget. */
  private online: boolean = true;
  /** Whether the latest attempt is still open: started, and neither lost nor joined. */
  private attemptInProgress: boolean = false;
  /** Bumped whenever an attempt starts or is lost, so a track restoration of an outdated session is dropped. */
  private generation: number = 0;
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
      // Auth, join, and session-ended closes are terminal. In particular,
      // "new client connected as this peer" must not reconnect, or two clients
      // sharing a peer token kick each other forever.
      if (isAuthError(reason) || isJoinError(reason) || isSessionEnded(reason)) {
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

  public getAddTracksOnReconnect(): boolean {
    return this.reconnectConfig.addTracksOnReconnect;
  }

  public reset(initialPeerMetadata: PeerMetadata) {
    this.initialPeerMetadata = initialPeerMetadata;
    this.resetAttempts();
    this.clearTimers();
    this.status = 'idle';
  }

  private resetAttempts() {
    this.reconnectAttempt = 0;
    this.totalAttempts = 0;
    this.attemptInProgress = false;
    this.generation += 1;
  }

  private clearTimers() {
    this.clearReconnectTimeout();
    this.clearOfflineTimeout();
  }

  private clearReconnectTimeout() {
    if (this.reconnectTimeoutId) clearTimeout(this.reconnectTimeoutId);
    this.reconnectTimeoutId = null;
  }

  private clearOfflineTimeout() {
    if (this.offlineTimeoutId) clearTimeout(this.offlineTimeoutId);
    this.offlineTimeoutId = null;
  }

  private abortReconnection() {
    if (this.status !== 'reconnecting') return;
    this.clearTimers();
    this.lastLocalEndpoint = null;
    this.resetAttempts();
    this.status = 'error';
  }

  /** Stops reconnecting and tells the app that no attempts are left. */
  private giveUp() {
    this.clearTimers();
    this.attemptInProgress = false;
    this.generation += 1;
    this.status = 'error';
    this.client.emit('reconnectionRetriesLimitReached');
  }

  private get maxTotalAttempts() {
    return MAX_TOTAL_ATTEMPTS_FACTOR * this.reconnectConfig.maxAttempts;
  }

  private beginReconnection() {
    if (this.status === 'reconnecting') return;
    this.status = 'reconnecting';
    this.client.emit('reconnectionStarted');

    this.lastLocalEndpoint = this.client.getLocalPeer() || null;
  }

  /**
   * The device lost, regained or switched its network.
   *
   * - While joined, losing or switching the network starts a reconnection at once, without waiting for the socket
   *   or ICE to fail: both are bound to the network they were opened on.
   * - While reconnecting, `lost` cancels a scheduled attempt and waits for the network (at most `offlineTimeout`);
   *   `available` and `changed` start the attempt budget over and start a new attempt now.
   * - Before the first join, only whether the device is online is remembered.
   */
  public handleNetworkChange(change: NetworkChange, isJoined: boolean) {
    this.online = change !== 'lost';

    if (this.reconnectConfig.maxAttempts <= 0 || this.status === 'error') {
      if (this.online) this.clearOfflineTimeout();
      return;
    }

    if (this.status === 'idle') {
      if (!isJoined || change === 'available') return;
      this.beginReconnection();
    }

    if (change === 'lost') {
      this.clearReconnectTimeout();
      this.startOfflineTimeout();
      return;
    }

    this.clearOfflineTimeout();
    if (this.totalAttempts >= this.maxTotalAttempts) {
      // If an attempt is still running, its result decides; otherwise give up now.
      if (!this.attemptInProgress) this.giveUp();
      return;
    }
    this.clearReconnectTimeout();
    this.startAttempt(1);
  }

  private startOfflineTimeout() {
    if (this.offlineTimeoutId) return;
    this.offlineTimeoutId = setTimeout(() => {
      this.offlineTimeoutId = null;
      this.giveUp();
    }, this.reconnectConfig.offlineTimeout);
  }

  private startAttempt(attempt: number) {
    this.reconnectAttempt = attempt;
    this.totalAttempts += 1;
    this.attemptInProgress = true;
    this.generation += 1;

    const peerMetadata = this.getLastPeerMetadata() ?? this.initialPeerMetadata!;
    this.connect(peerMetadata);
  }

  private getLastPeerMetadata(): PeerMetadata | undefined {
    const endpointMetadata = this.lastLocalEndpoint?.metadata as Metadata<PeerMetadata, ServerMetadata> | undefined;
    return endpointMetadata?.peer;
  }

  private reconnect() {
    if (this.status === 'error') return;
    if (this.reconnectTimeoutId) return;
    if (this.status !== 'reconnecting' && this.reconnectConfig.maxAttempts <= 0) return;

    // A loss ends the attempt that was running.
    this.attemptInProgress = false;
    this.generation += 1;

    if (!this.online) {
      // Offline: wait for the network and do not use up an attempt.
      this.beginReconnection();
      this.startOfflineTimeout();
      return;
    }

    if (this.reconnectAttempt >= this.reconnectConfig.maxAttempts || this.totalAttempts >= this.maxTotalAttempts) {
      if (this.status === 'reconnecting') {
        this.giveUp();
      }
      return;
    }

    this.beginReconnection();

    const attempt = this.reconnectAttempt + 1;
    const timeout = this.reconnectConfig.initialDelay + this.reconnectAttempt * this.reconnectConfig.delay;

    this.reconnectTimeoutId = setTimeout(() => {
      this.reconnectTimeoutId = null;
      this.startAttempt(attempt);
    }, timeout);
  }

  public async handleReconnect() {
    if (this.status !== 'reconnecting') return;
    const generation = this.generation;

    if (this.online && this.lastLocalEndpoint && this.reconnectConfig.addTracksOnReconnect) {
      // Restore every live track together so they share one negotiation. Skip muted or ended tracks;
      // a failed addTrack must not stop the others or block `reconnected`.
      await Promise.all(
        [...this.lastLocalEndpoint.tracks.values()].map(async (track) => {
          if (!track.track || track.track.readyState !== 'live') return;
          try {
            await this.client.addTrack(
              track.track,
              track.metadata as TrackMetadata,
              track.simulcastConfig,
              track.maxBandwidth,
            );
          } catch {
            // Ignore: one failed restore must not abort the reconnection.
          }
        }),
      );
    }

    // The attempt was lost or replaced while its tracks were restored.
    if (generation !== this.generation || this.status !== 'reconnecting') return;

    if (!this.online) {
      // The device went offline before or during the restore. This session will not survive, so do not report
      // success; the offline timer is already running and a new attempt starts when the network returns.
      this.attemptInProgress = false;
      return;
    }

    this.lastLocalEndpoint = null;
    this.clearTimers();
    this.resetAttempts();
    this.status = 'idle';

    this.client.emit('reconnected');
  }

  public cleanup() {
    this.clearTimers();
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
    offlineTimeout: config?.offlineTimeout ?? DEFAULT_RECONNECT_CONFIG.offlineTimeout,
  };
};
