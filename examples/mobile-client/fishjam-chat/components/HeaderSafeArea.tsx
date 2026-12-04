import { useHeaderHeight } from 'expo-router/react-navigation';
import React, { useRef, useState } from 'react';
import { type StyleProp, StyleSheet, View, type ViewStyle } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

type HeaderSafeAreaProps = React.PropsWithChildren<{
  style?: StyleProp<ViewStyle>;
}>;

/**
 * The root of a stack screen with a header. On iOS 26 a stack screen is laid
 * out under its navigation bar, so this pads the content by the part of the
 * header that covers it. Where the screen starts below the header (Android,
 * older iOS) the padding is 0.
 */
export default function HeaderSafeArea({
  style,
  children,
}: HeaderSafeAreaProps) {
  const headerHeight = useHeaderHeight();
  const root = useRef<React.ComponentRef<typeof View>>(null);
  const [top, setTop] = useState<number | null>(null);

  const onLayout = () => {
    root.current?.measureInWindow((_x, y) => setTop(y));
  };

  const covered = top === null ? 0 : Math.max(0, headerHeight - top);

  return (
    <View
      ref={root}
      style={[styles.root, { paddingTop: covered }]}
      onLayout={onLayout}>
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
