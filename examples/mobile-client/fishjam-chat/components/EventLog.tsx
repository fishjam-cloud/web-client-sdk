import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useEventLog } from '../hooks/useEventLog';
import { BrandColors } from '../utils/Colors';

export default function EventLog() {
  const { lines, clear } = useEventLog();

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>Events ({lines.length})</Text>
        <Pressable
          onPress={clear}
          style={styles.clearButton}
          testID="clear-events"
          accessibilityRole="button"
          accessibilityLabel="Clear">
          <Text style={styles.clearText}>Clear</Text>
        </Pressable>
      </View>
      <View testID="event-log" accessibilityLabel="Event log">
        {lines.map((line, index) => (
          <Text key={`${index}-${line}`} style={styles.line}>
            {line}
          </Text>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 6,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: BrandColors.darkBlue60,
    backgroundColor: 'white',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  title: {
    color: BrandColors.darkBlue100,
    fontSize: 14,
    fontWeight: '600',
  },
  clearButton: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: BrandColors.darkBlue80,
  },
  clearText: {
    color: BrandColors.darkBlue100,
    fontSize: 12,
  },
  line: {
    color: BrandColors.darkBlue100,
    fontSize: 12,
    fontFamily: 'Courier',
  },
});
