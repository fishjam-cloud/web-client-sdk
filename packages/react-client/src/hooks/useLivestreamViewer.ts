import { LivestreamError, receiveLivestream, type ReceiveLivestreamResult } from "@fishjam-cloud/ts-client";
import { useCallback, useRef, useState } from "react";

import { useFishjamId } from "../contexts/fishjamId";
import { buildLivestreamWhepUrl } from "../utils/fishjamUrl";

export type ConnectViewerConfig = { token: string; streamId?: never } | { streamId: string; token?: never };

/**
 * @category Livestream
 */
export interface UseLivestreamViewerResult {
  /** The received livestream media */
  stream: MediaStream | null;
  /**
   * Callback to start receiving a livestream.
   * If the livestream is private, provide `token`.
   * If the livestream is public, provide `streamId`.
   */
  connect: (config: ConnectViewerConfig, url?: string) => Promise<void>;
  /** Callback used to disconnect from a stream previously connected to with {@link connect} */
  disconnect: () => void;
  /**
   * The error of the last {@link connect}, or {@link LivestreamError.CONNECTION_LOST} when a drop ended playback.
   * Cleared when the next {@link connect} starts. `disconnect` does not set it.
   */
  error: LivestreamError | null;
  /** Utility flag which indicates the current connection status */
  isConnected: boolean;
  getStatistics: () => Promise<RTCStatsReport | undefined>;
}

const isLivestreamError = (err: unknown): err is LivestreamError =>
  Object.values(LivestreamError).includes(err as LivestreamError);

const urlFromConfig = (config: ConnectViewerConfig, baseUrl: string) => {
  if (config.streamId) return `${baseUrl}/${config.streamId}`;
  return baseUrl;
};

/**
 * Hook for receiving a published livestream.
 * @category Livestream
 * @group Hooks
 */
export const useLivestreamViewer = (): UseLivestreamViewerResult => {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<LivestreamError | null>(null);
  const resultRef = useRef<ReceiveLivestreamResult | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const wasConnectedRef = useRef(false);
  const generationRef = useRef(0);
  const fishjamId = useFishjamId();

  const stopSession = useCallback((reason: "app" | "drop") => {
    generationRef.current += 1;
    wasConnectedRef.current = false;
    const current = resultRef.current;
    resultRef.current = null;
    setStream(null);
    setIsConnected(false);
    if (reason === "drop") setError(LivestreamError.CONNECTION_LOST);
    current?.stop();
  }, []);

  const disconnect = useCallback(() => {
    stopSession("app");
  }, [stopSession]);

  const connect = useCallback(
    async (config: ConnectViewerConfig, url?: string) => {
      if (resultRef.current !== null) stopSession("app");

      const generation = ++generationRef.current;
      wasConnectedRef.current = false;
      setError(null);

      const onConnectionStateChange = (pc: RTCPeerConnection) => {
        if (generation !== generationRef.current) return;
        const connected = pc.connectionState === "connected";
        if (wasConnectedRef.current && !connected) {
          stopSession("drop");
          return;
        }
        wasConnectedRef.current = connected;
        setIsConnected(connected);
      };

      try {
        const baseUrl = buildLivestreamWhepUrl(fishjamId);
        const result = await receiveLivestream(url ?? urlFromConfig(config, baseUrl), config.token, {
          onConnectionStateChange,
        });
        if (generation !== generationRef.current) {
          result.stop();
          return;
        }
        resultRef.current = result;
        setStream(result.stream);
      } catch (e: unknown) {
        if (generation !== generationRef.current) return;
        if (isLivestreamError(e)) setError(e);
      }
    },
    [fishjamId, stopSession],
  );

  const getStatistics = useCallback(async () => resultRef.current?.getStatistics(), []);

  return { stream, connect, disconnect, error, isConnected, getStatistics };
};
