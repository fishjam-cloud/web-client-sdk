package io.fishjam.client

import fishjam.sdk.SdkApi
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackTypeErrorTest {
    @Test
    fun trackTypeReasonMapsToTrackTypeError() {
        val error =
            SdkApi.Error
                .newBuilder()
                .setCallErrorReason(SdkApi.CallErrorReason.CALL_ERROR_REASON_TRACK_TYPE)
                .setMessage("ignored")
                .build()
        val thrown = exceptionForCallError(error)
        assertTrue(thrown is TrackTypeError)
        assertTrue(thrown.message!!.contains("audio-only"))
    }

    @Test
    fun anotherReasonIsNotTrackTypeError() {
        val error =
            SdkApi.Error
                .newBuilder()
                .setMessage("Cannot add tracks before being accepted by the server")
                .build()
        assertFalse(isTrackTypeError(error))
        assertTrue(exceptionForCallError(error) is IllegalStateException)
    }

    @Test
    fun connectedAudioOnlyRejectsBeforeTheCameraOpens() {
        assertTrue(rejectsVideo(connected = true, audioOnly = true))
    }

    @Test
    fun notConnectedOpensTheCameraAndPublishesInTheBackground() {
        assertFalse(rejectsVideo(connected = false, audioOnly = true))
        assertFalse(rejectsVideo(connected = true, audioOnly = false))
        assertFalse(rejectsVideo(connected = false, audioOnly = false))
    }
}
