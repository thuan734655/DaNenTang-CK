export type CatalogMode = 'fixture' | 'api';

export const APP_CONFIG = {
  appName: 'NutriGuard AI',
  appVersion: '0.1.0',
  deviceSchemaVersion: 1,
  defaultMarket: 'VN',
  apiBaseUrl: process.env.EXPO_PUBLIC_API_BASE_URL || 'http://10.0.2.2:8000',
  catalogMode: ((process.env.EXPO_PUBLIC_CATALOG_MODE || 'fixture') === 'api'
    ? 'api'
    : 'fixture') as CatalogMode,
} as const;
