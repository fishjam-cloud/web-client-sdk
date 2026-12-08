import { type FishjamClient, type Logger, type TrackMetadata, TrackTypeError } from "@fishjam-cloud/ts-client";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ScreenShareState } from "../../types/internal";
import type { PeerStatus, TracksMiddleware } from "../../types/public";
import { useCurrentCallback } from "./useCurrentCallback";

export type UseScreenshareResult = {
  /**
   * Invokes the screen sharing prompt in the user's browser and starts streaming upon approval.
   */
  startStreaming: (props?: {
    audioConstraints?: boolean | MediaTrackConstraints;
    videoConstraints?: boolean | MediaTrackConstraints;
  }) => Promise<void>;
  /**
   * Stops the stream and cancels browser screen sharing.
   */
  stopStreaming: () => Promise<void>;
  /**
   * The MediaStream object containing both tracks.
   */
  stream: MediaStream | null;
  /**
   * The separate video MediaStreamTrack.
   */
  videoTrack: MediaStreamTrack | null;
  /**
   * The separate audio MediaStreamTrack.
   */
  audioTrack: MediaStreamTrack | null;
  /**
   * The middleware currently assigned to process the tracks.
   * A screenshare may include both audio and video tracks, and this middleware is capable of processing
   * each track type.
   */
  currentTracksMiddleware: TracksMiddleware | null;
  /**
   * Sets the middleware responsible for processing the tracks.
   * @param middleware The middleware to set, which can be a TracksMiddleware instance or null to remove the middleware.
   * @returns A Promise that resolves once the middleware is successfully set.
   */
  setTracksMiddleware: (middleware: TracksMiddleware | null) => Promise<void>;
};

interface ScreenShareManagerProps {
  fishjamClient: FishjamClient;
  peerStatus: PeerStatus;
  logger: Logger;
}

