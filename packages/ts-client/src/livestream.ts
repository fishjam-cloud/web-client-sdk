export type ReceiveLivestreamResult = {
  stream: MediaStream;
  stop: () => Promise<void>;
  getStatistics: () => Promise<RTCStatsReport>;
};

export type PublishLivestreamResult = {
  stopPublishing: () => Promise<void>;
  getStatistics: () => Promise<RTCStatsReport>;
};

export enum LivestreamError {
  UNAUTHORIZED = 'unauthorized',
  STREAM_NOT_FOUND = 'stream_not_found',
  UNKNOWN_ERROR = 'unknown_error',
  STREAMER_ALREADY_CONNECTED = 'streamer_already_connected',
}

export type LivestreamCallbacks = {
  onConnectionStateChange?: (pc: RTCPeerConnection) => void;
};

async function negotiate(protocol: 'WHIP' | 'WHEP', start: () => Promise<void>) {
  try {
    await start();
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.includes('401')) throw LivestreamError.UNAUTHORIZED;
      if (error.message.includes('404')) throw LivestreamError.STREAM_NOT_FOUND;
      if (protocol === 'WHIP' && error.message.includes('409')) throw LivestreamError.STREAMER_ALREADY_CONNECTED;
    }
    throw LivestreamError.UNKNOWN_ERROR;
  }
}

export async function receiveLivestream(
  url: string,
  token?: string,
  callbacks?: LivestreamCallbacks,
): Promise<ReceiveLivestreamResult> {
  // `receiveOnly` is non-standard: React Native plays this connection's audio as media
  // instead of as a call. Browsers ignore unknown configuration keys.
  const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle', receiveOnly: true } as RTCConfiguration);

  try {
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.onconnectionstatechange = (_ev) => callbacks?.onConnectionStateChange?.(pc);

    const { WHEPClient } = await import('@binbat/whip-whep/whep');
    const whep = new WHEPClient();

    const firstStream = new Promise<MediaStream>((resolve) => {
      pc.ontrack = (event) => {
        const stream = event.streams[0];
        if (stream) resolve(stream);
      };
    });

    // A track can arrive before WHEP negotiation finishes.
    const [stream] = await Promise.all([firstStream, negotiate('WHEP', () => whep.view(pc, url, token))]);
    return {
      getStatistics: () => pc.getStats(),
      stream,
      stop: async () => {
        await whep.stop();
        callbacks?.onConnectionStateChange?.(pc);
      },
    };
  } catch (error) {
    pc.close();
    throw error;
  }
}

export async function publishLivestream(
  stream: MediaStream,
  url: string,
  token: string,
  callbacks?: LivestreamCallbacks,
): Promise<PublishLivestreamResult> {
  const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });

  try {
    pc.onconnectionstatechange = (_ev) => callbacks?.onConnectionStateChange?.(pc);

    const video = stream.getVideoTracks().at(0);
    const audio = stream.getAudioTracks().at(0);

    if (!video && !audio) {
      throw Error('To publish a livestream with WHIP, you need to supply at least one video or audio track.');
    }

    if (video) pc.addTransceiver(video, { direction: 'sendonly' });
    if (audio) pc.addTransceiver(audio, { direction: 'sendonly' });

    const { WHIPClient } = await import('@binbat/whip-whep/whip');
    const whip = new WHIPClient();
    await negotiate('WHIP', () => whip.publish(pc, url, token));

    return {
      getStatistics: () => pc.getStats(),
      stopPublishing: async () => {
        await whip.stop();
        callbacks?.onConnectionStateChange?.(pc);
      },
    };
  } catch (error) {
    pc.close();
    throw error;
  }
}
