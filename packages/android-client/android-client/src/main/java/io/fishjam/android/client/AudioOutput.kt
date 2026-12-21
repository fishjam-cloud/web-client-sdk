package io.fishjam.android.client

import android.media.AudioDeviceInfo
import androidx.annotation.RestrictTo

/** One audio output device. [id] is the value passed to [FishjamClient.selectAudioOutput]. */
data class AudioDevice(
    /** Normalized device category. */
    val type: AudioDeviceType,
    /** Platform-specific device type string, such as `builtInSpeaker`. */
    val nativeType: String,
    /** Human-readable device name. */
    val name: String,
    /** Unique device identifier. */
    val id: String
)

/** Normalized audio device categories. The same names are used on iOS. */
enum class AudioDeviceType {
    Earpiece,
    Speaker,
    Bluetooth,
    WiredHeadset,
    Usb,
    Hdmi,
    AirPlay,
    CarAudio,
    HearingAid,
    LineOut,
    Unknown
}

/**
 * Why [FishjamClient.selectAudioOutput] failed.
 * [Superseded] means a newer call replaced this one, and callers can ignore it.
 */
enum class AudioOutputErrorCode {
    /** Invalid device id, the device is unavailable, or `AudioManager` failed. */
    Select,

    /** A newer [FishjamClient.selectAudioOutput] started before this one finished. */
    Superseded,

    /** The system did not confirm the route within 3000 ms. */
    Timeout,

    /** Observing stopped before the route change finished. */
    Cancelled,

    /** Not thrown by [FishjamClient.selectAudioOutput]. */
    Override
}

/** Failure from [FishjamClient.selectAudioOutput]. [code] says which case happened. */
class AudioOutputException(
    val code: AudioOutputErrorCode,
    message: String
) : Exception(message)

/**
 * `true` when [next] is the first [PeerStatus.Connected], `false` when a
 * connected room ends, and `null` when the mode stays as it is. Reconnect
 * keeps [PeerStatus.Connected], so this stays `null` across retries.
 */
internal fun communicationModeChange(previous: PeerStatus, next: PeerStatus): Boolean? {
    val wasConnected = previous == PeerStatus.Connected
    val nowConnected = next == PeerStatus.Connected
    return if (wasConnected == nowConnected) null else nowConnected
}

internal fun audioDeviceType(platformType: Int): AudioDeviceType = when (platformType) {
    AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> AudioDeviceType.Earpiece
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> AudioDeviceType.Speaker
    AudioDeviceInfo.TYPE_WIRED_HEADSET,
    AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> AudioDeviceType.WiredHeadset
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
    AudioDeviceInfo.TYPE_BLE_HEADSET,
    AudioDeviceInfo.TYPE_BLE_SPEAKER,
    AudioDeviceInfo.TYPE_BLE_BROADCAST -> AudioDeviceType.Bluetooth
    AudioDeviceInfo.TYPE_HDMI -> AudioDeviceType.Hdmi
    AudioDeviceInfo.TYPE_USB_DEVICE,
    AudioDeviceInfo.TYPE_USB_HEADSET,
    AudioDeviceInfo.TYPE_USB_ACCESSORY -> AudioDeviceType.Usb
    AudioDeviceInfo.TYPE_BUS -> AudioDeviceType.CarAudio
    AudioDeviceInfo.TYPE_HEARING_AID -> AudioDeviceType.HearingAid
    else -> AudioDeviceType.Unknown
}

/**
 * One Telecom endpoint, as an [AudioDevice].
 * Type numbers match `CallEndpointCompat`: 1 earpiece, 2 Bluetooth, 3 wired, 4 speaker, 5 streaming.
 * [id] is the endpoint identifier, which [FishjamClient.selectAudioOutput] sends back during a call.
 */
@RestrictTo(RestrictTo.Scope.LIBRARY_GROUP)
fun telecomAudioDevice(id: String, name: String, endpointType: Int): AudioDevice {
    val (type, nativeType) = when (endpointType) {
        1 -> AudioDeviceType.Earpiece to "earpiece"
        2 -> AudioDeviceType.Bluetooth to "bluetooth"
        3 -> AudioDeviceType.WiredHeadset to "wiredHeadset"
        4 -> AudioDeviceType.Speaker to "speaker"
        5 -> AudioDeviceType.Unknown to "streaming"
        else -> AudioDeviceType.Unknown to "unknown"
    }
    return AudioDevice(type = type, nativeType = nativeType, name = name, id = id)
}

internal fun audioDeviceNativeType(platformType: Int): String = when (platformType) {
    AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "builtInEarpiece"
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "builtInSpeaker"
    AudioDeviceInfo.TYPE_WIRED_HEADSET -> "wiredHeadset"
    AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "wiredHeadphones"
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "bluetoothSCO"
    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "bluetoothA2DP"
    AudioDeviceInfo.TYPE_HDMI -> "HDMI"
    AudioDeviceInfo.TYPE_USB_DEVICE -> "usbDevice"
    AudioDeviceInfo.TYPE_USB_HEADSET -> "usbHeadset"
    AudioDeviceInfo.TYPE_USB_ACCESSORY -> "usbAccessory"
    AudioDeviceInfo.TYPE_BUS -> "bus"
    AudioDeviceInfo.TYPE_HEARING_AID -> "hearingAid"
    AudioDeviceInfo.TYPE_BLE_HEADSET -> "bleHeadset"
    AudioDeviceInfo.TYPE_BLE_SPEAKER -> "bleSpeaker"
    AudioDeviceInfo.TYPE_BLE_BROADCAST -> "bleBroadcast"
    else -> "unknown"
}
