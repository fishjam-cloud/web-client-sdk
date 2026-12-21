import { router } from 'expo-router';
import React, { useState } from 'react';
import {
  Dimensions,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  StyleSheet,
  Text,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Button, DismissKeyboard, TextInput } from '../../components';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const FishjamLogo = require('../../assets/images/fishjam-logo.png');

export default function LivestreamScreen() {
  const [connectionError, setConnectionError] = useState<string | null>(null);

  const [fishjamId, setFishjamId] = useState(
    process.env.EXPO_PUBLIC_FISHJAM_ID ?? '',
  );
  const [roomName, setRoomName] = useState('');

  const validateInputs = () => {
    if (!fishjamId) {
      throw new Error('Fishjam ID is required');
    }

    if (!roomName) {
      throw new Error('Room name is required');
    }
  };

  const onTapConnectViewerButton = async () => {
    try {
      validateInputs();
      setConnectionError(null);
      Keyboard.dismiss();
      router.push({
        pathname: '/livestream/viewer',
        params: { fishjamId, roomName },
      });
    } catch (e) {
      const message =
        'message' in (e as Error) ? (e as Error).message : 'Unknown error';
      setConnectionError(message);
    }
  };

  const onTapConnectStreamerButton = async () => {
    try {
      validateInputs();
      setConnectionError(null);
      Keyboard.dismiss();
      router.push({
        pathname: '/livestream/streamer',
        params: { fishjamId, roomName },
      });
    } catch (e) {
      const message =
        'message' in (e as Error) ? (e as Error).message : 'Unknown error';
      setConnectionError(message);
    }
  };

  const onTapConnectScreenSharingButton = async () => {
    try {
      validateInputs();
      setConnectionError(null);
      Keyboard.dismiss();
      router.push({
        pathname: '/livestream/screen-sharing',
        params: { fishjamId, roomName },
      });
    } catch (e) {
      const message =
        'message' in (e as Error) ? (e as Error).message : 'Unknown error';
      setConnectionError(message);
    }
  };

  return (
    <DismissKeyboard>
      <SafeAreaView style={styles.safeArea}>
        <KeyboardAvoidingView behavior="height" style={styles.container}>
          {connectionError && (
            <Text
              accessible={false}
              style={styles.errorMessage}
              testID="livestream-error">
              {connectionError}
            </Text>
          )}
          <Image
            style={styles.logo}
            source={FishjamLogo}
            resizeMode="contain"
          />
          <TextInput
            onChangeText={setFishjamId}
            placeholder="Fishjam ID"
            defaultValue={fishjamId}
            testID="livestream-fishjam-id"
          />
          <TextInput
            onChangeText={setRoomName}
            placeholder="Room Name"
            defaultValue={roomName}
            testID="livestream-room"
          />
          <Button
            title="Connect to Livestream"
            onPress={onTapConnectViewerButton}
            testID="open-livestream"
          />
          <Button
            title="Stream Livestream"
            onPress={onTapConnectStreamerButton}
            testID="open-livestream-streamer"
          />
          <Button
            title="Stream Screen Sharing"
            onPress={onTapConnectScreenSharingButton}
            testID="open-livestream-screen-sharing"
          />
        </KeyboardAvoidingView>
      </SafeAreaView>
    </DismissKeyboard>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#BFE7F8',
  },
  container: {
    flex: 1,
    justifyContent: 'center',
    backgroundColor: '#BFE7F8',
    padding: 20,
    gap: 24,
  },
  errorMessage: {
    color: 'black',
    textAlign: 'center',
    margin: 25,
    fontSize: 20,
  },
  logo: {
    width: Dimensions.get('window').width - 40,
  },
});
