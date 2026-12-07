import { useHeaderHeight } from 'expo-router/react-navigation';
import React from 'react';
import {
  Platform,
  type StyleProp,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

// From iOS 26 a stack screen always starts at the top of the window, under
// the navigation bar, also when the bar is opaque.
const SCREEN_STARTS_UNDER_HEADER =
  Platform.OS === 'ios' && parseInt(String(Platform.Version), 10) >= 26;

type HeaderSafeAreaProps = React.PropsWithChildren<{
  style?: StyleProp<ViewStyle>;
}>;

/**
 * The root of a stack screen with a header. On iOS 26 it pads the content by
 * the header height, so it starts below the navigation bar. react-native-screens
 * is meant to add this inset itself but does not in this app; remove this
 * once it does.
 */
export default function HeaderSafeArea({
  style,
  children,
}: HeaderSafeAreaProps) {
  const headerHeight = useHeaderHeight();

  return (
    <View
      style={[
        styles.root,
        { paddingTop: SCREEN_STARTS_UNDER_HEADER ? headerHeight : 0 },
      ]}>
      <SafeAreaView style={style} edges={['bottom']}>
        {children}
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#F1FAFE',
  },
});
