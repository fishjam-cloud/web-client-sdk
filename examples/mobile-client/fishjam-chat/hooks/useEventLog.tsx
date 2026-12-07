import {
  type PeerStatus,
  type ReconnectionStatus,
  usePeers,
} from '@fishjam-cloud/react-native-client';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { getOwnMetadata } from '../utils/peerName';
import { useReconnectionStatus } from './useReconnectionStatus';

const MAX_LINES = 30;
const SHORT_ID_LENGTH = 8;

type TrackSnapshot = { type: string; paused: boolean; ready: boolean };
type PeerSnapshot = { metadata: string; tracks: Map<string, TrackSnapshot> };
type Snapshot = {
  peerStatus: PeerStatus;
  reconnectionStatus: ReconnectionStatus;
  localMetadata: string;
  localTracks: Map<string, TrackSnapshot>;
  remotePeers: Map<string, PeerSnapshot>;
};

type TrackLike = {
  trackId: string;
  stream: unknown;
  metadata?: { type?: string; paused?: boolean };
};
type PeerLike = { id: string; metadata?: unknown; tracks: TrackLike[] };

const shortId = (id: string) => id.slice(0, SHORT_ID_LENGTH);

const trackSnapshots = (tracks: TrackLike[]) =>
  new Map(
    tracks.map((track) => [
      track.trackId,
      {
        type: track.metadata?.type ?? '',
        paused: !!track.metadata?.paused,
        ready: !!track.stream,
      },
    ]),
  );

const peerSnapshot = (peer: PeerLike): PeerSnapshot => ({
  metadata: JSON.stringify(peer.metadata ?? null),
  tracks: trackSnapshots(peer.tracks),
});

function describeStatusChange(prev: Snapshot, next: Snapshot): string[] {
  const lines: string[] = [];
  if (prev.peerStatus !== next.peerStatus) {
    switch (next.peerStatus) {
      case 'connecting':
        lines.push('connectionStarted');
        break;
      case 'connected':
        lines.push(`joined peers=${next.remotePeers.size}`);
        break;
      case 'error':
        lines.push('connectionError');
        break;
      case 'idle':
        lines.push('disconnected');
        break;
    }
  }
  if (prev.reconnectionStatus !== next.reconnectionStatus) {
    if (next.reconnectionStatus === 'reconnecting') {
      lines.push('reconnectionStarted');
    } else if (next.reconnectionStatus === 'error') {
      lines.push('reconnectionRetriesLimitReached');
    } else if (prev.reconnectionStatus === 'reconnecting') {
      lines.push('reconnected');
    }
  }
  return lines;
}

function describeTrackChanges(
  prev: Map<string, TrackSnapshot>,
  next: Map<string, TrackSnapshot>,
  prefix: string,
  local: boolean,
): string[] {
  const lines: string[] = [];
  const name = local ? 'localTrack' : 'track';
  next.forEach((track, id) => {
    const label = `${prefix}${track.type} ${shortId(id)}`;
    const before = prev.get(id);
    if (!before) {
      lines.push(`${name}Added ${label}`);
      if (!local && track.ready) lines.push(`trackReady ${label}`);
      return;
    }
    if (!local && !before.ready && track.ready) {
      lines.push(`trackReady ${label}`);
    }
    if (before.paused !== track.paused) {
      lines.push(
        local
          ? `${track.paused ? 'localTrackMuted' : 'localTrackUnmuted'} ${label}`
          : `trackUpdated ${label} paused=${track.paused}`,
      );
    }
  });
  prev.forEach((track, id) => {
    if (!next.has(id)) {
      lines.push(`${name}Removed ${prefix}${track.type} ${shortId(id)}`);
    }
  });
  return lines;
}

function describeChanges(prev: Snapshot, next: Snapshot): string[] {
  const lines = describeStatusChange(prev, next);
  if (
    prev.localMetadata !== next.localMetadata &&
    next.localMetadata !== 'null'
  ) {
    lines.push('localPeerMetadataChanged');
  }
  lines.push(
    ...describeTrackChanges(prev.localTracks, next.localTracks, '', true),
  );
  next.remotePeers.forEach((peer, id) => {
    const before = prev.remotePeers.get(id);
    const prefix = `remote=${shortId(id)} `;
    if (!before) {
      lines.push(`peerJoined remote=${shortId(id)} tracks=${peer.tracks.size}`);
    } else if (before.metadata !== peer.metadata) {
      lines.push(`peerUpdated remote=${shortId(id)}`);
    }
    lines.push(
      ...describeTrackChanges(
        before?.tracks ?? new Map(),
        peer.tracks,
        prefix,
        false,
      ),
    );
  });
  prev.remotePeers.forEach((_, id) => {
    if (!next.remotePeers.has(id)) lines.push(`peerLeft remote=${shortId(id)}`);
  });
  return lines;
}

type EventLogContextValue = { lines: string[]; clear: () => void };

const EventLogContext = createContext<EventLogContextValue | null>(null);

/**
 * Records what the SDK reports (connection, reconnection, peers, tracks) as
 * lines like the native example apps' event log, newest first. It compares
 * the state the SDK hooks return between renders, so it starts recording
 * when the app starts and keeps the lines across screens.
 */
export function EventLogProvider({ children }: React.PropsWithChildren) {
  const { peerStatus, reconnectionStatus } = useReconnectionStatus();
  const { localPeer, remotePeers } = usePeers();
  const [lines, setLines] = useState<string[]>([]);
  const previous = useRef<Snapshot | null>(null);

  useEffect(() => {
    const next: Snapshot = {
      peerStatus,
      reconnectionStatus,
      // Only the part the peer sets; the server part arrives on join.
      localMetadata: JSON.stringify(
        localPeer ? getOwnMetadata(localPeer) : null,
      ),
      localTracks: trackSnapshots(localPeer?.tracks ?? []),
      remotePeers: new Map(
        remotePeers.map((peer) => [peer.id, peerSnapshot(peer)]),
      ),
    };
    const prev = previous.current;
    previous.current = next;
    if (!prev) return;
    const added = describeChanges(prev, next);
    if (added.length === 0) return;
    setLines((current) => [...added.reverse(), ...current].slice(0, MAX_LINES));
  }, [peerStatus, reconnectionStatus, localPeer, remotePeers]);

  const clear = useCallback(() => setLines([]), []);
  // A new object on every render would re-render every consumer.
  const value = useMemo(() => ({ lines, clear }), [lines, clear]);

  return (
    <EventLogContext.Provider value={value}>
      {children}
    </EventLogContext.Provider>
  );
}

export function useEventLog(): EventLogContextValue {
  const value = useContext(EventLogContext);
  if (!value)
    throw new Error('useEventLog must be used within EventLogProvider');
  return value;
}
