import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { FishjamClient } from '../FishjamClient';
import { createReconnectConfig, ReconnectManager } from '../reconnection';
import type { GenericMetadata } from '../types';

function createMockClient() {
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    getLocalPeer: () => null,
    addTrack: vi.fn(),
  });
  return client as unknown as FishjamClient;
}

describe('ReconnectManager', () => {
  let client: FishjamClient;
  let connectFn: ReturnType<typeof vi.fn>;
  let manager: ReconnectManager<GenericMetadata, GenericMetadata>;

  beforeEach(() => {
    vi.useFakeTimers();
    client = createMockClient();
    connectFn = vi.fn();
  });

  afterEach(() => {
    manager?.cleanup();
    vi.useRealTimers();
  });

  function createManager(config: {
    maxAttempts: number;
    initialDelay: number;
    delay: number;
    offlineTimeout?: number;
    addTracksOnReconnect?: boolean;
  }) {
    manager = new ReconnectManager(client, connectFn, config);
    manager.reset(undefined);
    return manager;
  }

  function emitSocketClose(reason: string, code = 1000) {
    client.emit('socketClose', { reason, code, wasClean: true } as CloseEvent);
  }

  describe('stops reconnection on auth error during active reconnection', () => {
    test('transitions to error state when auth error received while reconnecting', () => {
      createManager({ maxAttempts: 5, initialDelay: 1000, delay: 0 });

      emitSocketClose('');
      expect(manager.isReconnecting()).toBe(true);

      const retriesLimitHandler = vi.fn();
      client.on('reconnectionRetriesLimitReached', retriesLimitHandler);

      emitSocketClose('invalid token');

      expect(manager.isReconnecting()).toBe(false);
      expect(retriesLimitHandler).not.toHaveBeenCalled();
    });

    test('transitions to error state when join error received while reconnecting', () => {
      createManager({ maxAttempts: 5, initialDelay: 1000, delay: 0 });

      emitSocketClose('');
      expect(manager.isReconnecting()).toBe(true);

      emitSocketClose('reached peers limit');

      expect(manager.isReconnecting()).toBe(false);
    });

    test('does not schedule further reconnection attempts after auth error', () => {
      createManager({ maxAttempts: 5, initialDelay: 100, delay: 0 });

      emitSocketClose('');
      expect(manager.isReconnecting()).toBe(true);

      emitSocketClose('room not found');

      vi.advanceTimersByTime(5000);
      expect(connectFn).not.toHaveBeenCalled();
    });

    test('clears pending timeout when auth error arrives', () => {
      createManager({ maxAttempts: 5, initialDelay: 1000, delay: 0 });

      emitSocketClose('');
      expect(manager.isReconnecting()).toBe(true);

      emitSocketClose('peer not found');

      vi.advanceTimersByTime(5000);
      expect(connectFn).not.toHaveBeenCalled();
    });

    test('handles case-insensitive auth error "Invalid token" during reconnection', () => {
      createManager({ maxAttempts: 5, initialDelay: 1000, delay: 0 });

      emitSocketClose('');
      expect(manager.isReconnecting()).toBe(true);

      emitSocketClose('Invalid token');

      expect(manager.isReconnecting()).toBe(false);
    });

    test('does not reconnect when replaced by another client as this peer', () => {
      createManager({ maxAttempts: 5, initialDelay: 1000, delay: 0 });

      emitSocketClose('New client connected as this peer');

      expect(manager.isReconnecting()).toBe(false);
      vi.advanceTimersByTime(5000);
      expect(connectFn).not.toHaveBeenCalled();
    });
  });

  describe('does not restart reconnection after auth error abort', () => {
    test('connectionError after auth-error close does not restart reconnection', () => {
      createManager({ maxAttempts: 5, initialDelay: 1000, delay: 0 });

      emitSocketClose('');
      expect(manager.isReconnecting()).toBe(true);

      emitSocketClose('invalid token');
      expect(manager.isReconnecting()).toBe(false);

      client.emit('connectionError', { message: 'connection failed' });

      expect(manager.isReconnecting()).toBe(false);
      vi.advanceTimersByTime(5000);
      expect(connectFn).not.toHaveBeenCalled();
    });

    test('socketError after auth-error close does not restart reconnection', () => {
      createManager({ maxAttempts: 5, initialDelay: 1000, delay: 0 });

      emitSocketClose('');
      expect(manager.isReconnecting()).toBe(true);

      emitSocketClose('invalid token');
      expect(manager.isReconnecting()).toBe(false);

      client.emit('socketError', new Event('error'));

      expect(manager.isReconnecting()).toBe(false);
      vi.advanceTimersByTime(5000);
      expect(connectFn).not.toHaveBeenCalled();
    });
  });

  describe('does not interfere with non-reconnecting state', () => {
    test('auth error while idle does not change state', () => {
      createManager({ maxAttempts: 5, initialDelay: 1000, delay: 0 });

      expect(manager.isReconnecting()).toBe(false);

      emitSocketClose('invalid token');

      expect(manager.isReconnecting()).toBe(false);
    });
  });

  describe('normal reconnection still works', () => {
    test('reconnects on non-auth socket close', () => {
      createManager({ maxAttempts: 3, initialDelay: 100, delay: 0 });

      emitSocketClose('');
      expect(manager.isReconnecting()).toBe(true);

      vi.advanceTimersByTime(100);
      expect(connectFn).toHaveBeenCalledTimes(1);
    });

    test('emits reconnectionRetriesLimitReached when max attempts exhausted', () => {
      createManager({ maxAttempts: 1, initialDelay: 100, delay: 0 });

      const retriesLimitHandler = vi.fn();
      client.on('reconnectionRetriesLimitReached', retriesLimitHandler);

      emitSocketClose('');
      vi.advanceTimersByTime(100);

      emitSocketClose('');

      expect(retriesLimitHandler).toHaveBeenCalledTimes(1);
    });
  });
  describe('reconnection completes', () => {
    test('authSuccess of a new attempt does not end the reconnection; handleReconnect emits reconnected', async () => {
      createManager({ maxAttempts: 3, initialDelay: 100, delay: 0 });
      const reconnected = vi.fn();
      client.on('reconnected', reconnected);

      emitSocketClose('');
      vi.advanceTimersByTime(100);
      client.emit('authSuccess');
      expect(manager.isReconnecting()).toBe(true);

      await manager.handleReconnect();

      expect(manager.isReconnecting()).toBe(false);
      expect(reconnected).toHaveBeenCalledTimes(1);
    });

    test('a successful reconnection gives the next one a fresh attempt budget', async () => {
      createManager({ maxAttempts: 1, initialDelay: 100, delay: 0 });
      const limit = vi.fn();
      client.on('reconnectionRetriesLimitReached', limit);

      emitSocketClose('');
      vi.advanceTimersByTime(100);
      await manager.handleReconnect();

      emitSocketClose('');
      vi.advanceTimersByTime(100);
      expect(connectFn).toHaveBeenCalledTimes(2);
      expect(limit).not.toHaveBeenCalled();
    });

    test('attempts are used up when each attempt fails after auth succeeded', () => {
      createManager({ maxAttempts: 2, initialDelay: 100, delay: 0 });
      const limit = vi.fn();
      client.on('reconnectionRetriesLimitReached', limit);

      emitSocketClose('');
      vi.advanceTimersByTime(100);
      client.emit('authSuccess');
      client.emit('connectionError', { message: 'ice failed' });
      vi.advanceTimersByTime(100);
      client.emit('authSuccess');
      client.emit('connectionError', { message: 'ice failed' });

      expect(connectFn).toHaveBeenCalledTimes(2);
      expect(limit).toHaveBeenCalledTimes(1);
    });
  });

  describe('network changes', () => {
    const config = { maxAttempts: 3, initialDelay: 1000, delay: 0, offlineTimeout: 5000 };

    test('joined + lost: starts reconnecting at once and starts no attempt', () => {
      createManager(config);
      const started = vi.fn();
      client.on('reconnectionStarted', started);

      manager.handleNetworkChange('lost', true);

      expect(manager.isReconnecting()).toBe(true);
      expect(started).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(4000);
      expect(connectFn).not.toHaveBeenCalled();
    });

    test('joined + changed: starts an attempt immediately, without the delay', () => {
      createManager(config);

      manager.handleNetworkChange('changed', true);

      expect(manager.isReconnecting()).toBe(true);
      expect(connectFn).toHaveBeenCalledTimes(1);
    });

    test('before the first join: nothing starts, but offline is remembered', () => {
      createManager(config);

      manager.handleNetworkChange('lost', false);
      expect(manager.isReconnecting()).toBe(false);

      // A failure while offline waits for the network instead of using an attempt.
      emitSocketClose('');
      vi.advanceTimersByTime(4000);
      expect(connectFn).not.toHaveBeenCalled();

      manager.handleNetworkChange('available', false);
      expect(connectFn).toHaveBeenCalledTimes(1);
    });

    test('idle + available does nothing', () => {
      createManager(config);

      manager.handleNetworkChange('available', true);

      expect(manager.isReconnecting()).toBe(false);
      expect(connectFn).not.toHaveBeenCalled();
    });

    test('reconnecting + lost: cancels the scheduled attempt', () => {
      createManager(config);
      emitSocketClose('');

      manager.handleNetworkChange('lost', true);

      vi.advanceTimersByTime(4000);
      expect(connectFn).not.toHaveBeenCalled();
    });

    test('reconnecting + available: starts a new attempt at once and the scheduled one never runs', () => {
      createManager(config);
      emitSocketClose('');
      manager.handleNetworkChange('lost', true);

      manager.handleNetworkChange('available', true);
      expect(connectFn).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(10_000);
      expect(connectFn).toHaveBeenCalledTimes(1);
    });

    test('a loss while offline does not use up an attempt', () => {
      createManager({ ...config, maxAttempts: 1 });
      const limit = vi.fn();
      client.on('reconnectionRetriesLimitReached', limit);

      manager.handleNetworkChange('lost', true);
      emitSocketClose('');
      emitSocketClose('');
      client.emit('connectionError', { message: 'ice failed' });
      expect(limit).not.toHaveBeenCalled();

      manager.handleNetworkChange('available', true);
      expect(connectFn).toHaveBeenCalledTimes(1);
      expect(limit).not.toHaveBeenCalled();
    });

    test('available restarts the attempt budget on the new network', () => {
      createManager({ ...config, maxAttempts: 2, initialDelay: 100 });
      const limit = vi.fn();
      client.on('reconnectionRetriesLimitReached', limit);

      emitSocketClose('');
      vi.advanceTimersByTime(100);
      emitSocketClose('');
      vi.advanceTimersByTime(100);
      expect(connectFn).toHaveBeenCalledTimes(2);

      manager.handleNetworkChange('changed', true);
      expect(connectFn).toHaveBeenCalledTimes(3);

      // After the restart one more attempt is allowed before the budget ends.
      emitSocketClose('');
      vi.advanceTimersByTime(100);
      expect(connectFn).toHaveBeenCalledTimes(4);
      expect(limit).not.toHaveBeenCalled();
    });

    test('offline for offlineTimeout gives up', () => {
      createManager(config);
      const limit = vi.fn();
      client.on('reconnectionRetriesLimitReached', limit);

      manager.handleNetworkChange('lost', true);
      vi.advanceTimersByTime(4999);
      expect(limit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);

      expect(limit).toHaveBeenCalledTimes(1);
      expect(manager.isReconnecting()).toBe(false);
    });

    test('the network coming back stops the offline timer', () => {
      createManager(config);
      const limit = vi.fn();
      client.on('reconnectionRetriesLimitReached', limit);

      manager.handleNetworkChange('lost', true);
      manager.handleNetworkChange('available', true);
      vi.advanceTimersByTime(60_000);

      expect(limit).not.toHaveBeenCalled();
    });

    test('a network that keeps changing is capped at 3 x maxAttempts attempts', () => {
      createManager({ ...config, maxAttempts: 2 });
      const limit = vi.fn();
      client.on('reconnectionRetriesLimitReached', limit);

      manager.handleNetworkChange('changed', true);
      for (let i = 0; i < 5; i++) manager.handleNetworkChange('changed', true);

      expect(connectFn).toHaveBeenCalledTimes(6);
      // The sixth attempt is still running, so its result decides.
      expect(limit).not.toHaveBeenCalled();

      emitSocketClose('');
      expect(limit).toHaveBeenCalledTimes(1);
    });

    test('gives up on a network change when the cap is reached and no attempt is running', () => {
      createManager({ ...config, maxAttempts: 1 });
      const limit = vi.fn();
      client.on('reconnectionRetriesLimitReached', limit);

      manager.handleNetworkChange('changed', true);
      manager.handleNetworkChange('changed', true);
      manager.handleNetworkChange('changed', true);
      expect(connectFn).toHaveBeenCalledTimes(3);

      emitSocketClose('');
      expect(limit).toHaveBeenCalledTimes(1);
    });

    test('does nothing when reconnection is disabled', () => {
      manager = new ReconnectManager(client, connectFn, false);
      manager.reset(undefined);

      manager.handleNetworkChange('lost', true);
      manager.handleNetworkChange('changed', true);

      expect(manager.isReconnecting()).toBe(false);
      expect(connectFn).not.toHaveBeenCalled();
    });

    test('does nothing after reconnection failed', () => {
      createManager({ ...config, maxAttempts: 1, initialDelay: 100 });
      emitSocketClose('');
      vi.advanceTimersByTime(100);
      emitSocketClose('');

      manager.handleNetworkChange('available', true);

      expect(connectFn).toHaveBeenCalledTimes(1);
    });

    test('a session that joins while offline does not complete the reconnection', async () => {
      createManager(config);
      const reconnected = vi.fn();
      client.on('reconnected', reconnected);
      emitSocketClose('');
      vi.advanceTimersByTime(1000);
      manager.handleNetworkChange('lost', true);

      await manager.handleReconnect();

      expect(reconnected).not.toHaveBeenCalled();
      expect(manager.isReconnecting()).toBe(true);

      manager.handleNetworkChange('available', true);
      expect(connectFn).toHaveBeenCalledTimes(2);
      await manager.handleReconnect();
      expect(reconnected).toHaveBeenCalledTimes(1);
    });

    test('a session that goes offline while its tracks are restored does not complete the reconnection', async () => {
      const track = {
        track: { readyState: 'live' },
        metadata: {},
        simulcastConfig: undefined,
        maxBandwidth: undefined,
      };
      let finishAddTrack: () => void = () => {};
      (client as unknown as { getLocalPeer: () => unknown }).getLocalPeer = () => ({
        metadata: { peer: {} },
        tracks: new Map([['t', track]]),
      });
      (client.addTrack as ReturnType<typeof vi.fn>).mockImplementation(
        () => new Promise<void>((resolve) => (finishAddTrack = resolve)),
      );
      createManager({ ...config, addTracksOnReconnect: true });
      const reconnected = vi.fn();
      client.on('reconnected', reconnected);
      emitSocketClose('');
      vi.advanceTimersByTime(1000);

      const restoring = manager.handleReconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(client.addTrack).toHaveBeenCalledTimes(1);
      manager.handleNetworkChange('lost', true);
      finishAddTrack();
      await restoring;

      expect(reconnected).not.toHaveBeenCalled();
      expect(manager.isReconnecting()).toBe(true);
    });
  });

  describe('track restore', () => {
    test('addTracksOnReconnect defaults to true', () => {
      expect(createReconnectConfig(true).addTracksOnReconnect).toBe(true);
      expect(createReconnectConfig({}).addTracksOnReconnect).toBe(true);
    });

    test('skips ended tracks and still emits reconnected', async () => {
      (client as unknown as { getLocalPeer: () => unknown }).getLocalPeer = () => ({
        metadata: { peer: {} },
        tracks: new Map([
          [
            'ended',
            { track: { readyState: 'ended' }, metadata: {}, simulcastConfig: undefined, maxBandwidth: undefined },
          ],
          [
            'live',
            { track: { readyState: 'live' }, metadata: {}, simulcastConfig: undefined, maxBandwidth: undefined },
          ],
          ['muted', { track: null, metadata: {}, simulcastConfig: undefined, maxBandwidth: undefined }],
        ]),
      });
      (client.addTrack as ReturnType<typeof vi.fn>).mockResolvedValue('new-id');
      createManager({ maxAttempts: 3, initialDelay: 100, delay: 0, addTracksOnReconnect: true });
      const reconnected = vi.fn();
      client.on('reconnected', reconnected);
      emitSocketClose('');
      vi.advanceTimersByTime(100);

      await manager.handleReconnect();

      expect(client.addTrack).toHaveBeenCalledTimes(1);
      expect(reconnected).toHaveBeenCalledTimes(1);
    });

    test('a failed addTrack does not block reconnected or other restores', async () => {
      (client as unknown as { getLocalPeer: () => unknown }).getLocalPeer = () => ({
        metadata: { peer: {} },
        tracks: new Map([
          [
            'a',
            {
              track: { readyState: 'live' },
              metadata: { type: 'a' },
              simulcastConfig: undefined,
              maxBandwidth: undefined,
            },
          ],
          [
            'b',
            {
              track: { readyState: 'live' },
              metadata: { type: 'b' },
              simulcastConfig: undefined,
              maxBandwidth: undefined,
            },
          ],
        ]),
      });
      (client.addTrack as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error('add failed'))
        .mockResolvedValueOnce('ok');
      createManager({ maxAttempts: 3, initialDelay: 100, delay: 0, addTracksOnReconnect: true });
      const reconnected = vi.fn();
      client.on('reconnected', reconnected);
      emitSocketClose('');
      vi.advanceTimersByTime(100);

      await manager.handleReconnect();

      expect(client.addTrack).toHaveBeenCalledTimes(2);
      expect(reconnected).toHaveBeenCalledTimes(1);
    });
  });
});
