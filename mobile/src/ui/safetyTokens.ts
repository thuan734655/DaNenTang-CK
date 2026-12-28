import type { Ionicons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';

import { EvaluationLevel } from '../app/contracts';

export type IoniconName = ComponentProps<typeof Ionicons>['name'];

export interface SafetyVisualToken {
  bg: string;
  border: string;
  borderStyle: 'solid' | 'dashed' | 'dotted';
  accent: string;
  text: string;
  icon: IoniconName;
  shortLabel: string;
  fullLabel: string;
}

/**
 * Pure TypeScript safety badge tokens (`NFR-10`, `TC-09`) with distinct icon, border style,
 * and Vietnamese text per level so all 5 states remain distinguishable in grayscale.
 * Zero runtime native imports (Jest & Hermes safe).
 */
export const SAFETY_TOKENS: Record<EvaluationLevel, SafetyVisualToken> = {
  RED: {
    bg: '#FEF2F2',
    border: '#FCA5A5',
    borderStyle: 'solid',
    accent: '#DC2626',
    text: '#991B1B',
    icon: 'alert-circle',
    shortLabel: 'Đỏ · Rủi ro',
    fullLabel: 'Đỏ – Phát hiện rủi ro theo hồ sơ',
  },
  YELLOW: {
    bg: '#FFFBEB',
    border: '#FCD34D',
    borderStyle: 'solid',
    accent: '#D97706',
    text: '#92400E',
    icon: 'warning',
    shortLabel: 'Vàng · Lưu ý',
    fullLabel: 'Vàng – Cần lưu ý',
  },
  INSUFFICIENT_DATA: {
    bg: '#F0F9FF',
    border: '#7DD3FC',
    borderStyle: 'dashed',
    accent: '#0284C7',
    text: '#075985',
    icon: 'help-circle',
    shortLabel: 'Thiếu dữ liệu',
    fullLabel: 'Chưa đủ dữ liệu',
  },
  GREEN: {
    bg: '#ECFDF5',
    border: '#6EE7B7',
    borderStyle: 'solid',
    accent: '#059669',
    text: '#065F46',
    icon: 'shield-checkmark',
    shortLabel: 'Xanh · An toàn',
    fullLabel: 'Xanh – Chưa phát hiện cảnh báo trong phạm vi đã kiểm tra',
  },
  NOT_EVALUATED: {
    bg: '#F1F5F4',
    border: '#C5D1CC',
    borderStyle: 'dotted',
    accent: '#5A6B69',
    text: '#334155',
    icon: 'ellipse-outline',
    shortLabel: 'Chưa đánh giá',
    fullLabel: 'Chưa đánh giá',
  },
};
