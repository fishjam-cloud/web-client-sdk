package io.fishjam.client

import fishjam.sdk.SdkApi

/** Thrown when a video track is added in an audio-only room. */
class TrackTypeError : Exception(
    "Attempted to add video track to audio-only room. " +
        "Please refer to the docs at https://docs.fishjam.io/how-to/backend/audio-only-calls"
)

/** The peer is connected to an audio-only room, so the camera must not open. */
internal fun rejectsVideo(connected: Boolean, audioOnly: Boolean): Boolean = connected && audioOnly

internal fun isTrackTypeError(error: SdkApi.Error): Boolean =
    error.callErrorReason == SdkApi.CallErrorReason.CALL_ERROR_REASON_TRACK_TYPE

internal fun exceptionForCallError(error: SdkApi.Error): Exception =
    if (isTrackTypeError(error)) TrackTypeError() else IllegalStateException(error.message)
