import { describe, expect, test, vi } from 'vitest';

import { type NetworkChange, NetworkChangeDetector, type NetworkSource } from '../networkChangeDetector';

const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

class FakeSource implements NetworkSource {
  public listener: ((types: ReadonlySet<string>) => void) | null = null;
  public onError: ((error: unknown) => void) | null = null;
  public unsubscribed = false;
  public failRead = false;
  public initial: ReadonlySet<string>;

  constructor(initial: string[]) {
    this.initial = new Set(initial);
  }

  getNetworkTypes() {
    return this.failRead ? Promise.reject(new Error('no permission')) : Promise.resolve(this.initial);
  }

  subscribe(listener: (types: ReadonlySet<string>) => void, onError: (error: unknown) => void) {
    this.listener = listener;
    this.onError = onError;
    return () => {
      this.unsubscribed = true;
      this.listener = null;
    };
  }

  report(...types: string[]) {
    this.listener?.(new Set(types));
  }
}

async function setup(initial: string[]) {
  const source = new FakeSource(initial);
  const changes: NetworkChange[] = [];
  const detector = new NetworkChangeDetector(source, logger, (change) => changes.push(change));
  const online = await detector.start();
  return { source, changes, detector, online };
}

describe('NetworkChangeDetector', () => {
  test('start resolves with whether the baseline is online', async () => {
    expect((await setup(['wifi'])).online).toBe(true);
    expect((await setup([])).online).toBe(false);
  });

  test('reports lost when the last network goes away', async () => {
    const { source, changes } = await setup(['wifi']);
    source.report();
    expect(changes).toEqual(['lost']);
  });

  test('reports available when a network appears while offline', async () => {
    const { source, changes } = await setup([]);
    source.report('cellular');
    expect(changes).toEqual(['available']);
  });

  test('reports changed when a network goes away but another remains', async () => {
    const { source, changes } = await setup(['wifi']);
    source.report('cellular');
    expect(changes).toEqual(['changed']);
  });

  test('reports changed when a VPN goes down', async () => {
    const { source, changes } = await setup(['wifi', 'vpn']);
    source.report('wifi');
    expect(changes).toEqual(['changed']);
  });

  test('ignores gaining a network and repeated reports', async () => {
    const { source, changes } = await setup(['wifi']);
    source.report('wifi');
    source.report('wifi', 'cellular');
    source.report('wifi', 'cellular');
    expect(changes).toEqual([]);
  });

  test('ignores repeated offline reports', async () => {
    const { source, changes } = await setup([]);
    source.report();
    expect(changes).toEqual([]);
  });

  test('compares each report with the previous one', async () => {
    const { source, changes } = await setup(['wifi']);
    source.report();
    source.report('cellular');
    source.report('cellular', 'wifi');
    source.report('wifi');
    expect(changes).toEqual(['lost', 'available', 'changed']);
  });

  test('stop stops the reports', async () => {
    const { source, changes, detector } = await setup(['wifi']);
    detector.stop();
    expect(source.unsubscribed).toBe(true);
    source.report();
    expect(changes).toEqual([]);
  });

  test('warns and reports nothing when the OS cannot be asked', async () => {
    const source = new FakeSource(['wifi']);
    source.failRead = true;
    const onChanged = vi.fn();
    const detector = new NetworkChangeDetector(source, logger, onChanged);
    expect(await detector.start()).toBeNull();
    expect(source.listener).toBeNull();
    expect(logger.warn).toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  test('stops watching after a failed subscription', async () => {
    const { source, changes } = await setup(['wifi']);
    source.onError?.(new Error('boom'));
    source.report();
    expect(source.unsubscribed).toBe(true);
    expect(changes).toEqual([]);
  });

  test('a stop during the first read discards its result', async () => {
    const source = new FakeSource(['wifi']);
    const detector = new NetworkChangeDetector(source, logger, vi.fn());
    const started = detector.start();
    detector.stop();
    expect(await started).toBeNull();
    expect(source.listener).toBeNull();
  });
});
