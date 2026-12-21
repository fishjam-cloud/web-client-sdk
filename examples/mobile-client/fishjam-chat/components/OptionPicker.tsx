import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { BrandColors } from '../utils/Colors';
import Button from './Button';

type OptionPickerProps<T extends string> = {
  label: string;
  options: { value: T; label: string }[];
  selected: T;
  onSelect: (value: T) => void;
  /** Each option gets `${testID}-${label}`, like the native example apps. */
  testID: string;
};

export const optionTestID = (testID: string, label: string) =>
  `${testID}-${label.toLowerCase().replace(/ /g, '-')}`;

export default function OptionPicker<T extends string>({
  label,
  options,
  selected,
  onSelect,
  testID,
}: OptionPickerProps<T>) {
  return (
    <View style={styles.container} testID={testID}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.options}>
        {options.map((option) => (
          <Button
            key={option.value}
            compact
            title={option.label}
            type={option.value === selected ? 'primary' : 'secondary'}
            selected={option.value === selected}
            onPress={() => onSelect(option.value)}
            testID={optionTestID(testID, option.label)}
          />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 6,
  },
  label: {
    color: BrandColors.darkBlue100,
    fontSize: 14,
    fontWeight: '600',
  },
  options: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
});
