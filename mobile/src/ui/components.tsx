import { Ionicons } from '@expo/vector-icons';
import React, { useEffect, useRef } from 'react';
import {
  ActivityIndicator,
  Animated,
  Pressable,
  StyleProp,
  StyleSheet,
  Text,
  View,
  ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { COLORS, IoniconName, RADIUS, TABULAR_NUMS, cardShadow, floatingShadow } from './theme';

interface ScreenHeaderProps {
  title: string;
  subtitle?: string;
  showBrandMark?: boolean;
  rightSlot?: React.ReactNode;
}

export function ScreenHeader({
  title,
  subtitle,
  showBrandMark = false,
  rightSlot,
}: ScreenHeaderProps) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.headerContainer, { paddingTop: Math.max(insets.top, 12) + 6 }]}>
      <View style={styles.headerRow}>
        {showBrandMark ? (
          <View style={styles.brandMark}>
            <Ionicons name="shield-checkmark" size={20} color="#FFFFFF" />
          </View>
        ) : null}
        <View style={styles.headerTextWrap}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {title}
          </Text>
          {subtitle ? (
            <Text style={styles.headerSubtitle} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        {rightSlot ? <View style={styles.headerRight}>{rightSlot}</View> : null}
      </View>
    </View>
  );
}

interface SurfaceCardProps {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  padded?: boolean;
}

export function SurfaceCard({ children, style, padded = true }: SurfaceCardProps) {
  return (
    <View style={[styles.card, padded && styles.cardPadded, style]}>
      {children}
    </View>
  );
}

interface SectionTitleProps {
  icon: IoniconName;
  title: string;
  rightText?: string;
  style?: StyleProp<ViewStyle>;
}

export function SectionTitle({ icon, title, rightText, style }: SectionTitleProps) {
  return (
    <View style={[styles.sectionHeader, style]}>
      <View style={styles.sectionLeft}>
        <Ionicons name={icon} size={16} color={COLORS.primary} />
        <Text style={styles.sectionTitleText}>{title}</Text>
      </View>
      {rightText ? <Text style={styles.sectionRightText}>{rightText}</Text> : null}
    </View>
  );
}

interface StatusPillProps {
  label: string;
  icon: IoniconName;
  bg: string;
  border: string;
  borderStyle?: 'solid' | 'dashed' | 'dotted';
  textColor: string;
  compact?: boolean;
  multiline?: boolean;
}

export function StatusPill({
  label,
  icon,
  bg,
  border,
  borderStyle = 'solid',
  textColor,
  compact = false,
  multiline = false,
}: StatusPillProps) {
  return (
    <View
      style={[
        styles.pill,
        compact && styles.pillCompact,
        multiline && styles.pillMultiline,
        { backgroundColor: bg, borderColor: border, borderStyle },
      ]}
    >
      <Ionicons
        name={icon}
        size={compact ? 13 : 15}
        color={textColor}
        style={multiline ? { marginTop: 2 } : undefined}
      />
      <Text
        style={[styles.pillText, compact && styles.pillTextCompact, { color: textColor }]}
        numberOfLines={multiline ? undefined : 1}
      >
        {label}
      </Text>
    </View>
  );
}

interface ButtonProps {
  label: string;
  icon?: IoniconName;
  onPress: () => void;
  loading?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function PrimaryButton({
  label,
  icon,
  onPress,
  loading = false,
  disabled = false,
  style,
}: ButtonProps) {
  const isDisabled = disabled || loading;
  return (
      <Pressable
        onPress={onPress}
        disabled={isDisabled}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled: isDisabled, busy: loading }}
        style={({ pressed }) => [
          styles.primaryBtn,
          pressed && !isDisabled && styles.pressedBtn,
          isDisabled && styles.disabledBtn,
          style,
        ]}
      >
        {loading ? (
          <ActivityIndicator size="small" color="#FFFFFF" />
        ) : icon ? (
          <Ionicons
            name={icon}
            size={19}
            color="#FFFFFF"
            importantForAccessibility="no"
            accessible={false}
          />
        ) : null}
        <Text style={styles.primaryBtnText}>{label}</Text>
      </Pressable>
    );
}

