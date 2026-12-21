package io.fishjam.android.client

import uniffi.fishjam_core.CoreException

/** Thrown when a video track is added in an audio-only room. */
class TrackTypeError : Exception(
    "Attempted to add video track to audio-only room. " +
        "Please refer to the docs at https://docs.fishjam.io/how-to/backend/audio-only-calls"
)

/** The peer is connected to an audio-only room, so the camera must not open. */
internal fun rejectsVideo(connected: Boolean, audioOnly: Boolean): Boolean = connected && audioOnly

internal fun isTrackTypeError(error: CoreException): Boolean = error is CoreException.TrackType

internal fun exceptionForCallError(error: CoreException): Exception =
    if (isTrackTypeError(error)) TrackTypeError() else IllegalStateException(error.detail)
