import {
  JoinRoomError,
  RTCView,
  useCamera,
  useConnection,
  useInitializeDevices,
  useMicrophone,
  useSandbox,
} from '@fishjam-cloud/react-native-client';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { Button, InCallButton, NoCameraView } from '../../components';
import {
  backgroundBlur,
  reportBackgroundBlurFailure,
} from '../../utils/backgroundBlur';
import { useMediaPermissions } from '../../hooks/useMediaPermissions';
import HeaderSafeArea from '../../components/HeaderSafeArea';
import { BrandColors } from '../../utils/Colors';
import { errorMessage } from '../../utils/errorMessage';
import {
  INIT_STATUS_FAILED,
  INIT_STATUS_PERMISSION_DENIED,
  INIT_STATUS_STARTING,
  initStatusText,
} from '../../utils/initStatus';
import { type ChatPeerMetadata, chatPeerMetadata } from '../../utils/peerName';
import { parseCodec, parseRoomType } from '../../utils/roomOptions';

// initializeDevices reports already_initialized when the preview opens again
// after a call, so keep the first result for the init-status text.
let lastInitStatus = INIT_STATUS_STARTING;

export default function PreviewScreen() {
  const params = useLocalSearchParams<{
    roomName: string;
    userName: string;
    token?: string;
    roomType?: string;
    codec?: string;
  }>();
  const { roomName, userName } = params;
  const typedToken = params.token?.trim() ?? '';
  const roomType = parseRoomType(params.roomType);
  const videoCodec = parseCodec(params.codec);
  const isAudioOnly = roomType === 'audio_only';

  const { getSandboxPeerToken } = useSandbox({
    sandboxApiUrl: process.env.EXPO_PUBLIC_SANDBOX_API_URL ?? '',
  });

  const { initializeDevices } = useInitializeDevices();
  const {
    cameraStream,
    startCamera,
    stopCamera,
    isCameraOn,
    toggleCamera,
    currentCameraMiddleware,
    setCameraTrackMiddleware,
  } = useCamera();
  const isBlurOn = currentCameraMiddleware === backgroundBlur;
  const { isMicrophoneOn, toggleMicrophone, startMicrophone, stopMicrophone } =
    useMicrophone();
  const { joinRoom, leaveRoom } = useConnection();

  const { permissionsGranted, openSettings } = useMediaPermissions({
    video: !isAudioOnly,
  });

  const [isInitialized, setIsInitialized] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [initStatus, setInitStatus] = useState(lastInitStatus);

  const hasJoinedRef = useRef(false);

  const reportInitStatus = useCallback((text: string) => {
    lastInitStatus = text;
    setInitStatus(text);
  }, []);

  useEffect(() => {
    if (!permissionsGranted) return;

    const setup = async () => {
      try {
        const result = await initializeDevices({
          enableVideo: !isAudioOnly,
          enableAudio: true,
        });
        const status = initStatusText(result, !isAudioOnly);
        if (status) reportInitStatus(status);
        if (!isAudioOnly) await startCamera();
        await startMicrophone();
        setIsInitialized(true);
      } catch (err) {
        console.error('Failed to initialize devices:', err);
        reportInitStatus(INIT_STATUS_FAILED);
        setError('Failed to initialize camera/microphone');
      }
    };
    setup();

    return () => {
      if (!hasJoinedRef.current) {
        try {
          leaveRoom();
        } catch (err) {
          console.error('Failed to leave room:', err);
        }
        stopCamera();
        stopMicrophone();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permissionsGranted]);

  const handleJoinRoom = useCallback(async () => {
    try {
      setIsJoining(true);
      setError(null);

      const displayName = userName || 'Mobile User';
      const peerToken =
        typedToken ||
        (await getSandboxPeerToken(roomName ?? '', displayName, roomType, {
          videoCodec,
        }));

      await joinRoom<ChatPeerMetadata>({
        peerToken,
        peerMetadata: chatPeerMetadata(displayName),
      });

      hasJoinedRef.current = true;

      // A token-only join has no room name, and an empty path segment
      // matches no route.
      router.replace({
        pathname: '/room/[roomName]',
        params: {
          roomName: roomName || 'Room',
          userName: displayName,
          roomType,
        },
      });
    } catch (err) {
      console.error('Failed to join room:', err);
      // JoinRoomError already reads "Failed to join the room: …".
      const message = errorMessage(err);
      setError(
        err instanceof JoinRoomError
          ? message
          : `Failed to join room: ${message}`,
      );
    } finally {
      setIsJoining(false);
    }
  }, [
    getSandboxPeerToken,
    roomName,
    joinRoom,
    userName,
    typedToken,
    roomType,
    videoCodec,
  ]);

  return (
    <HeaderSafeArea style={styles.container}>
      {error && (
        <Text accessible={false} style={styles.errorText} testID="status">
          {error}
        </Text>
      )}

      <Text style={styles.roomHeading}>{roomName}</Text>
      {isAudioOnly && <Text style={styles.loadingText}>Audio-only room</Text>}
      {/* On iOS a Text exposes its testID to UI tests only when it is not
          `accessible`; Android does not care. Same for the other test texts. */}
      <Text accessible={false} style={styles.initStatus} testID="init-status">
        {permissionsGranted === false
          ? INIT_STATUS_PERMISSION_DENIED
          : initStatus}
      </Text>

      <View style={styles.cameraPreview}>
        {!isInitialized ? (
          <View style={styles.loadingContainer}>
            {permissionsGranted === false ? (
              <Text style={styles.loadingText}>
                {isAudioOnly
                  ? 'Permission denied. Please grant microphone access in settings.'
                  : 'Permissions denied. Please grant camera and microphone access in settings.'}
              </Text>
            ) : (
              <>
                <ActivityIndicator
                  size="large"
                  color={BrandColors.darkBlue100}
                />
                <Text style={styles.loadingText}>
                  {permissionsGranted === null
                    ? 'Requesting permissions...'
                    : 'Initializing camera...'}
                </Text>
              </>
            )}
          </View>
        ) : cameraStream ? (
          <RTCView
            mediaStream={cameraStream}
            style={styles.cameraPreviewView}
            objectFit="cover"
            mirror={true}
            testID="local-video"
          />
        ) : (
          <NoCameraView username={userName ?? 'You'} />
        )}
      </View>

      <View style={styles.mediaButtonsWrapper}>
        <InCallButton
          iconName={isMicrophoneOn ? 'microphone' : 'microphone-off'}
          onPress={toggleMicrophone}
          accessibilityLabel={
            isMicrophoneOn ? 'Microphone on' : 'Microphone off'
          }
          checked={isMicrophoneOn}
          testID="microphone"
        />
        <InCallButton
          iconName={isCameraOn ? 'camera' : 'camera-off'}
          onPress={toggleCamera}
          accessibilityLabel={isCameraOn ? 'Camera on' : 'Camera off'}
          checked={isCameraOn}
          disabled={isAudioOnly}
          testID="camera"
        />
        <InCallButton
          accessibilityLabel={isBlurOn ? 'Blur on' : 'Blur off'}
          checked={isBlurOn}
          disabled={isAudioOnly}
          testID="blur"
          iconName={isBlurOn ? 'blur' : 'blur-off'}
          onPress={() =>
            setCameraTrackMiddleware(isBlurOn ? null : backgroundBlur).catch(
              reportBackgroundBlurFailure,
            )
          }
        />
      </View>

      <View style={styles.joinButton}>
        {permissionsGranted === false ? (
          <Button
            title="Open Settings"
            type="secondary"
            onPress={openSettings}
            testID="settings"
          />
        ) : (
          <Button
            title={isJoining ? 'Joining...' : 'Join Room'}
            onPress={handleJoinRoom}
            disabled={!isInitialized || isJoining}
            testID="join"
          />
        )}
      </View>
    </HeaderSafeArea>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    backgroundColor: '#F1FAFE',
    padding: 24,
  },
  roomHeading: {
    fontSize: 22,
    fontWeight: '700',
    color: BrandColors.darkBlue100,
    marginBottom: 16,
  },
  cameraPreview: {
    flex: 1,
    width: '100%',
    maxHeight: '60%',
    aspectRatio: 9 / 16,
    alignItems: 'center',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: BrandColors.darkBlue80,
    overflow: 'hidden',
  },
  cameraPreviewView: {
    // `as const` keeps the literal type: RTCView's props are typed against the
    // webrtc package's own react-native dev copy, which rejects plain strings.
    width: '100%' as const,
    height: '100%' as const,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: BrandColors.seaBlue20,
  },
  loadingText: {
    marginTop: 12,
    fontSize: 14,
    color: BrandColors.darkBlue100,
  },
  initStatus: {
    fontSize: 12,
    color: BrandColors.darkBlue80,
    marginBottom: 8,
  },
  mediaButtonsWrapper: {
    flexDirection: 'row',
    gap: 20,
    marginTop: 24,
  },
  joinButton: {
    width: '100%',
    marginTop: 24,
  },
  errorText: {
    color: 'red',
    fontSize: 14,
    textAlign: 'center',
    marginBottom: 12,
  },
});
