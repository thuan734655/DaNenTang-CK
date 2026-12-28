import { Ionicons } from '@expo/vector-icons';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { NavigationContainer } from '@react-navigation/native';
import React from 'react';
import { Platform, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ResultsScreen } from '../features/results/ResultsScreen';
import { ScanScreen } from '../features/scan/ScanScreen';
import { SettingsScreen } from '../features/settings/SettingsScreen';
import { ProfilesScreen } from '../profile/ProfilesScreen';
import { FeedbackToast } from '../ui/components';
import { COLORS, IoniconName } from '../ui/theme';
import { useScanSession } from './ScanSessionContext';

export type RootTabParamList = {
  Scan: undefined;
  Results: undefined;
  Profiles: undefined;
  Settings: undefined;
};

const Tab = createBottomTabNavigator<RootTabParamList>();

const TAB_ICONS: Record<keyof RootTabParamList, { active: IoniconName; inactive: IoniconName }> = {
  Scan: { active: 'scan', inactive: 'scan-outline' },
  Results: { active: 'shield-checkmark', inactive: 'shield-checkmark-outline' },
  Profiles: { active: 'people', inactive: 'people-outline' },
  Settings: { active: 'settings', inactive: 'settings-outline' },
};

export function AppNavigator() {
  const insets = useSafeAreaInsets();
  const { session, toast, dismissToast } = useScanSession();

  return (
    <View style={{ flex: 1 }}>
      <NavigationContainer>
        <Tab.Navigator
          initialRouteName="Scan"
          screenOptions={({ route }) => ({
            headerShown: false,
            tabBarActiveTintColor: COLORS.primary,
            tabBarInactiveTintColor: COLORS.textMuted,
            tabBarLabelStyle: {
              fontSize: 12,
              fontWeight: '700',
              marginTop: 2,
              marginBottom: 2,
            },
            tabBarStyle: {
              backgroundColor: COLORS.card,
              borderTopColor: COLORS.border,
              borderTopWidth: 1,
              height: 60 + Math.max(insets.bottom, 10),
              paddingTop: 6,
              paddingBottom: Math.max(insets.bottom, 10),
              ...Platform.select({
                ios: {
                  shadowColor: '#0F172A',
                  shadowOffset: { width: 0, height: -2 },
                  shadowOpacity: 0.05,
                  shadowRadius: 8,
                },
                android: {
                  elevation: 6,
                },
              }),
            },
            tabBarIcon: ({ focused, color, size }) => {
              const pair = TAB_ICONS[route.name];
              const showResultsDot = route.name === 'Results' && Boolean(session) && !focused;
              return (
                <View
                  style={{
                    position: 'relative',
                    width: 48,
                    height: 28,
                    borderRadius: 14,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: focused ? COLORS.primarySoft : 'transparent',
                  }}
                >
                  <Ionicons
                    name={focused ? pair.active : pair.inactive}
                    size={focused ? size : size - 1}
                    color={color}
                  />
                  {showResultsDot ? (
                    <View
                      style={{
                        position: 'absolute',
                        top: 2,
                        right: 6,
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: COLORS.primary,
                        borderWidth: 1.5,
                        borderColor: COLORS.card,
                      }}
                    />
                  ) : null}
                </View>
              );
            },
          })}
        >
          <Tab.Screen
            name="Scan"
            component={ScanScreen}
            options={{ title: 'Quét', tabBarAccessibilityLabel: 'Tab Quét mã sản phẩm' }}
          />
          <Tab.Screen
            name="Results"
            component={ResultsScreen}
            options={{ title: 'Kết quả', tabBarAccessibilityLabel: 'Tab Kết quả đánh giá gia đình' }}
          />
          <Tab.Screen
            name="Profiles"
            component={ProfilesScreen}
            options={{ title: 'Gia đình', tabBarAccessibilityLabel: 'Tab Hồ sơ gia đình' }}
          />
          <Tab.Screen
            name="Settings"
            component={SettingsScreen}
            options={{ title: 'Cài đặt', tabBarAccessibilityLabel: 'Tab Cài đặt và đồng bộ' }}
          />
        </Tab.Navigator>
      </NavigationContainer>
      <FeedbackToast toast={toast} onDismiss={dismissToast} />
    </View>
  );
}
