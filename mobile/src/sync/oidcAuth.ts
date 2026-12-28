import * as AuthSession from 'expo-auth-session';
import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';
import { Platform } from 'react-native';

WebBrowser.maybeCompleteAuthSession();

export interface OidcDiscoveryConfig {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  endSessionEndpoint: string;
}

export interface MobileOidcConfig {
  issuer: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
}

export interface OidcTokenBundle {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: number;
}

export interface TokenStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

const DEFAULT_TOKEN_KEY = 'nutriguard_oidc_tokens_v1';

export const secureStoreTokenStorage: TokenStorage = {
  getItem: (key) => SecureStore.getItemAsync(key),
  setItem: (key, value) => SecureStore.setItemAsync(key, value),
  deleteItem: (key) => SecureStore.deleteItemAsync(key),
};

export function getDefaultTokenStorage(): TokenStorage {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
    return {
      getItem: async (key) => window.localStorage.getItem(key),
      setItem: async (key, value) => {
        window.localStorage.setItem(key, value);
      },
      deleteItem: async (key) => {
        window.localStorage.removeItem(key);
      },
    };
  }
  return secureStoreTokenStorage;
}

export function buildKeycloakDiscovery(issuer: string): OidcDiscoveryConfig {
  const base = issuer.replace(/\/+$/, '');
  return {
    issuer: base,
    authorizationEndpoint: `${base}/protocol/openid-connect/auth`,
    tokenEndpoint: `${base}/protocol/openid-connect/token`,
    endSessionEndpoint: `${base}/protocol/openid-connect/logout`,
  };
}

export function getDefaultMobileOidcConfig(
  issuer = process.env.EXPO_PUBLIC_OIDC_ISSUER || 'http://localhost:8080/realms/nutriguard-dev',
  clientId = process.env.EXPO_PUBLIC_OIDC_CLIENT_ID || 'nutriguard-mobile',
): MobileOidcConfig {
  return {
    issuer,
    clientId,
    redirectUri: AuthSession.makeRedirectUri({
      scheme: 'nutriguard',
      path: 'auth/callback',
    }),
    scopes: ['openid', 'profile', 'email'],
  };
}

export async function saveOidcTokens(
  tokens: OidcTokenBundle,
  storage: TokenStorage = getDefaultTokenStorage(),
): Promise<void> {
  await storage.setItem(DEFAULT_TOKEN_KEY, JSON.stringify(tokens));
}

export async function loadOidcTokens(
  storage: TokenStorage = getDefaultTokenStorage(),
): Promise<OidcTokenBundle | null> {
  const raw = await storage.getItem(DEFAULT_TOKEN_KEY);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<OidcTokenBundle>;
    if (typeof parsed.accessToken !== 'string' || typeof parsed.expiresAt !== 'number') {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : undefined,
      idToken: typeof parsed.idToken === 'string' ? parsed.idToken : undefined,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

export async function clearOidcTokens(
  storage: TokenStorage = getDefaultTokenStorage(),
): Promise<void> {
  await storage.deleteItem(DEFAULT_TOKEN_KEY);
}

export async function logoutMobileOidc(params?: {
  config?: MobileOidcConfig;
  storage?: TokenStorage;
}): Promise<void> {
  const storage = params?.storage ?? getDefaultTokenStorage();
  const config = params?.config ?? getDefaultMobileOidcConfig();
  const existing = await loadOidcTokens(storage);
  await clearOidcTokens(storage);

  if (existing?.idToken) {
    const discovery = buildKeycloakDiscovery(config.issuer);
    const logoutUrl =
      `${discovery.endSessionEndpoint}?id_token_hint=${encodeURIComponent(existing.idToken)}` +
      `&post_logout_redirect_uri=${encodeURIComponent(config.redirectUri)}`;
    try {
      await WebBrowser.openAuthSessionAsync(logoutUrl, config.redirectUri);
    } catch {
      // Local tokens are already cleared; ignore browser cancellation/network errors.
    }
  }
}

export function isTokenExpired(tokens: OidcTokenBundle, skewSeconds = 30, nowMs = Date.now()): boolean {
  return tokens.expiresAt <= nowMs + skewSeconds * 1000;
}

export async function exchangeMobileAuthCode(params: {
  code: string;
  codeVerifier: string;
  config?: MobileOidcConfig;
  storage?: TokenStorage;
}): Promise<OidcTokenBundle> {
  const config = params.config ?? getDefaultMobileOidcConfig();
  const discovery = buildKeycloakDiscovery(config.issuer);
  const tokenResponse = await AuthSession.exchangeCodeAsync(
    {
      clientId: config.clientId,
      code: params.code,
      redirectUri: config.redirectUri,
      extraParams: {
        code_verifier: params.codeVerifier,
      },
    },
    discovery,
  );

  const expiresInSec = tokenResponse.expiresIn ?? 900;
  const bundle: OidcTokenBundle = {
    accessToken: tokenResponse.accessToken,
    refreshToken: tokenResponse.refreshToken ?? undefined,
    idToken: tokenResponse.idToken ?? undefined,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
  await saveOidcTokens(bundle, params.storage);
  return bundle;
}
