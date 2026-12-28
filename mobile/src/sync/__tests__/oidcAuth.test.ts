jest.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

jest.mock('expo-web-browser', () => ({
  maybeCompleteAuthSession: jest.fn(),
  openAuthSessionAsync: jest.fn(),
}));

jest.mock('expo-auth-session', () => ({
  makeRedirectUri: jest.fn(() => 'nutriguard://auth/callback'),
  exchangeCodeAsync: jest.fn(),
}));

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

import {
  buildKeycloakDiscovery,
  clearOidcTokens,
  isTokenExpired,
  loadOidcTokens,
  OidcTokenBundle,
  saveOidcTokens,
  TokenStorage,
} from '../oidcAuth';

function createMemoryStorage(): TokenStorage {
  const store = new Map<string, string>();
  return {
    async getItem(key) {
      return store.get(key) ?? null;
    },
    async setItem(key, value) {
      store.set(key, value);
    },
    async deleteItem(key) {
      store.delete(key);
    },
  };
}

describe('mobile OIDC PKCE helpers (ID-01)', () => {
  it('builds Keycloak OIDC discovery endpoints from issuer', () => {
    const discovery = buildKeycloakDiscovery('http://localhost:8080/realms/nutriguard-dev/');
    expect(discovery.issuer).toBe('http://localhost:8080/realms/nutriguard-dev');
    expect(discovery.authorizationEndpoint).toBe(
      'http://localhost:8080/realms/nutriguard-dev/protocol/openid-connect/auth',
    );
    expect(discovery.tokenEndpoint).toBe(
      'http://localhost:8080/realms/nutriguard-dev/protocol/openid-connect/token',
    );
  });

  it('persists, loads, checks expiry, and clears OIDC token bundle', async () => {
    const storage = createMemoryStorage();
    const now = 1_700_000_000_000;
    const bundle: OidcTokenBundle = {
      accessToken: 'header.payload.sig',
      refreshToken: 'refresh-1',
      idToken: 'id-1',
      expiresAt: now + 300_000,
    };

    await saveOidcTokens(bundle, storage);
    const loaded = await loadOidcTokens(storage);
    expect(loaded).toEqual(bundle);
    expect(isTokenExpired(bundle, 30, now)).toBe(false);
    expect(isTokenExpired(bundle, 30, now + 280_000)).toBe(true);

    await clearOidcTokens(storage);
    expect(await loadOidcTokens(storage)).toBeNull();
  });
});
