type Stat = Record<string, unknown>;

const isVideoInbound = (stat: Stat) =>
  stat.type === 'inbound-rtp' &&
  typeof stat.bytesReceived === 'number' &&
  stat.kind !== 'audio' &&
  stat.mediaType !== 'audio';

// `bytesReceived` of the inbound video stream for this WebRTC track. A report
// with a single inbound video stream is that stream.
export const inboundVideoBytes = (
  report: RTCStatsReport,
  webrtcTrackId: string | undefined,
): number | null => {
  const streams: Stat[] = [];
  report.forEach((stat: Stat) => {
    if (isVideoInbound(stat)) streams.push(stat);
  });
  const stream =
    streams.find((stat) => stat.trackIdentifier === webrtcTrackId) ??
    (streams.length === 1 ? streams[0] : undefined);
  return stream ? (stream.bytesReceived as number) : null;
};

// Kilobits per second, where one kilobit is 1024 bits, like the native
// example apps. `null` when no time passed or the counter went backwards.
export const kilobitsPerSecond = (
  previousBytes: number,
  bytes: number,
  elapsedSeconds: number,
): number | null => {
  if (elapsedSeconds <= 0 || bytes < previousBytes) return null;
  return Math.floor(((bytes - previousBytes) * 8) / elapsedSeconds / 1024);
};
