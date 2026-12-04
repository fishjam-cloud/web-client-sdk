import { Ionicons } from '@react-native-vector-icons/ionicons';
import { Tabs } from 'expo-router';

import { BrandColors } from '../../utils/Colors';

export default function TabLayout() {
  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: BrandColors.darkBlue100,
        tabBarInactiveTintColor: '#8E8E93',
        headerShown: false,
      }}>
      <Tabs.Screen
        name="room"
        options={{
          title: 'Room',
          tabBarButtonTestID: 'tab-room',
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="videocam" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="livestream"
        options={{
          title: 'Livestream',
          tabBarButtonTestID: 'tab-livestream',
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="radio" size={size} color={color} />
          ),
        }}
      />
    </Tabs>
  );
}
