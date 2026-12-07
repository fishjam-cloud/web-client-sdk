import {
  useCameraPermissions,
  useMicrophonePermissions,
} from '@fishjam-cloud/react-native-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking } from 'react-native';

/**
 * Asks for microphone permission, and for camera permission when `video` is
 * true. `permissionsGranted` is true once every permission asked for is
 * granted.
 */
export function useMediaPermissions({ video }: { video: boolean }) {
  const [queryCamera, requestCamera] = useCameraPermissions();
  const [queryMicrophone, requestMicrophone] = useMicrophonePermissions();
  const [permissionsGranted, setPermissionsGranted] = useState<boolean | null>(
    null,
  );
  const hasRequested = useRef(false);

  const checkPermissions = useCallback(async () => {
    let cam = video ? await queryCamera() : 'granted';
    let mic = await queryMicrophone();

    if (!hasRequested.current) {
      hasRequested.current = true;
      if (cam !== 'granted') cam = await requestCamera();
      if (mic !== 'granted') mic = await requestMicrophone();
    }

    setPermissionsGranted(cam === 'granted' && mic === 'granted');
  }, [video, queryCamera, queryMicrophone, requestCamera, requestMicrophone]);

  useEffect(() => {
    checkPermissions();
  }, [checkPermissions]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        checkPermissions();
      }
    });
    return () => subscription.remove();
  }, [checkPermissions]);

  const openSettings = useCallback(() => Linking.openSettings(), []);

  return { permissionsGranted, openSettings };
}
