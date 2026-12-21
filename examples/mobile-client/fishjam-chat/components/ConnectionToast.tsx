import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { ConnectionToast as Toast } from '../utils/connectionToast';

const TOASTS: Record<Toast, { title: string; color: string }> = {
  disconnected: { title: 'Disconnected', color: '#B3261F' },
  reconnecting: { title: 'Reconnecting', color: '#8C6B00' },
  reconnected: { title: 'Reconnected', color: '#1C804F' },
};

export default function ConnectionToast({ toast }: { toast: Toast }) {
  const { title, color } = TOASTS[toast];
  return (
    <View
      pointerEvents="none"
      style={[styles.toast, { backgroundColor: color }]}
      testID="connection-toast"
      accessible
      accessibilityLabel={title}
      accessibilityLiveRegion="polite">
      <Text style={styles.text}>{title}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  toast: {
    position: 'absolute',
    top: 8,
    alignSelf: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 999,
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
  },
  text: {
    color: 'white',
    fontSize: 15,
    fontWeight: '600',
  },
});
