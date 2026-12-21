import {
  MaterialDesignIcons,
  type MaterialDesignIconsIconName,
} from '@react-native-vector-icons/material-design-icons';
import React from 'react';
import {
  type GestureResponderEvent,
  StyleSheet,
  TouchableHighlight,
  View,
} from 'react-native';

import { AdditionalColors, BrandColors } from '../utils/Colors';

const IconSize = 25;

type ButtonTypeName = 'primary' | 'disconnect';

type InCallButtonProps = {
  type?: ButtonTypeName;
  onPress: (event: GestureResponderEvent) => void;
  iconName: MaterialDesignIconsIconName;
  accessibilityLabel?: string;
  testID?: string;
  /** On/off state of a toggle, exposed to tests and screen readers. */
  checked?: boolean;
  disabled?: boolean;
};

export default function InCallButton({
  type = 'primary',
  onPress,
  iconName,
  accessibilityLabel,
  testID,
  checked,
  disabled = false,
}: InCallButtonProps) {
  const stylesForButtonType = [
    styles.common,
    type === 'primary' ? styles.primary : styles.disconnect,
  ];
  const buttonColor =
    type === 'primary' ? BrandColors.darkBlue100 : AdditionalColors.white;

  return (
    <TouchableHighlight
      onPress={onPress}
      disabled={disabled}
      style={styles.common}
      testID={testID}
      accessibilityRole={checked === undefined ? 'button' : 'switch'}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked, disabled }}>
      <View style={[stylesForButtonType, disabled && styles.disabled]}>
        <MaterialDesignIcons
          name={iconName}
          size={IconSize}
          color={buttonColor}
        />
      </View>
    </TouchableHighlight>
  );
}

const styles = StyleSheet.create({
  common: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primary: {
    borderWidth: 1,
    borderColor: BrandColors.darkBlue80,
    borderStyle: 'solid',
    backgroundColor: AdditionalColors.white,
  },
  disabled: {
    opacity: 0.4,
  },
  disconnect: {
    backgroundColor: AdditionalColors.red80,
  },
});
