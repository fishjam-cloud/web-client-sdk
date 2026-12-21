import {
  type RoomType,
  useConnection,
  useSandbox,
} from '@fishjam-cloud/react-native-client';
import { router } from 'expo-router';
import { useState } from 'react';
import {
  Dimensions,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  Button,
  DismissKeyboard,
  OptionPicker,
  TextInput,
} from '../../components';
import { BrandColors } from '../../utils/Colors';
import { errorMessage } from '../../utils/errorMessage';
import { changeFishjamId } from '../../utils/fishjamIdStore';
import {
  CODEC_OPTIONS,
  type CodecChoice,
  parseCodec,
  ROOM_TYPE_OPTIONS,
} from '../../utils/roomOptions';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const FishjamLogo = require('../../assets/images/fishjam-logo.png');

const VIDEOROOM_STAGING_SANDBOX_URL =
  process.env.EXPO_PUBLIC_VIDEOROOM_STAGING_SANDBOX_URL ?? '';
const VIDEOROOM_PROD_SANDBOX_URL = process.env.EXPO_PUBLIC_FISHJAM_ID ?? '';

type VideoRoomEnv = 'staging' | 'prod';

export default function RoomScreen() {
  const { peerStatus } = useConnection();
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [roomName, setRoomName] = useState('');
  const [userName, setUserName] = useState('');
  const [token, setToken] = useState('');
  const [roomType, setRoomType] = useState<RoomType>('conference');
  const [codec, setCodec] = useState<CodecChoice>('default');
  const [videoRoomEnv, setVideoRoomEnv] = useState<VideoRoomEnv>('prod');
  const [isFetchingToken, setIsFetchingToken] = useState(false);

  const { getSandboxPeerToken } = useSandbox({
    sandboxApiUrl: process.env.EXPO_PUBLIC_SANDBOX_API_URL ?? '',
  });

  const onTapFetchTokenButton = async () => {
    setIsFetchingToken(true);
    setConnectionError(null);
    try {
      setToken(
        await getSandboxPeerToken(roomName.trim(), userName.trim(), roomType, {
          videoCodec: parseCodec(codec),
        }),
      );
    } catch (e) {
      setConnectionError(`Failed to fetch token: ${errorMessage(e)}`);
    } finally {
      setIsFetchingToken(false);
    }
  };

  const handleEnvChange = (env: VideoRoomEnv) => {
    setVideoRoomEnv(env);
    if (env === 'staging') {
      changeFishjamId(VIDEOROOM_STAGING_SANDBOX_URL);
    } else {
      changeFishjamId(VIDEOROOM_PROD_SANDBOX_URL);
    }
  };

  const validateInputs = () => {
    // A typed token skips the Sandbox API, so the room name is not needed.
    if (!roomName && !token) {
      throw new Error('Room name is required');
    }
  };

  const onTapConnectButton = async () => {
    const displayName = userName || 'Mobile User';
    try {
      validateInputs();
      setConnectionError(null);

      Keyboard.dismiss();
      router.push({
        pathname: '/room/preview',
        params: { roomName, userName: displayName, token, roomType, codec },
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
        <KeyboardAvoidingView behavior="height" style={styles.flex}>
          <ScrollView
            contentContainerStyle={styles.container}
            keyboardShouldPersistTaps="handled">
            {connectionError ? (
              <Text
                accessible={false}
                style={styles.errorMessage}
                testID="status">
                {connectionError}
              </Text>
            ) : (
              <View style={styles.statusRow}>
                <Text style={styles.statusText}>Status:</Text>
                <Text
                  accessible={false}
                  style={styles.statusText}
                  testID="status">
                  {peerStatus}
                </Text>
              </View>
            )}
            <Image
              style={styles.logo}
              source={FishjamLogo}
              resizeMode="contain"
            />
            {VIDEOROOM_STAGING_SANDBOX_URL && (
              <View
                style={{
                  flexDirection: 'row',
                  justifyContent: 'space-around',
                  rowGap: 10,
                }}>
                <Button
                  title="Staging"
                  type={videoRoomEnv === 'staging' ? 'primary' : 'secondary'}
                  onPress={() => handleEnvChange('staging')}
                  testID="env-staging"
                />
                <Button
                  title="Production"
                  type={videoRoomEnv === 'prod' ? 'primary' : 'secondary'}
                  onPress={() => handleEnvChange('prod')}
                  testID="env-production"
                />
              </View>
            )}
            <TextInput
              onChangeText={setRoomName}
              placeholder="Room Name"
              defaultValue={roomName}
              testID="room"
            />
            <TextInput
              onChangeText={setUserName}
              placeholder="Your Name (optional)"
              defaultValue={userName}
              testID="peer"
            />
            <OptionPicker
              label="Room type"
              options={ROOM_TYPE_OPTIONS}
              selected={roomType}
              onSelect={setRoomType}
              testID="room-type"
            />
            <OptionPicker
              label="Video codec"
              options={CODEC_OPTIONS}
              selected={codec}
              onSelect={setCodec}
              testID="video-codec"
            />
            <Button
              title={isFetchingToken ? 'Fetching token...' : 'Fetch token'}
              type="secondary"
              onPress={onTapFetchTokenButton}
              disabled={!roomName.trim() || !userName.trim() || isFetchingToken}
              testID="fetch"
            />
            <TextInput
              onChangeText={setToken}
              placeholder="Peer token (optional, skips the Sandbox API)"
              value={token}
              testID="token"
            />
            <Button
              title="Connect to Room"
              onPress={onTapConnectButton}
              testID="connect"
            />
          </ScrollView>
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
  flex: {
    flex: 1,
  },
  container: {
    flexGrow: 1,
    justifyContent: 'center',
    backgroundColor: '#BFE7F8',
    padding: 20,
    gap: 16,
  },
  statusRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 4,
  },
  statusText: {
    color: BrandColors.darkBlue100,
    fontSize: 14,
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
