import { PeerMessage } from '@fishjam-cloud/protobufs/fishjamPeer';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { FishjamClient } from '../FishjamClient';

class FakeWebSocket extends EventTarget {
  static instances: FakeWebSocket[] = [];
  binaryType = 'blob';
  sent: Uint8Array[] = [];

  constructor(_url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(data: Uint8Array) {
    this.sent.push(data);
  }

  close() {}

  open() {
    this.dispatchEvent(new Event('open'));
  }

  receive(message: PeerMessage) {
    const data = PeerMessage.encode(message).finish();
    this.dispatchEvent(new MessageEvent('message', { data: data.slice().buffer }));
  }

  drop() {
    const event = new Event('close') as CloseEvent;
    Object.assign(event, { reason: '', code: 1006, wasClean: false });
    this.dispatchEvent(event);
  }

  connectMetadata(): unknown {
    for (const data of this.sent) {
      const connect = PeerMessage.decode(data).peerMediaEvent?.connect;
      if (connect) return JSON.parse(connect.metadataJson);
    }
    return undefined;
  }

  sentMetadataUpdates(): unknown[] {
    return this.sent
      .map((data) => PeerMessage.decode(data).peerMediaEvent?.updateEndpointMetadata)
      .filter((update) => update !== undefined)
      .map((update) => JSON.parse(update.metadataJson));
  }
}

const SERVER_METADATA = { username: 'set-by-backend' };

function authenticateAndJoin(socket: FakeWebSocket, peerMetadata: unknown) {
  socket.open();
  socket.receive(PeerMessage.fromPartial({ authenticated: {} }));
  socket.receive(
    PeerMessage.fromPartial({
      serverMediaEvent: {
        connected: {
          endpointId: 'local-peer',
          endpointIdToEndpoint: {
            'local-peer': {
              endpointType: 'webrtc',
              metadataJson: JSON.stringify({ peer: peerMetadata, server: SERVER_METADATA }),
              trackIdToTrack: {},
            },
          },
          iceServers: [],
        },
      },
    }),
  );
}

type Name = { name: string };

function joinAs(client: FishjamClient<Name>, name: string) {
  client.connect({ url: 'ws://fishjam.test', token: 'token', peerMetadata: { name } }).catch(() => {});
  authenticateAndJoin(FakeWebSocket.instances.at(-1)!, { name });
}

async function dropConnection() {
  FakeWebSocket.instances.at(-1)!.drop();
  await vi.advanceTimersByTimeAsync(10);
}

function rejoinMetadata() {
  const socket = FakeWebSocket.instances.at(-1)!;
  socket.open();
  socket.receive(PeerMessage.fromPartial({ authenticated: {} }));
  return socket.connectMetadata();
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('MediaStream', class {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('peer metadata after reconnect', () => {
  let client: FishjamClient<Name>;

  beforeEach(() => {
    client = new FishjamClient<Name>({ reconnect: { maxAttempts: 3, initialDelay: 10, delay: 0 } });
  });

  test('rejoins with the metadata from the latest updatePeerMetadata call', async () => {
    joinAs(client, 'Ania');
    client.updatePeerMetadata({ name: 'Basia' });

    await dropConnection();

    expect(rejoinMetadata()).toEqual({ name: 'Basia' });
  });

  test('keeps the updated metadata across repeated reconnects', async () => {
    joinAs(client, 'Ania');
    client.updatePeerMetadata({ name: 'Basia' });

    await dropConnection();
    authenticateAndJoin(FakeWebSocket.instances.at(-1)!, { name: 'Basia' });
    await dropConnection();

    expect(rejoinMetadata()).toEqual({ name: 'Basia' });
  });

  test('a new connect call starts from its own metadata', async () => {
    joinAs(client, 'Ania');
    client.updatePeerMetadata({ name: 'Basia' });
    joinAs(client, 'Celina');

    await dropConnection();

    expect(rejoinMetadata()).toEqual({ name: 'Celina' });
  });
});

describe('local peer metadata after updatePeerMetadata', () => {
  let client: FishjamClient<Name>;

  beforeEach(() => {
    client = new FishjamClient<Name>();
    joinAs(client, 'Ania');
  });

  test('keeps the peer and server shape of the local peer metadata', () => {
    client.updatePeerMetadata({ name: 'Basia' });

    expect(client.getLocalPeer()?.metadata).toEqual({ peer: { name: 'Basia' }, server: SERVER_METADATA });
  });

  test('sends only the peer metadata to the server', () => {
    client.updatePeerMetadata({ name: 'Basia' });

    expect(FakeWebSocket.instances[0]!.sentMetadataUpdates()).toEqual([{ name: 'Basia' }]);
  });

  test('emits localPeerMetadataChanged with the peer metadata', () => {
    const onChange = vi.fn();
    client.on('localPeerMetadataChanged', onChange);

    client.updatePeerMetadata({ name: 'Basia' });

    expect(onChange).toHaveBeenCalledWith({ metadata: { name: 'Basia' } });
  });
});