export const useScreenShareManager = ({
  fishjamClient,
  peerStatus,
  logger,
}: ScreenShareManagerProps): UseScreenshareResult => {
  const [state, setState] = useState<ScreenShareState>({ stream: null, trackIds: null });

  const cleanMiddlewareFnRef = useRef<(() => void) | null>(null);

  const stream = state.stream ?? null;
  const tracksMiddleware = state.tracksMiddleware ?? null;
  const [mediaVideoTrack, mediaAudioTrack] = stream ? getTracksFromStream(stream) : [null, null];

  const getDisplayName = useCallback(() => {
    const name = fishjamClient.getLocalPeer()?.metadata?.peer?.displayName;
    if (typeof name === "string") return name;
  }, [fishjamClient]);

  const addTrackToFishjamClient = useCallback(
    async (track: MediaStreamTrack, trackMetadata: TrackMetadata) => {
      try {
        return fishjamClient.addTrack(track, trackMetadata);
      } catch (err) {
        if (err instanceof TrackTypeError) {
          logger.warn(err.message);
          return undefined;
        }
        throw err;
      }
    },
    [fishjamClient, logger],
  );

  const startStreaming: UseScreenshareResult["startStreaming"] = useCallback(
    async (props) => {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: props?.videoConstraints ?? true,
        audio: props?.audioConstraints ?? true,
      });

      const displayName = getDisplayName();

      let [video, audio] = getTracksFromStream(displayStream);

      if (tracksMiddleware) {
        const { videoTrack, audioTrack, onClear } = await tracksMiddleware(video, audio);
        video = videoTrack;
        audio = audioTrack;
        cleanMiddlewareFnRef.current = onClear;
      }

      // TODO: FCE-2659 Refactor this hook so this check is not required.
      // This check is needed to support screensharing in livestreams which don't use the FishjamClient.
      // trackIds are simply ignored because they are not used in this use case.
      if (fishjamClient.status === "initialized") {
        const addTrackPromises = [
          addTrackToFishjamClient(video, { displayName, type: "screenShareVideo", paused: false }),
        ];
        if (audio)
          addTrackPromises.push(
            addTrackToFishjamClient(audio, { displayName, type: "screenShareAudio", paused: false }),
          );

        const [videoId, audioId] = await Promise.all(addTrackPromises);
        setState({ stream: displayStream, trackIds: { videoId, audioId } });
      } else {
        setState({ stream: displayStream, trackIds: {} });
      }
    },
    [tracksMiddleware, getDisplayName, addTrackToFishjamClient, fishjamClient],
  );

  const replaceTracks = useCallback(
    async (newVideoTrack: MediaStreamTrack, newAudioTrack: MediaStreamTrack | null) => {
      if (!state?.stream) return;

      const addTrackPromises: Promise<void>[] = [];

      if (newVideoTrack && state.trackIds.videoId)
        addTrackPromises.push(fishjamClient.replaceTrack(state.trackIds.videoId, newVideoTrack));
      if (newAudioTrack && state.trackIds.audioId)
        addTrackPromises.push(fishjamClient.replaceTrack(state.trackIds.audioId, newAudioTrack));

      await Promise.all(addTrackPromises);
    },
    [state.stream, state.trackIds?.videoId, state.trackIds?.audioId, fishjamClient],
  );

  const cleanMiddleware = useCallback(() => {
    cleanMiddlewareFnRef.current?.();
    cleanMiddlewareFnRef.current = null;
  }, []);

  const setTracksMiddleware = useCallback(
    async (middleware: TracksMiddleware | null): Promise<void> => {
      if (!state?.stream) return;

      const [video, audio] = getTracksFromStream(state.stream);

      cleanMiddleware();

      const { videoTrack, audioTrack, onClear } = (await middleware?.(video, audio)) ?? {
        videoTrack: video,
        audioTrack: audio,
        onClear: null,
      };
      cleanMiddlewareFnRef.current = onClear;
      await replaceTracks(videoTrack, audioTrack);
    },
    [state.stream, cleanMiddleware, replaceTracks],
  );

  // Stable identity with a live closure: peerStatus must be observed at call
  // time so a captured reference doesn't skip the SFU removeTrack calls.
  const stopStreaming: UseScreenshareResult["stopStreaming"] = useCurrentCallback(async () => {
    if (!state.stream) {
      logger.warn("No stream to stop");
      return;
    }
    const [video, audio] = getTracksFromStream(state.stream);

    video.stop();
    if (audio) audio.stop();

    if (peerStatus === "connected") {
      const removeTrackPromises: Promise<void>[] = [];
      if (state.trackIds.videoId) removeTrackPromises.push(fishjamClient.removeTrack(state.trackIds.videoId));
      if (state.trackIds.audioId) removeTrackPromises.push(fishjamClient.removeTrack(state.trackIds.audioId));

      await Promise.all(removeTrackPromises);
    }

    cleanMiddleware();
    setState((prev) => ({ stream: null, trackIds: null, tracksMiddleware: prev.tracksMiddleware }));
  });

  useEffect(() => {
    if (!state.stream) return;
    const [video, audio] = getTracksFromStream(state.stream);

    const trackEndedHandler = () => {
      void stopStreaming().catch((err) => {
        logger.error(err);
      });
    };

    video.addEventListener("ended", trackEndedHandler);
    audio?.addEventListener("ended", trackEndedHandler);

    return () => {
      video.removeEventListener("ended", trackEndedHandler);
      audio?.removeEventListener("ended", trackEndedHandler);
    };
  }, [state, stopStreaming, logger]);

  useEffect(() => {
    const onDisconnected = () => {
      if (!stream) return;
      void stopStreaming().catch((err) => {
        logger.error(err);
      });
    };

    const onReconnectionStarted = () => {
      // Keep the capture stream; old track ids belonged to the lost session.
      setState((prev) => (prev.stream ? { ...prev, trackIds: {} } : prev));
    };

    const onLocalTrackAdded = (event: { trackId: string; track: MediaStreamTrack }) => {
      setState((prev) => {
        if (!prev.stream) return prev;
        const [video, audio] = getTracksFromStream(prev.stream);
        if (event.track === video) {
          return { ...prev, trackIds: { ...prev.trackIds, videoId: event.trackId } };
        }
        if (audio && event.track === audio) {
          return { ...prev, trackIds: { ...prev.trackIds, audioId: event.trackId } };
        }
        return prev;
      });
    };

    const onReconnected = () => {
      if (fishjamClient.getAddTracksOnReconnect()) return;
      setState((prev) => {
        if (!prev.stream) return prev;
        const [video, audio] = getTracksFromStream(prev.stream);
        const displayName = getDisplayName();
        void (async () => {
          const videoId = await addTrackToFishjamClient(video, {
            displayName,
            type: "screenShareVideo",
            paused: false,
          });
          const audioId = audio
            ? await addTrackToFishjamClient(audio, { displayName, type: "screenShareAudio", paused: false })
            : undefined;
          setState((current) =>
            current.stream === prev.stream ? { ...current, trackIds: { videoId, audioId } } : current,
          );
        })().catch((err) => logger.error(err));
        return prev;
      });
    };

    fishjamClient.on("disconnected", onDisconnected);
    fishjamClient.on("reconnectionStarted", onReconnectionStarted);
    fishjamClient.on("localTrackAdded", onLocalTrackAdded);
    fishjamClient.on("reconnected", onReconnected);

    return () => {
      fishjamClient.removeListener("disconnected", onDisconnected);
      fishjamClient.off("reconnectionStarted", onReconnectionStarted);
      fishjamClient.off("localTrackAdded", onLocalTrackAdded);
      fishjamClient.off("reconnected", onReconnected);
    };
  }, [stopStreaming, fishjamClient, stream, logger, addTrackToFishjamClient, getDisplayName]);

  return {
    startStreaming,
    stopStreaming,
    stream,
    videoTrack: mediaVideoTrack,
    audioTrack: mediaAudioTrack,
    setTracksMiddleware,
    currentTracksMiddleware: tracksMiddleware,
  };
};

const getTracksFromStream = (stream: MediaStream): [MediaStreamTrack, MediaStreamTrack | null] => {
  const video = stream.getVideoTracks()[0];
  const audio = stream.getAudioTracks()[0] ?? null;

  return [video, audio];
};
