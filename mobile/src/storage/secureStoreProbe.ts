import * as SecureStore from 'expo-secure-store';

import { SecureStoreProbeResult } from '../app/contracts';

const PROBE_KEY = 'nutriguard.scan01.probe_key';

export async function runSecureStoreProbe(): Promise<SecureStoreProbeResult> {
  const startedAt = Date.now();
  try {
    const available = await SecureStore.isAvailableAsync();
    if (!available) {
      return {
        ok: false,
        available: false,
        roundTripVerified: false,
        deleteVerified: false,
        probeMs: Date.now() - startedAt,
        error: 'SecureStore is not available on this platform/environment.',
      };
    }

    const dummySecret = `scan01-synthetic-key-${Date.now()}`;
    await SecureStore.setItemAsync(PROBE_KEY, dummySecret, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    const readBack = await SecureStore.getItemAsync(PROBE_KEY);
    await SecureStore.deleteItemAsync(PROBE_KEY);
    const afterDelete = await SecureStore.getItemAsync(PROBE_KEY);

    const roundTripVerified = readBack === dummySecret;
    const deleteVerified = afterDelete === null;

    return {
      ok: roundTripVerified && deleteVerified,
      available,
      roundTripVerified,
      deleteVerified,
      probeMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      available: false,
      roundTripVerified: false,
      deleteVerified: false,
      probeMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
