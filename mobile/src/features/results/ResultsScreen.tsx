import { Ionicons } from '@expo/vector-icons';
import { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import Decimal from 'decimal.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { RootTabParamList } from '../../app/AppNavigator';
import {
  EvaluationLevel,
  FamilyProfileSnapshot,
  FieldVerificationStatus,
  ProfileEvaluationOutcome,
} from '../../app/contracts';
import { ModuleRegistry } from '../../app/moduleRegistry';
import { useScanSession } from '../../app/ScanSessionContext';
import { evaluateSingleProfile } from '../../domain';
import { resolveProfileExplanation } from '../../knowledge';
import {
  EmptyStateCard,
  MetricTile,
  ScreenHeader,
  SectionTitle,
  StatusPill,
  SurfaceCard,
} from '../../ui/components';
import { getProductVisualFallback, resolveProductImage } from '../../ui/productImages';
import {
  formatAllergenChipText,
  formatCalculationVi,
  formatDisplayBarcode,
  formatEvidenceRefListVi,
  formatMissingFieldVi,
  formatProfileFocusTags,
  formatProvenanceVi,
  resolveCatalogBadgeToken,
} from '../../ui/formatters';
import { computeConsumptionAllowance } from '../../domain/consumptionAllowance';
import {
  buildDailyProgressSummary,
  computeDailyLogPlan,
  getLocalDateString,
} from '../../profile/dailyIntakeHelper';
import { toUserFriendlyStorageError } from '../../ui/userFriendlyErrors';
import { FamilyEvaluationController, isOutcomeFresh } from './familyEvaluationController';
import {
  buildUnitMatchQuickPortions,
  getProductAwarePresets,
  resolveSmartDefaultPortionForProduct,
} from './portionQuickActions';
import { planLabelCapture } from '../ocr/capturePlanner';
import { normalizeIngredientsAndAdditives } from '../ocr/labelNormalizer';
import { ManualLabelEntryModal } from '../ocr/ManualLabelEntryModal';
import { OcrCaptureModal } from '../ocr/OcrCaptureModal';
import { REGION_LABELS_VI } from '../ocr/ocrThresholds';
import { OcrRegionKind } from '../ocr/ocrTypes';
import {
  COLORS,
  RADIUS,
  SAFETY_TOKENS,
  TABULAR_NUMS,
} from '../../ui/theme';

type Props = BottomTabScreenProps<RootTabParamList, 'Results'>;

const LEVEL_PRIORITY: Record<EvaluationLevel, number> = {
  RED: 0,
  YELLOW: 1,
  INSUFFICIENT_DATA: 2,
  GREEN: 3,
  NOT_EVALUATED: 4,
};

const NUTRIENT_LABELS: Record<string, { label: string; unit: string }> = {
  energy_kcal: { label: 'Năng lượng', unit: 'kcal' },
  sodium_mg: { label: 'Natri (Sodium)', unit: 'mg' },
  carbohydrate_g: { label: 'Carbohydrate', unit: 'g' },
  total_sugars_g: { label: 'Đường tổng số', unit: 'g' },
  protein_g: { label: 'Chất đạm', unit: 'g' },
  fat_g: { label: 'Chất béo', unit: 'g' },
  saturated_fat_g: { label: 'Chất béo bão hòa', unit: 'g' },
  cholesterol_mg: { label: 'Cholesterol', unit: 'mg' },
  fiber_mg: { label: 'Chất xơ', unit: 'mg' },
  potassium_mg: { label: 'Kali', unit: 'mg' },
  phosphorus_mg: { label: 'Phốt pho', unit: 'mg' },
  calcium_mg: { label: 'Canxi', unit: 'mg' },
  magnesium_mg: { label: 'Magiê', unit: 'mg' },
  zinc_mcg: { label: 'Kẽm', unit: 'mcg' },
  vitamin_a_iu: { label: 'Vitamin A', unit: 'IU' },
  vitamin_d3_iu: { label: 'Vitamin D3', unit: 'IU' },
  vitamin_b6_mcg: { label: 'Vitamin B6', unit: 'mcg' },
  vitamin_b9_mcg: { label: 'Vitamin B9', unit: 'mcg' },
  vitamin_b12_mcg: { label: 'Vitamin B12', unit: 'mcg' },
};

const FIELD_STATUS_META: Record<
  FieldVerificationStatus,
  { label: string; bg: string; border: string; text: string; icon: 'checkmark-circle' | 'git-compare-outline' | 'alert-circle' | 'close-circle' | 'help-circle' }
> = {
  verified_catalog: {
    label: 'Từ kho đã duyệt',
    bg: COLORS.successBg,
    border: COLORS.successBorder,
    text: COLORS.successText,
    icon: 'checkmark-circle',
  },
  verified_label: {
    label: 'Từ nhãn chụp',
    bg: COLORS.primarySoft,
    border: '#BCE3DC',
    text: COLORS.primaryDark,
    icon: 'checkmark-circle',
  },
  reconciled: {
    label: 'Đã đối soát',
    bg: COLORS.successBg,
    border: COLORS.successBorder,
    text: COLORS.successText,
    icon: 'git-compare-outline',
  },
  needs_verification: {
    label: 'Cần kiểm tra',
    bg: COLORS.warningBg,
    border: COLORS.warningBorder,
    text: COLORS.warningText,
    icon: 'alert-circle',
  },
  conflicting: {
    label: 'Mâu thuẫn nhãn',
    bg: COLORS.dangerBg,
    border: COLORS.dangerBorder,
    text: COLORS.dangerText,
    icon: 'close-circle',
  },
  missing: {
    label: 'Còn thiếu',
    bg: COLORS.neutralBg,
    border: COLORS.neutralBorder,
    text: COLORS.neutralText,
    icon: 'help-circle',
  },
};

export function ResultsScreen({ navigation }: Props) {
  const {
    session,
    setSession,
    ocrEvidence,
    reconciledEvidence,
    addOcrEvidence,
    clearOcrEvidence,
    showToast,
  } = useScanSession();
  const [profiles, setProfiles] = useState<FamilyProfileSnapshot[]>([]);
  const [profileUnlockError, setProfileUnlockError] = useState<string | null>(null);
  const [expandedProfiles, setExpandedProfiles] = useState<Record<string, boolean>>({});
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [autoAdaptedLabels, setAutoAdaptedLabels] = useState<Record<string, string>>({});
  const [customPortionOpen, setCustomPortionOpen] = useState<Record<string, boolean>>({});
  const [dailyOpen, setDailyOpen] = useState<Record<string, boolean>>({});
  const [customPortionDrafts, setCustomPortionDrafts] = useState<Record<string, string>>({});
  const [customUnitDrafts, setCustomUnitDrafts] = useState<Record<string, 'g' | 'mL'>>({});
  const [dailyConfirmedDrafts, setDailyConfirmedDrafts] = useState<Record<string, string>>({});
  const [loggedTodayByProfile, setLoggedTodayByProfile] = useState<Record<string, boolean>>({});
  const [loggingDailyByProfile, setLoggingDailyByProfile] = useState<Record<string, boolean>>({});
  const [rawOutcomes, setRawOutcomes] = useState<ProfileEvaluationOutcome[]>([]);
  const [highlightedProfileId, setHighlightedProfileId] = useState<string | null>(null);
  const [photoModalVisible, setPhotoModalVisible] = useState(false);
  const [captureVisible, setCaptureVisible] = useState(false);
  const [manualModalVisible, setManualModalVisible] = useState(false);
  const [captureRegion, setCaptureRegion] = useState<OcrRegionKind>('nutrition');

  const scrollRef = useRef<ScrollView | null>(null);
  const sectionBlockYRef = useRef<number>(0);
  const memberCardYRef = useRef<Record<string, number>>({});
  const cycleIndexRef = useRef<Record<string, number>>({});
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const evalControllerRef = useRef(new FamilyEvaluationController());

  useEffect(() => {
    let mounted = true;
    const fetchProfilesForToday = () => {
      const today = getLocalDateString();
      return ModuleRegistry.profiles.getEvaluationSnapshots
        ? ModuleRegistry.profiles.getEvaluationSnapshots({ localDate: today })
        : ModuleRegistry.profiles.listProfiles();
    };
    const loadInitial = () => {
      fetchProfilesForToday()
        .then((loadedProfiles) => {
          if (mounted) {
            setProfiles(loadedProfiles);
            setProfileUnlockError(null);
          }
        })
        .catch((err) => {
          if (mounted) {
            setProfiles([]);
            setProfileUnlockError(toUserFriendlyStorageError(err));
          }
        });
    };
    loadInitial();
    const unsubscribe = ModuleRegistry.profiles.subscribe?.(() => {
      fetchProfilesForToday()
        .then((loadedProfiles) => {
          if (mounted) {
            setProfiles(loadedProfiles);
            setProfileUnlockError(null);
          }
        })
        .catch((err) => {
          if (mounted) {
            setProfiles([]);
            setProfileUnlockError(toUserFriendlyStorageError(err));
          }
        });
    });
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    memberCardYRef.current = {};
    cycleIndexRef.current = {};
    setExpandedProfiles({});
    setDetailsExpanded(false);
    setAutoAdaptedLabels({});
    setCustomPortionOpen({});
    setDailyOpen({});
    setCustomPortionDrafts({});
    setCustomUnitDrafts({});
    setDailyConfirmedDrafts({});
    setLoggedTodayByProfile({});
    setLoggingDailyByProfile({});
    setHighlightedProfileId(null);
    setPhotoModalVisible(false);
    setCaptureVisible(false);
    setManualModalVisible(false);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [session?.scan_id]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const profileById = useMemo(
    () => new Map(profiles.map((p) => [p.id, p])),
    [profiles],
  );
  const conflictingById = useMemo(
    () => new Map(profiles.map((p) => [p.id, p.conflicting_fields ?? []])),
    [profiles],
  );
  const lookup = session?.lookup ?? null;
  const catalogProduct = lookup?.product ?? null;
  const product = reconciledEvidence?.effective_product ?? catalogProduct;
  const capturePlan = useMemo(
    () => planLabelCapture({ lookup, profiles, reconciled: reconciledEvidence }),
    [lookup, profiles, reconciledEvidence],
  );
  const catalogBadgeToken = useMemo(
    () => (lookup ? resolveCatalogBadgeToken(lookup, capturePlan.needs_ocr) : null),
    [lookup, capturePlan.needs_ocr],
  );
  const displayBarcode = useMemo(
    () => formatDisplayBarcode(session?.rawCode, product?.gtin13, session?.gtin14),
    [session?.rawCode, product?.gtin13, session?.gtin14],
  );
  const displayAdditives = useMemo(() => {
    if (reconciledEvidence && reconciledEvidence.additives.length > 0) {
      return reconciledEvidence.additives;
    }
    if (product?.ingredients) {
      return normalizeIngredientsAndAdditives(product.ingredients).additives;
    }
    return [];
  }, [reconciledEvidence, product?.ingredients]);
  const productImage = useMemo(() => resolveProductImage(catalogProduct ?? product), [catalogProduct, product]);
  const visualFallback = useMemo(
    () => (product ? getProductVisualFallback(product) : null),
    [product],
  );

  useEffect(() => {
    if (!session) {
      evalControllerRef.current.syncProfiles([]);
      setRawOutcomes([]);
      return undefined;
    }

    let active = true;
    const ctrl = evalControllerRef.current;
    ctrl.syncProfiles(profiles);
    setRawOutcomes((prev) => {
      const snap = ctrl.getActiveSnapshot();
      return snap ? prev.filter((o) => isOutcomeFresh(o, snap)) : prev;
    });

    const activeRulesRelease =
      ModuleRegistry.knowledge.getActivePackage?.()?.rules_version ?? 'medical-ref-v1';

    const smartDefault = resolveSmartDefaultPortionForProduct(product);
    const autoOverrides: Record<string, { amount: string; unit: string }> = {};
    const autoSources: Record<string, 'user' | 'label' | 'profile_default'> = {};
    const adaptedMap: Record<string, string> = {};
    if (product && smartDefault) {
      const basisUnit = product.measure_basis.unit.toLowerCase();
      for (const prof of profiles) {
        const profUnit = prof.portion?.unit?.toLowerCase();
        if (
          !prof.portion ||
          (!product.density &&
            (profUnit === 'g' || profUnit === 'ml') &&
            profUnit !== basisUnit)
        ) {
          autoOverrides[prof.id] = {
            amount: smartDefault.amount,
            unit: smartDefault.unit,
          };
          autoSources[prof.id] = 'label';
          adaptedMap[prof.id] = smartDefault.labelVi;
        }
      }
    }
    setAutoAdaptedLabels(adaptedMap);

    ctrl
      .evaluateFamilyAsync(
        {
          scan_id: session.scan_id,
          product,
          profiles,
          reconciled: reconciledEvidence,
          rules_release: activeRulesRelease,
          initialPortionOverrides: autoOverrides,
          initialPortionSources: autoSources,
        },
        (p, profs, opts) =>
          ModuleRegistry.evaluator.evaluateFamily(p, profs, {
            ...opts,
            scanId: session.scan_id,
            rulesRelease: activeRulesRelease,
          }),
      )
      .then((res) => {
        if (active && res.accepted) {
          setRawOutcomes(res.outcomes);
        }
      });

    return () => {
      active = false;
    };
  }, [
    session?.scan_id,
    product?.id,
    product?.revision,
    reconciledEvidence,
    profiles,
  ]);

  const sortedOutcomes: ProfileEvaluationOutcome[] = useMemo(() => {
    if (!session) {
      return [];
    }
    const snap = evalControllerRef.current.getActiveSnapshot();
    const freshOnly = snap
      ? rawOutcomes.filter((o) => isOutcomeFresh(o, snap))
      : rawOutcomes;
    return [...freshOnly].sort((a, b) => LEVEL_PRIORITY[a.level] - LEVEL_PRIORITY[b.level]);
  }, [session, rawOutcomes]);

  const handleApplyMemberPortion = (profileId: string, rawAmount: string, unit: string) => {
    const cleaned = rawAmount.trim().replace(',', '.');
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num <= 0) {
      showToast('warning', 'Khẩu phần chưa hợp lệ', 'Hãy nhập số lớn hơn 0 (ví dụ: 30 hoặc 37,51).');
      return;
    }
    const nextOutcomes = evalControllerRef.current.updateMemberPortion(
      profileId,
      { amount: cleaned, unit },
      (p, prof, opts) =>
        ModuleRegistry.evaluator.evaluateFamily(p, [prof], opts)[0] ??
        evaluateSingleProfile(p, prof, opts),
    );
    setAutoAdaptedLabels((prev) => {
      if (!prev[profileId]) return prev;
      const next = { ...prev };
      delete next[profileId];
      return next;
    });
    setRawOutcomes(nextOutcomes);
  };

  const handleApplyMemberDaily = async (profileId: string, rawAmount: string) => {
    const cleaned = rawAmount.trim().replace(',', '.');
    if (!cleaned) {
      const nextOutcomes = evalControllerRef.current.updateMemberDailyConfirmed(
        profileId,
        null,
        'mg',
        false,
        (p, prof, opts) =>
          ModuleRegistry.evaluator.evaluateFamily(p, [prof], opts)[0] ??
          evaluateSingleProfile(p, prof, opts),
      );
      setRawOutcomes(nextOutcomes);
      setLoggedTodayByProfile((prev) => ({ ...prev, [profileId]: false }));
      return;
    }
    const num = Number(cleaned);
    if (!Number.isFinite(num) || num < 0) {
      showToast('warning', 'Tổng ngày chưa hợp lệ', 'Hãy nhập lượng đã dùng >= 0 mg.');
      return;
    }
    if (num > 0 && ModuleRegistry.profiles.addDailyConfirmation) {
      try {
        await ModuleRegistry.profiles.addDailyConfirmation(profileId, {
          local_date: getLocalDateString(),
          metric: 'sodium_mg',
          amount: cleaned,
          unit: 'mg',
          scope: 'day',
          includes_current_portion: false,
          note: product?.name,
        });
      } catch (err) {
        showToast('warning', 'Chưa lưu được tổng ngày', toUserFriendlyStorageError(err));
      }
    }
    const nextOutcomes = evalControllerRef.current.updateMemberDailyConfirmed(
      profileId,
      cleaned,
      'mg',
      false,
      (p, prof, opts) =>
        ModuleRegistry.evaluator.evaluateFamily(p, [prof], opts)[0] ??
        evaluateSingleProfile(p, prof, opts),
    );
    setRawOutcomes(nextOutcomes);
    setLoggedTodayByProfile((prev) => ({ ...prev, [profileId]: false }));
  };

  const handleLogConsumedPortion = async (outcome: ProfileEvaluationOutcome) => {
    const profileId = outcome.profile_id;
    const memberProfile = profileById.get(profileId);
    if (!memberProfile || !product || loggingDailyByProfile[profileId]) {
      return;
    }

    const plan = computeDailyLogPlan({
      product: catalogProduct ?? product,
      reconciled: reconciledEvidence,
      profile: memberProfile,
      portion: outcome.portion,
      existingConfirmations: memberProfile.daily_confirmations ?? [],
      dailyProjection: outcome.daily_projection,
      localDate: getLocalDateString(),
    });

    const actionable = plan.filter((entry) => {
      try {
        return new Decimal(entry.portionAmount).gt(0) && new Decimal(entry.nextTotalAmount).gt(0);
      } catch {
        return false;
      }
    });

    if (actionable.length === 0) {
      showToast(
        'info',
        'Không có lượng cần cộng thêm',
        'Khẩu phần này không bổ sung thêm dưỡng chất cần cộng dồn hôm nay.',
      );
      return;
    }

    setLoggingDailyByProfile((prev) => ({ ...prev, [profileId]: true }));
    try {
      const today = getLocalDateString();
      if (ModuleRegistry.profiles.addDailyConfirmation) {
        for (const item of actionable) {
          await ModuleRegistry.profiles.addDailyConfirmation(profileId, {
            local_date: today,
            metric: item.metric,
            amount: item.nextTotalAmount,
            unit: item.unit,
            scope: 'day',
            // Store includes_current_portion=false so future scans add their own portion on top.
            includes_current_portion: false,
            note: product.name,
          });
        }
      }

      const primary = actionable.find((entry) => entry.metric === 'sodium_mg') ?? actionable[0];
      const nextOutcomes = evalControllerRef.current.updateMemberDailyConfirmed(
        profileId,
        primary.nextTotalAmount,
        primary.unit,
        true,
        (p, prof, opts) =>
          ModuleRegistry.evaluator.evaluateFamily(p, [prof], opts)[0] ??
          evaluateSingleProfile(p, prof, opts),
      );
      setRawOutcomes(nextOutcomes);
      setDailyConfirmedDrafts((prev) => ({
        ...prev,
        [profileId]: primary.nextTotalAmount.replace('.', ','),
      }));
      setLoggedTodayByProfile((prev) => ({ ...prev, [profileId]: true }));
      showToast(
        'success',
        'Đã ghi nhận vào hôm nay',
        `Đã cộng +${primary.portionAmount.replace('.', ',')} ${primary.unit} ${primary.labelVi} cho ${outcome.display_name}.`,
      );
    } catch (err) {
      showToast('danger', 'Chưa ghi nhận được', toUserFriendlyStorageError(err));
    } finally {
      setLoggingDailyByProfile((prev) => ({ ...prev, [profileId]: false }));
    }
  };

  const levelCounts = useMemo(() => {
    const counts: Record<EvaluationLevel, number> = {
      RED: 0,
      YELLOW: 0,
      INSUFFICIENT_DATA: 0,
      GREEN: 0,
      NOT_EVALUATED: 0,
    };
    for (const o of sortedOutcomes) {
      counts[o.level] += 1;
    }
    return counts;
  }, [sortedOutcomes]);

  const verdictSummary = useMemo((): {
    tone: (typeof SAFETY_TOKENS)[EvaluationLevel];
    text: string;
    targetLevel: EvaluationLevel | null;
  } => {
    if (levelCounts.RED > 0) {
      return {
        tone: SAFETY_TOKENS.RED,
        text: `Có ${levelCounts.RED} thành viên có rủi ro cao — nhấn để xem chi tiết`,
        targetLevel: 'RED',
      };
    }
    if (levelCounts.YELLOW > 0) {
      return {
        tone: SAFETY_TOKENS.YELLOW,
        text: `Có ${levelCounts.YELLOW} thành viên cần lưu ý — nhấn để xem chi tiết`,
        targetLevel: 'YELLOW',
      };
    }
    if (levelCounts.INSUFFICIENT_DATA > 0) {
      return {
        tone: SAFETY_TOKENS.INSUFFICIENT_DATA,
        text: `Có ${levelCounts.INSUFFICIENT_DATA} thành viên cần bổ sung dữ liệu — nhấn để xem`,
        targetLevel: 'INSUFFICIENT_DATA',
      };
    }
    if (levelCounts.GREEN > 0) {
      return {
        tone: SAFETY_TOKENS.GREEN,
        text: 'Chưa phát hiện cảnh báo nào trong phạm vi đã kiểm tra cho gia đình',
        targetLevel: null,
      };
    }
    return {
      tone: SAFETY_TOKENS.NOT_EVALUATED,
      text: 'Chưa có thành viên nào khai báo yếu tố theo dõi',
      targetLevel: null,
    };
  }, [levelCounts]);

  const toggleExpand = (profileId: string) => {
    setExpandedProfiles((prev) => ({ ...prev, [profileId]: !prev[profileId] }));
  };

  const scrollToMemberByLevel = (level: EvaluationLevel) => {
    const matching = sortedOutcomes.filter((o) => o.level === level);
    if (matching.length === 0) {
      return;
    }
    const prevIdx = cycleIndexRef.current[level] ?? 0;
    const target = matching[prevIdx % matching.length];
    cycleIndexRef.current[level] = (prevIdx + 1) % matching.length;

    const cardRelY = memberCardYRef.current[target.profile_id];
    const targetY = Math.max(0, sectionBlockYRef.current + (cardRelY ?? 0) - 12);

    setExpandedProfiles((prev) => ({ ...prev, [target.profile_id]: true }));
    setHighlightedProfileId(target.profile_id);

    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedProfileId(null);
      highlightTimerRef.current = null;
    }, 1800);

    scrollRef.current?.scrollTo({ y: targetY, animated: true });
  };

  const handleQuickRescan = () => {
    setSession(null);
    navigation.navigate('Scan');
  };

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Kết quả gia đình"
        subtitle={
          session
            ? `Đánh giá cho ${profiles.length} thành viên`
            : 'Chưa có sản phẩm đang chọn'
        }
        rightSlot={
          session ? (
            <Pressable
              style={({ pressed }) => [styles.rescanHeaderBtn, pressed && { opacity: 0.85 }]}
              onPress={handleQuickRescan}
            >
              <Ionicons name="scan-outline" size={15} color={COLORS.primaryDark} />
              <Text style={styles.rescanHeaderText}>Quét mới</Text>
            </Pressable>
          ) : undefined
        }
      />

      <ScrollView
        ref={scrollRef}
        style={styles.scroll}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {profileUnlockError ? (
          <SurfaceCard
            style={{
              backgroundColor: COLORS.dangerBg,
              borderColor: COLORS.dangerBorder,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Ionicons name="shield-outline" size={18} color={COLORS.dangerText} />
              <Text style={{ fontSize: 14.5, fontWeight: '800', color: COLORS.dangerText }}>
                Lỗi mở khóa hồ sơ gia đình
              </Text>
            </View>
            <Text style={{ fontSize: 13, color: COLORS.dangerText, lineHeight: 19 }}>
              {profileUnlockError}
            </Text>
          </SurfaceCard>
        ) : null}
        {!session || !lookup ? (
          <EmptyStateCard
            icon="scan-circle-outline"
            title="Chưa có sản phẩm nào được quét"
            description="Hãy quét mã vạch, nhập mã số hoặc tìm theo tên sản phẩm từ tab Quét để xem đánh giá cho từng thành viên gia đình."
            actionLabel="Đi tới tab Quét"
            onAction={() => navigation.navigate('Scan')}
          />
        ) : (
          <>
            {/* Compact Hero Product Summary Card */}
            <SurfaceCard style={styles.heroCard}>
              <View style={styles.heroTopRow}>
                {catalogBadgeToken ? (
                  <StatusPill
                    compact
                    icon={catalogBadgeToken.icon}
                    label={catalogBadgeToken.label}
                    bg={catalogBadgeToken.bg}
                    border={catalogBadgeToken.border}
                    textColor={catalogBadgeToken.text}
                  />
                ) : null}
                <Text style={[styles.heroMetaInline, TABULAR_NUMS]} numberOfLines={1}>
                  {lookup.source_mode === 'cache'
                    ? lookup.cache_state === 'cache_expired'
                      ? `Thông tin cũ · Mã ${displayBarcode}`
                      : `Lưu trên máy · Mã ${displayBarcode}`
                    : `Mã ${displayBarcode}`}
                </Text>
              </View>

              {/* Product Image Showcase + Title */}
              {product ? (
                <View style={styles.productShowcaseRow}>
                  {productImage ? (
                    <Pressable
                      onPress={() => setPhotoModalVisible(true)}
                      style={({ pressed }) => [
                        styles.productPhotoFrame,
                        pressed && { opacity: 0.9 },
                      ]}
                      accessibilityLabel="Xem ảnh sản phẩm phóng to"
                    >
                      <Image
                        source={productImage}
                        style={styles.productPhoto}
                        resizeMode="cover"
                      />
                      <View style={styles.zoomBadge}>
                        <Ionicons name="expand-outline" size={12} color="#FFFFFF" />
                      </View>
                    </Pressable>
                  ) : visualFallback ? (
                    <View
                      style={[
                        styles.productFallbackFrame,
                        {
                          backgroundColor: visualFallback.bg,
                          borderColor: visualFallback.border,
                        },
                      ]}
                    >
                      <Ionicons
                        name={visualFallback.icon}
                        size={28}
                        color={visualFallback.tint}
                      />
                      <Text
                        style={[styles.fallbackCategoryText, { color: visualFallback.tint }]}
                        numberOfLines={1}
                      >
                        {visualFallback.categoryLabel}
                      </Text>
                    </View>
                  ) : null}

                  <View style={styles.productInfoCol}>
                    <Text style={styles.productTitle} numberOfLines={3}>
                      {product.name}
                    </Text>
                    <Text style={styles.productBrandSub} numberOfLines={1}>
                      {product.brand} · {product.pack}
                    </Text>
                  </View>
                </View>
              ) : (
                <>
                  <Text style={styles.productTitle}>
                    {lookup.status === 'network_error'
                      ? 'Không có kết nối mạng'
                      : lookup.status === 'ambiguous'
                        ? 'Cần chọn đúng biến thể sản phẩm'
                        : 'Sản phẩm chưa có trong kho'}
                  </Text>
                  <Text style={styles.notFoundDesc}>
                    {lookup.status === 'network_error'
                      ? lookup.network_error?.message ??
                        'Thiết bị đang ngoại tuyến và sản phẩm này chưa có trên máy. Hãy quay lại tab Quét để thử lại khi có mạng.'
                      : lookup.status === 'ambiguous'
                        ? `Mã ${displayBarcode} có ${lookup.candidates.length} loại sản phẩm. Vui lòng quay lại tab Quét để chọn đúng loại.`
                        : `Sản phẩm có mã ${displayBarcode} chưa có trong hệ thống. Bạn có thể chụp trực tiếp bảng thành phần và dinh dưỡng trên bao bì để kiểm tra ngay.`}
                  </Text>
                  {lookup.status === 'not_found' ? (
                    <View style={{ gap: 8, marginTop: 4 }}>
                      <Pressable
                        onPress={() => {
                          setCaptureRegion('nutrition');
                          setCaptureVisible(true);
                        }}
                        style={({ pressed }) => [styles.captureCta, pressed && { opacity: 0.88 }]}
                      >
                        <Ionicons name="camera" size={18} color="#FFFFFF" />
                        <Text style={styles.captureCtaText}>Chụp nhãn bao bì ngay</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => setManualModalVisible(true)}
                        style={({ pressed }) => [styles.manualCta, pressed && { opacity: 0.88 }]}
                      >
                        <Ionicons name="create-outline" size={17} color={COLORS.primaryDeep} />
                        <Text style={styles.manualCtaText}>Nhập nhanh thông số trên nhãn</Text>
                      </Pressable>
                    </View>
                  ) : null}
                </>
              )}

              {product?.provenance === 'openfoodfacts-live' &&
              !(reconciledEvidence && reconciledEvidence.accepted_image_ids.length > 0) ? (
                <View style={styles.communityBanner}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={styles.communityBannerTitle}>
                      Dữ liệu tham khảo từ cộng đồng quốc tế
                    </Text>
                    <Text style={styles.communityBannerSub}>
                      Hãy đối chiếu nhanh với bao bì trên tay bạn để kết quả chính xác nhất.
                    </Text>
                  </View>
                  <Pressable
                    style={styles.communityBannerBtn}
                    onPress={() => setManualModalVisible(true)}
                  >
                    <Text style={styles.communityBannerBtnText}>Đối chiếu / Sửa</Text>
                  </Pressable>
                </View>
              ) : null}

              {/* Family Verdict Callout (tap to jump to first matching risky member) */}
              <Pressable
                disabled={!verdictSummary.targetLevel}
                onPress={() => {
                  if (verdictSummary.targetLevel) {
                    scrollToMemberByLevel(verdictSummary.targetLevel);
                  }
                }}
                style={({ pressed }) => [
                  styles.verdictBox,
                  {
                    backgroundColor: verdictSummary.tone.bg,
                    borderColor: verdictSummary.tone.border,
                  },
                  pressed && verdictSummary.targetLevel && { opacity: 0.85 },
                ]}
              >
                <Ionicons
                  name={verdictSummary.tone.icon}
                  size={18}
                  color={verdictSummary.tone.text}
                />
                <Text style={[styles.verdictText, { color: verdictSummary.tone.text }]}>
                  {verdictSummary.text}
                </Text>
                {verdictSummary.targetLevel ? (
                  <Ionicons
                    name="arrow-down-circle"
                    size={19}
                    color={verdictSummary.tone.text}
                  />
                ) : null}
              </Pressable>
            </SurfaceCard>

            {/* Rejected Package / Split-Turn Guard Banner (FR-07, TC-03) */}
            {reconciledEvidence && reconciledEvidence.rejected_captures.length > 0 ? (
              <View style={styles.splitTurnBanner}>
                <View style={styles.bannerHeaderRow}>
                  <View style={[styles.bannerIconBadge, { backgroundColor: '#FEE2E2' }]}>
                    <Ionicons name="alert-circle" size={19} color={COLORS.dangerText} />
                  </View>
                  <Text style={styles.splitTurnTitle}>
                    Ảnh không thuộc bao bì hiện tại — Cần tách lượt quét
                  </Text>
                </View>
                {reconciledEvidence.rejected_captures.map((rej) => (
                  <Text key={rej.image_id} style={styles.splitTurnDesc}>
                    • {rej.reason_vi}
                  </Text>
                ))}
                <Pressable
                  onPress={handleQuickRescan}
                  style={({ pressed }) => [styles.splitTurnBtn, pressed && { opacity: 0.88 }]}
                >
                  <Ionicons name="scan-outline" size={17} color="#FFFFFF" />
                  <Text style={styles.captureCtaText}>Tách sang lượt quét mới</Text>
                </Pressable>
              </View>
            ) : null}

            {/* New Label / Conflict Difference Callout (TC-04, FR-13) */}
            {reconciledEvidence?.new_label_detected ? (
              <View style={styles.newLabelBanner}>
                <View style={styles.bannerHeaderRow}>
                  <View style={[styles.bannerIconBadge, { backgroundColor: '#E0F2FE' }]}>
                    <Ionicons name="git-compare-outline" size={18} color={COLORS.infoText} />
                  </View>
                  <Text style={styles.newLabelTitle}>
                    Phát hiện thông tin nhãn mới khác bản ghi cũ trong kho
                  </Text>
                </View>
                {Object.values(reconciledEvidence.fields)
                  .filter((f) => f.conflict)
                  .map((f) => (
                    <Text key={f.field_key} style={styles.newLabelDesc}>
                      • {f.conflict?.summary_vi} (Kho cũ: {f.conflict?.catalog_value ?? '—'} → Nhãn chụp:{' '}
                      {f.conflict?.label_value ?? '—'})
                    </Text>
                  ))}
              </View>
            ) : null}

            {/* Family Member Evaluation Cards — placed cleanly above the fold */}
            <View
              style={styles.sectionBlock}
              onLayout={(e) => {
                sectionBlockYRef.current = e.nativeEvent.layout.y;
              }}
            >
              <SectionTitle
                icon="people-outline"
                title="Chi tiết từng thành viên"
                rightText={sortedOutcomes.length > 0 ? 'Chạm để mở' : undefined}
              />

              {profiles.length === 0 ? (
                <SurfaceCard style={styles.emptyFamilyCard}>
                  <Text style={styles.emptyFamilyTitle}>Chưa có hồ sơ thành viên nào</Text>
                  <Text style={styles.emptyFamilyDesc}>
                    Hãy tạo hồ sơ thành viên để ứng dụng đối chiếu dị nguyên và chỉ số dinh dưỡng theo từng người.
                  </Text>
                  <Pressable
                    onPress={() => navigation.navigate('Profiles')}
                    style={({ pressed }) => [styles.captureCta, pressed && { opacity: 0.88 }]}
                  >
                    <Ionicons name="person-add-outline" size={18} color="#FFFFFF" />
                    <Text style={styles.captureCtaText}>Tạo hồ sơ gia đình</Text>
                  </Pressable>
                </SurfaceCard>
              ) : null}

              {sortedOutcomes.map((item) => {
                const tok = SAFETY_TOKENS[item.level];
                const isExpanded = !!expandedProfiles[item.profile_id];
                const isCustomPortionOpen = !!customPortionOpen[item.profile_id];
                const isDailyOpen =
                  !!dailyOpen[item.profile_id] ||
                  item.daily_projection?.projected_if_consumed !== null;
                const isHighlighted = highlightedProfileId === item.profile_id;
                const conflictingFields = conflictingById.get(item.profile_id) ?? [];
                const memberProfile = profileById.get(item.profile_id);
                const focusTags = memberProfile ? formatProfileFocusTags(memberProfile) : [];
                const initial =
                  memberProfile?.avatar_label?.slice(0, 4) ??
                  (item.display_name.replace(/[()]/g, ' ').trim().split(/\s+/)[0]?.slice(0, 3) || 'H');
                const explanation =
                  ModuleRegistry.knowledge.resolveExplanation?.(item) ??
                  resolveProfileExplanation(item, null);
                const portionDraft =
                  customPortionDrafts[item.profile_id] ??
                  (item.portion?.amount ? item.portion.amount.replace('.', ',') : '30');
                const unitDraft: 'g' | 'mL' =
                  customUnitDrafts[item.profile_id] ??
                  (item.portion?.unit === 'mL' ? 'mL' : 'g');
                const dailyDraft =
                  dailyConfirmedDrafts[item.profile_id] ??
                  (item.daily_projection?.consumed_today
                    ? item.daily_projection.consumed_today.replace('.', ',')
                    : '');
                const quantFindings = (item.findings ?? []).filter(
                  (f) => f.threshold && (f.operator === '>' || f.operator === '>=' || f.operator === 'between'),
                );
                const unitFixOptions = item.missing.includes('density')
                  ? buildUnitMatchQuickPortions(product)
                  : [];
                const portionPresets = getProductAwarePresets(product, unitDraft);
                const allowance = computeConsumptionAllowance({
                  product: catalogProduct ?? product,
                  profile: memberProfile,
                  outcome: item,
                });
                const adaptedLabel = autoAdaptedLabels[item.profile_id];
                const dailyPlan = memberProfile
                  ? computeDailyLogPlan({
                      product: catalogProduct ?? product,
                      reconciled: reconciledEvidence,
                      profile: memberProfile,
                      portion: item.portion,
                      existingConfirmations: memberProfile.daily_confirmations ?? [],
                      dailyProjection: item.daily_projection,
                    })
                  : [];
                const dailySummary = buildDailyProgressSummary(item.daily_projection, dailyPlan);
                const hasLoggedToday = Boolean(loggedTodayByProfile[item.profile_id]);
                const isLoggingDaily = Boolean(loggingDailyByProfile[item.profile_id]);
                const rawBarPercent =
                  dailySummary?.projectedPercentOfLimit ??
                  dailySummary?.percentOfLimit ??
                  0;
                const progressFillPct = Math.max(0, Math.min(100, rawBarPercent));
                const progressColor = dailySummary?.isOverLimit
                  ? COLORS.danger
                  : dailySummary?.isNearLimit
                    ? COLORS.warning
                    : COLORS.primary;

                return (
                  <View
                    key={item.profile_id}
                    onLayout={(e) => {
                      memberCardYRef.current[item.profile_id] = e.nativeEvent.layout.y;
                    }}
                  >
                    <SurfaceCard
                      padded={false}
                      style={[
                        styles.memberCard,
                        isHighlighted && {
                          borderColor: tok.accent,
                          borderWidth: 2,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.riskRail,
                          {
                            backgroundColor: tok.accent,
                            width: item.level === 'RED' ? 6 : 5,
                          },
                        ]}
                      />
                      <Pressable
                        style={styles.memberCardBody}
                        onPress={() => toggleExpand(item.profile_id)}
                        accessibilityRole="button"
                        accessibilityLabel={`${item.display_name}, ${allowance.badgeShortVi}, ${allowance.headlineVi}`}
                        accessibilityState={{ expanded: isExpanded }}
                      >
                        <View style={styles.memberTopRow}>
                          <View
                            style={[
                              styles.avatarCircle,
                              {
                                backgroundColor: tok.bg,
                                borderColor: tok.border,
                                borderStyle: tok.borderStyle,
                              },
                            ]}
                          >
                            <Text style={[styles.avatarText, { color: tok.text }]}>{initial}</Text>
                          </View>

                          <View style={styles.memberNameCol}>
                            <Text style={styles.memberName} numberOfLines={1}>
                              {item.display_name}
                            </Text>
                            {focusTags.length > 0 ? (
                              <Text style={styles.memberPortion} numberOfLines={1}>
                                {focusTags.join(' · ')}
                              </Text>
                            ) : null}
                          </View>

                          <View
                            style={[
                              styles.compactBadgePill,
                              {
                                backgroundColor: tok.bg,
                                borderColor: tok.border,
                                borderStyle: tok.borderStyle,
                              },
                            ]}
                          >
                            <Ionicons name={tok.icon} size={13} color={tok.text} />
                            <Text style={[styles.compactBadgeText, { color: tok.text }]}>
                              {allowance.badgeShortVi}
                            </Text>
                          </View>

                          <Ionicons
                            name={isExpanded ? 'chevron-up' : 'chevron-down'}
                            size={18}
                            color={COLORS.textMuted}
                          />
                        </View>

                        <Text
                          style={[
                            styles.memberAllowanceHeadline,
                            item.level === 'RED' && { color: COLORS.dangerText },
                            item.level === 'YELLOW' && { color: COLORS.warningText },
                          ]}
                          numberOfLines={2}
                        >
                          {allowance.headlineVi}
                        </Text>

                        {adaptedLabel ? (
                          <Text style={styles.adaptedPortionHint}>
                            Tính theo {adaptedLabel} (khẩu phần phù hợp bao bì)
                          </Text>
                        ) : null}

                        {unitFixOptions.length > 0 ? (
                          <View style={styles.unitFixRow}>
                            {unitFixOptions.map((opt) => (
                              <Pressable
                                key={`${opt.amount}-${opt.unit}`}
                                onPress={(e) => {
                                  e.stopPropagation?.();
                                  setCustomPortionDrafts((prev) => ({
                                    ...prev,
                                    [item.profile_id]: opt.amount.replace('.', ','),
                                  }));
                                  setCustomUnitDrafts((prev) => ({
                                    ...prev,
                                    [item.profile_id]: opt.unit,
                                  }));
                                  handleApplyMemberPortion(
                                    item.profile_id,
                                    opt.amount,
                                    opt.unit,
                                  );
                                }}
                                style={({ pressed }) => [
                                  styles.unitFixBtn,
                                  pressed && { opacity: 0.85 },
                                ]}
                                hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                                accessibilityRole="button"
                                accessibilityLabel={opt.label}
                              >
                                <Ionicons name="swap-horizontal-outline" size={14} color={COLORS.primaryDark} />
                                <Text style={styles.unitFixBtnText}>{opt.label}</Text>
                              </Pressable>
                            ))}
                          </View>
                        ) : null}

                        {conflictingFields.length > 0 ? (
                          <View style={styles.conflictNotice}>
                            <Ionicons name="git-branch-outline" size={16} color={COLORS.warningText} />
                            <Text style={styles.conflictNoticeText}>
                              Hồ sơ này có thay đổi từ máy khác chưa xác nhận
                            </Text>
                            <Pressable
                              onPress={() => navigation.navigate('Profiles')}
                              style={styles.conflictActionLink}
                            >
                              <Text style={styles.conflictActionLinkText}>Xem</Text>
                            </Pressable>
                          </View>
                        ) : null}

                        {isExpanded ? (
                          <View style={styles.traceDrawer}>
                            {item.level === 'NOT_EVALUATED' ? (
                              <Text style={styles.traceLine}>
                                Hồ sơ này chưa chọn yếu tố theo dõi. Chạm tab Gia đình để thêm dị ứng hoặc mục tiêu sức khỏe.
                              </Text>
                            ) : (
                              <>
                                <Text style={styles.traceLine}>
                                  <Text style={styles.traceKey}>Chi tiết đánh giá: </Text>
                                  {item.summary}
                                </Text>

                                {(allowance.maxPerDayVi || allowance.maxPerWeekVi) ? (
                                  <View style={styles.allowanceDetailBox}>
                                    {allowance.maxPerDayVi ? (
                                      <Text style={styles.allowanceDetailLine}>
                                        <Text style={styles.traceKey}>Tối đa theo ngày: </Text>
                                        {allowance.maxPerDayVi}
                                      </Text>
                                    ) : null}
                                    {allowance.maxPerWeekVi ? (
                                      <Text style={styles.allowanceDetailLine}>
                                        <Text style={styles.traceKey}>Tối đa theo tuần: </Text>
                                        {allowance.maxPerWeekVi}
                                      </Text>
                                    ) : null}
                                    {allowance.referenceBasisVi ? (
                                      <Text style={styles.allowanceBasisNote}>
                                        Tham chiếu: {allowance.referenceBasisVi}
                                        {allowance.limitingNutrientVi
                                          ? ` (${allowance.limitingNutrientVi})`
                                          : ''}
                                      </Text>
                                    ) : null}
                                  </View>
                                ) : null}

                                {dailySummary ? (
                                  <View style={styles.quickDailyCard}>
                                    <View style={styles.quickDailyTopRow}>
                                      <Text style={[styles.quickDailyLabel, TABULAR_NUMS]}>
                                        {dailySummary.consumedToday !== null &&
                                        dailySummary.projectedIfConsumed !== null &&
                                        dailySummary.dailyLimit
                                          ? dailySummary.includesCurrentPortion
                                            ? `Hôm nay (${dailySummary.metricLabelVi}): ${dailySummary.consumedToday.replace('.', ',')} / ${dailySummary.dailyLimit.replace('.', ',')} ${dailySummary.unit}`
                                            : `Hôm nay: ${dailySummary.consumedToday.replace('.', ',')} → nếu ăn thêm: ${dailySummary.projectedIfConsumed.replace('.', ',')} / ${dailySummary.dailyLimit.replace('.', ',')} ${dailySummary.unit}`
                                          : `Khẩu phần góp +${dailySummary.portionContribution.replace('.', ',')} ${dailySummary.unit} ${dailySummary.metricLabelVi}${
                                              dailySummary.dailyLimit
                                                ? ` / ${dailySummary.dailyLimit.replace('.', ',')} ${dailySummary.unit} ngày`
                                                : ''
                                            }`}
                                      </Text>
                                      {dailySummary.dailyLimit ? (
                                        <Text
                                          style={[
                                            styles.quickDailyPct,
                                            TABULAR_NUMS,
                                            { color: progressColor },
                                          ]}
                                        >
                                          {Math.round(rawBarPercent)}%
                                        </Text>
                                      ) : null}
                                    </View>
                                    {dailySummary.dailyLimit ? (
                                      <View style={styles.dailyBarTrack}>
                                        <View
                                          style={[
                                            styles.dailyBarFill,
                                            {
                                              width: `${progressFillPct}%`,
                                              backgroundColor: progressColor,
                                            },
                                          ]}
                                        />
                                      </View>
                                    ) : null}
                                    {dailyPlan.length > 0 ? (
                                      <Pressable
                                        disabled={hasLoggedToday || isLoggingDaily}
                                        onPress={(e) => {
                                          e.stopPropagation?.();
                                          handleLogConsumedPortion(item);
                                        }}
                                        style={({ pressed }) => [
                                          styles.logPortionBtn,
                                          hasLoggedToday && styles.logPortionBtnDone,
                                          pressed && !hasLoggedToday && { opacity: 0.85 },
                                        ]}
                                      >
                                        <Ionicons
                                          name={hasLoggedToday ? 'checkmark-circle' : 'add-circle-outline'}
                                          size={16}
                                          color={hasLoggedToday ? COLORS.successText : '#FFFFFF'}
                                        />
                                        <Text
                                          style={[
                                            styles.logPortionBtnText,
                                            hasLoggedToday && styles.logPortionBtnTextDone,
                                          ]}
                                        >
                                          {isLoggingDaily
                                            ? 'Đang lưu...'
                                            : hasLoggedToday
                                              ? 'Đã ghi nhận vào hôm nay'
                                              : 'Ghi nhận đã ăn khẩu phần này'}
                                        </Text>
                                      </Pressable>
                                    ) : null}
                                  </View>
                                ) : null}

                                {/* 1. Health Note / Explanation */}
                                <View style={styles.explanationBox}>
                                  <View style={styles.explanationHead}>
                                    <Ionicons name="medkit-outline" size={15} color={COLORS.primaryDark} />
                                    <Text style={styles.explanationModeText}>Lưu ý sức khỏe</Text>
                                  </View>
                                  <Text style={styles.explanationHeadline}>
                                    {explanation.headline_vi}
                                  </Text>
                                  <Text style={styles.explanationBody}>
                                    {explanation.general_note_vi}
                                  </Text>
                                  {explanation.sources.length > 0 ? (
                                    <Text style={styles.explanationSources}>
                                      Tham khảo: {explanation.sources.map((s) => s.scope_vi).join(' · ')}
                                    </Text>
                                  ) : null}
                                </View>

                                {/* 2. Missing elements — always kept visible even on RED (FR-21, TC-08) */}
                                {item.missing.length > 0 ? (
                                  <Text style={styles.traceLine}>
                                    <Text style={styles.traceKey}>Cần bổ sung: </Text>
                                    {item.missing.map(formatMissingFieldVi).join(' · ')}
                                  </Text>
                                ) : null}

                                {/* 3. Portion quick presets + expandable custom editor */}
                                <View style={styles.portionTestRow}>
                                  <Text style={styles.traceKey}>Khẩu phần dự kiến:</Text>
                                  <View style={styles.portionPresetRow}>
                                    {portionPresets.map((preset) => {
                                      const activeAmt =
                                        item.portion?.amount === preset.amount &&
                                        item.portion?.unit === preset.unit;
                                      return (
                                        <Pressable
                                          key={`${preset.amount}-${preset.unit}`}
                                          onPress={() => {
                                            setCustomPortionDrafts((prev) => ({
                                              ...prev,
                                              [item.profile_id]: preset.amount.replace('.', ','),
                                            }));
                                            setCustomUnitDrafts((prev) => ({
                                              ...prev,
                                              [item.profile_id]: preset.unit,
                                            }));
                                            handleApplyMemberPortion(
                                              item.profile_id,
                                              preset.amount,
                                              preset.unit,
                                            );
                                          }}
                                          style={[
                                            styles.portionChip,
                                            activeAmt && styles.portionChipActive,
                                          ]}
                                        >
                                          <Text
                                            style={[
                                              styles.portionChipText,
                                              activeAmt && styles.portionChipTextActive,
                                            ]}
                                          >
                                            {preset.amount.replace('.', ',')} {preset.unit}
                                          </Text>
                                        </Pressable>
                                      );
                                    })}
                                    <Pressable
                                      onPress={() =>
                                        setCustomPortionOpen((prev) => ({
                                          ...prev,
                                          [item.profile_id]: !prev[item.profile_id],
                                        }))
                                      }
                                      style={[
                                        styles.portionChip,
                                        isCustomPortionOpen && styles.portionChipActive,
                                      ]}
                                    >
                                      <Text
                                        style={[
                                          styles.portionChipText,
                                          isCustomPortionOpen && styles.portionChipTextActive,
                                        ]}
                                      >
                                        Khác...
                                      </Text>
                                    </Pressable>
                                  </View>

                                  {isCustomPortionOpen ? (
                                    <View style={styles.customPortionRow}>
                                      <TextInput
                                        style={[styles.customPortionInput, TABULAR_NUMS]}
                                        value={portionDraft}
                                        onChangeText={(txt) =>
                                          setCustomPortionDrafts((prev) => ({
                                            ...prev,
                                            [item.profile_id]: txt,
                                          }))
                                        }
                                        placeholder="VD: 37,5"
                                        placeholderTextColor={COLORS.textMuted}
                                        keyboardType="decimal-pad"
                                        accessibilityLabel={`Khẩu phần tùy chỉnh cho ${item.display_name}`}
                                      />
                                      <Pressable
                                        onPress={() =>
                                          setCustomUnitDrafts((prev) => ({
                                            ...prev,
                                            [item.profile_id]: unitDraft === 'g' ? 'mL' : 'g',
                                          }))
                                        }
                                        style={styles.unitToggleBtn}
                                        accessibilityLabel="Đổi đơn vị g hoặc mL"
                                      >
                                        <Text style={styles.unitToggleText}>{unitDraft}</Text>
                                      </Pressable>
                                      <Pressable
                                        onPress={() =>
                                          handleApplyMemberPortion(
                                            item.profile_id,
                                            portionDraft,
                                            unitDraft,
                                          )
                                        }
                                        style={({ pressed }) => [
                                          styles.applySmallBtn,
                                          pressed && { opacity: 0.85 },
                                        ]}
                                      >
                                        <Text style={styles.applySmallBtnText}>Áp dụng</Text>
                                      </Pressable>
                                    </View>
                                  ) : null}
                                </View>

                                {/* Quantitative Calculation & Threshold Box */}
                                {item.calculation ? (
                                  <View style={styles.calcBox}>
                                    <Text style={[styles.calcLine, TABULAR_NUMS]}>
                                      <Text style={styles.traceKey}>Ước tính: </Text>
                                      {formatCalculationVi(item.calculation)}
                                    </Text>
                                    {quantFindings.map((f, idx) => (
                                      <Text key={`${f.rule_id}-${idx}`} style={styles.calcThreshold}>
                                        Mức khuyến nghị: {f.operator === 'between' ? '120–150 mg' : `${f.operator} ${f.threshold} ${f.unit ?? ''}`}
                                      </Text>
                                    ))}
                                  </View>
                                ) : null}

                                {/* 4. Daily Confirmed Total & Projected Intake (collapsible) */}
                                {item.daily_projection ? (
                                  <View style={styles.dailyProjBox}>
                                    <Pressable
                                      onPress={() =>
                                        setDailyOpen((prev) => ({
                                          ...prev,
                                          [item.profile_id]: !prev[item.profile_id],
                                        }))
                                      }
                                      style={styles.dailyToggleRow}
                                    >
                                      <Text style={styles.dailyProjTitle}>
                                        Chỉnh sửa tổng hôm nay thủ công
                                      </Text>
                                      <Ionicons
                                        name={isDailyOpen ? 'chevron-up' : 'chevron-down'}
                                        size={16}
                                        color={COLORS.infoText}
                                      />
                                    </Pressable>

                                    {isDailyOpen ? (
                                      <>
                                        <Text style={[styles.traceLine, TABULAR_NUMS]}>
                                          Khẩu phần này có:{' '}
                                          <Text style={styles.traceKey}>
                                            {item.daily_projection.portion_contribution.replace('.', ',')} {item.daily_projection.unit}
                                          </Text>{' '}
                                          ({item.daily_projection.percent_of_limit.replace('.', ',')}% mức {item.daily_projection.daily_limit} {item.daily_projection.unit}/ngày)
                                        </Text>

                                        <View style={styles.customPortionRow}>
                                          <TextInput
                                            style={[styles.customPortionInput, TABULAR_NUMS]}
                                            value={dailyDraft}
                                            onChangeText={(txt) =>
                                              setDailyConfirmedDrafts((prev) => ({
                                                ...prev,
                                                [item.profile_id]: txt,
                                              }))
                                            }
                                            placeholder="Đã dùng hôm nay (mg)"
                                            placeholderTextColor={COLORS.textMuted}
                                            keyboardType="decimal-pad"
                                          />
                                          <Pressable
                                            onPress={() =>
                                              handleApplyMemberDaily(item.profile_id, dailyDraft)
                                            }
                                            style={({ pressed }) => [
                                              styles.applySmallBtn,
                                              pressed && { opacity: 0.85 },
                                            ]}
                                          >
                                            <Text style={styles.applySmallBtnText}>Cập nhật</Text>
                                          </Pressable>
                                        </View>

                                        {item.daily_projection.projected_if_consumed !== null ? (
                                          <Text style={[styles.dailyProjHighlight, TABULAR_NUMS]}>
                                            {item.daily_projection.label_vi}:{' '}
                                            {item.daily_projection.projected_if_consumed.replace('.', ',')} /{' '}
                                            {item.daily_projection.daily_limit} {item.daily_projection.unit}
                                          </Text>
                                        ) : (
                                          <Text style={styles.traceNote}>
                                            Nhập tổng lượng bạn đã ăn hôm nay để app cộng dồn giúp bạn.
                                          </Text>
                                        )}
                                      </>
                                    ) : null}
                                  </View>
                                ) : null}

                                <Text style={styles.traceLine}>
                                  <Text style={styles.traceKey}>Nguồn thông tin: </Text>
                                  {formatEvidenceRefListVi(item.evidence_refs)}
                                </Text>
                              </>
                            )}
                          </View>
                        ) : null}
                      </Pressable>
                    </SurfaceCard>
                  </View>
                );
              })}
            </View>

            {/* Targeted Missing Fields / Capture Planner Banner (below family verdict cards for cleaner fold) */}
            {capturePlan.needs_ocr ? (
              <View style={styles.actionNoticeBanner}>
                <View style={styles.bannerHeaderRow}>
                  <View style={[styles.bannerIconBadge, { backgroundColor: '#FEF3C7' }]}>
                    <Ionicons name="camera-reverse-outline" size={19} color={COLORS.warningText} />
                  </View>
                  <Text style={styles.actionNoticeTitle}>
                    {capturePlan.required_regions.length === 1
                      ? `Cần chụp vùng: ${REGION_LABELS_VI[capturePlan.required_regions[0]]}`
                      : `Cần chụp ${capturePlan.required_regions.length} vùng: ${capturePlan.required_regions
                          .map((r) => REGION_LABELS_VI[r])
                          .join(', ')}`}
                  </Text>
                </View>
                <View style={{ gap: 4 }}>
                  {capturePlan.required_regions.map((region) => (
                    <Text key={region} style={styles.actionNoticeDesc}>
                      • {capturePlan.region_reasons[region]}
                    </Text>
                  ))}
                </View>
                <Pressable
                  onPress={() => {
                    setCaptureRegion(capturePlan.required_regions[0] ?? 'nutrition');
                    setCaptureVisible(true);
                  }}
                  style={({ pressed }) => [styles.captureCta, pressed && { opacity: 0.88 }]}
                  accessibilityLabel="Chụp nhãn bao bì để đọc thông tin"
                >
                  <Ionicons name="camera" size={18} color="#FFFFFF" />
                  <Text style={styles.captureCtaText} numberOfLines={1}>
                    Chụp {REGION_LABELS_VI[capturePlan.required_regions[0] ?? 'nutrition']}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {/* OCR Label Evidence Card */}
            {ocrEvidence.length > 0 && reconciledEvidence ? (
              <SurfaceCard style={{ gap: 12 }}>
                <SectionTitle
                  icon="camera-outline"
                  title="Thông tin đọc từ ảnh nhãn"
                  rightText={`${reconciledEvidence.accepted_image_ids.length} ảnh`}
                />
                {Object.values(reconciledEvidence.fields)
                  .filter((f) => f.evidence.some((e) => e.source_type === 'ocr_image'))
                  .map((f) => {
                    const meta = FIELD_STATUS_META[f.status];
                    const labelVi = NUTRIENT_LABELS[f.field_key]?.label ??
                      (f.field_key === 'allergen_declaration'
                        ? 'Khai báo dị nguyên'
                        : f.field_key === 'ingredients_text'
                          ? 'Thành phần nguyên liệu'
                          : f.field_key);
                    return (
                      <View key={f.field_key} style={styles.evidenceBlock}>
                        <View style={styles.evidenceHead}>
                          <Text style={styles.evidenceTitle}>{labelVi}</Text>
                          <StatusPill
                            compact
                            icon={meta.icon}
                            label={meta.label}
                            bg={meta.bg}
                            border={meta.border}
                            textColor={meta.text}
                          />
                        </View>
                        {f.value !== null ? (
                          <Text style={[styles.reconciledVal, TABULAR_NUMS]}>
                            {f.kind === 'nutrient'
                              ? `${f.value.replace('.', ',')}${f.unit ? ` ${f.unit}` : ' (chưa rõ đơn vị)'}${
                                  f.basis ? ` · trên ${f.basis.amount} ${f.basis.unit}` : ''
                                }`
                              : f.value}
                          </Text>
                        ) : null}
                        {f.issue_note ? (
                          <Text style={styles.issueTraceLine}>Lưu ý: {f.issue_note}</Text>
                        ) : null}
                      </View>
                    );
                  })}

                <View style={styles.ocrFooterRow}>
                  <Pressable
                    onPress={() => {
                      const nextReg: OcrRegionKind =
                        capturePlan.required_regions[0] ??
                        (reconciledEvidence.allergen_status === 'missing' ? 'allergens' : 'ingredients');
                      setCaptureRegion(nextReg);
                      setCaptureVisible(true);
                    }}
                    style={({ pressed }) => [styles.addMoreBtn, { flex: 1 }, pressed && { opacity: 0.85 }]}
                  >
                    <Ionicons name="add-circle-outline" size={18} color={COLORS.primaryDark} />
                    <Text style={styles.addMoreText}>Chụp thêm</Text>
                  </Pressable>
                  <Pressable
                    onPress={clearOcrEvidence}
                    style={({ pressed }) => [styles.clearOcrBtn, pressed && { opacity: 0.85 }]}
                  >
                    <Ionicons name="trash-outline" size={16} color={COLORS.dangerText} />
                    <Text style={styles.clearOcrText}>Xóa ảnh vừa chụp</Text>
                  </Pressable>
                </View>
              </SurfaceCard>
            ) : null}

            {/* Collapsible Nutrition, Ingredients & Non-Label Details (Progressive Disclosure) */}
            {(product || capturePlan.non_label_missing.length > 0) ? (
              <SurfaceCard style={{ gap: 12 }}>
                <Pressable
                  onPress={() => setDetailsExpanded((v) => !v)}
                  style={styles.detailsCollapseHeader}
                  accessibilityRole="button"
                  accessibilityLabel="Xem bảng dinh dưỡng, thành phần và lưu ý"
                  accessibilityState={{ expanded: detailsExpanded }}
                >
                  <View style={styles.detailsCollapseLeft}>
                    <Ionicons name="nutrition-outline" size={18} color={COLORS.primaryDark} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.detailsCollapseTitle}>
                        Xem bảng dinh dưỡng, thành phần & lưu ý
                      </Text>
                      <Text style={styles.detailsCollapseSub}>
                        {product
                          ? `Trên ${product.measure_basis.amount} ${product.measure_basis.unit} · ${Object.keys(product.nutrients).length} chỉ số`
                          : 'Thông tin bổ sung'}
                      </Text>
                    </View>
                  </View>
                  <Ionicons
                    name={detailsExpanded ? 'chevron-up' : 'chevron-down'}
                    size={20}
                    color={COLORS.textMuted}
                  />
                </Pressable>

                {detailsExpanded ? (
                  <View style={{ gap: 14 }}>
                    {capturePlan.non_label_missing.length > 0 ? (
                      <View style={styles.nonLabelBanner}>
                        <View style={styles.bannerHeaderRow}>
                          <Ionicons name="information-circle-outline" size={18} color={COLORS.infoText} />
                          <Text style={styles.nonLabelTitle}>
                            Thông tin không in trên bao bì
                          </Text>
                        </View>
                        {capturePlan.non_label_missing.map((item) => (
                          <Text key={item.code} style={styles.nonLabelDesc}>
                            • <Text style={{ fontWeight: '800' }}>{item.label_vi}</Text> ({item.affected_profiles.join(', ')}):{' '}
                            {item.reason_vi}
                          </Text>
                        ))}
                      </View>
                    ) : null}

                    {product ? (
                      <>
                        {/* Allergens */}
                        <View style={styles.allergenBlock}>
                          <Text style={styles.subBlockLabel}>Khai báo dị nguyên trên nhãn</Text>
                          {product.declared_allergens.length === 0 ? (
                            <Text style={styles.mutedBody}>Không có khai báo dị nguyên trong kho.</Text>
                          ) : (
                            <View style={styles.allergenWrap}>
                              {product.declared_allergens.map((alg, idx) => (
                                <View key={`${alg.id}-${idx}`} style={styles.allergenChip}>
                                  <Ionicons name="warning" size={16} color={COLORS.dangerText} />
                                  <Text style={styles.allergenChipText}>
                                    {formatAllergenChipText(alg.type, alg.text)}
                                  </Text>
                                </View>
                              ))}
                            </View>
                          )}
                        </View>

                        {/* Nutrient Grid */}
                        <View style={styles.nutrientGrid}>
                          {Object.entries(product.nutrients).map(([key, val]) => {
                            const meta = NUTRIENT_LABELS[key] ?? { label: key, unit: '' };
                            return (
                              <MetricTile
                                key={key}
                                label={meta.label}
                                value={val}
                                unit={meta.unit}
                              />
                            );
                          })}
                        </View>

                        {/* Ingredients, Normalized E/INS Additives (FR-14) & Provenance */}
                        <View style={styles.ingredientsBox}>
                          <Text style={styles.subBlockLabel}>Thành phần nguyên liệu</Text>
                          <Text style={styles.bodyText}>{product.ingredients}</Text>

                          {displayAdditives.length > 0 ? (
                            <View style={styles.additivesSection}>
                              <Text style={styles.additivesLabel}>
                                Phụ gia E/INS nhận diện trên nhãn
                              </Text>
                              <View style={styles.additivesWrap}>
                                {displayAdditives.map((add) => (
                                  <View
                                    key={add.code}
                                    style={[
                                      styles.additiveChip,
                                      !add.canonical_name && styles.additiveChipUnknown,
                                    ]}
                                  >
                                    <Text style={styles.additiveChipCode}>{add.code}</Text>
                                    <Text style={styles.additiveChipDesc} numberOfLines={2}>
                                      {add.canonical_name
                                        ? `${add.canonical_name}${
                                            add.functional_group ? ` · ${add.functional_group}` : ''
                                          }`
                                        : 'Chưa có trong danh mục'}
                                    </Text>
                                  </View>
                                ))}
                              </View>
                            </View>
                          ) : null}

                          <Text style={styles.provenanceText}>
                            Nguồn: {formatProvenanceVi(product.provenance)}
                          </Text>
                        </View>
                      </>
                    ) : null}
                  </View>
                ) : null}
              </SurfaceCard>
            ) : null}
          </>
        )}
      </ScrollView>

      {session && lookup ? (
        <View style={styles.stickyBottomBar}>
          {(capturePlan.needs_ocr || lookup.status === 'not_found') ? (
            <Pressable
              onPress={() => {
                setCaptureRegion(capturePlan.required_regions[0] ?? 'nutrition');
                setCaptureVisible(true);
              }}
              accessibilityRole="button"
              accessibilityLabel="Chụp nhãn sản phẩm"
              style={({ pressed }) => [styles.stickySecondaryBtn, pressed && { opacity: 0.85 }]}
            >
              <Ionicons name="camera-outline" size={18} color={COLORS.primaryDark} importantForAccessibility="no" accessible={false} />
              <Text style={styles.stickySecondaryText}>Chụp nhãn</Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={handleQuickRescan}
            accessibilityRole="button"
            accessibilityLabel="Quét sản phẩm tiếp theo"
            style={({ pressed }) => [styles.stickyPrimaryBtn, pressed && { opacity: 0.9 }]}
          >
            <Ionicons name="scan-outline" size={19} color="#FFFFFF" importantForAccessibility="no" accessible={false} />
            <Text style={styles.stickyPrimaryText}>Quét sản phẩm tiếp theo</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Fullscreen Product Photo Lightbox */}
      {product && productImage ? (
        <Modal
          visible={photoModalVisible}
          transparent
          animationType="fade"
          onRequestClose={() => setPhotoModalVisible(false)}
        >
          <Pressable
            style={styles.modalBackdrop}
            onPress={() => setPhotoModalVisible(false)}
          >
            <View style={styles.modalCard}>
              <Image
                source={productImage}
                style={styles.modalImage}
                resizeMode="contain"
              />
              <Text style={styles.modalTitle}>{product.name}</Text>
              <Text style={styles.modalSubtitle}>
                {product.brand} · {product.pack} · Mã {product.gtin13}
              </Text>
              <Pressable
                style={styles.modalCloseBtn}
                onPress={() => setPhotoModalVisible(false)}
              >
                <Ionicons name="close" size={18} color="#FFFFFF" />
                <Text style={styles.modalCloseText}>Đóng</Text>
              </Pressable>
            </View>
          </Pressable>
        </Modal>
      ) : null}

      <OcrCaptureModal
        visible={captureVisible}
        scanId={session?.scan_id ?? 'results-adhoc'}
        initialRegion={captureRegion}
        recommendedRegions={capturePlan.required_regions}
        labelRevision={session?.label_revision ?? catalogProduct?.revision ?? 1}
        productIdHint={catalogProduct?.id}
        productLabel={product?.name ?? (session ? `Mã ${session.rawCode}` : null)}
        initialProduct={product}
        onClose={() => setCaptureVisible(false)}
        onAccept={(result) => {
          addOcrEvidence(result);
          showToast(
            'success',
            'Đã đối soát nhãn',
            'Đánh giá gia đình và thông tin sản phẩm đã được cập nhật.',
          );
        }}
      />

      <ManualLabelEntryModal
        visible={manualModalVisible}
        scanId={session?.scan_id ?? 'results-adhoc'}
        labelRevision={session?.label_revision ?? catalogProduct?.revision ?? 1}
        productIdHint={catalogProduct?.id}
        barcodeDisplay={displayBarcode}
        initialProduct={product}
        onClose={() => setManualModalVisible(false)}
        onAccept={(result) => {
          addOcrEvidence(result);
          showToast(
            'success',
            'Đã cập nhật thông số nhãn',
            'Kết quả đánh giá cho cả gia đình vừa được tính lại.',
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.canvas },
  scroll: { flex: 1 },
  content: { padding: 14, gap: 11, paddingBottom: 24 },

  rescanHeaderBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.pill,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  rescanHeaderText: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.primaryDark,
  },

  heroCard: { gap: 10 },
  heroTopRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  heroMetaInline: {
    fontSize: 12,
    fontWeight: '600',
    color: COLORS.textMuted,
    flexShrink: 1,
  },

  productShowcaseRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  productPhotoFrame: {
    width: 56,
    height: 56,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.subtleSurface,
    overflow: 'hidden',
    position: 'relative',
  },
  productPhoto: {
    width: '100%',
    height: '100%',
  },
  zoomBadge: {
    position: 'absolute',
    right: 3,
    bottom: 3,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: 'rgba(13, 25, 24, 0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  productFallbackFrame: {
    width: 56,
    height: 56,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    padding: 4,
  },
  fallbackCategoryText: {
    fontSize: 9.5,
    fontWeight: '700',
    textAlign: 'center',
  },
  productInfoCol: {
    flex: 1,
    gap: 2,
  },

  productTitle: { fontSize: 16.5, fontWeight: '800', color: COLORS.text, lineHeight: 21, letterSpacing: -0.2 },
  productBrandSub: { fontSize: 13, color: COLORS.textSecondary, fontWeight: '600' },
  notFoundDesc: { fontSize: 14, color: COLORS.textSecondary, lineHeight: 20 },

  verdictBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    borderRadius: RADIUS.md,
    padding: 11,
  },
  verdictText: { flex: 1, fontSize: 14, fontWeight: '700', lineHeight: 19 },

  tallyStrip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingTop: 2,
  },
  tallyChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  tallyText: { fontSize: 12, fontWeight: '700' },

  bannerHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  bannerIconBadge: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionNoticeBanner: {
    gap: 10,
    backgroundColor: COLORS.warningBg,
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
    borderRadius: RADIUS.lg,
    padding: 14,
  },
  actionNoticeTitle: { flex: 1, fontSize: 15, fontWeight: '800', color: COLORS.warningText, lineHeight: 21 },
  actionNoticeDesc: { fontSize: 13.5, color: COLORS.warningText, lineHeight: 20 },
  splitTurnBanner: {
    gap: 10,
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADIUS.lg,
    padding: 14,
  },
  splitTurnTitle: { flex: 1, fontSize: 15, fontWeight: '800', color: COLORS.dangerText, lineHeight: 21 },
  splitTurnDesc: { fontSize: 13.5, color: COLORS.dangerText, lineHeight: 20 },
  splitTurnBtn: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.danger,
    paddingHorizontal: 16,
  },
  newLabelBanner: {
    gap: 8,
    backgroundColor: COLORS.infoBg,
    borderWidth: 1,
    borderColor: COLORS.infoBorder,
    borderRadius: RADIUS.lg,
    padding: 14,
  },
  newLabelTitle: { flex: 1, fontSize: 14.5, fontWeight: '800', color: COLORS.infoText, lineHeight: 20 },
  newLabelDesc: { fontSize: 13.5, color: COLORS.infoText, lineHeight: 20 },
  nonLabelBanner: {
    gap: 8,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.lg,
    padding: 14,
  },
  nonLabelTitle: { flex: 1, fontSize: 14, fontWeight: '800', color: COLORS.text, lineHeight: 20 },
  nonLabelDesc: { fontSize: 13, color: COLORS.textSecondary, lineHeight: 19 },
  captureCta: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.primary,
    paddingHorizontal: 16,
  },
  captureCtaText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800', flexShrink: 1 },
  manualCta: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 46,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    paddingHorizontal: 16,
  },
  manualCtaText: { color: COLORS.primaryDeep, fontSize: 14.5, fontWeight: '800' },
  communityBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: COLORS.warningBg,
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
    borderRadius: RADIUS.md,
    padding: 10,
    marginTop: 4,
  },
  communityBannerTitle: { fontSize: 13, fontWeight: '800', color: COLORS.warningText },
  communityBannerSub: { fontSize: 12, color: COLORS.warningText, lineHeight: 17 },
  communityBannerBtn: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
  },
  communityBannerBtnText: { fontSize: 12.5, fontWeight: '800', color: COLORS.warningText },
  evidenceBlock: {
    gap: 4,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: 12,
  },
  evidenceHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 2,
    flexWrap: 'wrap',
  },
  evidenceTitle: { fontSize: 14.5, fontWeight: '800', color: COLORS.text, flexShrink: 1 },
  reconciledVal: { fontSize: 15, fontWeight: '800', color: COLORS.text },
  evidenceRawLine: { fontSize: 12.5, color: COLORS.textMuted, lineHeight: 18 },
  repairTraceLine: { fontSize: 12.5, color: COLORS.successText, fontWeight: '600', lineHeight: 18 },
  issueTraceLine: { fontSize: 12.5, color: COLORS.warningText, fontWeight: '600', lineHeight: 18 },
  evidenceLine: { fontSize: 14, color: COLORS.textSecondary, lineHeight: 20 },
  ocrFooterRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  clearOcrBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    minHeight: 46,
    paddingHorizontal: 14,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
  },
  clearOcrText: { fontSize: 13.5, fontWeight: '700', color: COLORS.dangerText },
  addMoreBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 46,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    backgroundColor: COLORS.primarySoft,
  },
  addMoreText: { fontSize: 14.5, fontWeight: '700', color: COLORS.primaryDark },
  portionTestRow: { gap: 8, marginBottom: 4 },
  portionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexWrap: 'wrap',
  },
  portionSourceBadge: {
    backgroundColor: COLORS.mutedSurface,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  portionSourceText: { fontSize: 11.5, fontWeight: '700', color: COLORS.textSecondary },
  portionPresetRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  portionChip: {
    minHeight: 40,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: '#FFFFFF',
  },
  portionChipActive: {
    borderColor: COLORS.primary,
    backgroundColor: COLORS.primarySoft,
  },
  portionChipText: { fontSize: 13, fontWeight: '700', color: COLORS.textSecondary },
  portionChipTextActive: { color: COLORS.primaryDark },
  customPortionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  customPortionInput: {
    flex: 1,
    minHeight: 42,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    fontWeight: '700',
    color: COLORS.text,
  },
  unitToggleBtn: {
    minWidth: 46,
    minHeight: 42,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.mutedSurface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.md,
    paddingHorizontal: 10,
  },
  unitToggleText: { fontSize: 13.5, fontWeight: '800', color: COLORS.text },
  applySmallBtn: {
    minHeight: 42,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.primary,
    borderRadius: RADIUS.md,
    paddingHorizontal: 14,
  },
  applySmallBtnText: { fontSize: 13.5, fontWeight: '800', color: '#FFFFFF' },
  unitFixRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  unitFixBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.pill,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  unitFixBtnText: {
    fontSize: 13,
    fontWeight: '800',
    color: COLORS.primaryDark,
  },
  calcBox: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 10,
    gap: 3,
  },
  calcLine: { fontSize: 13, color: COLORS.text, lineHeight: 19 },
  calcThreshold: { fontSize: 12.5, color: COLORS.textSecondary, fontWeight: '600' },
  dailyProjBox: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.infoBorder,
    borderRadius: RADIUS.sm,
    padding: 10,
    gap: 8,
  },
  quickDailyCard: {
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: 10,
    gap: 8,
  },
  quickDailyTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  quickDailyLabel: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.textSecondary,
    lineHeight: 17,
  },
  quickDailyPct: {
    fontSize: 13,
    fontWeight: '800',
  },
  dailyBarTrack: {
    height: 7,
    borderRadius: 4,
    backgroundColor: COLORS.mutedSurface,
    overflow: 'hidden',
  },
  dailyBarFill: {
    height: 7,
    borderRadius: 4,
  },
  logPortionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: COLORS.primary,
    borderRadius: RADIUS.md,
    paddingVertical: 9,
    paddingHorizontal: 12,
  },
  logPortionBtnDone: {
    backgroundColor: COLORS.successBg,
    borderWidth: 1,
    borderColor: COLORS.successBorder,
  },
  logPortionBtnText: {
    fontSize: 13.5,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  logPortionBtnTextDone: {
    color: COLORS.successText,
  },
  dailyToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  dailyProjTitle: { fontSize: 13, fontWeight: '800', color: COLORS.infoText },
  dailyProjHighlight: {
    fontSize: 13.5,
    fontWeight: '800',
    color: COLORS.primaryDark,
  },
  explanationBox: {
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.sm,
    padding: 10,
    gap: 4,
  },
  explanationHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  explanationModeText: { fontSize: 12, fontWeight: '800', color: COLORS.primaryDark },
  explanationHeadline: { fontSize: 13.5, fontWeight: '800', color: COLORS.text },
  explanationBody: { fontSize: 13, color: COLORS.textSecondary, lineHeight: 19 },
  explanationFallbackNote: { fontSize: 12, color: COLORS.warningText, fontWeight: '600', lineHeight: 17 },
  explanationSources: { fontSize: 12, color: COLORS.textMuted, fontWeight: '600' },
  emptyFamilyCard: { gap: 10, alignItems: 'flex-start' },
  emptyFamilyTitle: { fontSize: 16, fontWeight: '800', color: COLORS.text },
  emptyFamilyDesc: { fontSize: 14, color: COLORS.textSecondary, lineHeight: 20 },
  techTraceToggle: {
    alignSelf: 'flex-start',
    paddingVertical: 4,
    marginTop: 2,
  },
  techTraceToggleText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.primaryDark,
  },
  techTraceBox: {
    backgroundColor: COLORS.mutedSurface,
    borderRadius: RADIUS.sm,
    padding: 9,
    gap: 3,
  },

  sectionBlock: { gap: 9 },
  memberCard: {
    flexDirection: 'row',
    overflow: 'hidden',
  },
  riskRail: { width: 5 },
  memberCardBody: {
    flex: 1,
    paddingHorizontal: 13,
    paddingVertical: 11,
    gap: 7,
  },
  memberTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  avatarCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { fontSize: 12, fontWeight: '800' },
  memberNameCol: { flex: 1, gap: 1 },
  memberName: { fontSize: 15.5, fontWeight: '800', color: COLORS.text },
  memberPortion: { fontSize: 12, color: COLORS.textMuted, fontWeight: '600' },
  compactBadgePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  compactBadgeText: { fontSize: 12, fontWeight: '800' },
  memberAllowanceHeadline: {
    fontSize: 14,
    fontWeight: '700',
    color: COLORS.text,
    lineHeight: 19,
  },
  adaptedPortionHint: {
    fontSize: 11.5,
    fontWeight: '600',
    color: COLORS.textMuted,
  },
  allowanceDetailBox: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.sm,
    padding: 9,
    gap: 3,
  },
  allowanceDetailLine: {
    fontSize: 13,
    color: COLORS.text,
    lineHeight: 18,
  },
  allowanceBasisNote: {
    fontSize: 11.5,
    color: COLORS.textMuted,
    fontWeight: '600',
    marginTop: 2,
  },
  detailsCollapseHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    minHeight: 44,
  },
  detailsCollapseLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  detailsCollapseTitle: {
    fontSize: 14.5,
    fontWeight: '800',
    color: COLORS.text,
  },
  detailsCollapseSub: {
    fontSize: 12,
    fontWeight: '600',
    color: COLORS.textMuted,
  },
  stickyBottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: COLORS.card,
    borderTopWidth: 1,
    borderTopColor: COLORS.borderStrong,
  },
  stickySecondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 46,
    paddingHorizontal: 14,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
  },
  stickySecondaryText: {
    fontSize: 14,
    fontWeight: '800',
    color: COLORS.primaryDark,
  },
  stickyPrimaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.primary,
  },
  stickyPrimaryText: {
    fontSize: 15,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  memberSummary: { fontSize: 14.5, color: COLORS.textSecondary, lineHeight: 21 },

  traceDrawer: {
    backgroundColor: COLORS.subtleSurface,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 12,
    gap: 5,
  },
  traceLine: { fontSize: 13, color: COLORS.textSecondary, lineHeight: 19 },
  traceKey: { fontWeight: '700', color: COLORS.text },
  traceNote: { fontSize: 12, color: COLORS.textMuted, marginTop: 3, fontStyle: 'italic' },

  allergenBlock: { gap: 8 },
  subBlockLabel: { fontSize: 14, fontWeight: '700', color: COLORS.text },
  mutedBody: { fontSize: 14, color: COLORS.textMuted },
  allergenWrap: { gap: 8 },
  allergenChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  allergenChipText: { flex: 1, fontSize: 14, fontWeight: '700', color: COLORS.dangerText, lineHeight: 20 },

  nutrientGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  ingredientsBox: {
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    paddingTop: 12,
    gap: 8,
  },
  additivesSection: {
    marginTop: 4,
    gap: 8,
  },
  additivesLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.text,
  },
  additivesWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  additiveChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.md,
    paddingHorizontal: 10,
    paddingVertical: 7,
    maxWidth: '100%',
  },
  additiveChipUnknown: {
    backgroundColor: COLORS.warningBg,
    borderColor: COLORS.warningBorder,
  },
  additiveChipCode: {
    fontSize: 12,
    fontWeight: '800',
    color: COLORS.primaryDark,
  },
  additiveChipDesc: {
    fontSize: 12.5,
    fontWeight: '600',
    color: COLORS.text,
    flexShrink: 1,
  },
  bodyText: { fontSize: 14.5, color: COLORS.textSecondary, lineHeight: 21 },
  provenanceText: { fontSize: 12.5, color: COLORS.textMuted, marginTop: 4 },

  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(13, 25, 24, 0.85)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    width: '100%',
    maxWidth: 360,
    backgroundColor: COLORS.card,
    borderRadius: RADIUS.xl,
    padding: 18,
    alignItems: 'center',
    gap: 10,
  },
  modalImage: {
    width: '100%',
    height: 290,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.canvas,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: COLORS.text,
    textAlign: 'center',
  },
  modalSubtitle: {
    fontSize: 13.5,
    color: COLORS.textSecondary,
    textAlign: 'center',
  },
  modalCloseBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 4,
    backgroundColor: COLORS.primary,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 20,
    paddingVertical: 10,
  },
  modalCloseText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  conflictNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    backgroundColor: COLORS.warningBg,
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
    borderRadius: RADIUS.md,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  conflictNoticeText: { flex: 1, fontSize: 12.5, fontWeight: '700', color: COLORS.warningText },
  conflictActionLink: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: RADIUS.pill,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
  },
  conflictActionLinkText: { fontSize: 12, fontWeight: '800', color: COLORS.warningText },
});
