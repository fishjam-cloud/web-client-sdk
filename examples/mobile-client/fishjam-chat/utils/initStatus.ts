import type {
  DeviceError,
  InitializeDevicesResult,
} from '@fishjam-cloud/react-native-client';

// Same strings as the native example apps, so one E2E test reads all three.
export const INIT_STATUS_STARTING = 'initializing';
export const INIT_STATUS_PERMISSION_DENIED = 'permission denied';
export const INIT_STATUS_FAILED = 'initialization failed';

const deviceStatusText = (name: string, error: DeviceError | null) => {
  switch (error?.name) {
    case undefined:
      return `${name} ok`;
    case 'NotAllowedError':
      return `${name} permission denied`;
    case 'NotFoundError':
      return `${name} not found`;
    default:
      return `${name} failed`;
  }
};

/**
 * Text for the `init-status` element, for example "camera ok, microphone ok",
 * or null when the devices were already set up before. In audio-only rooms the
 * camera is never started, so it reads "camera off".
 */
export const initStatusText = (
  result: InitializeDevicesResult,
  videoEnabled: boolean,
): string | null => {
  if (result.status === 'already_initialized') return null;
  const camera = videoEnabled
    ? deviceStatusText('camera', result.errors?.video ?? null)
    : 'camera off';
  const microphone = deviceStatusText(
    'microphone',
    result.errors?.audio ?? null,
  );
  return `${camera}, ${microphone}`;
};
