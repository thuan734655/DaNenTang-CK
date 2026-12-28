import { Platform, TextStyle, ViewStyle } from 'react-native';

import { CatalogTransportStatus } from '../app/contracts';
import { IoniconName, SAFETY_TOKENS, SafetyVisualToken } from './safetyTokens';

export { IoniconName, SAFETY_TOKENS, SafetyVisualToken };

export const COLORS = {
  // Warm Botanical Health Palette (designed for clarity across ages 18-60)
  primary: '#0F766E',
  primaryDark: '#115E59',
  primaryDeep: '#134E4A',
  primaryLight: '#CCFBF1',
  primarySoft: '#EAF6F2',
  accent: '#0D9488',
  accentBright: '#2DD4BF',

  // Warm Surfaces & High-Contrast Ink (WCAG AA >= 4.5:1)
  canvas: '#F5FBF8',
  card: '#FFFFFF',
  mutedSurface: '#E9F3EF',
  subtleSurface: '#F8FCFA',
  border: '#DCE7E2',
  borderStrong: '#B8CBC4',
  darkChrome: '#0B1716',
  darkCard: '#122624',

  // Typography Ink
  text: '#0F172A',
  textSecondary: '#334155',
  textMuted: '#475569',
  textOnDark: '#F8FAFC',
  textOnDarkMuted: '#CBD5E1',

  // Semantic Safety Palette (high WCAG contrast)
  danger: '#DC2626',
  dangerBg: '#FEF2F2',
  dangerBorder: '#FCA5A5',
  dangerText: '#991B1B',

  warning: '#D97706',
  warningBg: '#FFFBEB',
  warningBorder: '#FCD34D',
  warningText: '#92400E',

  info: '#0284C7',
  infoBg: '#F0F9FF',
  infoBorder: '#7DD3FC',
  infoText: '#075985',

  success: '#059669',
  successBg: '#ECFDF5',
  successBorder: '#6EE7B7',
  successText: '#065F46',

  neutral: '#5A6B69',
  neutralBg: '#F1F5F4',
  neutralBorder: '#CBD5E1',
  neutralText: '#334155',
} as const;

export const RADIUS = {
  sm: 10,
  md: 14,
  lg: 18,
  xl: 24,
  pill: 999,
} as const;

export const SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
} as const;

export const ICON_SIZE = {
  sm: 16,
  md: 20,
  lg: 24,
} as const;

export const TYPOGRAPHY = {
  h1: { fontSize: 21, fontWeight: '800' as const, lineHeight: 27, letterSpacing: -0.3 },
  h2: { fontSize: 16.5, fontWeight: '800' as const, lineHeight: 22, letterSpacing: -0.2 },
  cardTitle: { fontSize: 15.5, fontWeight: '800' as const, lineHeight: 21 },
  body: { fontSize: 14, fontWeight: '500' as const, lineHeight: 20 },
  caption: { fontSize: 12.5, fontWeight: '600' as const, lineHeight: 17 },
} as const;

export const cardShadow: ViewStyle = Platform.select({
  ios: {
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 10,
  },
  android: {
    elevation: 2,
  },
  default: {},
}) as ViewStyle;

export const floatingShadow: ViewStyle = Platform.select({
  ios: {
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.14,
    shadowRadius: 18,
  },
  android: {
    elevation: 6,
  },
  default: {},
}) as ViewStyle;

export interface CatalogStatusToken {
  bg: string;
  border: string;
  text: string;
  icon: IoniconName;
  label: string;
}

export const CATALOG_STATUS_TOKENS: Record<CatalogTransportStatus, CatalogStatusToken> = {
  found: {
    bg: COLORS.successBg,
    border: COLORS.successBorder,
    text: COLORS.successText,
    icon: 'checkmark-circle',
    label: 'Thông tin đầy đủ',
  },
  needs_verification: {
    bg: COLORS.warningBg,
    border: COLORS.warningBorder,
    text: COLORS.warningText,
    icon: 'alert-circle',
    label: 'Cần xác minh nhãn',
  },
  ambiguous: {
    bg: COLORS.infoBg,
    border: COLORS.infoBorder,
    text: COLORS.infoText,
    icon: 'git-branch',
    label: 'Nhiều phiên bản',
  },
  not_found: {
    bg: COLORS.neutralBg,
    border: COLORS.neutralBorder,
    text: COLORS.neutralText,
    icon: 'search',
    label: 'Chưa có trong kho',
  },
  network_error: {
    bg: COLORS.dangerBg,
    border: COLORS.dangerBorder,
    text: COLORS.dangerText,
    icon: 'cloud-offline-outline',
    label: 'Mất kết nối mạng',
  },
};

export const TABULAR_NUMS: TextStyle = {
  fontVariant: ['tabular-nums'],
};

export const MONO_FONT = Platform.OS === 'ios' ? 'Menlo' : 'monospace';
