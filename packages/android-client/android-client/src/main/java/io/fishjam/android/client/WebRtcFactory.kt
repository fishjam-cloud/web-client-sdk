package io.fishjam.android.client

import android.content.Context
import android.media.AudioAttributes
import org.webrtc.Logging
import org.webrtc.PeerConnectionFactory
import org.webrtc.SoftwareVideoDecoderFactory
import org.webrtc.SoftwareVideoEncoderFactory
import org.webrtc.VideoDecoderFactory
import org.webrtc.VideoEncoderFactory
import org.webrtc.audio.JavaAudioDeviceModule

/** The factory used by rooms: same codecs, same shared EGL context. */
internal fun createPeerConnectionFactory(context: Context): PeerConnectionFactory =
    createPeerConnectionFactory(context, audioAttributes = null)

/**
 * Factory for the livestream viewer. Its audio device plays received audio as media
 * instead of as a call, and playout does not enter communication mode.
 */
internal fun createReceiveOnlyPeerConnectionFactory(context: Context): PeerConnectionFactory =
    createPeerConnectionFactory(
        context,
        AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
            .build()
    )

private fun createPeerConnectionFactory(context: Context, audioAttributes: AudioAttributes?): PeerConnectionFactory {
    val appContext = context.applicationContext
    PeerConnectionFactory.initialize(
        PeerConnectionFactory.InitializationOptions.builder(appContext).createInitializationOptions()
    )
    enableWebRtcLogging()
    val eglContext = SharedEgl.base.eglBaseContext
    val encoder: VideoEncoderFactory
    val decoder: VideoDecoderFactory
    if (eglContext != null) {
        encoder = H264AndSoftwareVideoEncoderFactory(eglContext)
        decoder = H264AndSoftwareVideoDecoderFactory(eglContext)
    } else {
        encoder = SoftwareVideoEncoderFactory()
        decoder = SoftwareVideoDecoderFactory()
    }
    val audioDeviceBuilder = JavaAudioDeviceModule.builder(appContext)
    if (audioAttributes != null) {
        // No AudioTrackStateCallback: playout here must not enter MODE_IN_COMMUNICATION.
        audioDeviceBuilder.setEnableVolumeLogger(false)
        audioDeviceBuilder.setAudioAttributes(audioAttributes)
    }
    val audioDevice = audioDeviceBuilder.createAudioDeviceModule()
    val created =
        PeerConnectionFactory
            .builder()
            .setAudioDeviceModule(audioDevice)
            .setVideoEncoderFactory(encoder)
            .setVideoDecoderFactory(decoder)
            .createPeerConnectionFactory()
    audioDevice.release()
    return created
}

/** WebRTC internal logs. Info when [FishjamLog.enabled] is true, otherwise off. */
internal fun enableWebRtcLogging() {
    val severity = if (FishjamLog.enabled) Logging.Severity.LS_INFO else Logging.Severity.LS_NONE
    Logging.enableLogToDebugOutput(severity)
}