export function SecondaryButton({
  label,
  icon,
  onPress,
  loading = false,
  disabled = false,
  style,
}: ButtonProps) {
  const isDisabled = disabled || loading;
  return (
    <Pressable
      onPress={onPress}
      disabled={isDisabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      style={({ pressed }) => [
        styles.secondaryBtn,
        pressed && !isDisabled && styles.pressedSecondary,
        isDisabled && styles.disabledBtn,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={COLORS.primary} />
      ) : icon ? (
        <Ionicons
          name={icon}
          size={17}
          color={COLORS.primaryDark}
          importantForAccessibility="no"
          accessible={false}
        />
      ) : null}
      <Text style={styles.secondaryBtnText}>{label}</Text>
    </Pressable>
  );
}

interface MetricTileProps {
  label: string;
  value: string | null;
  unit?: string;
}

export function MetricTile({ label, value, unit }: MetricTileProps) {
  const isMissing = value === null || value === undefined;
  const isZero = value === '0' || value === '0.0';
  const displayValue =
    !isMissing && /^-?\d+(?:\.\d+)?$/.test(value) ? value.replace('.', ',') : value;

  return (
    <View style={[styles.metricTile, isMissing && styles.metricTileMissing]}>
      <Text style={styles.metricLabel} numberOfLines={1}>
        {label}
      </Text>
      {isMissing ? (
        <View style={styles.metricMissingRow}>
          <Ionicons name="help-circle-outline" size={15} color={COLORS.infoText} />
          <Text style={styles.metricMissingText}>Chưa công bố</Text>
        </View>
      ) : (
        <View style={styles.metricValueRow}>
          <Text style={[styles.metricValue, TABULAR_NUMS]}>
            {displayValue}
            {unit ? ` ${unit}` : ''}
          </Text>
          {isZero ? (
            <View style={styles.zeroBadge}>
              <Text style={styles.zeroBadgeText}>= 0 xác thực</Text>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

interface EmptyStateCardProps {
  icon: IoniconName;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
}

export function EmptyStateCard({
  icon,
  title,
  description,
  actionLabel,
  onAction,
}: EmptyStateCardProps) {
  return (
    <SurfaceCard style={styles.emptyCard}>
      <View style={styles.emptyIconCircle}>
        <Ionicons name={icon} size={34} color={COLORS.primary} />
      </View>
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text style={styles.emptyDesc}>{description}</Text>
      {actionLabel && onAction ? (
        <PrimaryButton
          label={actionLabel}
          icon="scan-outline"
          onPress={onAction}
          style={{ marginTop: 8, width: '100%' }}
        />
      ) : null}
    </SurfaceCard>
  );
}

export type ToastTone = 'success' | 'warning' | 'info' | 'danger';

export interface ToastData {
  id: number;
  tone: ToastTone;
  title: string;
  message: string;
}

const TOAST_STYLES: Record<ToastTone, { bg: string; border: string; iconBg: string; icon: IoniconName; text: string }> = {
  success: {
    bg: '#064E3B',
    border: '#10B981',
    iconBg: '#10B981',
    icon: 'checkmark',
    text: '#FFFFFF',
  },
  warning: {
    bg: '#78350F',
    border: '#F59E0B',
    iconBg: '#F59E0B',
    icon: 'alert',
    text: '#FFFFFF',
  },
  info: {
    bg: '#0C4A6E',
    border: '#38BDF8',
    iconBg: '#0284C7',
    icon: 'information',
    text: '#FFFFFF',
  },
  danger: {
    bg: '#7F1D1D',
    border: '#F87171',
    iconBg: '#DC2626',
    icon: 'close',
    text: '#FFFFFF',
  },
};

export function FeedbackToast({
  toast,
  onDismiss,
}: {
  toast: ToastData | null;
  onDismiss: () => void;
}) {
  const insets = useSafeAreaInsets();
  const translateY = useRef(new Animated.Value(-24)).current;
  const opacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!toast) {
      return;
    }
    translateY.setValue(-24);
    opacity.setValue(0);
    Animated.parallel([
      Animated.spring(translateY, {
        toValue: 0,
        useNativeDriver: true,
        speed: 18,
        bounciness: 6,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: 180,
        useNativeDriver: true,
      }),
    ]).start();
  }, [toast, translateY, opacity]);

  if (!toast) {
    return null;
  }

  const palette = TOAST_STYLES[toast.tone];

  return (
    <Animated.View
      pointerEvents="box-none"
      style={[
        styles.toastWrap,
        {
          top: Math.max(insets.top, 12) + 8,
          opacity,
          transform: [{ translateY }],
        },
      ]}
    >
      <Pressable
        onPress={onDismiss}
        accessibilityRole="button"
        accessibilityLabel={`${toast.title}. Chạm để đóng thông báo`}
        style={[
          styles.toastBanner,
          { backgroundColor: palette.bg, borderColor: palette.border },
        ]}
      >
        <View style={[styles.toastIconCircle, { backgroundColor: palette.iconBg }]}>
          <Ionicons name={palette.icon} size={18} color="#FFFFFF" />
        </View>
        <View style={styles.toastTextCol}>
          <Text style={[styles.toastTitle, { color: palette.text }]} numberOfLines={1}>
            {toast.title}
          </Text>
          <Text style={[styles.toastMessage, { color: '#E2E8F0' }]} numberOfLines={2}>
            {toast.message}
          </Text>
        </View>
        <Ionicons name="close" size={18} color="#CBD5E1" />
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  headerContainer: {
    backgroundColor: COLORS.card,
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  brandMark: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: COLORS.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTextWrap: {
    flex: 1,
    gap: 2,
  },
  headerTitle: {
    fontSize: 22,
    fontWeight: '800',
    color: COLORS.text,
    letterSpacing: -0.3,
  },
  headerSubtitle: {
    fontSize: 13.5,
    color: COLORS.textSecondary,
    fontWeight: '500',
  },
  headerRight: {
    flexShrink: 0,
  },
  card: {
    backgroundColor: COLORS.card,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    ...cardShadow,
  },
  cardPadded: {
    padding: 16,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 10,
  },
  sectionLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  sectionTitleText: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  sectionRightText: {
    fontSize: 13,
    color: COLORS.textMuted,
    fontWeight: '600',
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    maxWidth: '100%',
    gap: 6,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  pillCompact: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    gap: 4,
  },
  pillMultiline: {
    alignItems: 'flex-start',
    borderRadius: RADIUS.md,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  pillText: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 18,
  },
  pillTextCompact: {
    fontSize: 12,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 50,
    backgroundColor: COLORS.primary,
    borderRadius: RADIUS.md,
    paddingVertical: 13,
    paddingHorizontal: 18,
  },
  pressedBtn: {
    backgroundColor: COLORS.primaryDark,
    opacity: 0.94,
  },
  disabledBtn: {
    opacity: 0.55,
  },
  primaryBtnText: {
    color: '#FFFFFF',
    fontSize: 15.5,
    fontWeight: '700',
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    minHeight: 48,
    backgroundColor: COLORS.primarySoft,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    paddingVertical: 11,
    paddingHorizontal: 14,
  },
  pressedSecondary: {
    backgroundColor: COLORS.primaryLight,
  },
  secondaryBtnText: {
    color: COLORS.primaryDark,
    fontSize: 14,
    fontWeight: '700',
  },
  metricTile: {
    width: '48%',
    backgroundColor: COLORS.subtleSurface,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 13,
    gap: 5,
  },
  metricTileMissing: {
    backgroundColor: COLORS.infoBg,
    borderColor: COLORS.infoBorder,
    borderStyle: 'dashed',
  },
  metricLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: COLORS.textSecondary,
  },
  metricValueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  metricValue: {
    fontSize: 19,
    fontWeight: '800',
    color: COLORS.text,
  },
  zeroBadge: {
    backgroundColor: COLORS.successBg,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  zeroBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: COLORS.successText,
  },
  metricMissingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  metricMissingText: {
    fontSize: 14,
    fontWeight: '700',
    color: COLORS.infoText,
  },
  emptyCard: {
    alignItems: 'center',
    paddingVertical: 30,
    paddingHorizontal: 22,
    gap: 12,
  },
  emptyIconCircle: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: COLORS.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: COLORS.text,
    textAlign: 'center',
  },
  emptyDesc: {
    fontSize: 15,
    color: COLORS.textSecondary,
    textAlign: 'center',
    lineHeight: 22,
  },

  toastWrap: {
    position: 'absolute',
    left: 14,
    right: 14,
    zIndex: 100,
  },
  toastBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    ...floatingShadow,
  },
  toastIconCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toastTextCol: { flex: 1, gap: 2 },
  toastTitle: { fontSize: 15, fontWeight: '800' },
  toastMessage: { fontSize: 13.5, fontWeight: '500', lineHeight: 18 },
});
