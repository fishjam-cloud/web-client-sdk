/**
 * React Native client SDK for building mobile video and audio apps with Fishjam.
 *
 * @packageDocumentation
 */
/* eslint-disable simple-import-sort/imports */
/* eslint-disable import/no-duplicates */
/* eslint-disable simple-import-sort/exports */
/* eslint-disable import/first */
// TODO: FCE-2464 Investigate order
import './webrtc-polyfill';
import React, { useEffect, useRef } from 'react';
import {
  FishjamProvider as ReactClientFishjamProvider,
  type FishjamProviderProps as ReactClientFishjamProviderProps,
} from '@fishjam-cloud/react-client';
import { FishjamClient, getLogger, NetworkChangeDetector } from '@fishjam-cloud/ts-client';
import { netInfoNetworkSource } from './networkMonitor';
import { createSignalingWebSocket } from './signalingSocket';

export { RTCView, RTCPIPView, type RTCVideoViewProps, type RTCPIPViewProps } from './overrides/RTCView';
export {
  ScreenCapturePickerView,
  startPIP,
  stopPIP,
  AudioDeviceType,
  useAudioOutput,
  pushAudioSamples,
  useVoIPEvents,
  useTelecom,
  useTelecomEvent,
  fulfillIncomingCallConnected,
  failIncomingCallConnected,
  getPendingAnswerRequestId,
  reportOutgoingCallConnected,
  setCallHeld,
  setCallMuted,
  isCallHeld,
} from '@fishjam-cloud/react-native-webrtc';

export type { VoIPEventHandlers, VoIPCallIntent, VoIPIncomingPayload } from '@fishjam-cloud/react-native-webrtc';

export { VoIPProvider } from './voip/VoIPProvider';
export type { VoIPProviderProps } from './voip/VoIPProvider';
export { useVoIP } from './voip/VoIPContext';
export type { CurrentCall, VoIPCallStatus, VoIPContextValue } from './voip/VoIPContext';

export type {
  CallEndedReason,
  TelecomConfig,
  TelecomEvent,
  TelecomEventType,
  UseTelecomResult,
} from '@fishjam-cloud/react-native-webrtc';

export type {
  CallKitAction,
  CallKitConfig,
  CustomAudioSink,
  CustomAudioTrack,
  MediaStream,
  MediaStreamTrack,
  AudioDevice,
  AudioOutputChangedInfo,
  UseAudioOutputResult,
} from '@fishjam-cloud/react-native-webrtc';

export { useForegroundService, type ForegroundServiceConfig } from './useForegroundService';
export { useCameraPermissions, useMicrophonePermissions, type PermissionStatus } from './hooks/usePermissions';
export {
  useCustomAudioSource,
  type UseCustomAudioSourceOptions,
  type UseCustomAudioSourceResult,
} from './hooks/useCustomAudioSource';

export {
  InitializeDevicesSettings,
  JoinRoomError,
  useConnection,
  useDataChannel,
  useSandbox,
  useUpdatePeerMetadata,
  useVAD,
  Variant,
} from '@fishjam-cloud/react-client';

export {
  useCamera,
  useInitializeDevices,
  useMicrophone,
  useScreenShare,
  useCustomSource,
  useLivestreamStreamer,
  useLivestreamViewer,
  usePeers,
  useCallKit,
  useCallKitEvent,
  useCallKitService,
} from './overrides/hooks';

export type {
  StreamerInputs,
  ConnectStreamerConfig,
  UseLivestreamStreamerResult,
  UseLivestreamViewerResult,
  UseCameraResult,
  UseMicrophoneResult,
  UseScreenShareResult,
  UseCustomSourceResult,
  UseInitializeDevicesReturn,
  Track,
  RemoteTrack,
  CustomSource,
  InitializeDevicesResult,
  PeerWithTracks,
  TrackFields,
  MiddlewareResult,
  TrackMiddleware,
  TracksMiddleware,
  TracksMiddlewareResult,
} from './overrides/types';

export type {
  UseInitializeDevicesParams,
  JoinRoomConfig,
  ConnectViewerConfig,
  RoomType,
  UseSandboxProps,
  SandboxOptions,
  VideoCodec,
  BandwidthLimits,
  BandwidthLimitsInput,
  Brand,
  DeviceError,
  DeviceItem,
  InitializeDevicesStatus,
  PeerId,
  PeerStatus,
  PersistLastDeviceHandlers,
  SimulcastBandwidthLimits,
  StreamConfig,
  TrackId,
  AuthErrorReason,
  JoinErrorReason,
  JoinRoomErrorType,
  UseDataChannelResult,
  DataCallback,
  DataChannelOptions,
  Metadata,
  ReconnectConfig,
  ReconnectionStatus,
  SimulcastBandwidthLimit,
  SimulcastConfig,
  TrackBandwidthLimit,
} from '@fishjam-cloud/react-client';

// persistLastDevice is not supported on mobile
export type FishjamProviderProps = Omit<ReactClientFishjamProviderProps, 'persistLastDevice' | 'fishjamClient'>;
export function FishjamProvider(props: FishjamProviderProps) {
  const fishjamClientRef = useRef<FishjamClient | null>(null);
  fishjamClientRef.current ??= new FishjamClient({
    reconnect: props.reconnect,
    debug: props.debug,
    clientType: 'mobile',
    // Protocol ping every 15 s; a missing pong closes the socket (retryable loss).
    createWebSocket: createSignalingWebSocket,
  });
  const fishjamClient = fishjamClientRef.current;

  const isReconnectEnabled = props.reconnect !== false;
  const debug = props.debug ?? false;

  // Watch the OS network so a lost or switched network starts a reconnection right away,
  // instead of waiting for the socket or ICE to fail.
  useEffect(() => {
    if (!isReconnectEnabled) return;

    const detector = new NetworkChangeDetector(netInfoNetworkSource, getLogger(debug), (change) =>
      fishjamClient.handleNetworkChange(change),
    );
    detector.start().then((isOnline) => {
      // The baseline is not a change; tell the client only if the device already starts offline.
      if (isOnline === false) fishjamClient.handleNetworkChange('lost');
    });

    return () => detector.stop();
  }, [fishjamClient, isReconnectEnabled, debug]);

  return React.createElement(ReactClientFishjamProvider, {
    ...props,
    persistLastDevice: false,
    fishjamClient,
  });
}
