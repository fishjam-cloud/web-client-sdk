import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { LivestreamError, publishLivestream, receiveLivestream } from '../livestream';

const stream = { getVideoTracks: () => [{}], getAudioTracks: () => [] } as unknown as MediaStream;
const receive = () => receiveLivestream('url', 'token');
const publish = () => publishLivestream(stream, 'url', 'token');

const sender = { replaceTrack: vi.fn() };
const pc = { addTransceiver: vi.fn(() => ({ sender })), close: vi.fn() };
const PeerConnection = vi.fn(() => pc);
const negotiate = vi.fn();
const stop = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  pc.addTransceiver.mockImplementation(() => ({ sender }));
  vi.stubGlobal('RTCPeerConnection', PeerConnection);
  vi.doMock('@binbat/whip-whep/whep', () => ({
    WHEPClient: vi.fn(() => ({ view: negotiate, stop })),
  }));
  vi.doMock('@binbat/whip-whep/whip', () => ({
    WHIPClient: vi.fn(() => ({ publish: negotiate, stop })),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('@binbat/whip-whep/whep');
  vi.doUnmock('@binbat/whip-whep/whip');
});

describe.each([
  { protocol: 'WHEP', start: receive, modulePath: '@binbat/whip-whep/whep' },
  { protocol: 'WHIP', start: publish, modulePath: '@binbat/whip-whep/whip' },
])('$protocol startup', ({ start, modulePath }) => {
  test('closes the peer and preserves synchronous setup failures', async () => {
    pc.addTransceiver.mockImplementationOnce(() => {
      throw 'setup failed';
    });

    await expect(start()).rejects.toBe('setup failed');
    expect(pc.close).toHaveBeenCalledTimes(1);
  });

  test('closes the peer if the client import fails', async () => {
    vi.doMock(modulePath, () => {
      throw new Error('import failed');
    });

    await expect(start()).rejects.toThrow();
    expect(negotiate).not.toHaveBeenCalled();
    expect(pc.close).toHaveBeenCalledTimes(1);
  });

  test('closes the peer when negotiation throws synchronously', async () => {
    negotiate.mockImplementationOnce(() => {
      throw 'unexpected failure';
    });

    await expect(start()).rejects.toBe(LivestreamError.UNKNOWN_ERROR);
    expect(pc.close).toHaveBeenCalledTimes(1);
  });

  test.each([
    [new Error('401'), LivestreamError.UNAUTHORIZED],
    [new Error('404'), LivestreamError.STREAM_NOT_FOUND],
    ['unexpected failure', LivestreamError.UNKNOWN_ERROR],
  ])('closes the peer and maps negotiation failure %s', async (failure, expected) => {
    negotiate.mockRejectedValueOnce(failure);

    await expect(start()).rejects.toBe(expected);
    expect(pc.close).toHaveBeenCalledTimes(1);
  });
});

test('receive closes the peer if WHEP fails after an early track event', async () => {
  negotiate.mockImplementationOnce(async (peer) => {
    peer.ontrack({ streams: [stream] });
    throw new Error('409');
  });

  await expect(receive()).rejects.toBe(LivestreamError.UNKNOWN_ERROR);
  expect(pc.close).toHaveBeenCalledTimes(1);
});

test('publish closes the peer and preserves the empty stream error', async () => {
  const empty = { getVideoTracks: () => [], getAudioTracks: () => [] } as unknown as MediaStream;

  await expect(publishLivestream(empty, 'url', 'token')).rejects.toThrow('at least one video or audio track');
  expect(pc.close).toHaveBeenCalledTimes(1);
});

test('publish closes the peer on a streamer conflict', async () => {
  negotiate.mockRejectedValueOnce(new Error('409'));

  await expect(publish()).rejects.toBe(LivestreamError.STREAMER_ALREADY_CONNECTED);
  expect(pc.close).toHaveBeenCalledTimes(1);
});

test('receive keeps the receive-only peer open and delegates stop to WHEP', async () => {
  negotiate.mockImplementationOnce(async (peer) => peer.ontrack({ streams: [stream] }));

  const result = await receive();

  expect(RTCPeerConnection).toHaveBeenCalledWith({ bundlePolicy: 'max-bundle', receiveOnly: true });
  expect(result.stream).toBe(stream);
  expect(pc.close).not.toHaveBeenCalled();
  await result.stop();
  expect(stop).toHaveBeenCalledOnce();
});

test('publish keeps the peer open and delegates stopPublishing to WHIP', async () => {
  negotiate.mockResolvedValueOnce(undefined);

  const result = await publish();

  expect(RTCPeerConnection).toHaveBeenCalledWith({ bundlePolicy: 'max-bundle' });
  expect(pc.close).not.toHaveBeenCalled();
  await result.stopPublishing();
  expect(stop).toHaveBeenCalledOnce();
});

test('publish replaceVideoTrack swaps the sender track and keeps the peer open', async () => {
  negotiate.mockResolvedValueOnce(undefined);
  const next = {} as MediaStreamTrack;

  const result = await publish();
  await result.replaceVideoTrack(next);

  expect(sender.replaceTrack).toHaveBeenCalledWith(next);
  expect(pc.close).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});

test('publish replaceVideoTrack pauses when the track is null', async () => {
  negotiate.mockResolvedValueOnce(undefined);

  const result = await publish();
  await result.replaceVideoTrack(null);

  expect(sender.replaceTrack).toHaveBeenCalledWith(null);
  expect(stop).not.toHaveBeenCalled();
});

test('publish replaceVideoTrack throws when the stream started without video', async () => {
  negotiate.mockResolvedValueOnce(undefined);
  const audioOnly = { getVideoTracks: () => [], getAudioTracks: () => [{}] } as unknown as MediaStream;

  const result = await publishLivestream(audioOnly, 'url', 'token');

  await expect(result.replaceVideoTrack({} as MediaStreamTrack)).rejects.toThrow(
    'This livestream started without video. WHIP cannot add a track without a new negotiation.',
  );
  expect(sender.replaceTrack).not.toHaveBeenCalled();
  expect(pc.close).not.toHaveBeenCalled();
});
