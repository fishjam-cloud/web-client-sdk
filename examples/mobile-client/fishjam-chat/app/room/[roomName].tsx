import {
  useAudioOutput,
  useCallKitEvent,
  useCallKitService,
  useCamera,
  useConnection,
  useForegroundService,
  useMicrophone,
  useScreenShare,
  useUpdatePeerMetadata,
} from '@fishjam-cloud/react-native-client';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  AudioOutputPicker,
  Button,
  ConnectionToast,
  EventLog,
  InCallButton,
  TextInput,
  VideosGrid,
} from '../../components';
import type { VideoFit } from '../../components/VideosGrid';
import {
  backgroundBlur,
  reportBackgroundBlurFailure,
} from '../../utils/backgroundBlur';
import { useReconnectionStatus } from '../../hooks/useReconnectionStatus';
import { audioOutputLabel } from '../../utils/audioOutputLabel';
import { BrandColors } from '../../utils/Colors';
import { errorMessage } from '../../utils/errorMessage';
import {
  type ConnectionToast as Toast,
  decideConnectionToast,
} from '../../utils/connectionToast';
import { type ChatPeerMetadata, chatPeerMetadata } from '../../utils/peerName';
import { parseRoomType } from '../../utils/roomOptions';

const RECONNECTED_TOAST_MS = 3000;

// Android labels cameras with bare numbers ("1", "10"), so read `facing`
// first; react-native-webrtc sets it on every camera but the type omits it.
const isFrontCamera = (
  device: { label: string; facing?: string } | null | undefined,
) => {
  if (!device) return true;
  if (device.facing) return device.facing === 'front';
  return /front|user/i.test(device.label);
};

function useConnectionToast() {
  const { peerStatus, reconnectionStatus } = useReconnectionStatus();
  const [toast, setToast] = useState<Toast | null>(null);
  const toastRef = useRef<Toast | null>(null);
  const hasJoinedCall = useRef(false);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const show = useCallback((next: Toast | null) => {
    toastRef.current = next;
    setToast(next);
  }, []);

  const cancelDismiss = () => {
    if (dismissTimer.current) clearTimeout(dismissTimer.current);
    dismissTimer.current = null;
  };

  useEffect(() => {
    const previous = toastRef.current;
    const decision = decideConnectionToast(
      hasJoinedCall.current,
      peerStatus,
      reconnectionStatus,
      previous,
    );
    hasJoinedCall.current = decision.hasJoinedCall;
    show(decision.toast);
    if (decision.toast !== 'reconnected') {
      cancelDismiss();
    } else if (decision.autoDismiss && previous !== 'reconnected') {
      cancelDismiss();
      dismissTimer.current = setTimeout(() => show(null), RECONNECTED_TOAST_MS);
    }
  }, [peerStatus, reconnectionStatus, show]);

  useEffect(() => cancelDismiss, []);

  /** Call before a manual leave, so the idle status after it shows no toast. */
  const forgetCall = useCallback(() => {
    hasJoinedCall.current = false;
    cancelDismiss();
    show(null);
  }, [show]);

  return { toast, forgetCall };
}

/**
 * The name field and its "Update name" button. It keeps the typed name in its
 * own state, so typing re-renders only this form, not the video tiles.
 */
function NameForm({
  initialName,
  canUpdate,
  onUpdate,
}: {
  initialName: string;
  canUpdate: boolean;
  onUpdate: (name: string) => void;
}) {
  const [name, setName] = useState(initialName);
  return (
    <View style={styles.row}>
      <View style={styles.flex}>
        <TextInput
          placeholder="Your name"
          defaultValue={name}
          onChangeText={setName}
          testID="peer"
        />
      </View>
      <Button
        compact
        title="Update name"
        disabled={!name || !canUpdate}
        onPress={() => onUpdate(name)}
        testID="update-name"
      />
    </View>
  );
}

