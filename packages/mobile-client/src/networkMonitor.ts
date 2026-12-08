import type { NetworkSource } from '@fishjam-cloud/ts-client';
import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';

/**
 * The kinds of network in use, as NetInfo reports them: empty when the device is offline,
 * otherwise a single type (`wifi`, `cellular`, `ethernet`, `vpn`, ...).
 * Returns `null` while NetInfo does not know yet (`isConnected` is `null`).
 */
const toNetworkTypes = (state: NetInfoState): ReadonlySet<string> | null => {
  if (state.isConnected === null) return null;
  return state.isConnected ? new Set([state.type]) : new Set();
};

/**
 * {@link NetworkSource} backed by `@react-native-community/netinfo`.
 */
export const netInfoNetworkSource: NetworkSource = {
  async getNetworkTypes() {
    const state = await NetInfo.fetch();
    // An unknown state is assumed online, so the first real report is compared with something.
    return toNetworkTypes(state) ?? new Set([state.type]);
  },

  subscribe(listener, onError) {
    try {
      return NetInfo.addEventListener((state) => {
        const networkTypes = toNetworkTypes(state);
        if (networkTypes) listener(networkTypes);
      });
    } catch (error) {
      onError(error);
      return () => {};
    }
  },
};
