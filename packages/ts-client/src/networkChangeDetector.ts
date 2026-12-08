import type { Logger } from '@fishjam-cloud/webrtc-client';

/**
 * Reports which kinds of network the device uses, as the OS sees them.
 */
export interface NetworkSource {
  /**
   * The kinds of network in use (e.g. `wifi`, `cellular`). Empty when offline. Rejects when the OS cannot be asked.
   */
  getNetworkTypes(): Promise<ReadonlySet<string>>;
  /**
   * Calls `listener` for every report the OS makes. A report may repeat the previous one.
   * Returns a function that stops the reports.
   */
  subscribe(listener: (networkTypes: ReadonlySet<string>) => void, onError: (error: unknown) => void): () => void;
}

/**
 * - `lost`: the device went offline.
 * - `available`: the device is online again after being offline.
 * - `changed`: a network went away while another remains (for example Wi-Fi to mobile data).
 */
export type NetworkChange = 'lost' | 'available' | 'changed';

/**
 * Compares each OS report with the previous one and calls `onChanged` with the kind of change.
 * If the OS cannot be asked, logs a warning and reports nothing.
 */
export class NetworkChangeDetector {
  private readonly source: NetworkSource;
  private readonly logger: Logger;
  private readonly onChanged: (change: NetworkChange) => void;

  private unsubscribe: (() => void) | null = null;
  private generation = 0;
  /** `null` until `start` reads the first value. */
  private previousNetworkTypes: ReadonlySet<string> | null = null;

  constructor(source: NetworkSource, logger: Logger, onChanged: (change: NetworkChange) => void) {
    this.source = source;
    this.logger = logger;
    this.onChanged = onChanged;
  }

  /**
   * Starts watching with a new baseline (stops a previous watch first).
   * Resolves with the baseline: `true` if the device is online, `false` if offline,
   * or `null` if the OS could not be asked.
   */
  public async start(): Promise<boolean | null> {
    this.stop();
    const generation = this.generation;
    try {
      // Read first: a source that cannot be asked should fail here, not later in the subscription.
      const networkTypes = await this.source.getNetworkTypes();
      if (generation !== this.generation) return null;
      this.previousNetworkTypes = networkTypes;
      this.unsubscribe = this.source.subscribe(
        (reported) => this.handleReport(reported),
        (error) => {
          this.logger.warn('Network reports failed; stopped watching them', error);
          this.stop();
        },
      );
      return networkTypes.size > 0;
    } catch (error) {
      if (generation === this.generation) {
        this.logger.warn('Cannot read the network state; not watching it', error);
      }
      return null;
    }
  }

  public stop(): void {
    this.generation += 1;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.previousNetworkTypes = null;
  }

  private handleReport(networkTypes: ReadonlySet<string>): void {
    if (!this.previousNetworkTypes) return;
    const change = classifyNetworkChange(this.previousNetworkTypes, networkTypes);
    this.previousNetworkTypes = networkTypes;
    if (change) this.onChanged(change);
  }
}

export const classifyNetworkChange = (
  previous: ReadonlySet<string>,
  current: ReadonlySet<string>,
): NetworkChange | null => {
  if (current.size === 0) return previous.size === 0 ? null : 'lost';
  if (previous.size === 0) return 'available';
  // Only losing a network can break the connection's path; gaining one
  // (mobile data next to Wi-Fi, a VPN coming up) leaves it in place.
  for (const type of previous) {
    if (!current.has(type)) return 'changed';
  }
  return null;
};
