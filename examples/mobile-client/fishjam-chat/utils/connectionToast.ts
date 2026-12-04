import type {
  PeerStatus,
  ReconnectionStatus,
} from '@fishjam-cloud/react-native-client';

export type ConnectionToast = 'disconnected' | 'reconnecting' | 'reconnected';

export type ToastDecision = {
  hasJoinedCall: boolean;
  toast: ConnectionToast | null;
  autoDismiss: boolean;
};

/**
 * Same rules as the native example apps:
 * - nothing until the first successful join
 * - "Reconnecting" and "Disconnected" stay until the call is connected again
 * - "Reconnected" only follows an automatic retry that succeeded, and the
 *   caller hides it after a few seconds (`autoDismiss`)
 * - a manual leave sets `hasJoinedCall` to false first, so the `idle` status
 *   that follows does not show a toast
 */
export function decideConnectionToast(
  hasJoinedCall: boolean,
  peerStatus: PeerStatus,
  reconnectionStatus: ReconnectionStatus,
  current: ConnectionToast | null,
): ToastDecision {
  if (!hasJoinedCall) {
    return {
      hasJoinedCall: peerStatus === 'connected',
      toast: null,
      autoDismiss: false,
    };
  }
  if (reconnectionStatus === 'reconnecting') {
    return { hasJoinedCall: true, toast: 'reconnecting', autoDismiss: false };
  }
  if (reconnectionStatus === 'error') {
    return { hasJoinedCall: true, toast: 'disconnected', autoDismiss: false };
  }
  // Reconnection is idle again. It can turn idle just before the peer status
  // becomes connected, so an errored peer that shows "Reconnecting" keeps it.
  switch (peerStatus) {
    case 'error':
      return {
        hasJoinedCall: true,
        toast: current === 'reconnecting' ? current : 'disconnected',
        autoDismiss: false,
      };
    case 'idle':
      return { hasJoinedCall: true, toast: 'disconnected', autoDismiss: false };
    case 'connected':
      if (current === 'reconnecting') {
        return { hasJoinedCall: true, toast: 'reconnected', autoDismiss: true };
      }
      if (current === 'disconnected') {
        return { hasJoinedCall: true, toast: null, autoDismiss: false };
      }
      return { hasJoinedCall: true, toast: current, autoDismiss: false };
    case 'connecting':
      return { hasJoinedCall: true, toast: current, autoDismiss: false };
  }
}
