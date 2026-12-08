import {
  useInitializeDevices,
  useLivestreamStreamer,
  useSandbox,
  useScreenShare,
} from '@fishjam-cloud/react-native-client';
import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components';
import HeaderSafeArea from '../../components/HeaderSafeArea';
import { BrandColors } from '../../utils/Colors';

export default function LivestreamScreenSharingScreen() {
  const { roomName } = useLocalSearchParams<{
    roomName: string;
    fishjamId?: string;
  }>();

  const { initializeDevices } = useInitializeDevices();
  const { getSandboxLivestream } = useSandbox({
    sandboxApiUrl: process.env.EXPO_PUBLIC_SANDBOX_API_URL ?? '',
  });
  const { connect, disconnect, isConnected, error } = useLivestreamStreamer();
  const {
    startStreaming: startScreenCapture,
    stopStreaming: stopScreenCapture,
    stream: screenStream,
  } = useScreenShare();

  const [isStarting, setIsStarting] = useState(false);

  const handleStartScreenShare = useCallback(async () => {
    try {
      setIsStarting(true);
      await startScreenCapture();
    } catch (err) {
      console.error('Failed to start screen capture:', err);
    } finally {
      setIsStarting(false);
    }
  }, [startScreenCapture]);

  useEffect(() => {
    const connectToLivestream = async () => {
      if (screenStream && !isConnected && roomName) {
        try {
          const { streamerToken } = await getSandboxLivestream(roomName);
          await connect({
            inputs: {
              video: screenStream,
            },
            token: streamerToken,
          });
        } catch (err) {
          console.error('Failed to connect to livestream:', err);
        }
      }
    };
    connectToLivestream();
  }, [screenStream, isConnected, roomName, getSandboxLivestream, connect]);

  const handleStopScreenShare = useCallback(async () => {
    try {
      disconnect();
      await stopScreenCapture();
    } catch (err) {
      console.error('Failed to stop screen share:', err);
    }
  }, [disconnect, stopScreenCapture]);

  useEffect(() => {
    const setup = async () => {
      try {
        await initializeDevices({ enableVideo: false, enableAudio: true });
      } catch (err) {
        console.error('Failed to initialize devices:', err);
      }
    };
    setup();

    return () => {
      (async () => {
        try {
          disconnect();
          await stopScreenCapture();
        } catch (err) {
          console.error(
            'Failed to clean up livestream resources on unmount:',
            err,
          );
        }
      })();
    };
  }, [initializeDevices, disconnect, stopScreenCapture]);

  const isScreenSharing = Boolean(screenStream) && isConnected;

  return (
    <HeaderSafeArea style={styles.container}>
      <View style={styles.box}>
        {error && (
          <Text
            accessible={false}
            style={styles.errorText}
            testID="screen-sharing-error">
            Error: {error}
          </Text>
        )}

        <Text style={styles.roomHeading}>{roomName}</Text>

        <View style={styles.infoBox}>
          <Text style={styles.infoText}>
            Screen sharing allows you to broadcast your device screen to
            viewers.
          </Text>
        </View>

        {!isScreenSharing ? (
          <Button
            title={isStarting ? 'Starting...' : 'Start Screen Capture'}
            onPress={handleStartScreenShare}
            disabled={isStarting}
            testID="screen-sharing-start"
          />
        ) : (
          <Button
            title="Stop Screen Capture"
            onPress={handleStopScreenShare}
            type="secondary"
            testID="screen-sharing-stop"
          />
        )}

        <Text
          accessible={false}
          style={styles.statusText}
          testID="screen-sharing-status">
          Status: {isScreenSharing ? 'Streaming' : 'Not streaming'}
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
  roomHeading: {
    fontSize: 22,
    fontWeight: '700',
    color: BrandColors.darkBlue100,
  },
  infoBox: {
    backgroundColor: BrandColors.seaBlue40,
    padding: 16,
    borderRadius: 12,
    width: '100%',
  },
  infoText: {
    fontSize: 14,
    color: BrandColors.darkBlue100,
    textAlign: 'center',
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
