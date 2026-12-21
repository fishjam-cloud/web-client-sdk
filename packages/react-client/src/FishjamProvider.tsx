import { FishjamClient, getLogger, type ReconnectConfig } from "@fishjam-cloud/ts-client";
import { type PropsWithChildren, useMemo, useRef } from "react";

import { CameraContext } from "./contexts/camera";
import { CustomSourceContext } from "./contexts/customSource";
import { FishjamClientContext } from "./contexts/fishjamClient";
import { FishjamIdContext } from "./contexts/fishjamId";
import { FishjamClientStateContext } from "./contexts/fishjamState";
import { InitDevicesContext } from "./contexts/initDevices";
import { MicrophoneContext } from "./contexts/microphone";
import { PeerStatusContext } from "./contexts/peerStatus";
import { ScreenshareContext } from "./contexts/screenshare";
import { VIDEO_TRACK_CONSTRAINTS } from "./devices/constraints";
import { useMediaDevices } from "./hooks/internal/devices/useMediaDevices";
import { useCustomSourceManager } from "./hooks/internal/useCustomSourceManager";
import { useFishjamClientState } from "./hooks/internal/useFishjamClientState";
import { usePeerStatus } from "./hooks/internal/usePeerStatus";
import { useScreenShareManager } from "./hooks/internal/useScreenshareManager";
import { useTrackManager } from "./hooks/internal/useTrackManager";
import type { BandwidthLimitsInput, PersistLastDeviceHandlers, StreamConfig } from "./types/public";
import { mergeWithDefaultBandwidthLimits } from "./utils/bandwidth";
import { getLastDevice, saveLastDevice } from "./utils/localStorage";

/**
 * @category Components
 */
export interface FishjamProviderProps extends PropsWithChildren {
  /**
   * Use {@link ReconnectConfig} to adjust reconnection policy to your needs or set false it.
   * Set to true by default.
   * `addTracksOnReconnect` is ignored: the provider publishes the camera, microphone and custom sources again itself.
   */
  reconnect?: ReconnectConfig | boolean;
  /**
   * Set preferred constraints.
   * @param {MediaStreamConstraints} constraints - The media stream constraints as defined by the Web API.
   * @see {@link https://udn.realityripple.com/docs/Web/API/MediaStreamConstraints MediaStreamConstraints}
   */
  constraints?: Pick<MediaStreamConstraints, "audio" | "video">;
  /**
   * Decide if you want Fishjam SDK to persist last used device in the local storage.
   * You can also provide your getter and setter by using the {@link PersistLastDeviceHandlers} interface.
   */
  persistLastDevice?: boolean | PersistLastDeviceHandlers;
  /**
   * Adjust max bandwidth limit (in kbps) for a single stream and each simulcast layer.
   * Missing values default to `MAX_BANDWIDTH_LIMITS`; values above the cap are clamped to it.
   */
  bandwidthLimits?: BandwidthLimitsInput;
  /**
   * Configure whether to use video simulcast and which quality layers to send if so.
   */
  videoConfig?: StreamConfig;
  /**
   * Configure whether to use audio simulcast and which quality layers to send if so.
   */
  audioConfig?: StreamConfig;
  /**
   * You can get you Fishjam ID at https://fishjam.io/app
   */
  fishjamId: string;
  /**
   * Enables Fishjam SDK's debug logs in the console.
   */
  debug?: boolean;
  /**
   * Allows to provide your own FishjamClient instance from ts-client.
   */
  fishjamClient?: FishjamClient;
}

/**
 * Provides the Fishjam Context
 * @category Components
 */
export function FishjamProvider(props: FishjamProviderProps) {
  // The hooks publish local tracks again after a reconnect, so the client must not restore them too.
  const reconnect =
    typeof props.reconnect === "object" ? { ...props.reconnect, addTracksOnReconnect: false } : props.reconnect;
  const fishjamClientRef = useRef(props.fishjamClient ?? new FishjamClient({ reconnect, debug: props.debug }));

  const persistHandlers = useMemo(() => {
    if (props.persistLastDevice === false) return undefined;

    if (typeof props.persistLastDevice === "object") return props.persistLastDevice;

    return { getLastDevice, saveLastDevice };
  }, [props.persistLastDevice]);

  const logger = useMemo(() => getLogger(props.debug ?? false), [props.debug]);

  const { cameraManager, microphoneManager, initializeDevices } = useMediaDevices({
    videoConstraints: props.constraints?.video ?? VIDEO_TRACK_CONSTRAINTS,
    audioConstraints: props.constraints?.audio ?? true,
    persistHandlers,
    logger,
  });

  const { peerStatus, getLatestPeerStatus } = usePeerStatus(fishjamClientRef.current);

  const mergedBandwidthLimits = useMemo(
    () => mergeWithDefaultBandwidthLimits(props.bandwidthLimits),
    [props.bandwidthLimits],
  );

  const audioTrackManager = useTrackManager({
    tsClient: fishjamClientRef.current,
    getLatestPeerStatus,
    deviceManager: microphoneManager,
    bandwidthLimits: mergedBandwidthLimits,
    streamConfig: props.audioConfig,
    type: "microphone",
    logger,
  });

  const videoTrackManager = useTrackManager({
    tsClient: fishjamClientRef.current,
    getLatestPeerStatus,
    deviceManager: cameraManager,
    bandwidthLimits: mergedBandwidthLimits,
    streamConfig: props.videoConfig,
    type: "camera",
    logger,
  });

  const screenShareManager = useScreenShareManager({
    fishjamClient: fishjamClientRef.current,
    peerStatus,
    logger,
  });

  const cameraContext = useMemo(() => ({ videoTrackManager, cameraManager }), [videoTrackManager, cameraManager]);
  const microphoneContext = useMemo(
    () => ({ audioTrackManager, microphoneManager }),
    [audioTrackManager, microphoneManager],
  );

  const customSourceManager = useCustomSourceManager({
    fishjamClient: fishjamClientRef.current,
    peerStatus,
    logger,
  });

  const fishjamClientState = useFishjamClientState(fishjamClientRef.current);

  return (
    <FishjamClientContext.Provider value={fishjamClientRef}>
      <FishjamClientStateContext.Provider value={fishjamClientState}>
        <FishjamIdContext.Provider value={props.fishjamId}>
          <InitDevicesContext.Provider value={initializeDevices}>
            <PeerStatusContext.Provider value={peerStatus}>
              <CameraContext.Provider value={cameraContext}>
                <MicrophoneContext.Provider value={microphoneContext}>
                  <ScreenshareContext.Provider value={screenShareManager}>
                    <CustomSourceContext.Provider value={customSourceManager}>
                      {props.children}
                    </CustomSourceContext.Provider>
                  </ScreenshareContext.Provider>
                </MicrophoneContext.Provider>
              </CameraContext.Provider>
            </PeerStatusContext.Provider>
          </InitDevicesContext.Provider>
        </FishjamIdContext.Provider>
      </FishjamClientStateContext.Provider>
    </FishjamClientContext.Provider>
  );
}
