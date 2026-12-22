import { LivestreamError, publishLivestream, type PublishLivestreamResult } from "@fishjam-cloud/ts-client";
import { useCallback, useRef, useState } from "react";

import { useFishjamId } from "../contexts/fishjamId";
import { buildLivestreamWhipUrl } from "../utils/fishjamUrl";

/** @category Livestream */
export type StreamerInputs =
  | {
      /** The video source to publish. e.g. `cameraStream` from {@link useCamera} or `stream` from {@link useScreenShare} */
      video: MediaStream;
      /** The audio source to publish. e.g. `microphoneStream` from {@link useMicrophone} or `stream` from {@link useScreenShare} */
      audio?: MediaStream | null;
    }
  | {
      video?: null;
      audio: MediaStream;
    };

/** @category Livestream */
export type ConnectStreamerConfig = {
  inputs: StreamerInputs;
  /** Streamer token used to authenticate with Fishjam */
  token: string;
};

/** @category Livestream */
export interface UseLivestreamStreamerResult {
  /**
   * Callback used to start publishing the selected audio and video media streams.
   *
   * @remarks
   * Calling {@link connect} multiple times will have the effect of only publishing the **last** specified inputs.
   */
  connect: (inputs: ConnectStreamerConfig, urlOverride?: string) => Promise<void>;
  /** Callback to stop publishing anything previously published with {@link connect} */
  disconnect: () => void;
  /**
   * The error of the last {@link connect}, or {@link LivestreamError.CONNECTION_LOST} when a drop ended the stream.
   * Cleared when the next {@link connect} starts. `disconnect` does not set it.
   */
  error: LivestreamError | null;
  /** Utility flag which indicates the current connection status */
  isConnected: boolean;
}

const isLivestreamError = (err: unknown): err is LivestreamError =>
  Object.values(LivestreamError).includes(err as LivestreamError);

/**
 * Hook for publishing a livestream, which can be then received with {@link useLivestreamViewer}
 * @category Livestream
 * @group Hooks
 */
export const useLivestreamStreamer = (): UseLivestreamStreamerResult => {
  const [error, setError] = useState<LivestreamError | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const fishjamId = useFishjamId();
  const resultRef = useRef<PublishLivestreamResult | null>(null);
  const wasConnectedRef = useRef(false);
  const generationRef = useRef(0);

  const stopSession = useCallback((reason: "app" | "drop") => {
    const generation = ++generationRef.current;
    wasConnectedRef.current = false;
    const current = resultRef.current;
    resultRef.current = null;
    if (reason === "drop") {
      setIsConnected(false);
      setError(LivestreamError.CONNECTION_LOST);
      void current?.stopPublishing();
      return;
    }
    // Keep isConnected true until WHIP stop finishes. The connection callback
    // is ignored after the generation bump, so isConnected is cleared here.
    if (!current) {
      setIsConnected(false);
      return;
    }
    void Promise.resolve(current.stopPublishing()).finally(() => {
      if (generation === generationRef.current) setIsConnected(false);
    });
  }, []);

  const disconnect = useCallback(() => {
    stopSession("app");
  }, [stopSession]);

  const connect = useCallback(
    async ({ inputs: { video, audio }, token }: ConnectStreamerConfig, urlOverride?: string) => {
      if (resultRef.current !== null) stopSession("app");

      const generation = ++generationRef.current;
      wasConnectedRef.current = false;
      setError(null);

      const videoTrack = video?.getVideoTracks().at(0);
      const audioTrack = audio?.getAudioTracks().at(0);
      const stream = new MediaStream([videoTrack, audioTrack].filter((v) => v != null));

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
        const result = await publishLivestream(stream, urlOverride ?? buildLivestreamWhipUrl(fishjamId), token, {
          onConnectionStateChange,
        });
        if (generation !== generationRef.current) {
          result.stopPublishing();
          return;
        }
        resultRef.current = result;
      } catch (e: unknown) {
        if (generation !== generationRef.current) return;
        if (isLivestreamError(e)) setError(e);
        else console.error(e);
      }
    },
    [fishjamId, stopSession],
  );

  return { connect, disconnect, error, isConnected };
};
