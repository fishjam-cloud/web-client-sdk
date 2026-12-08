import type { Endpoint } from '@fishjam-cloud/webrtc-client';

import type { Component, Peer } from './types';

export const isPeer = <PeerMetadata, TrackMetadata>(
  endpoint: Endpoint,
): endpoint is Peer<PeerMetadata, TrackMetadata> => endpoint.type === 'webrtc' || endpoint.type === 'exwebrtc';

export const isComponent = (endpoint: Endpoint): endpoint is Component =>
  endpoint.type === 'recording' ||
  endpoint.type === 'hls' ||
  endpoint.type === 'file' ||
  endpoint.type === 'rtsp' ||
  endpoint.type === 'sip';

export const JOIN_ERRORS = ['reached peers limit', 'room not found', 'node not found', 'invalid sdk version'] as const;

export type JoinErrorReason = (typeof JOIN_ERRORS)[number];

export const isJoinError = (error: string): error is JoinErrorReason => JOIN_ERRORS.includes(error as JoinErrorReason);

/** Server closed the session on purpose; reconnecting would only fight the new occupant. */
export const SESSION_ENDED_REASONS = ['peer removed', 'room stopped', 'new client connected as this peer'] as const;

export type SessionEndedReason = (typeof SESSION_ENDED_REASONS)[number];

export const isSessionEnded = (error: string): error is SessionEndedReason =>
  SESSION_ENDED_REASONS.includes(error as SessionEndedReason);
