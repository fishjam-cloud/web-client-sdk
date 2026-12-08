import { FishjamProvider, Variant } from '@fishjam-cloud/react-native-client';
import { Stack } from 'expo-router';
import { useEffect, useState } from 'react';

import { setFishjamIdChangeCallback } from '../utils/fishjamIdStore';

const DEFAULT_FISHJAM_ID = process.env.EXPO_PUBLIC_FISHJAM_ID ?? '';

// Explicit reconnect config for testing network changes in this example.
// Live tracks are re-published by default (`addTracksOnReconnect: true`).
const RECONNECT = {
  maxAttempts: 3,
  offlineTimeout: 60_000,
};

export default function RootLayout() {
  const [fishjamId, setFishjamId] = useState<string>(DEFAULT_FISHJAM_ID);

  useEffect(() => {
    setFishjamIdChangeCallback(setFishjamId);
  }, []);

  useEffect(() => {
    if (!fishjamId) {
      console.error(
        'Fishjam ID is not set. Please set the EXPO_PUBLIC_FISHJAM_ID environment variable.',
      );
    }
  }, [fishjamId]);

  return (
    <FishjamProvider
      fishjamId={fishjamId}
      debug
      reconnect={RECONNECT}
      videoConfig={{
        sentQualities: [
          Variant.VARIANT_LOW,
          Variant.VARIANT_MEDIUM,
          Variant.VARIANT_HIGH,
        ],
      }}>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" options={{ title: 'Home' }} />
        <Stack.Screen
          name="livestream/viewer"
          options={{
            headerShown: true,
            title: 'Viewer',
            headerBackTitle: 'Back',
          }}
        />
        <Stack.Screen
          name="livestream/streamer"
          options={{
            headerShown: true,
            title: 'Streamer',
            headerBackTitle: 'Back',
          }}
        />
        <Stack.Screen
          name="livestream/screen-sharing"
          options={{
            headerShown: true,
            title: 'Screen Sharing',
            headerBackTitle: 'Back',
          }}
        />
        <Stack.Screen
          name="room/preview"
          options={{
            headerShown: true,
            title: 'Preview',
            headerBackTitle: 'Back',
          }}
        />
        <Stack.Screen
          name="room/[roomName]"
          options={{
            headerShown: true,
            title: 'Room',
            headerBackTitle: 'Back',
          }}
        />
      </Stack>
    </FishjamProvider>
  );
}
