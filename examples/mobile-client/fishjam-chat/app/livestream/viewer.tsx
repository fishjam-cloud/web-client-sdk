import {
  RTCView,
  useLivestreamViewer,
  useSandbox,
} from '@fishjam-cloud/react-native-client';
import { useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import HeaderSafeArea from '../../components/HeaderSafeArea';
import { BrandColors } from '../../utils/Colors';

export default function LivestreamViewerScreen() {
  const { fishjamId, roomName } = useLocalSearchParams<{
    fishjamId: string;
    roomName: string;
  }>();

  const { getSandboxViewerToken } = useSandbox({
    sandboxApiUrl: process.env.EXPO_PUBLIC_SANDBOX_API_URL ?? '',
  });

  const { connect, disconnect, stream, isConnected, error } =
    useLivestreamViewer();

  useEffect(() => {
    const connectToStream = async () => {
      try {
        const token = await getSandboxViewerToken(roomName ?? '');
        await connect({ token });
      } catch (err) {
        console.error('Failed to connect to livestream:', err);
      }
    };

    if (fishjamId && roomName) {
      connectToStream();
    }

    return () => {
      disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <HeaderSafeArea style={styles.container}>
      <View style={styles.box}>
        {error && (
          <Text
            accessible={false}
            style={styles.errorText}
            testID="livestream-error">
            Error: {error}
          </Text>
        )}
        <Text style={styles.roomHeading}>{roomName}</Text>
        <View style={styles.videoView}>
          {stream ? (
            <RTCView
              style={styles.rtcView}
              mediaStream={stream}
              objectFit="contain"
              mirror={false}
              testID="livestream-video"
            />
          ) : (
            <View style={styles.placeholder}>
              <Text style={styles.placeholderText}>
                {isConnected ? 'Waiting for stream...' : 'Connecting...'}
              </Text>
            </View>
          )}
        </View>
        <Text
          accessible={false}
          style={styles.statusText}
          testID="livestream-status">
          Status: {isConnected ? 'Connected' : 'Disconnected'}
        </Text>
      </View>
    </HeaderSafeArea>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F1FAFE',
    padding: 24,
  },
  box: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 20,
  },
  videoView: {
    width: '100%',
    height: '70%',
    backgroundColor: '#E0E0E0',
    borderRadius: 12,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: BrandColors.darkBlue80,
  },
  rtcView: {
    flex: 1,
    backgroundColor: '#000',
  },
  placeholder: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#000',
  },
  placeholderText: {
    color: '#fff',
    fontSize: 16,
  },
  roomHeading: {
    fontSize: 22,
    fontWeight: '700',
    color: BrandColors.darkBlue100,
  },
  statusText: {
    fontSize: 14,
    color: BrandColors.darkBlue100,
  },
  errorText: {
    color: 'red',
    fontSize: 14,
    textAlign: 'center',
  },
});
