import { useConnection } from '@fishjam-cloud/react-native-client';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

const MAX_ENTRIES = 8;

const formatTime = (date: Date) =>
  `${date.toTimeString().slice(0, 8)}.${String(date.getMilliseconds()).padStart(3, '0')}`;

/**
 * Shows the peer and reconnection status and a short history of their changes
 * with timestamps, so the time between a network change and the SDK's reaction
 * can be read off the screen when testing reconnection.
 */
export default function ConnectionStatusBar() {
  const { peerStatus, reconnectionStatus } = useConnection();
  const [entries, setEntries] = useState<string[]>([]);

  useEffect(() => {
    const line = `${formatTime(new Date())}  peer=${peerStatus}  reconnect=${reconnectionStatus}`;
    setEntries((previous) => [line, ...previous].slice(0, MAX_ENTRIES));
  }, [peerStatus, reconnectionStatus]);

  const isProblem = reconnectionStatus !== 'idle';

  return (
    <View
      style={[styles.container, isProblem && styles.containerProblem]}
      accessibilityLabel="Connection status"
      testID="connection-status-bar">
      <Text style={styles.title} testID="connection-status">
        peer: {peerStatus} / reconnection: {reconnectionStatus}
      </Text>
      {entries.map((entry) => (
        <Text key={entry} style={styles.entry}>
          {entry}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginHorizontal: 12,
    marginTop: 8,
    padding: 8,
    borderRadius: 8,
    backgroundColor: 'rgba(0, 0, 0, 0.75)',
  },
  containerProblem: {
    backgroundColor: 'rgba(180, 60, 0, 0.9)',
  },
  title: {
    color: 'white',
    fontWeight: '600',
    fontSize: 13,
  },
  entry: {
    color: 'white',
    fontFamily: 'Courier',
    fontSize: 11,
  },
});
