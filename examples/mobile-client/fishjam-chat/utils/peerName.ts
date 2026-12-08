import type { PeerWithTracks } from '@fishjam-cloud/react-native-client';

/** The metadata this app sends when joining and on "Update name". */
export type ChatPeerMetadata = { name: string; displayName: string };

/**
 * The metadata for a peer named `name`. The native example apps read `name`;
 * the SDK reads `displayName` and copies it onto track metadata.
 */
export function chatPeerMetadata(name: string): ChatPeerMetadata {
  return { name, displayName: name };
}

/**
 * The metadata the peer set itself. It is usually under `metadata.peer`, but
 * after `updatePeerMetadata` the local peer's metadata is the object that was
 * sent, without the `peer` / `server` wrapper, so both shapes are read.
 */
export function getOwnMetadata(
  peer: PeerWithTracks<unknown, unknown>,
): Record<string, unknown> | null {
  const metadata = peer.metadata as Record<string, unknown> | undefined;
  if (!metadata || typeof metadata !== 'object') return null;
  const own = 'peer' in metadata ? metadata.peer : metadata;
  return own && typeof own === 'object'
    ? (own as Record<string, unknown>)
    : null;
}

/**
 * The name a peer set in its metadata. Reads `name` (this app and the native
 * example apps), then `displayName` (the SDK and older versions of this app),
 * and falls back
 * to the peer id, then to `fallback` (the local peer has neither while it
 * reconnects).
 */
export function getPeerName(
  peer: PeerWithTracks<unknown, unknown>,
  fallback = 'Unknown',
): string {
  const own = getOwnMetadata(peer);
  if (typeof own?.name === 'string' && own.name) return own.name;
  if (typeof own?.displayName === 'string' && own.displayName) {
    return own.displayName;
  }
  return peer.id || fallback;
}
