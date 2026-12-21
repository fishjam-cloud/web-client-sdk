import {
  type PeerStatus,
  type ReconnectionStatus,
  useConnection,
} from '@fishjam-cloud/react-native-client';
import { useState } from 'react';

/**
 * Workaround for an SDK bug: after a successful automatic reconnect the SDK
 * never emits `reconnected`, so `useConnection().reconnectionStatus` stays
 * `reconnecting` while the call already works again. Remove this once the
 * SDK reports it (tracked in FCE-4144 / FCE-4160).
 *
 * The rejoin is still visible: the peer status leaves `connected` when the
 * connection drops and becomes `connected` again when the room is rejoined.
 */
export function rejoinedWhileReconnecting(
  wasRejoined: boolean,
  previousPeerStatus: PeerStatus,
  peerStatus: PeerStatus,
  reconnectionStatus: ReconnectionStatus,
): boolean {
  if (reconnectionStatus !== 'reconnecting' || peerStatus !== 'connected') {
    return false;
  }
  return wasRejoined || previousPeerStatus !== 'connected';
}

/**
 * `useConnection()`, but `reconnectionStatus` returns to `idle` once the room
 * is rejoined, the way the native SDKs report it.
 */
export function useReconnectionStatus(): {
  peerStatus: PeerStatus;
  reconnectionStatus: ReconnectionStatus;
} {
  const { peerStatus, reconnectionStatus } = useConnection();
  const [seen, setSeen] = useState({
    peerStatus,
    reconnectionStatus,
    rejoined: false,
  });

  let rejoined = seen.rejoined;
  if (
    seen.peerStatus !== peerStatus ||
    seen.reconnectionStatus !== reconnectionStatus
  ) {
    // Storing the previous values in state is React's documented way to
    // react to a change during render, without an extra effect pass.
    rejoined = rejoinedWhileReconnecting(
      seen.rejoined,
      seen.peerStatus,
      peerStatus,
      reconnectionStatus,
    );
    setSeen({ peerStatus, reconnectionStatus, rejoined });
  }

  return {
    peerStatus,
    reconnectionStatus: rejoined ? 'idle' : reconnectionStatus,
  };
}
