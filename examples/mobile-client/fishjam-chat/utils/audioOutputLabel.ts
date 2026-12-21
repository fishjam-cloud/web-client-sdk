import type { AudioDevice } from '@fishjam-cloud/react-native-client';

const TYPE_LABELS: Record<string, string> = {
  earpiece: 'Earpiece',
  speaker: 'Speaker',
  bluetooth: 'Bluetooth',
  wiredHeadset: 'Wired headset',
  usb: 'USB',
  hdmi: 'HDMI',
  airplay: 'AirPlay',
  carAudio: 'Car audio',
  hearingAid: 'Hearing aid',
  lineOut: 'Line out',
};

/**
 * A label that tells outputs apart. Android names the earpiece and the speaker
 * after the phone model, so those two show only their type; other outputs
 * show the type and the device name.
 */
export function audioOutputLabel(device: AudioDevice | null | undefined) {
  if (!device) return 'unknown';
  const type = TYPE_LABELS[device.type] ?? device.type;
  if (device.type === 'earpiece' || device.type === 'speaker') return type;
  return device.name && device.name !== type
    ? `${type} (${device.name})`
    : type;
}

/** `wiredHeadset` -> `wiredheadset`, matching the native demos' test IDs. */
export const audioOutputId = (device: AudioDevice) => device.type.toLowerCase();
