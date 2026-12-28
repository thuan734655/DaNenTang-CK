import { StatusBar } from 'expo-status-bar';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppNavigator } from './src/app/AppNavigator';
import { ScanSessionProvider } from './src/app/ScanSessionContext';
import { COLORS } from './src/ui/theme';

export default function App() {
  return (
    <SafeAreaProvider>
      <ScanSessionProvider>
        <StatusBar style="dark" backgroundColor={COLORS.canvas} />
        <AppNavigator />
      </ScanSessionProvider>
    </SafeAreaProvider>
  );
}