export default function RoomScreen() {
  const params = useLocalSearchParams<{
    roomName: string;
    userName: string;
    roomType?: string;
  }>();
  const { userName } = params;
  // The server ignores video in an audio-only room, so the video controls are
  // disabled there, as on the preview screen.
  const isAudioOnly = parseRoomType(params.roomType) === 'audio_only';

  const {
    isCameraOn,
    toggleCamera,
    stopCamera,
    currentCamera,
    cameraDevices,
    selectCamera,
    currentCameraMiddleware,
    setCameraTrackMiddleware,
  } = useCamera();
  const isBlurOn = currentCameraMiddleware === backgroundBlur;
  const { isMicrophoneOn, toggleMicrophone, stopMicrophone, startMicrophone } =
    useMicrophone();
  const { leaveRoom, peerStatus } = useConnection();
  const { updatePeerMetadata } = useUpdatePeerMetadata<ChatPeerMetadata>();
  const { currentAudioOutput } = useAudioOutput();
  const {
    startStreaming,
    stopStreaming,
    stream: screenShareStream,
    presentBroadcastPicker,
  } = useScreenShare();
  const { toast, forgetCall } = useConnectionToast();

  const [notice, setNotice] = useState<string | null>(null);
  const [fit, setFit] = useState<VideoFit>('cover');
  const [mirrorRemote, setMirrorRemote] = useState(false);
  const [audioPickerVisible, setAudioPickerVisible] = useState(false);

  const reportError = useCallback((context: string, e: unknown) => {
    console.error(`${context}:`, e);
    setNotice(`${context}: ${errorMessage(e)}`);
  }, []);

  const handleDisconnect = useCallback(async () => {
    if (screenShareStream && Platform.OS === 'ios') {
      // iOS: must end the broadcast via the system sheet first to avoid
      // the "Screen sharing stopped" error dialog. Tap leave again after.
      try {
        setNotice('Stop the broadcast, then tap Leave again');
        await presentBroadcastPicker();
        return;
      } catch (e) {
        console.error('Error presenting broadcast picker:', e);
      }
    }
    forgetCall();
    try {
      if (screenShareStream) {
        await stopStreaming();
      }
      leaveRoom();
    } catch (e) {
      console.error('Error leaving room:', e);
    }
    router.replace('/(tabs)/room');
  }, [
    forgetCall,
    leaveRoom,
    presentBroadcastPicker,
    screenShareStream,
    stopStreaming,
  ]);

  const handleToggleScreenShare = useCallback(async () => {
    try {
      if (screenShareStream) {
        if (Platform.OS === 'ios') {
          await presentBroadcastPicker();
        } else {
          await stopStreaming();
        }
      } else {
        await startStreaming();
      }
    } catch (e) {
      reportError('Screen share failed', e);
    }
  }, [
    presentBroadcastPicker,
    reportError,
    screenShareStream,
    startStreaming,
    stopStreaming,
  ]);

  // Moves to the next camera facing the other way, or to the next camera if
  // the labels do not say which way they face.
  const handleSwitchCamera = useCallback(async () => {
    if (cameraDevices.length < 2) return;
    const index = cameraDevices.findIndex(
      (device) => device.deviceId === currentCamera?.deviceId,
    );
    const front = isFrontCamera(currentCamera);
    const rest = [
      ...cameraDevices.slice(index + 1),
      ...cameraDevices.slice(0, Math.max(index, 0)),
    ];
    const next =
      rest.find((device) => isFrontCamera(device) !== front) ?? rest[0];
    if (!next) return;
    setNotice(null);
    try {
      const error = await selectCamera(next.deviceId);
      if (error) reportError('Switch camera failed', error.name);
    } catch (e) {
      reportError('Switch camera failed', e);
    }
  }, [cameraDevices, currentCamera, reportError, selectCamera]);

  const handleUpdateName = useCallback(
    (name: string) => {
      setNotice(null);
      try {
        updatePeerMetadata(chatPeerMetadata(name));
      } catch (e) {
        reportError('Update name failed', e);
      }
    },
    [reportError, updatePeerMetadata],
  );

  useForegroundService({
    channelName: 'Fishjam Chat Notifications',
    notificationTitle: 'Your video call is ongoing',
    notificationContent: 'Tap to return to the call.',
    enableCamera: true,
    enableMicrophone: true,
    enableScreenSharing: true,
  });

  useCallKitService({
    displayName: userName ?? 'You',
    isVideo: !isAudioOnly,
  });

  useCallKitEvent('ended', () => {
    handleDisconnect();
  });

  useCallKitEvent('muted', (isMuted?: boolean) => {
    if (isMuted === true) {
      stopMicrophone();
    } else if (isMuted === false) {
      startMicrophone();
    }
  });

  useEffect(() => {
    return () => {
      try {
        leaveRoom();
      } catch (e) {
        console.error('Error leaving room:', e);
      }
      stopCamera();
      stopMicrophone();
    };
  }, [leaveRoom, stopCamera, stopMicrophone]);

  const controls = (
    <View style={styles.panel}>
      {/* Like the native demos, the `status` element holds only the status
          (or the last error), so tests can match its text exactly. */}
      <View style={styles.statusRow}>
        {!notice && <Text style={styles.status}>Status:</Text>}
        <Text accessible={false} style={styles.status} testID="status">
          {notice ?? peerStatus}
        </Text>
      </View>
      <View style={styles.statusRow}>
        <Text style={styles.status}>Camera:</Text>
        <Text accessible={false} style={styles.status} testID="camera-name">
          {currentCamera
            ? isFrontCamera(currentCamera)
              ? 'Front'
              : 'Back'
            : 'No camera'}
        </Text>
      </View>
      <NameForm
        initialName={userName ?? ''}
        canUpdate={peerStatus === 'connected'}
        onUpdate={handleUpdateName}
      />
      <View style={styles.row}>
        <Button
          compact
          title={mirrorRemote ? 'Mirror on' : 'Mirror off'}
          type={mirrorRemote ? 'primary' : 'secondary'}
          selected={mirrorRemote}
          onPress={() => setMirrorRemote((value) => !value)}
          testID="mirror"
        />
        <Button
          compact
          title="Contain"
          type={fit === 'contain' ? 'primary' : 'secondary'}
          selected={fit === 'contain'}
          onPress={() => setFit('contain')}
          testID="contain"
        />
        <Button
          compact
          title="Cover"
          type={fit === 'cover' ? 'primary' : 'secondary'}
          selected={fit === 'cover'}
          onPress={() => setFit('cover')}
          testID="cover"
        />
      </View>
      <Button
        compact
        type="secondary"
        title={`Audio: ${audioOutputLabel(currentAudioOutput)}`}
        onPress={() => setAudioPickerVisible(true)}
        testID="audio"
      />
      <EventLog />
    </View>
  );

  return (
    <SafeAreaView style={styles.container} edges={['bottom']}>
      <VideosGrid
        username={userName ?? 'You'}
        fit={fit}
        mirrorLocal={isFrontCamera(currentCamera)}
        mirrorRemote={mirrorRemote}
        footer={controls}
      />

      <View style={styles.callView}>
        <InCallButton
          type="disconnect"
          iconName="phone-hangup"
          onPress={handleDisconnect}
          accessibilityLabel="Leave"
          testID="leave"
        />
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
          iconName="camera-flip"
          onPress={handleSwitchCamera}
          disabled={isAudioOnly || !isCameraOn || cameraDevices.length < 2}
          accessibilityLabel="Switch camera"
          testID="switch-camera"
        />
        <InCallButton
          iconName={isBlurOn ? 'blur' : 'blur-off'}
          onPress={() =>
            setCameraTrackMiddleware(isBlurOn ? null : backgroundBlur).catch(
              reportBackgroundBlurFailure,
            )
          }
          accessibilityLabel={isBlurOn ? 'Blur on' : 'Blur off'}
          checked={isBlurOn}
          disabled={isAudioOnly}
          testID="blur"
        />
        <InCallButton
          iconName={screenShareStream ? 'monitor-share' : 'monitor-off'}
          onPress={handleToggleScreenShare}
          accessibilityLabel={
            screenShareStream ? 'Screen share on' : 'Screen share off'
          }
          checked={!!screenShareStream}
          disabled={isAudioOnly}
          testID="screen-share"
        />
      </View>

      {toast && <ConnectionToast toast={toast} />}

      <AudioOutputPicker
        visible={audioPickerVisible}
        onClose={() => setAudioPickerVisible(false)}
        onError={(message) => setNotice(`Audio output failed: ${message}`)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'space-between',
    backgroundColor: '#F1FAFE',
  },
  panel: {
    gap: 12,
  },
  statusRow: {
    flexDirection: 'row',
    gap: 4,
  },
  status: {
    flexShrink: 1,
    color: BrandColors.darkBlue100,
    fontSize: 14,
  },
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  flex: {
    flex: 1,
    minWidth: 160,
  },
  callView: {
    position: 'absolute',
    bottom: 30,
    flexDirection: 'row',
    // Wraps to a second row on screens narrower than the six buttons.
    flexWrap: 'wrap',
    justifyContent: 'center',
    maxWidth: '95%',
    alignSelf: 'center',
    gap: 10,
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
    padding: 12,
    borderRadius: 30,
  },
});
