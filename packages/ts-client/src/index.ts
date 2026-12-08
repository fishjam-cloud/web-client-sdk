export { AUTH_ERROR_REASONS, type AuthErrorReason, isAuthError, normalizeCloseReason } from './auth';
export { JoinRoomError, type JoinRoomErrorType, TrackTypeError } from './errors';
export { FishjamClient } from './FishjamClient';
export {
  isJoinError,
  isSessionEnded,
  JOIN_ERRORS,
  type JoinErrorReason,
  SESSION_ENDED_REASONS,
  type SessionEndedReason,
} from './guards';
export {
  type LivestreamCallbacks,
  LivestreamError,
  publishLivestream,
  type PublishLivestreamResult,
  receiveLivestream,
  type ReceiveLivestreamResult,
} from './livestream';
export {
  classifyNetworkChange,
  type NetworkChange,
  NetworkChangeDetector,
  type NetworkSource,
} from './networkChangeDetector';
export type { ReconnectConfig, ReconnectionStatus } from './reconnection';
export type {
  ClientType,
  Component,
  ConnectConfig,
  CreateConfig,
  FishjamTrackContext,
  GenericMetadata,
  MessageEvents,
  Metadata,
  Peer,
  SignalingSocket,
  TrackContextEvents,
  TrackMetadata,
} from './types';
export type {
  BandwidthLimit,
  DataCallback,
  DataChannelOptions,
  EncodingReason,
  Endpoint,
  Logger,
  SimulcastBandwidthLimit,
  SimulcastConfig,
  TrackBandwidthLimit,
  TrackContext,
  VadStatus,
  WebRTCEndpointEvents,
} from '@fishjam-cloud/webrtc-client';
export * from '@fishjam-cloud/webrtc-client';
