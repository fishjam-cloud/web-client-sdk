import {
  type AudioDevice,
  useAudioOutput,
} from '@fishjam-cloud/react-native-client';
import React from 'react';
import {
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { audioOutputId, audioOutputLabel } from '../utils/audioOutputLabel';
import { BrandColors } from '../utils/Colors';
import { errorMessage } from '../utils/errorMessage';

type AudioOutputPickerProps = {
  visible: boolean;
  onClose: () => void;
  onError: (message: string) => void;
};

type Choice = {
  id: string;
  label: string;
  onPress: () => Promise<void> | void;
};

/**
 * Android lists the outputs the SDK reports, like the native Android example.
 * iOS offers Speaker, Default and the system route picker, like the native iOS
 * example, because iOS only lets an app force the speaker; other routes go
 * through the system picker.
 */
export default function AudioOutputPicker({
  visible,
  onClose,
  onError,
}: AudioOutputPickerProps) {
  const { currentAudioOutput, availableAudioOutputs, ios, android } =
    useAudioOutput();

  const choices: Choice[] =
    Platform.OS === 'ios'
      ? [
          {
            id: 'speaker',
            label: 'Speaker',
            onPress: () => ios.overrideAudioOutput('speaker'),
          },
          {
            id: 'default',
            label: 'Default',
            onPress: () => ios.overrideAudioOutput('none'),
          },
          {
            id: 'picker',
            label: 'Choose device',
            onPress: () => ios.showAudioRoutePicker(),
          },
        ]
      : availableAudioOutputs.map((device: AudioDevice) => ({
          id: audioOutputId(device),
          label: audioOutputLabel(device),
          onPress: () => android.selectAudioOutput(device.id),
        }));

  const choose = async (choice: Choice) => {
    onClose();
    try {
      await choice.onPress();
    } catch (e) {
      onError(errorMessage(e));
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <View style={styles.dialog} testID="audio-output-dialog">
          <Text style={styles.title}>Audio output</Text>
          <Text
            accessible={false}
            style={styles.current}
            testID="audio-output-current">
            Now: {audioOutputLabel(currentAudioOutput)}
          </Text>
          {choices.length === 0 && <Text>No audio outputs</Text>}
          {choices.map((choice) => (
            <Pressable
              key={`${choice.id}-${choice.label}`}
              style={styles.choice}
              onPress={() => choose(choice)}
              testID={`audio-output-${choice.id}`}
              accessibilityRole="button"
              accessibilityLabel={choice.label}>
              <Text style={styles.choiceText}>{choice.label}</Text>
            </Pressable>
          ))}
          <Pressable
            style={styles.choice}
            onPress={onClose}
            testID="audio-output-close"
            accessibilityRole="button"
            accessibilityLabel="Close">
            <Text style={[styles.choiceText, styles.close]}>Close</Text>
          </Pressable>
        </View>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: 32,
    backgroundColor: 'rgba(0, 0, 0, 0.4)',
  },
  dialog: {
    gap: 4,
    padding: 20,
    borderRadius: 16,
    backgroundColor: 'white',
  },
  title: {
    color: BrandColors.darkBlue100,
    fontSize: 18,
    fontWeight: '700',
  },
  current: {
    color: BrandColors.darkBlue80,
    marginBottom: 8,
  },
  choice: {
    paddingVertical: 12,
  },
  choiceText: {
    color: BrandColors.darkBlue100,
    fontSize: 16,
  },
  close: {
    color: BrandColors.darkBlue80,
    textAlign: 'right',
  },
});
