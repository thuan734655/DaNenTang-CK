import { Ionicons } from '@expo/vector-icons';
import Decimal from 'decimal.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  FamilyClinicalContext,
  FamilyProfileSnapshot,
  PersonalTargetRule,
} from '../app/contracts';
import { ModuleRegistry } from '../app/moduleRegistry';
import { COLORS, RADIUS, TABULAR_NUMS } from '../ui/theme';
import { toUserFriendlyStorageError } from '../ui/userFriendlyErrors';
import {
  ALLERGEN_CATALOG,
  ALLERGEN_LABELS_VI,
  buildClinicalGuidance,
  CKD_STAGE_OPTIONS,
  CONDITION_CATALOG,
  deriveRulesFromMedicalProfile,
  FAMILY_ROLE_PRESETS,
  parseVietnameseHealthDescription,
  reconcilePreservedLegacyRules,
  searchAllergens,
  stripPiiFromHealthDescription,
} from './medicalCatalog';
import { ProfileAssistResult, requestProfileAssist } from './profileAssistClient';

interface ProfileEditorModalProps {
  visible: boolean;
  editingProfile: FamilyProfileSnapshot | null;
  onClose: () => void;
  onSaved?: () => void;
}

type EditorStep = 1 | 2 | 3 | 4;

const STEP_META: ReadonlyArray<{ step: EditorStep; label: string }> = [
  { step: 1, label: 'Thể trạng' },
  { step: 2, label: 'Dị ứng' },
  { step: 3, label: 'Bệnh lý' },
  { step: 4, label: 'Mục tiêu' },
];

const METRIC_OPTIONS: ReadonlyArray<{
  metric: PersonalTargetRule['metric'];
  label: string;
  unit: string;
}> = [
  { metric: 'sodium_mg', label: 'Natri (Muối)', unit: 'mg' },
  { metric: 'potassium_mg', label: 'Kali', unit: 'mg' },
  { metric: 'protein_g', label: 'Chất đạm', unit: 'g' },
  { metric: 'carbohydrate_g', label: 'Tinh bột (Carb)', unit: 'g' },
  { metric: 'total_sugars_g', label: 'Đường tổng số', unit: 'g' },
];

const BASIS_OPTIONS: ReadonlyArray<{
  basis: PersonalTargetRule['basis'];
  label: string;
}> = [
  { basis: 'per_day', label: 'Mỗi ngày' },
  { basis: 'per_serving', label: 'Mỗi khẩu phần' },
  { basis: 'per_kg_day', label: 'Mỗi kg / ngày' },
];

function formatTargetSummaryVi(t: PersonalTargetRule): string {
  const metricInfo = METRIC_OPTIONS.find((m) => m.metric === t.metric);
  const metricLabel = t.label_vi ?? metricInfo?.label ?? t.metric;
  const basisLabel =
    t.basis === 'per_day'
      ? '/ ngày'
      : t.basis === 'per_serving'
        ? '/ khẩu phần'
        : '/ kg / ngày';
  if (t.operator === 'between' && t.min_inclusive && t.max_inclusive) {
    return `${metricLabel}: ${t.min_inclusive}–${t.max_inclusive} ${t.unit} ${basisLabel}`;
  }
  const opText =
    t.operator === '<' || t.operator === '<='
      ? 'Tối thiểu'
      : 'Tối đa';
  return `${metricLabel}: ${opText} ${t.threshold ?? ''} ${t.unit} ${basisLabel}`.trim();
}

export function ProfileEditorModal({
  visible,
  editingProfile,
  onClose,
  onSaved,
}: ProfileEditorModalProps) {
  const insets = useSafeAreaInsets();
  const scrollRef = useRef<ScrollView>(null);
  const initializedRef = useRef<boolean>(false);
  const dirtyRef = useRef<boolean>(false);

  const [step, setStep] = useState<EditorStep>(1);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Quick AI/RAG assist (Option 1B — Step 1 only, collapsed by default)
  const [assistOpen, setAssistOpen] = useState(false);
  const [assistQuery, setAssistQuery] = useState('');
  const [assistBusy, setAssistBusy] = useState(false);
  const [assistResult, setAssistResult] = useState<ProfileAssistResult | null>(null);
  const [assistSummaryCounts, setAssistSummaryCounts] = useState<string | null>(null);
  const [citationsExpanded, setCitationsExpanded] = useState(false);

  // Step 1: Basic Info & Biometrics
  const [displayName, setDisplayName] = useState('');
  const [roleLabel, setRoleLabel] = useState('');
  const [ageInput, setAgeInput] = useState('');
  const [sex, setSex] = useState<'male' | 'female' | 'unknown'>('unknown');
  const [heightInput, setHeightInput] = useState('');
  const [weightInput, setWeightInput] = useState('');
  const [pregnancyState, setPregnancyState] = useState<'yes' | 'no' | 'unknown'>('unknown');

  // Step 2: Allergens
  const [allergenQuery, setAllergenQuery] = useState('');
  const [selectedAllergens, setSelectedAllergens] = useState<string[]>([]);
  const [extendedOpen, setExtendedOpen] = useState(false);
  const [customAllergens, setCustomAllergens] = useState<string[]>([]);
  const [customAllergenDraft, setCustomAllergenDraft] = useState('');

  // Step 3: Medical Conditions & Dynamic Context
  const [selectedConditions, setSelectedConditions] = useState<string[]>([]);
  const [goutStatus, setGoutStatus] = useState<'confirmed_gout' | 'asymptomatic_hyperuricemia' | 'unknown'>('unknown');
  const [diabetesType, setDiabetesType] = useState<'type1' | 'type2' | 'gestational' | 'prediabetes' | 'unknown'>('unknown');
  const [usesInsulin, setUsesInsulin] = useState<boolean | null>(null);
  const [ckdStage, setCkdStage] = useState<string>('unknown');
  const [ckdTherapy, setCkdTherapy] = useState<'non_dialysis' | 'dialysis' | 'transplant' | 'unknown'>('unknown');
  const [ckdPotassiumRestricted, setCkdPotassiumRestricted] = useState(false);
  const [ckdPhosphorusRestricted, setCkdPhosphorusRestricted] = useState(false);

  // Step 4: Personal Targets & Default Portion
  const [personalTargets, setPersonalTargets] = useState<PersonalTargetRule[]>([]);
  const [customTargetOpen, setCustomTargetOpen] = useState(false);
  const [editingTargetId, setEditingTargetId] = useState<string | null>(null);
  const [draftMetric, setDraftMetric] = useState<PersonalTargetRule['metric']>('sodium_mg');
  const [draftBasis, setDraftBasis] = useState<PersonalTargetRule['basis']>('per_day');
  const [draftDirection, setDraftDirection] = useState<'limit_upper' | 'minimum_lower'>('limit_upper');
  const [draftThreshold, setDraftThreshold] = useState('');
  const [portionAmount, setPortionAmount] = useState('');
  const [portionUnit, setPortionUnit] = useState<'g' | 'mL'>('g');

  useEffect(() => {
    if (!visible) return;
    initializedRef.current = false;
    dirtyRef.current = false;
    setStep(1);
    setFormError(null);
    setAssistOpen(false);
    setAssistQuery('');
    setAssistResult(null);
    setAssistSummaryCounts(null);
    setCitationsExpanded(false);
    setAllergenQuery('');
    setCustomAllergenDraft('');
    setCustomTargetOpen(false);
    setEditingTargetId(null);
    setDraftMetric('sodium_mg');
    setDraftBasis('per_day');
    setDraftDirection('limit_upper');
    setDraftThreshold('');

    if (editingProfile) {
      const ctx = editingProfile.clinical_context;
      const nextAge =
        typeof ctx?.age_years === 'number' && Number.isFinite(ctx.age_years)
          ? String(ctx.age_years)
          : '';
      const nextSex = ctx?.sex ?? 'unknown';
      const nextHeight = ctx?.height_cm ?? '';
      const nextWeight = ctx?.weight_kg ?? '';
      const nextPregnancy =
        ctx?.pregnancy === true ? 'yes' : ctx?.pregnancy === false ? 'no' : 'unknown';

      const mergedAllergens = new Set<string>(editingProfile.allergen_ids ?? []);
      for (const r of editingProfile.rules) {
        if (r.startsWith('declared-')) {
          const id = r.slice('declared-'.length).trim();
          if (id) mergedAllergens.add(id);
        }
      }
      const nextAllergens = Array.from(mergedAllergens);
      const nextCustomAllergens = [...(editingProfile.custom_allergens ?? [])];

      const conds = new Set<string>(editingProfile.condition_ids ?? []);
      if (editingProfile.rules.includes('gout-purine')) conds.add('gout');
      if (editingProfile.rules.includes('ckd-potassium')) conds.add('ckd');
      if (editingProfile.rules.some((r) => r === 'missing-gi' || r === 'sugar-watch')) {
        conds.add('diabetes');
      }
      if (editingProfile.rules.some((r) => r.startsWith('sodium-'))) {
        conds.add('hypertension');
      }
      conds.delete('food_allergy');
      const nextConditions = Array.from(conds);

      const nextGout = ctx?.gout_status ?? 'unknown';
      const nextDmType = ctx?.diabetes_type ?? 'unknown';
      const nextInsulin = ctx?.uses_insulin ?? null;
      const nextCkdStage = ctx?.ckd_stage ?? 'unknown';
      const nextCkdTherapy = ctx?.ckd_therapy ?? 'unknown';
      const nextCkdK = ctx?.ckd_potassium_restricted === true;
      const nextCkdP = ctx?.ckd_phosphorus_restricted === true;
      const nextTargets = (editingProfile.personal_targets ?? []).map((t) => ({ ...t }));
      const nextPortionAmount = editingProfile.portion?.amount ?? '';
      const nextPortionUnit: 'g' | 'mL' = editingProfile.portion?.unit === 'mL' ? 'mL' : 'g';

      setDisplayName(editingProfile.display_name);
      setRoleLabel(editingProfile.role_label ?? '');
      setAgeInput(nextAge);
      setSex(nextSex);
      setHeightInput(nextHeight);
      setWeightInput(nextWeight);
      setPregnancyState(nextPregnancy);
      setSelectedAllergens(nextAllergens);
      setCustomAllergens(nextCustomAllergens);
      setSelectedConditions(nextConditions);
      setExtendedOpen(
        nextAllergens.some(
          (id) => ALLERGEN_CATALOG.find((a) => a.id === id)?.group === 'extended',
        ),
      );
      setGoutStatus(nextGout);
      setDiabetesType(nextDmType);
      setUsesInsulin(nextInsulin);
      setCkdStage(nextCkdStage);
      setCkdTherapy(nextCkdTherapy);
      setCkdPotassiumRestricted(nextCkdK);
      setCkdPhosphorusRestricted(nextCkdP);
      setPersonalTargets(nextTargets);
      setPortionAmount(nextPortionAmount);
      setPortionUnit(nextPortionUnit);
    } else {
      setDisplayName('');
      setRoleLabel('');
      setAgeInput('');
      setSex('unknown');
      setHeightInput('');
      setWeightInput('');
      setPregnancyState('unknown');
      setSelectedAllergens([]);
      setCustomAllergens([]);
      setSelectedConditions([]);
      setExtendedOpen(false);
      setGoutStatus('unknown');
      setDiabetesType('unknown');
      setUsesInsulin(null);
      setCkdStage('unknown');
      setCkdTherapy('unknown');
      setCkdPotassiumRestricted(false);
      setCkdPhosphorusRestricted(false);
      setPersonalTargets([]);
      setPortionAmount('');
      setPortionUnit('g');
    }
  }, [visible, editingProfile]);

  useEffect(() => {
    if (!visible) return;
    if (!initializedRef.current) {
      initializedRef.current = true;
      return;
    }
    dirtyRef.current = true;
  }, [
    visible,
    displayName,
    roleLabel,
    ageInput,
    sex,
    heightInput,
    weightInput,
    pregnancyState,
    selectedAllergens,
    customAllergens,
    selectedConditions,
    goutStatus,
    diabetesType,
    usesInsulin,
    ckdStage,
    ckdTherapy,
    ckdPotassiumRestricted,
    ckdPhosphorusRestricted,
    personalTargets,
    portionAmount,
    portionUnit,
  ]);

  useEffect(() => {
    if (!visible) return;
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [step, visible]);

  useEffect(() => {
    if (formError) {
      scrollRef.current?.scrollTo({ y: 0, animated: true });
    }
  }, [formError]);

  const handleRequestClose = () => {
    if (saving) return;
    if (!dirtyRef.current) {
      onClose();
      return;
    }
    const msg = 'Bạn có thay đổi chưa lưu. Bạn chắc chắn muốn đóng không?';
    if (Platform.OS === 'web' && typeof globalThis.confirm === 'function') {
      if (globalThis.confirm(msg)) {
        onClose();
      }
      return;
    }
    Alert.alert('Hủy thay đổi chưa lưu?', msg, [
      { text: 'Tiếp tục sửa', style: 'cancel' },
      { text: 'Đóng không lưu', style: 'destructive', onPress: onClose },
    ]);
  };

  const parsedAgeNum = useMemo(() => {
    const clean = ageInput.trim();
    if (!clean || !/^\d+$/.test(clean)) return null;
    const n = Number(clean);
    return Number.isInteger(n) && n >= 0 && n <= 120 ? n : null;
  }, [ageInput]);

  const showPregnancyQuestion = useMemo(() => {
    if (sex === 'male') return false;
    if (parsedAgeNum !== null && parsedAgeNum < 12) return false;
    return true;
  }, [sex, parsedAgeNum]);

  const liveClinicalContext = useMemo<FamilyClinicalContext>(() => {
    return {
      sex,
      age_years: parsedAgeNum,
      height_cm: heightInput.trim() || null,
      weight_kg: weightInput.trim() || null,
      pregnancy: showPregnancyQuestion
        ? pregnancyState === 'yes'
          ? true
          : pregnancyState === 'no'
            ? false
            : null
        : null,
      gout_status: selectedConditions.includes('gout') ? goutStatus : null,
      diabetes_type: selectedConditions.includes('diabetes') ? diabetesType : null,
      uses_insulin: selectedConditions.includes('diabetes') ? usesInsulin : null,
      ckd_stage: selectedConditions.includes('ckd') ? ckdStage : null,
      ckd_therapy: selectedConditions.includes('ckd') ? ckdTherapy : null,
      ckd_potassium_restricted: selectedConditions.includes('ckd')
        ? ckdPotassiumRestricted
        : null,
      ckd_phosphorus_restricted: selectedConditions.includes('ckd')
        ? ckdPhosphorusRestricted
        : null,
    };
  }, [
    sex,
    parsedAgeNum,
    heightInput,
    weightInput,
    showPregnancyQuestion,
    pregnancyState,
    selectedConditions,
    goutStatus,
    diabetesType,
    usesInsulin,
    ckdStage,
    ckdTherapy,
    ckdPotassiumRestricted,
    ckdPhosphorusRestricted,
  ]);

  const guidance = useMemo(
    () =>
      buildClinicalGuidance({
        condition_ids: selectedConditions,
        allergen_ids: selectedAllergens,
        custom_allergens: customAllergens,
        clinical_context: liveClinicalContext,
      }),
    [selectedConditions, selectedAllergens, customAllergens, liveClinicalContext],
  );

  const filteredAllergens = useMemo(() => searchAllergens(allergenQuery), [allergenQuery]);
  const fdaAllergens = useMemo(
    () => filteredAllergens.filter((a) => a.group === 'fda_major'),
    [filteredAllergens],
  );
  const extendedAllergens = useMemo(
    () => filteredAllergens.filter((a) => a.group === 'extended'),
    [filteredAllergens],
  );
  const selectedExtendedCount = useMemo(
    () =>
      selectedAllergens.filter(
        (id) => ALLERGEN_CATALOG.find((a) => a.id === id)?.group === 'extended',
      ).length,
    [selectedAllergens],
  );

  const handleRunAssist = async () => {
    const clean = assistQuery.trim();
    if (clean.length < 2) {
      setFormError('Hãy nhập vài từ mô tả về người thân trước khi phân tích.');
      return;
    }
    setFormError(null);
    setAssistBusy(true);

    // Instant on-device prefill (< 2 ms) while backend AI/RAG call runs
    const localQuick = parseVietnameseHealthDescription(stripPiiFromHealthDescription(clean));
    if (localQuick.role_label && !roleLabel.trim()) {
      setRoleLabel(localQuick.role_label);
    }
    if (localQuick.role_label && !displayName.trim()) {
      setDisplayName(localQuick.role_label);
    }
    if (localQuick.age_years !== undefined) setAgeInput(String(localQuick.age_years));
    if (localQuick.sex) setSex(localQuick.sex);
    if (localQuick.height_cm) setHeightInput(localQuick.height_cm);
    if (localQuick.weight_kg) setWeightInput(localQuick.weight_kg);
    if (localQuick.pregnancy === true) setPregnancyState('yes');
    if (localQuick.clinical_context_patch.gout_status) {
      setGoutStatus(localQuick.clinical_context_patch.gout_status);
    }
    if (localQuick.clinical_context_patch.diabetes_type) {
      setDiabetesType(localQuick.clinical_context_patch.diabetes_type);
    }
    if (typeof localQuick.clinical_context_patch.uses_insulin === 'boolean') {
      setUsesInsulin(localQuick.clinical_context_patch.uses_insulin);
    }
    if (localQuick.clinical_context_patch.ckd_stage) {
      setCkdStage(localQuick.clinical_context_patch.ckd_stage);
    }
    if (localQuick.clinical_context_patch.ckd_therapy) {
      setCkdTherapy(localQuick.clinical_context_patch.ckd_therapy);
    }
    if (localQuick.allergen_ids.length > 0) {
      setSelectedAllergens((prev) => Array.from(new Set([...prev, ...localQuick.allergen_ids])));
    }
    const localConds = localQuick.condition_ids.filter((c) => c !== 'food_allergy');
    if (localConds.length > 0) {
      setSelectedConditions((prev) => Array.from(new Set([...prev, ...localConds])));
    }
    if (localQuick.detected_summary_vi.length > 0) {
      setAssistSummaryCounts('Đã nhận diện nhanh trên máy · Đang tổng hợp gợi ý chi tiết từ AI...');
    }

    try {
      const res = await requestProfileAssist(clean);
      setAssistResult(res);

      if (res.role_label && !roleLabel.trim()) {
        setRoleLabel(res.role_label);
      }
      if (res.role_label && !displayName.trim()) {
        setDisplayName(res.role_label);
      }
      const ctx = res.suggested_context;
      let bioCount = 0;
      if (ctx.age_years !== undefined && ctx.age_years !== null) {
        setAgeInput(String(ctx.age_years));
        bioCount += 1;
      }
      if (ctx.sex) {
        setSex(ctx.sex);
        bioCount += 1;
      }
      if (ctx.height_cm) {
        setHeightInput(ctx.height_cm);
        bioCount += 1;
      }
      if (ctx.weight_kg) {
        setWeightInput(ctx.weight_kg);
        bioCount += 1;
      }
      if (ctx.pregnancy === true) {
        setPregnancyState('yes');
        bioCount += 1;
      }
      if (ctx.gout_status) setGoutStatus(ctx.gout_status);
      if (ctx.diabetes_type) setDiabetesType(ctx.diabetes_type);
      if (typeof ctx.uses_insulin === 'boolean') setUsesInsulin(ctx.uses_insulin);
      if (ctx.ckd_stage) setCkdStage(ctx.ckd_stage);
      if (ctx.ckd_therapy) setCkdTherapy(ctx.ckd_therapy);
      if (typeof ctx.ckd_potassium_restricted === 'boolean') {
        setCkdPotassiumRestricted(ctx.ckd_potassium_restricted);
      }
      if (typeof ctx.ckd_phosphorus_restricted === 'boolean') {
        setCkdPhosphorusRestricted(ctx.ckd_phosphorus_restricted);
      }

      if (res.suggested_allergens.length > 0) {
        setSelectedAllergens((prev) =>
          Array.from(new Set([...prev, ...res.suggested_allergens])),
        );
        if (
          res.suggested_allergens.some(
            (id) => ALLERGEN_CATALOG.find((a) => a.id === id)?.group === 'extended',
          )
        ) {
          setExtendedOpen(true);
        }
      }
      const condMatches = res.suggested_conditions.filter((c) => c !== 'food_allergy');
      if (condMatches.length > 0) {
        setSelectedConditions((prev) =>
          Array.from(new Set([...prev, ...condMatches])),
        );
      }
      const filledParts: string[] = [];
      if (bioCount > 0) filledParts.push(`${bioCount} chỉ số thể trạng`);
      if (res.suggested_allergens.length > 0) {
        filledParts.push(`${res.suggested_allergens.length} dị nguyên`);
      }
      if (condMatches.length > 0) {
        filledParts.push(`${condMatches.length} bệnh lý`);
      }
      setAssistSummaryCounts(
        filledParts.length > 0
          ? `Đã tự điền: ${filledParts.join(' · ')} (mở từng bước phía trên để rà soát)`
          : null,
      );
    } finally {
      setAssistBusy(false);
    }
  };

  const toggleAllergen = (id: string) => {
    setSelectedAllergens((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleAddCustomAllergens = () => {
    const parts = customAllergenDraft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setCustomAllergens((prev) => Array.from(new Set([...prev, ...parts])));
    setCustomAllergenDraft('');
  };

  const toggleCondition = (id: string) => {
    setSelectedConditions((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const toggleReferenceTarget = (rule: PersonalTargetRule) => {
    setPersonalTargets((prev) => {
      const exists = prev.some((t) => t.id === rule.id);
      if (exists) {
        return prev.filter((t) => t.id !== rule.id);
      }
      return [...prev, { ...rule }];
    });
  };

  const handleEditTarget = (t: PersonalTargetRule) => {
    setFormError(null);
    setEditingTargetId(t.id);
    setDraftMetric(t.metric);
    setDraftBasis(t.basis);
    setDraftDirection(
      t.operator === '<' || t.operator === '<=' ? 'minimum_lower' : 'limit_upper',
    );
    setDraftThreshold((t.threshold ?? t.max_inclusive ?? '').replace('.', ','));
    setCustomTargetOpen(true);
  };

  const handleSaveCustomTarget = () => {
    setFormError(null);
    const cleaned = draftThreshold.trim().replace(/,/g, '.');
    if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
      setFormError('Ngưỡng dinh dưỡng phải là số dương hợp lệ.');
      return;
    }
    const dec = new Decimal(cleaned);
    if (!dec.isFinite() || dec.lte(0)) {
      setFormError('Ngưỡng dinh dưỡng phải lớn hơn 0.');
      return;
    }
    if (draftBasis === 'per_kg_day' && !weightInput.trim()) {
      setFormError('Mục tiêu theo kg cân nặng cần nhập Cân nặng ở Bước 1 trước.');
      return;
    }
    const metricMeta = METRIC_OPTIONS.find((m) => m.metric === draftMetric)!;
    const rulePayload: PersonalTargetRule = {
      id: editingTargetId ?? `custom-${draftMetric}-${Date.now()}`,
      metric: draftMetric,
      unit: metricMeta.unit,
      basis: draftBasis,
      operator: draftDirection === 'limit_upper' ? '>' : '<',
      threshold: dec.toFixed(),
      level: 'RED',
      ...(draftBasis === 'per_kg_day' ? { requires_context: ['weight_kg'] } : {}),
      label_vi: `${metricMeta.label} (${draftDirection === 'limit_upper' ? 'không quá' : 'tối thiểu'} ${dec.toFixed().replace('.', ',')} ${metricMeta.unit})`,
      origin: 'clinician_entered',
    };

    if (editingTargetId) {
      setPersonalTargets((prev) =>
        prev.map((item) => (item.id === editingTargetId ? rulePayload : item)),
      );
    } else {
      setPersonalTargets((prev) => [...prev, rulePayload]);
    }
    setEditingTargetId(null);
    setDraftThreshold('');
    setCustomTargetOpen(false);
  };

  const validateBeforeSave = (): {
    context?: FamilyClinicalContext;
    portion?: { amount: string; unit: string };
  } => {
    if (!displayName.trim()) {
      setStep(1);
      throw new Error('Vui lòng nhập tên hiển thị cho thành viên.');
    }

    const ageTrim = ageInput.trim();
    let ageYears: number | undefined;
    if (ageTrim !== '') {
      if (!/^\d+$/.test(ageTrim)) {
        setStep(1);
        throw new Error('Độ tuổi phải là số nguyên dương từ 0 đến 120.');
      }
      const ageNum = Number(ageTrim);
      if (ageNum < 0 || ageNum > 120) {
        setStep(1);
        throw new Error('Độ tuổi phải từ 0 đến 120 tuổi.');
      }
      ageYears = ageNum;
    }

    const hTrim = heightInput.trim().replace(/,/g, '.');
    let heightCm: string | undefined;
    if (hTrim !== '') {
      if (!/^\d+(?:\.\d+)?$/.test(hTrim) || new Decimal(hTrim).lte(0) || new Decimal(hTrim).gt(260)) {
        setStep(1);
        throw new Error('Chiều cao phải lớn hơn 0 cm và tối đa 260 cm.');
      }
      heightCm = new Decimal(hTrim).toFixed();
    }

    const wTrim = weightInput.trim().replace(/,/g, '.');
    let weightKg: string | undefined;
    if (wTrim !== '') {
      if (!/^\d+(?:\.\d+)?$/.test(wTrim) || new Decimal(wTrim).lte(0) || new Decimal(wTrim).gt(400)) {
        setStep(1);
        throw new Error('Cân nặng phải lớn hơn 0 kg và tối đa 400 kg.');
      }
      weightKg = new Decimal(wTrim).toFixed();
    }

    const pTrim = portionAmount.trim().replace(/,/g, '.');
    let portion: { amount: string; unit: string } | undefined;
    if (pTrim !== '') {
      if (!/^\d+(?:\.\d+)?$/.test(pTrim) || new Decimal(pTrim).lte(0) || new Decimal(pTrim).gt(5000)) {
        setStep(4);
        throw new Error('Khẩu phần quen dùng phải lớn hơn 0 và tối đa 5.000.');
      }
      portion = {
        amount: new Decimal(pTrim).toFixed(),
        unit: portionUnit,
      };
    }

    const ctx: FamilyClinicalContext = {
      ...(sex !== 'unknown' ? { sex } : {}),
      ...(ageYears !== undefined ? { age_years: ageYears } : {}),
      ...(heightCm !== undefined ? { height_cm: heightCm } : {}),
      ...(weightKg !== undefined ? { weight_kg: weightKg } : {}),
      ...(showPregnancyQuestion && pregnancyState !== 'unknown'
        ? { pregnancy: pregnancyState === 'yes' }
        : {}),
      ...(selectedConditions.includes('gout') && goutStatus !== 'unknown'
        ? { gout_status: goutStatus }
        : {}),
      ...(selectedConditions.includes('diabetes') && diabetesType !== 'unknown'
        ? { diabetes_type: diabetesType }
        : {}),
      ...(selectedConditions.includes('diabetes') && usesInsulin !== null
        ? { uses_insulin: usesInsulin }
        : {}),
      ...(selectedConditions.includes('ckd') && ckdStage !== 'unknown'
        ? { ckd_stage: ckdStage }
        : {}),
      ...(selectedConditions.includes('ckd') && ckdTherapy !== 'unknown'
        ? { ckd_therapy: ckdTherapy }
        : {}),
      ...(selectedConditions.includes('ckd') && ckdPotassiumRestricted
        ? { ckd_potassium_restricted: true }
        : {}),
      ...(selectedConditions.includes('ckd') && ckdPhosphorusRestricted
        ? { ckd_phosphorus_restricted: true }
        : {}),
    };

    return {
      context: Object.keys(ctx).length > 0 ? ctx : undefined,
      portion,
    };
  };

  const handleSave = async () => {
    setFormError(null);
    let validated: {
      context?: FamilyClinicalContext;
      portion?: { amount: string; unit: string };
    };
    try {
      validated = validateBeforeSave();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Thông tin nhập chưa hợp lệ.';
      setFormError(msg);
      return;
    }

    setSaving(true);
    try {
      const conditionIds = Array.from(
        new Set([
          ...selectedConditions,
          ...(selectedAllergens.length > 0 || customAllergens.length > 0 ? ['food_allergy'] : []),
        ]),
      );
      const preservedLegacyRules = reconcilePreservedLegacyRules(
        editingProfile?.rules,
        selectedConditions,
      );
      const rules = deriveRulesFromMedicalProfile({
        allergen_ids: selectedAllergens,
        condition_ids: conditionIds,
        personal_targets: personalTargets,
        existing_rules: preservedLegacyRules,
      });

      if (editingProfile && ModuleRegistry.profiles.updateProfile) {
        await ModuleRegistry.profiles.updateProfile(editingProfile.id, {
          display_name: displayName.trim(),
          role_label: roleLabel.trim() || undefined,
          allergen_ids: selectedAllergens,
          custom_allergens: customAllergens,
          condition_ids: conditionIds,
          clinical_context: validated.context ?? null,
          personal_targets: personalTargets,
          rules,
          portion: validated.portion ?? null,
        });
      } else if (ModuleRegistry.profiles.createProfile) {
        await ModuleRegistry.profiles.createProfile({
          display_name: displayName.trim(),
          role_label: roleLabel.trim() || undefined,
          allergen_ids: selectedAllergens,
          custom_allergens: customAllergens,
          condition_ids: conditionIds,
          clinical_context: validated.context,
          personal_targets: personalTargets,
          rules,
          ...(validated.portion ? { portion: validated.portion } : {}),
        });
      }
      onSaved?.();
      onClose();
    } catch (err) {
      const msg = toUserFriendlyStorageError(err);
      setFormError(msg);
      if (Platform.OS !== 'web') {
        Alert.alert('Không thể lưu hồ sơ', msg);
      }
    } finally {
      setSaving(false);
    }
  };

  const stepBadgeCount = (s: EditorStep): number => {
    if (s === 2) return selectedAllergens.length + customAllergens.length;
    if (s === 3) return selectedConditions.length;
    if (s === 4) return personalTargets.length + (portionAmount.trim() ? 1 : 0);
    return 0;
  };
  const showHeaderQuickSave = Boolean(editingProfile) || displayName.trim().length > 0;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={handleRequestClose}>
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) }]}>
          {/* Header */}
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title} numberOfLines={1}>
                {editingProfile ? 'Cập nhật hồ sơ sức khỏe' : 'Tạo hồ sơ sức khỏe mới'}
              </Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                Theo dõi dị ứng & bệnh lý riêng cho từng người thân
              </Text>
            </View>
            {showHeaderQuickSave ? (
              <Pressable
                style={({ pressed }) => [
                  styles.quickSaveBtn,
                  saving && { opacity: 0.6 },
                  pressed && !saving && { opacity: 0.82 },
                ]}
                onPress={handleSave}
                disabled={saving}
                hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                accessibilityRole="button"
                accessibilityLabel={saving ? 'Đang lưu hồ sơ' : 'Lưu hồ sơ'}
                accessibilityState={{ disabled: saving, busy: saving }}
              >
                <Text style={styles.quickSaveText}>{saving ? 'Đang lưu' : 'Lưu'}</Text>
              </Pressable>
            ) : null}
            <Pressable
              style={({ pressed }) => [styles.closeBtn, pressed && { opacity: 0.78 }]}
              onPress={handleRequestClose}
              accessibilityRole="button"
              accessibilityLabel="Đóng"
            >
              <Ionicons name="close" size={20} color={COLORS.textSecondary} importantForAccessibility="no" accessible={false} />
            </Pressable>
          </View>

          {/* 4-Step Tabs */}
          <View style={styles.stepBar} accessibilityRole="tablist">
            {STEP_META.map((item) => {
              const active = step === item.step;
              const badge = stepBadgeCount(item.step);
              return (
                <Pressable
                  key={item.step}
                  style={({ pressed }) => [
                    styles.stepPill,
                    active && styles.stepPillActive,
                    pressed && { opacity: 0.84 },
                  ]}
                  onPress={() => {
                    setFormError(null);
                    setStep(item.step);
                  }}
                  accessibilityRole="tab"
                  accessibilityLabel={`Bước ${item.step}: ${item.label}${badge > 0 ? `, ${badge} mục` : ''}`}
                  accessibilityState={{ selected: active }}
                >
                  <Text
                    style={[styles.stepPillText, active && styles.stepPillTextActive]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.82}
                  >
                    {item.step}. {item.label}
                  </Text>
                  {badge > 0 ? (
                    <View style={[styles.stepBadge, active && styles.stepBadgeActive]}>
                      <Text style={[styles.stepBadgeText, active && styles.stepBadgeTextActive]}>
                        {badge}
                      </Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </View>

          <ScrollView
            ref={scrollRef}
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {formError ? (
              <View style={styles.errorBox} accessibilityRole="alert">
                <Ionicons name="alert-circle" size={18} color={COLORS.dangerText} importantForAccessibility="no" accessible={false} />
                <Text style={styles.errorText}>{formError}</Text>
              </View>
            ) : null}

            {/* Quick AI / On-Device Description Assist (Step 1 only, collapsed by default) */}
            {step === 1 ? (
              <View style={styles.assistCard}>
                <Pressable
                  style={({ pressed }) => [styles.assistHeader, pressed && { opacity: 0.84 }]}
                  onPress={() => setAssistOpen((prev) => !prev)}
                  accessibilityRole="button"
                  accessibilityLabel="Mô tả nhanh bằng lời để tự điền"
                  accessibilityState={{ expanded: assistOpen }}
                >
                  <View style={styles.assistTitleRow}>
                    <Ionicons name="sparkles-outline" size={18} color={COLORS.primaryDark} importantForAccessibility="no" accessible={false} />
                    <Text style={styles.assistTitle} numberOfLines={1}>
                      Mô tả nhanh bằng lời · Tự điền
                    </Text>
                  </View>
                  <Ionicons
                    name={assistOpen ? 'chevron-up' : 'chevron-down'}
                    size={18}
                    color={COLORS.textMuted}
                    importantForAccessibility="no"
                    accessible={false}
                  />
                </Pressable>

                {assistSummaryCounts && !assistOpen ? (
                  <Text style={styles.assistFilledHint}>{assistSummaryCounts}</Text>
                ) : null}

                {assistOpen ? (
                  <View style={{ gap: 8, marginTop: 8 }}>
                    <Text style={styles.helperText}>
                      Nhập tự nhiên để tự điền tuổi, chiều cao, cân nặng, dị ứng và bệnh lý. Mọi thông tin chỉ giúp điền nháp để bạn kiểm tra lại.
                    </Text>
                    <TextInput
                      style={styles.assistInput}
                      value={assistQuery}
                      onChangeText={setAssistQuery}
                      placeholder="Ví dụ: Bố 62 tuổi, cao 1m68, nặng 72 kg, bị gout và tăng huyết áp, dị ứng tôm"
                      placeholderTextColor={COLORS.textMuted}
                      multiline
                    />
                    <Pressable
                      style={({ pressed }) => [
                        styles.assistBtn,
                        assistBusy && { opacity: 0.7 },
                        pressed && !assistBusy && { opacity: 0.88 },
                      ]}
                      onPress={handleRunAssist}
                      disabled={assistBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Phân tích và gợi ý điền"
                      accessibilityState={{ disabled: assistBusy, busy: assistBusy }}
                    >
                      {assistBusy ? (
                        <ActivityIndicator size="small" color="#FFFFFF" />
                      ) : (
                        <Ionicons name="flash-outline" size={17} color="#FFFFFF" importantForAccessibility="no" accessible={false} />
                      )}
                      <Text style={styles.assistBtnText}>
                        {assistBusy ? 'Đang phân tích...' : 'Phân tích & gợi ý điền'}
                      </Text>
                    </Pressable>

                    {assistSummaryCounts ? (
                      <View style={styles.assistSummaryBanner}>
                        <Ionicons name="checkmark-circle" size={16} color={COLORS.successText} importantForAccessibility="no" accessible={false} />
                        <Text style={styles.assistFilledHint}>{assistSummaryCounts}</Text>
                      </View>
                    ) : null}

                    {assistResult ? (
                      <View style={styles.assistOutcomeBox}>
                        <View style={styles.assistOutcomeTop}>
                          <Text style={styles.assistOutcomeMode}>
                            {assistResult.mode === 'ai_rag'
                              ? 'Trợ lý AI + Kho tri thức y khoa'
                              : 'Bộ phân tích chuẩn y khoa trên máy'}
                          </Text>
                          {assistResult.citations.length > 0 ? (
                            <Pressable
                              onPress={() => setCitationsExpanded((p) => !p)}
                              hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
                              accessibilityRole="button"
                              accessibilityLabel={citationsExpanded ? 'Ẩn nguồn tham khảo' : 'Xem nguồn tham khảo'}
                              accessibilityState={{ expanded: citationsExpanded }}
                            >
                              <Text style={styles.linkText}>
                                {citationsExpanded ? 'Ẩn nguồn' : `Xem ${assistResult.citations.length} nguồn`}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                        <Text style={styles.assistOutcomeText}>{assistResult.advice_summary_vi}</Text>
                        {citationsExpanded
                          ? assistResult.citations.map((c) => (
                              <Text key={c.source_id} style={styles.citationItem}>
                                • {c.scope}: {c.text}
                              </Text>
                            ))
                          : null}
                        <Text style={styles.assistDisclaimer}>{assistResult.disclaimer_vi}</Text>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* STEP 1: BIOMETRICS */}
            {step === 1 ? (
              <View style={{ gap: 12 }}>
                <Text style={styles.sectionHeading}>Thông tin cơ bản</Text>

                <View style={styles.fieldGroup}>
                  <Text style={styles.inputLabel}>Tên gọi thành viên *</Text>
                  <TextInput
                    style={styles.input}
                    value={displayName}
                    onChangeText={setDisplayName}
                    placeholder="Ví dụ: Bố Hùng, Bé An..."
                    placeholderTextColor={COLORS.textMuted}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text style={styles.inputLabel}>Mối quan hệ (không bắt buộc)</Text>
                  <View style={styles.chipWrap}>
                    {FAMILY_ROLE_PRESETS.map((preset) => {
                      const active = roleLabel === preset;
                      return (
                        <Pressable
                          key={preset}
                          style={({ pressed }) => [
                            styles.choiceChip,
                            active && styles.choiceChipActive,
                            pressed && { opacity: 0.82 },
                          ]}
                          onPress={() => setRoleLabel(active ? '' : preset)}
                          accessibilityRole="button"
                          accessibilityLabel={`Mối quan hệ ${preset}`}
                          accessibilityState={{ selected: active }}
                        >
                          <Text
                            style={[styles.choiceChipText, active && styles.choiceChipTextActive]}
                          >
                            {preset}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={styles.row2}>
                  <View style={[styles.fieldGroup, { flex: 1 }]}>
                    <Text style={styles.inputLabel}>Độ tuổi (năm)</Text>
                    <TextInput
                      style={[styles.input, TABULAR_NUMS]}
                      value={ageInput}
                      onChangeText={setAgeInput}
                      keyboardType="number-pad"
                      placeholder="Chưa rõ"
                      placeholderTextColor={COLORS.textMuted}
                    />
                  </View>

                  <View style={[styles.fieldGroup, { flex: 1.4 }]}>
                    <Text style={styles.inputLabel}>Giới tính sinh học</Text>
                    <View style={styles.segmented}>
                      {(
                        [
                          { id: 'male', label: 'Nam' },
                          { id: 'female', label: 'Nữ' },
                          { id: 'unknown', label: 'Chưa rõ' },
                        ] as const
                      ).map((opt) => {
                        const active = sex === opt.id;
                        return (
                          <Pressable
                            key={opt.id}
                            style={({ pressed }) => [
                              styles.segBtn,
                              active && styles.segBtnActive,
                              pressed && { opacity: 0.84 },
                            ]}
                            onPress={() => setSex(opt.id)}
                            accessibilityRole="radio"
                            accessibilityLabel={`Giới tính ${opt.label}`}
                            accessibilityState={{ selected: active }}
                          >
                            <Text style={[styles.segText, active && styles.segTextActive]}>
                              {opt.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                </View>

                <View style={styles.row2}>
                  <View style={[styles.fieldGroup, { flex: 1 }]}>
                    <Text style={styles.inputLabel}>Chiều cao (cm)</Text>
                    <TextInput
                      style={[styles.input, TABULAR_NUMS]}
                      value={heightInput}
                      onChangeText={setHeightInput}
                      keyboardType="decimal-pad"
                      placeholder="VD: 168"
                      placeholderTextColor={COLORS.textMuted}
                    />
                  </View>
                  <View style={[styles.fieldGroup, { flex: 1 }]}>
                    <Text style={styles.inputLabel}>Cân nặng (kg)</Text>
                    <TextInput
                      style={[styles.input, TABULAR_NUMS]}
                      value={weightInput}
                      onChangeText={setWeightInput}
                      keyboardType="decimal-pad"
                      placeholder="VD: 65"
                      placeholderTextColor={COLORS.textMuted}
                    />
                  </View>
                </View>

                <Text style={styles.helperText}>
                  Có thể để trống nếu chưa đo chính xác — hệ thống sẽ giữ trạng thái “Chưa rõ”.
                </Text>

                {guidance.bmi ? (
                  <View style={styles.bmiCard}>
                    <View style={styles.bmiTopRow}>
                      <View>
                        <Text style={styles.bmiTitle}>Chỉ số BMI tham khảo</Text>
                        <Text style={[styles.bmiValue, TABULAR_NUMS]}>{guidance.bmi.bmiFormatted}</Text>
                      </View>
                      <View
                        style={[
                          styles.bmiBadge,
                          guidance.bmi.tone === 'success'
                            ? { backgroundColor: COLORS.successBg, borderColor: COLORS.successBorder }
                            : guidance.bmi.tone === 'danger'
                              ? { backgroundColor: COLORS.dangerBg, borderColor: COLORS.dangerBorder }
                              : guidance.bmi.tone === 'warning'
                                ? { backgroundColor: COLORS.warningBg, borderColor: COLORS.warningBorder }
                                : { backgroundColor: COLORS.neutralBg, borderColor: COLORS.neutralBorder },
                        ]}
                      >
                        <Text
                          style={[
                            styles.bmiBadgeText,
                            guidance.bmi.tone === 'success'
                              ? { color: COLORS.successText }
                              : guidance.bmi.tone === 'danger'
                                ? { color: COLORS.dangerText }
                                : guidance.bmi.tone === 'warning'
                                  ? { color: COLORS.warningText }
                                  : { color: COLORS.neutralText },
                          ]}
                        >
                          {guidance.bmi.categoryLabel}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.bmiNote}>{guidance.bmi.noteVi}</Text>
                  </View>
                ) : null}

                {showPregnancyQuestion ? (
                  <View style={styles.fieldGroup}>
                    <Text style={styles.inputLabel}>Đang mang thai?</Text>
                    <View style={styles.segmented}>
                      {(
                        [
                          { id: 'no', label: 'Không' },
                          { id: 'yes', label: 'Đang mang thai' },
                          { id: 'unknown', label: 'Chưa rõ' },
                        ] as const
                      ).map((opt) => {
                        const active = pregnancyState === opt.id;
                        return (
                          <Pressable
                            key={opt.id}
                            style={({ pressed }) => [
                              styles.segBtn,
                              active && styles.segBtnActive,
                              pressed && { opacity: 0.84 },
                            ]}
                            onPress={() => setPregnancyState(opt.id)}
                            accessibilityRole="radio"
                            accessibilityLabel={`Đang mang thai: ${opt.label}`}
                            accessibilityState={{ selected: active }}
                          >
                            <Text style={[styles.segText, active && styles.segTextActive]}>
                              {opt.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* STEP 2: ALLERGENS (28 groups + Custom) */}
            {step === 2 ? (
              <View style={{ gap: 12 }}>
                <Text style={styles.sectionHeading}>Dị ứng thực phẩm (28 nhóm chuẩn quốc tế)</Text>

                <View style={styles.searchBox}>
                  <Ionicons name="search-outline" size={18} color={COLORS.textMuted} importantForAccessibility="no" accessible={false} />
                  <TextInput
                    style={styles.searchInput}
                    value={allergenQuery}
                    onChangeText={setAllergenQuery}
                    placeholder="Tìm nhanh: tôm, sữa, mè, hạnh nhân..."
                    placeholderTextColor={COLORS.textMuted}
                  />
                  {allergenQuery ? (
                    <Pressable
                      onPress={() => setAllergenQuery('')}
                      hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                      accessibilityRole="button"
                      accessibilityLabel="Xóa từ khóa tìm kiếm dị ứng"
                    >
                      <Ionicons name="close-circle" size={19} color={COLORS.textMuted} importantForAccessibility="no" accessible={false} />
                    </Pressable>
                  ) : null}
                </View>

                {fdaAllergens.length > 0 ? (
                  <View style={{ gap: 8 }}>
                    <Text style={styles.subGroupTitle}>9 nhóm dị ứng phổ biến nhất</Text>
                    <View style={styles.chipWrap}>
                      {fdaAllergens.map((alg) => {
                        const active = selectedAllergens.includes(alg.id);
                        return (
                          <Pressable
                            key={alg.id}
                            style={({ pressed }) => [
                              styles.choiceChip,
                              active && styles.allergenActiveChip,
                              pressed && { opacity: 0.82 },
                            ]}
                            onPress={() => toggleAllergen(alg.id)}
                            accessibilityRole="checkbox"
                            accessibilityLabel={`Dị ứng ${alg.label_vi}`}
                            accessibilityState={{ checked: active }}
                          >
                            <Ionicons
                              name={active ? 'checkmark-circle' : 'add-circle-outline'}
                              size={16}
                              color={active ? COLORS.dangerText : COLORS.textMuted}
                              importantForAccessibility="no"
                              accessible={false}
                            />
                            <Text
                              style={[
                                styles.choiceChipText,
                                active && styles.allergenActiveChipText,
                              ]}
                            >
                              {alg.label_vi}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {extendedAllergens.length > 0 ? (
                  <View style={styles.expandBox}>
                    <Pressable
                      style={({ pressed }) => [styles.expandHeader, pressed && { opacity: 0.82 }]}
                      onPress={() => setExtendedOpen((prev) => !prev)}
                      accessibilityRole="button"
                      accessibilityLabel="Mở rộng 19 nhóm dị ứng khác"
                      accessibilityState={{ expanded: extendedOpen || allergenQuery.trim().length > 0 }}
                    >
                      <Text style={styles.subGroupTitle}>
                        19 nhóm khác (Dừa, Mực/Sò, Ngũ cốc & Các loại hạt)
                        {selectedExtendedCount > 0 ? ` · Đã chọn ${selectedExtendedCount}` : ''}
                      </Text>
                      <Ionicons
                        name={extendedOpen || allergenQuery.trim() ? 'chevron-up' : 'chevron-down'}
                        size={18}
                        color={COLORS.textMuted}
                        importantForAccessibility="no"
                        accessible={false}
                      />
                    </Pressable>

                    {extendedOpen || allergenQuery.trim().length > 0 ? (
                      <View style={[styles.chipWrap, { marginTop: 8 }]}>
                        {extendedAllergens.map((alg) => {
                          const active = selectedAllergens.includes(alg.id);
                          return (
                            <Pressable
                              key={alg.id}
                              style={({ pressed }) => [
                                styles.choiceChip,
                                active && styles.allergenActiveChip,
                                pressed && { opacity: 0.82 },
                              ]}
                              onPress={() => toggleAllergen(alg.id)}
                              accessibilityRole="checkbox"
                              accessibilityLabel={`Dị ứng ${alg.label_vi}`}
                              accessibilityState={{ checked: active }}
                            >
                              <Ionicons
                                name={active ? 'checkmark-circle' : 'add-circle-outline'}
                                size={16}
                                color={active ? COLORS.dangerText : COLORS.textMuted}
                                importantForAccessibility="no"
                                accessible={false}
                              />
                              <Text
                                style={[
                                  styles.choiceChipText,
                                  active && styles.allergenActiveChipText,
                                ]}
                              >
                                {alg.label_vi}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                ) : null}

                <View style={styles.fieldGroup}>
                  <Text style={styles.inputLabel}>Dị ứng riêng khác ngoài danh sách</Text>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <TextInput
                      style={[styles.input, { flex: 1 }]}
                      value={customAllergenDraft}
                      onChangeText={setCustomAllergenDraft}
                      placeholder="VD: nhộng tằm, xoài, mật ong"
                      placeholderTextColor={COLORS.textMuted}
                      onSubmitEditing={handleAddCustomAllergens}
                    />
                    <Pressable
                      style={({ pressed }) => [styles.smallAddBtn, pressed && { opacity: 0.85 }]}
                      onPress={handleAddCustomAllergens}
                      accessibilityRole="button"
                      accessibilityLabel="Thêm dị ứng riêng"
                    >
                      <Text style={styles.smallAddBtnText}>+ Thêm</Text>
                    </Pressable>
                  </View>
                  {customAllergens.length > 0 ? (
                    <View style={[styles.chipWrap, { marginTop: 6 }]}>
                      {customAllergens.map((name) => (
                        <Pressable
                          key={name}
                          style={({ pressed }) => [
                            styles.choiceChip,
                            styles.allergenActiveChip,
                            pressed && { opacity: 0.8 },
                          ]}
                          onPress={() =>
                            setCustomAllergens((prev) => prev.filter((item) => item !== name))
                          }
                          accessibilityRole="button"
                          accessibilityLabel={`Xóa dị ứng ${name}`}
                        >
                          <Text style={styles.allergenActiveChipText}>{name}</Text>
                          <Ionicons name="close" size={14} color={COLORS.dangerText} importantForAccessibility="no" accessible={false} />
                        </Pressable>
                      ))}
                    </View>
                  ) : null}
                </View>
              </View>
            ) : null}

            {/* STEP 3: CONDITIONS & CLINICAL GUIDANCE */}
            {step === 3 ? (
              <View style={{ gap: 12 }}>
                <Text style={styles.sectionHeading}>Bệnh lý nền & Gợi ý dinh dưỡng</Text>
                <Text style={styles.helperText}>
                  Chọn các tình trạng sức khỏe đang theo dõi (có thể chọn nhiều mục để hệ thống tự cảnh báo tương tác bệnh đồng mắc).
                </Text>

                {CONDITION_CATALOG.filter((c) => c.selectable).map((cond) => {
                  const active = selectedConditions.includes(cond.id);
                  return (
                    <View
                      key={cond.id}
                      style={[styles.conditionCard, active && styles.conditionCardActive]}
                    >
                      <Pressable
                        style={({ pressed }) => [styles.conditionHeader, pressed && { opacity: 0.84 }]}
                        onPress={() => toggleCondition(cond.id)}
                        accessibilityRole="checkbox"
                        accessibilityLabel={cond.label_vi}
                        accessibilityState={{ checked: active }}
                      >
                        <View style={{ flex: 1, gap: 2 }}>
                          <Text
                            style={[
                              styles.conditionTitle,
                              active && { color: COLORS.primaryDeep },
                            ]}
                          >
                            {cond.label_vi}
                          </Text>
                          <Text style={styles.conditionDesc}>{cond.description_vi}</Text>
                        </View>
                        <Ionicons
                          name={active ? 'checkbox' : 'square-outline'}
                          size={24}
                          color={active ? COLORS.primaryDeep : COLORS.textMuted}
                          importantForAccessibility="no"
                          accessible={false}
                        />
                      </Pressable>

                      {/* Dynamic Sub-Questions per Condition */}
                      {active && cond.id === 'gout' ? (
                        <View style={styles.subPanel}>
                          <Text style={styles.subPanelLabel}>Tình trạng xác nhận:</Text>
                          <View style={styles.chipWrap}>
                            {(
                              [
                                { id: 'confirmed_gout', label: 'Đã chẩn đoán gout' },
                                { id: 'asymptomatic_hyperuricemia', label: 'Chỉ tăng axit uric máu' },
                                { id: 'unknown', label: 'Chưa rõ' },
                              ] as const
                            ).map((opt) => (
                              <Pressable
                                key={opt.id}
                                style={({ pressed }) => [
                                  styles.miniChip,
                                  goutStatus === opt.id && styles.miniChipActive,
                                  pressed && { opacity: 0.82 },
                                ]}
                                onPress={() => setGoutStatus(opt.id)}
                                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                                accessibilityRole="radio"
                                accessibilityLabel={opt.label}
                                accessibilityState={{ selected: goutStatus === opt.id }}
                              >
                                <Text
                                  style={[
                                    styles.miniChipText,
                                    goutStatus === opt.id && styles.miniChipTextActive,
                                  ]}
                                >
                                  {opt.label}
                                </Text>
                              </Pressable>
                            ))}
                          </View>
                        </View>
                      ) : null}

                      {active && cond.id === 'diabetes' ? (
                        <View style={styles.subPanel}>
                          <Text style={styles.subPanelLabel}>Phân loại đái tháo đường:</Text>
                          <View style={styles.chipWrap}>
                            {(
                              [
                                { id: 'type2', label: 'Típ 2' },
                                { id: 'type1', label: 'Típ 1' },
                                { id: 'gestational', label: 'Thai kỳ' },
                                { id: 'prediabetes', label: 'Tiền ĐTĐ' },
                                { id: 'unknown', label: 'Chưa rõ' },
                              ] as const
                            ).map((opt) => (
                              <Pressable
                                key={opt.id}
                                style={({ pressed }) => [
                                  styles.miniChip,
                                  diabetesType === opt.id && styles.miniChipActive,
                                  pressed && { opacity: 0.82 },
                                ]}
                                onPress={() => {
                                  setDiabetesType(opt.id);
                                  if (opt.id === 'gestational') {
                                    setSex('female');
                                    setPregnancyState('yes');
                                  }
                                }}
                                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                                accessibilityRole="radio"
                                accessibilityLabel={`Đái tháo đường ${opt.label}`}
                                accessibilityState={{ selected: diabetesType === opt.id }}
                              >
                                <Text
                                  style={[
                                    styles.miniChipText,
                                    diabetesType === opt.id && styles.miniChipTextActive,
                                  ]}
                                >
                                  {opt.label}
                                </Text>
                              </Pressable>
                            ))}
                          </View>
                          <Text style={[styles.subPanelLabel, { marginTop: 6 }]}>
                            Có đang tiêm Insulin?
                          </Text>
                          <View style={styles.chipWrap}>
                            {(
                              [
                                { val: true, label: 'Có dùng Insulin' },
                                { val: false, label: 'Không' },
                                { val: null, label: 'Chưa rõ' },
                              ] as const
                            ).map((opt) => (
                              <Pressable
                                key={String(opt.val)}
                                style={({ pressed }) => [
                                  styles.miniChip,
                                  usesInsulin === opt.val && styles.miniChipActive,
                                  pressed && { opacity: 0.82 },
                                ]}
                                onPress={() => setUsesInsulin(opt.val)}
                                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                                accessibilityRole="radio"
                                accessibilityLabel={`Tiêm Insulin: ${opt.label}`}
                                accessibilityState={{ selected: usesInsulin === opt.val }}
                              >
                                <Text
                                  style={[
                                    styles.miniChipText,
                                    usesInsulin === opt.val && styles.miniChipTextActive,
                                  ]}
                                >
                                  {opt.label}
                                </Text>
                              </Pressable>
                            ))}
                          </View>
                        </View>
                      ) : null}

                      {active && cond.id === 'ckd' ? (
                        <View style={styles.subPanel}>
                          <Text style={styles.subPanelLabel}>Giai đoạn bệnh thận:</Text>
                          <View style={styles.chipWrap}>
                            {CKD_STAGE_OPTIONS.map((st) => (
                              <Pressable
                                key={st.id}
                                style={({ pressed }) => [
                                  styles.miniChip,
                                  ckdStage === st.id && styles.miniChipActive,
                                  pressed && { opacity: 0.82 },
                                ]}
                                onPress={() => setCkdStage(st.id)}
                                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                                accessibilityRole="radio"
                                accessibilityLabel={`Giai đoạn ${st.label}`}
                                accessibilityState={{ selected: ckdStage === st.id }}
                              >
                                <Text
                                  style={[
                                    styles.miniChipText,
                                    ckdStage === st.id && styles.miniChipTextActive,
                                  ]}
                                >
                                  {st.label}
                                </Text>
                              </Pressable>
                            ))}
                          </View>

                          <Text style={[styles.subPanelLabel, { marginTop: 6 }]}>
                            Hình thức điều trị:
                          </Text>
                          <View style={styles.chipWrap}>
                            {(
                              [
                                { id: 'non_dialysis', label: 'Chưa lọc máu' },
                                { id: 'dialysis', label: 'Đang lọc máu / chạy thận' },
                                { id: 'transplant', label: 'Đã ghép thận' },
                                { id: 'unknown', label: 'Chưa rõ' },
                              ] as const
                            ).map((opt) => (
                              <Pressable
                                key={opt.id}
                                style={({ pressed }) => [
                                  styles.miniChip,
                                  ckdTherapy === opt.id && styles.miniChipActive,
                                  pressed && { opacity: 0.82 },
                                ]}
                                onPress={() => setCkdTherapy(opt.id)}
                                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                                accessibilityRole="radio"
                                accessibilityLabel={opt.label}
                                accessibilityState={{ selected: ckdTherapy === opt.id }}
                              >
                                <Text
                                  style={[
                                    styles.miniChipText,
                                    ckdTherapy === opt.id && styles.miniChipTextActive,
                                  ]}
                                >
                                  {opt.label}
                                </Text>
                              </Pressable>
                            ))}
                          </View>

                          <View style={[styles.chipWrap, { marginTop: 6 }]}>
                            <Pressable
                              style={({ pressed }) => [
                                styles.miniChip,
                                ckdPotassiumRestricted && styles.miniChipActive,
                                pressed && { opacity: 0.82 },
                              ]}
                              onPress={() => setCkdPotassiumRestricted((p) => !p)}
                              hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                              accessibilityRole="checkbox"
                              accessibilityLabel="Bác sĩ nhắc kiêng Kali"
                              accessibilityState={{ checked: ckdPotassiumRestricted }}
                            >
                              <Text
                                style={[
                                  styles.miniChipText,
                                  ckdPotassiumRestricted && styles.miniChipTextActive,
                                ]}
                              >
                                {ckdPotassiumRestricted ? '✓ ' : ''}Bác sĩ nhắc kiêng Kali
                              </Text>
                            </Pressable>
                            <Pressable
                              style={({ pressed }) => [
                                styles.miniChip,
                                ckdPhosphorusRestricted && styles.miniChipActive,
                                pressed && { opacity: 0.82 },
                              ]}
                              onPress={() => setCkdPhosphorusRestricted((p) => !p)}
                              hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                              accessibilityRole="checkbox"
                              accessibilityLabel="Kiêng phụ gia Phốt pho"
                              accessibilityState={{ checked: ckdPhosphorusRestricted }}
                            >
                              <Text
                                style={[
                                  styles.miniChipText,
                                  ckdPhosphorusRestricted && styles.miniChipTextActive,
                                ]}
                              >
                                {ckdPhosphorusRestricted ? '✓ ' : ''}Kiêng phụ gia Phốt pho
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                      ) : null}
                    </View>
                  );
                })}

                {/* Comorbidity Alerts */}
                {guidance.comorbidity_alerts.map((alert) => (
                  <View key={alert.id} style={styles.comorbidityBox}>
                    <View style={styles.guidanceItemHead}>
                      <Ionicons name="warning" size={16} color={COLORS.warningText} />
                      <Text style={styles.comorbidityTitle}>{alert.title_vi}</Text>
                    </View>
                    <Text style={styles.comorbidityBody}>{alert.detail_vi}</Text>
                    <Text style={styles.sourceCaption}>Nguồn: {alert.source_label_vi}</Text>
                  </View>
                ))}

                {/* Instant Clinical Reference Guidance Card */}
                {guidance.avoid_items.length > 0 ||
                guidance.prefer_and_notes.length > 0 ||
                guidance.reference_targets.length > 0 ? (
                  <View style={styles.guidanceCard}>
                    <View style={styles.guidanceHeader}>
                      <Ionicons name="medkit-outline" size={18} color={COLORS.primaryDeep} />
                      <Text style={styles.guidanceCardTitle}>
                        Gợi ý dinh dưỡng nhanh theo bệnh lý & thể trạng
                      </Text>
                    </View>

                    {guidance.avoid_items.length > 0 ? (
                      <View style={{ gap: 6 }}>
                        <View style={styles.guidanceSectionHead}>
                          <Ionicons name="close-circle-outline" size={16} color={COLORS.dangerText} importantForAccessibility="no" accessible={false} />
                          <Text style={styles.guidanceSubheadDanger}>Nên tránh / Hạn chế trên nhãn</Text>
                        </View>
                        {guidance.avoid_items.map((item) => (
                          <View key={item.id} style={styles.guidanceRow}>
                            <Text style={styles.guidanceItemTitle}>• {item.title_vi}</Text>
                            <Text style={styles.guidanceItemDetail}>{item.detail_vi}</Text>
                            <Text style={styles.sourceCaption}>Nguồn: {item.source_label_vi}</Text>
                          </View>
                        ))}
                      </View>
                    ) : null}

                    {guidance.prefer_and_notes.length > 0 ? (
                      <View style={{ gap: 6, marginTop: 6 }}>
                        <View style={styles.guidanceSectionHead}>
                          <Ionicons name="checkmark-circle-outline" size={16} color={COLORS.successText} importantForAccessibility="no" accessible={false} />
                          <Text style={styles.guidanceSubheadOk}>Nên ưu tiên & Lưu ý an toàn</Text>
                        </View>
                        {guidance.prefer_and_notes.map((item) => (
                          <View key={item.id} style={styles.guidanceRow}>
                            <Text style={styles.guidanceItemTitle}>• {item.title_vi}</Text>
                            <Text style={styles.guidanceItemDetail}>{item.detail_vi}</Text>
                            <Text style={styles.sourceCaption}>Nguồn: {item.source_label_vi}</Text>
                          </View>
                        ))}
                      </View>
                    ) : null}

                    {guidance.reference_targets.length > 0 ? (
                      <View style={{ gap: 8, marginTop: 6 }}>
                        <View style={styles.guidanceSectionHead}>
                          <Ionicons name="options-outline" size={16} color={COLORS.primaryDark} importantForAccessibility="no" accessible={false} />
                          <Text style={styles.guidanceSubheadRef}>
                            Mốc định lượng tham khảo (Bấm để áp dụng)
                          </Text>
                        </View>
                        {guidance.reference_targets.map((ref) => {
                          const applied = personalTargets.some((t) => t.id === ref.rule.id);
                          return (
                            <View key={ref.id} style={styles.refTargetBox}>
                              <View style={{ flex: 1, gap: 2 }}>
                                <Text style={styles.guidanceItemTitle}>{ref.title_vi}</Text>
                                <Text style={styles.guidanceItemDetail}>{ref.subtitle_vi}</Text>
                                <Text style={styles.sourceCaption}>
                                  Nguồn: {ref.source_label_vi}
                                </Text>
                              </View>
                              <Pressable
                                style={({ pressed }) => [
                                  styles.applyRefBtn,
                                  applied && styles.applyRefBtnActive,
                                  pressed && { opacity: 0.84 },
                                ]}
                                onPress={() => toggleReferenceTarget(ref.rule)}
                                hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                                accessibilityRole="button"
                                accessibilityLabel={`${applied ? 'Bỏ áp dụng' : 'Áp dụng'} ${ref.title_vi}`}
                                accessibilityState={{ selected: applied }}
                              >
                                <Text
                                  style={[
                                    styles.applyRefBtnText,
                                    applied && styles.applyRefBtnTextActive,
                                  ]}
                                >
                                  {applied ? '✓ Đã áp dụng' : '+ Áp dụng'}
                                </Text>
                              </Pressable>
                            </View>
                          );
                        })}
                      </View>
                    ) : null}

                    <Text style={styles.disclaimerBox}>{guidance.disclaimer_vi}</Text>
                  </View>
                ) : (
                  <View style={styles.emptyGuidance}>
                    <Ionicons name="information-circle-outline" size={18} color={COLORS.textMuted} importantForAccessibility="no" accessible={false} />
                    <Text style={styles.emptyGuidanceText}>
                      Chọn một hoặc nhiều bệnh lý phía trên để xem hướng dẫn thành phần nên tránh và mốc tham khảo chuẩn y khoa.
                    </Text>
                  </View>
                )}
              </View>
            ) : null}

            {/* STEP 4: PERSONAL TARGETS & PORTION */}
            {step === 4 ? (
              <View style={{ gap: 12 }}>
                <Text style={styles.sectionHeading}>Mục tiêu dinh dưỡng cá nhân (Tuỳ chọn)</Text>
                <Text style={styles.helperText}>
                  Nếu bác sĩ giao hạn mức cụ thể hoặc bạn vừa áp dụng từ Thẻ gợi ý, mục tiêu sẽ hiển thị tại đây. Có thể bỏ trống hoàn toàn nếu chưa có chỉ định số.
                </Text>

                {personalTargets.length === 0 ? (
                  <View style={styles.emptyGuidance}>
                    <Ionicons name="options-outline" size={18} color={COLORS.textMuted} importantForAccessibility="no" accessible={false} />
                    <Text style={styles.emptyGuidanceText}>
                      Chưa có ngưỡng số cá nhân nào được đặt. Ứng dụng vẫn tự kiểm tra dị nguyên và thành phần theo bệnh lý đã chọn.
                    </Text>
                  </View>
                ) : (
                  <View style={{ gap: 8 }}>
                    {personalTargets.map((t) => (
                      <View key={t.id} style={styles.targetRow}>
                        <View style={{ flex: 1, gap: 4 }}>
                          <Text style={[styles.targetSummary, TABULAR_NUMS]}>
                            {formatTargetSummaryVi(t)}
                          </Text>
                          <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
                            <View style={styles.originBadge}>
                              <Text style={styles.originBadgeText}>
                                {t.origin === 'reference_applied'
                                  ? 'Mốc tham khảo y khoa'
                                  : 'Theo bác sĩ / Tự đặt'}
                              </Text>
                            </View>
                          </View>
                        </View>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <Pressable
                            style={({ pressed }) => [styles.editTargetBtn, pressed && { opacity: 0.8 }]}
                            onPress={() => handleEditTarget(t)}
                            hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                            accessibilityRole="button"
                            accessibilityLabel={`Sửa mục tiêu ${formatTargetSummaryVi(t)}`}
                          >
                            <Ionicons name="create-outline" size={17} color={COLORS.primaryDark} importantForAccessibility="no" accessible={false} />
                          </Pressable>
                          <Pressable
                            style={({ pressed }) => [styles.removeTargetBtn, pressed && { opacity: 0.8 }]}
                            onPress={() => {
                              if (editingTargetId === t.id) {
                                setEditingTargetId(null);
                                setCustomTargetOpen(false);
                              }
                              setPersonalTargets((prev) => prev.filter((item) => item.id !== t.id));
                            }}
                            hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                            accessibilityRole="button"
                            accessibilityLabel={`Xóa mục tiêu ${formatTargetSummaryVi(t)}`}
                          >
                            <Ionicons name="trash-outline" size={17} color={COLORS.dangerText} importantForAccessibility="no" accessible={false} />
                          </Pressable>
                        </View>
                      </View>
                    ))}
                  </View>
                )}

                {!customTargetOpen ? (
                  <Pressable
                    style={({ pressed }) => [styles.addCustomTargetToggle, pressed && { opacity: 0.85 }]}
                    onPress={() => {
                      setEditingTargetId(null);
                      setDraftMetric('sodium_mg');
                      setDraftBasis('per_day');
                      setDraftDirection('limit_upper');
                      setDraftThreshold('');
                      setCustomTargetOpen(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Thêm ngưỡng riêng theo bác sĩ"
                  >
                    <Ionicons name="add-circle-outline" size={18} color={COLORS.primaryDeep} importantForAccessibility="no" accessible={false} />
                    <Text style={styles.addCustomTargetToggleText}>
                      Thêm ngưỡng riêng theo bác sĩ
                    </Text>
                  </Pressable>
                ) : (
                  <View style={styles.customTargetForm}>
                    <Text style={styles.subPanelLabel}>Chỉ số theo dõi</Text>
                    <View style={styles.chipWrap}>
                      {METRIC_OPTIONS.map((m) => {
                        const active = draftMetric === m.metric;
                        return (
                          <Pressable
                            key={m.metric}
                            style={({ pressed }) => [
                              styles.miniChip,
                              active && styles.miniChipActive,
                              pressed && { opacity: 0.82 },
                            ]}
                            onPress={() => setDraftMetric(m.metric)}
                            accessibilityRole="radio"
                            accessibilityLabel={`${m.label} (${m.unit})`}
                            accessibilityState={{ selected: active }}
                          >
                            <Text
                              style={[
                                styles.miniChipText,
                                active && styles.miniChipTextActive,
                              ]}
                            >
                              {m.label} ({m.unit})
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>

                    <Text style={styles.subPanelLabel}>Tính theo</Text>
                    <View style={styles.chipWrap}>
                      {BASIS_OPTIONS.map((b) => {
                        const active = draftBasis === b.basis;
                        return (
                          <Pressable
                            key={b.basis}
                            style={({ pressed }) => [
                              styles.miniChip,
                              active && styles.miniChipActive,
                              pressed && { opacity: 0.82 },
                            ]}
                            onPress={() => setDraftBasis(b.basis)}
                            accessibilityRole="radio"
                            accessibilityLabel={`Tính theo ${b.label}`}
                            accessibilityState={{ selected: active }}
                          >
                            <Text
                              style={[
                                styles.miniChipText,
                                active && styles.miniChipTextActive,
                              ]}
                            >
                              {b.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>

                    <Text style={styles.subPanelLabel}>Điều kiện</Text>
                    <View style={styles.chipWrap}>
                      <Pressable
                        style={({ pressed }) => [
                          styles.miniChip,
                          draftDirection === 'limit_upper' && styles.miniChipActive,
                          pressed && { opacity: 0.82 },
                        ]}
                        onPress={() => setDraftDirection('limit_upper')}
                        accessibilityRole="radio"
                        accessibilityLabel="Cảnh báo khi vượt quá"
                        accessibilityState={{ selected: draftDirection === 'limit_upper' }}
                      >
                        <Text
                          style={[
                            styles.miniChipText,
                            draftDirection === 'limit_upper' && styles.miniChipTextActive,
                          ]}
                        >
                          Cảnh báo khi vượt quá (&gt;)
                        </Text>
                      </Pressable>
                      <Pressable
                        style={({ pressed }) => [
                          styles.miniChip,
                          draftDirection === 'minimum_lower' && styles.miniChipActive,
                          pressed && { opacity: 0.82 },
                        ]}
                        onPress={() => setDraftDirection('minimum_lower')}
                        accessibilityRole="radio"
                        accessibilityLabel="Cảnh báo khi thấp hơn"
                        accessibilityState={{ selected: draftDirection === 'minimum_lower' }}
                      >
                        <Text
                          style={[
                            styles.miniChipText,
                            draftDirection === 'minimum_lower' && styles.miniChipTextActive,
                          ]}
                        >
                          Cảnh báo khi thấp hơn (&lt;)
                        </Text>
                      </Pressable>
                    </View>

                    <Text style={styles.subPanelLabel}>
                      Giá trị ({METRIC_OPTIONS.find((m) => m.metric === draftMetric)?.unit})
                    </Text>
                    <TextInput
                      style={[styles.input, TABULAR_NUMS]}
                      value={draftThreshold}
                      onChangeText={setDraftThreshold}
                      keyboardType="decimal-pad"
                      placeholder="VD: 1500 hoặc 0.8"
                      placeholderTextColor={COLORS.textMuted}
                    />

                    <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                      <Pressable
                        style={({ pressed }) => [styles.cancelSmallBtn, pressed && { opacity: 0.82 }]}
                        onPress={() => {
                          setEditingTargetId(null);
                          setCustomTargetOpen(false);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel="Đóng biểu mẫu mục tiêu"
                      >
                        <Text style={styles.cancelSmallBtnText}>Đóng</Text>
                      </Pressable>
                      <Pressable
                        style={({ pressed }) => [styles.saveSmallBtn, pressed && { opacity: 0.86 }]}
                        onPress={handleSaveCustomTarget}
                        accessibilityRole="button"
                        accessibilityLabel={editingTargetId ? 'Cập nhật mục tiêu' : 'Thêm mục tiêu'}
                      >
                        <Text style={styles.saveSmallBtnText}>
                          {editingTargetId ? 'Cập nhật mục tiêu' : 'Thêm mục tiêu'}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                )}

                {/* Optional Default Portion Setting */}
                <View style={styles.portionBox}>
                  <View style={styles.portionBoxHeader}>
                    <Text style={styles.inputLabel}>Khẩu phần quen dùng (Tuỳ chọn)</Text>
                    {portionAmount.trim() ? (
                      <Pressable
                        style={({ pressed }) => [styles.clearPortionBtn, pressed && { opacity: 0.78 }]}
                        onPress={() => setPortionAmount('')}
                        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                        accessibilityRole="button"
                        accessibilityLabel="Xóa khẩu phần quen dùng để tự dùng theo bao bì"
                      >
                        <Text style={styles.clearPortionText}>Xóa (dùng theo bao bì)</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  <View style={styles.row2}>
                    <TextInput
                      style={[styles.input, TABULAR_NUMS, { flex: 1.2 }]}
                      value={portionAmount}
                      onChangeText={setPortionAmount}
                      keyboardType="decimal-pad"
                      placeholder="VD: 200 hoặc 30"
                      placeholderTextColor={COLORS.textMuted}
                    />
                    <View style={[styles.segmented, { flex: 1 }]}>
                      {(['g', 'mL'] as const).map((unitOpt) => {
                        const active = portionUnit === unitOpt;
                        return (
                          <Pressable
                            key={unitOpt}
                            style={({ pressed }) => [
                              styles.segBtn,
                              active && styles.segBtnActive,
                              pressed && { opacity: 0.84 },
                            ]}
                            onPress={() => setPortionUnit(unitOpt)}
                            accessibilityRole="radio"
                            accessibilityLabel={`Đơn vị ${unitOpt}`}
                            accessibilityState={{ selected: active }}
                          >
                            <Text style={[styles.segText, active && styles.segTextActive]}>
                              {unitOpt}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                  <Text style={styles.helperText}>
                    Để trống để ứng dụng tự dùng theo quy cách bao bì của từng sản phẩm.
                  </Text>
                </View>
              </View>
            ) : null}
          </ScrollView>

          {/* Footer Navigation */}
          <View style={styles.footerRow}>
            {step > 1 ? (
              <Pressable
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  saving && { opacity: 0.6 },
                  pressed && !saving && { opacity: 0.82 },
                ]}
                onPress={() => setStep((s) => (s - 1) as EditorStep)}
                disabled={saving}
                accessibilityRole="button"
                accessibilityLabel="Quay lại bước trước"
                accessibilityState={{ disabled: saving }}
              >
                <Text style={styles.secondaryBtnText}>Quay lại</Text>
              </Pressable>
            ) : (
              <Pressable
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  saving && { opacity: 0.6 },
                  pressed && !saving && { opacity: 0.82 },
                ]}
                onPress={handleRequestClose}
                disabled={saving}
                accessibilityRole="button"
                accessibilityLabel="Hủy tạo hoặc sửa hồ sơ"
                accessibilityState={{ disabled: saving }}
              >
                <Text style={styles.secondaryBtnText}>Hủy</Text>
              </Pressable>
            )}

            {step < 4 ? (
              <Pressable
                style={({ pressed }) => [
                  styles.primaryBtn,
                  saving && { opacity: 0.6 },
                  pressed && !saving && { opacity: 0.88 },
                ]}
                onPress={() => {
                  if (step === 1 && !displayName.trim()) {
                    setFormError('Vui lòng nhập tên gọi thành viên trước khi sang bước tiếp.');
                    return;
                  }
                  setFormError(null);
                  setStep((s) => (s + 1) as EditorStep);
                }}
                disabled={saving}
                accessibilityRole="button"
                accessibilityLabel="Sang bước tiếp theo"
                accessibilityState={{ disabled: saving }}
              >
                <Text style={styles.primaryBtnText}>Tiếp theo</Text>
              </Pressable>
            ) : (
              <Pressable
                style={({ pressed }) => [
                  styles.primaryBtn,
                  saving && { opacity: 0.7 },
                  pressed && !saving && { opacity: 0.88 },
                ]}
                onPress={handleSave}
                disabled={saving}
                accessibilityRole="button"
                accessibilityLabel={saving ? 'Đang lưu hồ sơ' : 'Lưu hồ sơ'}
                accessibilityState={{ disabled: saving, busy: saving }}
              >
                <Text style={styles.primaryBtnText}>
                  {saving ? 'Đang lưu...' : 'Lưu hồ sơ'}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: RADIUS.xl,
    borderTopRightRadius: RADIUS.xl,
    height: '92%',
    paddingTop: 16,
    paddingHorizontal: 18,
    paddingBottom: 16,
    gap: 10,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { fontSize: 18, fontWeight: '800', color: COLORS.text },
  subtitle: { fontSize: 12.5, color: COLORS.textMuted, marginTop: 1 },
  quickSaveBtn: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickSaveText: { fontSize: 13.5, fontWeight: '800', color: COLORS.primaryDeep },
  closeBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: COLORS.neutralBg,
    alignItems: 'center',
    justifyContent: 'center',
  },

  stepBar: {
    flexDirection: 'row',
    gap: 6,
    backgroundColor: COLORS.mutedSurface,
    borderRadius: RADIUS.md,
    padding: 4,
  },
  stepPill: {
    flex: 1,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderRadius: RADIUS.sm,
  },
  stepPillActive: {
    backgroundColor: '#FFFFFF',
  },
  stepPillText: { fontSize: 12.5, fontWeight: '700', color: COLORS.textMuted },
  stepPillTextActive: { color: COLORS.primaryDeep },
  stepBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBadgeActive: {
    backgroundColor: COLORS.primaryDeep,
    borderColor: COLORS.primaryDeep,
  },
  stepBadgeText: { fontSize: 11, fontWeight: '800', color: COLORS.primaryDeep },
  stepBadgeTextActive: { color: '#FFFFFF' },

  scroll: { flex: 1 },
  scrollContent: { gap: 12, paddingBottom: 16 },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  errorText: { flex: 1, fontSize: 13, fontWeight: '700', color: COLORS.dangerText },

  assistCard: {
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.lg,
    padding: 12,
  },
  assistHeader: {
    minHeight: 36,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  assistTitleRow: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6 },
  assistTitle: { flex: 1, fontSize: 13.5, fontWeight: '800', color: COLORS.primaryDeep },
  assistSummaryBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: COLORS.successBg,
    borderWidth: 1,
    borderColor: COLORS.successBorder,
    borderRadius: RADIUS.md,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  assistFilledHint: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.successText,
    lineHeight: 17,
    marginTop: 2,
  },
  assistInput: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#BCE3DC',
    borderRadius: RADIUS.md,
    paddingHorizontal: 11,
    paddingVertical: 9,
    minHeight: 54,
    fontSize: 14,
    color: COLORS.text,
    textAlignVertical: 'top',
  },
  assistBtn: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: COLORS.primaryDeep,
    borderRadius: RADIUS.md,
    paddingVertical: 10,
  },
  assistBtnText: { fontSize: 13.5, fontWeight: '700', color: '#FFFFFF' },
  assistOutcomeBox: {
    backgroundColor: '#FFFFFF',
    borderRadius: RADIUS.md,
    padding: 10,
    gap: 5,
    borderWidth: 1,
    borderColor: '#D1FAE5',
  },
  assistOutcomeTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  assistOutcomeMode: { fontSize: 12, fontWeight: '800', color: COLORS.primaryDark },
  linkText: { fontSize: 12.5, fontWeight: '700', color: COLORS.primaryDeep },
  assistOutcomeText: { fontSize: 13, color: COLORS.text, lineHeight: 18 },
  citationItem: { fontSize: 12, color: COLORS.textSecondary, lineHeight: 17 },
  assistDisclaimer: { fontSize: 12, color: COLORS.textMuted, fontStyle: 'italic', lineHeight: 17 },

  sectionHeading: { fontSize: 15.5, fontWeight: '800', color: COLORS.text },
  fieldGroup: { gap: 5 },
  inputLabel: { fontSize: 13, fontWeight: '700', color: COLORS.textSecondary },
  helperText: { fontSize: 12.5, color: COLORS.textMuted, lineHeight: 17 },
  input: {
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14.5,
    color: COLORS.text,
    backgroundColor: COLORS.subtleSurface,
  },
  row2: { flexDirection: 'row', gap: 10 },
  segmented: {
    flexDirection: 'row',
    backgroundColor: COLORS.mutedSurface,
    borderRadius: RADIUS.md,
    padding: 3,
    gap: 3,
  },
  segBtn: {
    flex: 1,
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    borderRadius: RADIUS.sm,
  },
  segBtnActive: { backgroundColor: '#FFFFFF' },
  segText: { fontSize: 12.5, fontWeight: '700', color: COLORS.textMuted },
  segTextActive: { color: COLORS.primaryDeep },

  bmiCard: {
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.lg,
    padding: 12,
    gap: 6,
  },
  bmiTopRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  bmiTitle: { fontSize: 12, fontWeight: '700', color: COLORS.textMuted },
  bmiValue: { fontSize: 22, fontWeight: '800', color: COLORS.text },
  bmiBadge: {
    borderWidth: 1,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  bmiBadgeText: { fontSize: 12.5, fontWeight: '800' },
  bmiNote: { fontSize: 12.5, color: COLORS.textSecondary, lineHeight: 18 },

  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.md,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  searchInput: { flex: 1, fontSize: 14, color: COLORS.text, padding: 0 },
  subGroupTitle: { fontSize: 13, fontWeight: '800', color: COLORS.textSecondary },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  choiceChip: {
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.neutralBg,
  },
  choiceChipActive: {
    borderColor: COLORS.primaryDeep,
    backgroundColor: COLORS.primarySoft,
  },
  choiceChipText: { fontSize: 13, fontWeight: '600', color: COLORS.textSecondary },
  choiceChipTextActive: { color: COLORS.primaryDeep, fontWeight: '700' },
  allergenActiveChip: {
    borderColor: COLORS.dangerBorder,
    backgroundColor: COLORS.dangerBg,
  },
  allergenActiveChipText: { fontSize: 13, fontWeight: '700', color: COLORS.dangerText },

  expandBox: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: 11,
    backgroundColor: COLORS.subtleSurface,
  },
  expandHeader: {
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  smallAddBtn: {
    minHeight: 44,
    backgroundColor: COLORS.primaryDeep,
    borderRadius: RADIUS.md,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  smallAddBtnText: { fontSize: 13.5, fontWeight: '700', color: '#FFFFFF' },

  conditionCard: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.lg,
    padding: 12,
    backgroundColor: '#FFFFFF',
    gap: 8,
  },
  conditionCardActive: {
    borderColor: COLORS.primaryDark,
    backgroundColor: '#F7FCFB',
  },
  conditionHeader: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10 },
  conditionTitle: { fontSize: 14.5, fontWeight: '800', color: COLORS.text },
  conditionDesc: { fontSize: 12.5, color: COLORS.textMuted, lineHeight: 17 },
  subPanel: {
    borderTopWidth: 1,
    borderTopColor: '#D9ECE8',
    paddingTop: 8,
    gap: 6,
  },
  subPanelLabel: { fontSize: 12.5, fontWeight: '700', color: COLORS.textSecondary },
  miniChip: {
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: '#FFFFFF',
    justifyContent: 'center',
  },
  miniChipActive: {
    borderColor: COLORS.primaryDeep,
    backgroundColor: COLORS.primarySoft,
  },
  miniChipText: { fontSize: 12.5, fontWeight: '600', color: COLORS.textSecondary },
  miniChipTextActive: { color: COLORS.primaryDeep, fontWeight: '800' },

  comorbidityBox: {
    backgroundColor: COLORS.warningBg,
    borderWidth: 1,
    borderColor: COLORS.warningBorder,
    borderRadius: RADIUS.lg,
    padding: 12,
    gap: 4,
  },
  comorbidityTitle: { fontSize: 13.5, fontWeight: '800', color: COLORS.warningText },
  comorbidityBody: { fontSize: 12.5, color: COLORS.warningText, lineHeight: 18 },

  guidanceCard: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: RADIUS.lg,
    padding: 13,
    gap: 8,
  },
  guidanceHeader: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  guidanceCardTitle: { flex: 1, fontSize: 14, fontWeight: '800', color: COLORS.primaryDeep },
  guidanceSectionHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  guidanceSubheadDanger: { fontSize: 13, fontWeight: '800', color: COLORS.dangerText },
  guidanceSubheadOk: { fontSize: 13, fontWeight: '800', color: COLORS.successText },
  guidanceSubheadRef: { flex: 1, fontSize: 13, fontWeight: '800', color: COLORS.primaryDark },
  guidanceRow: {
    backgroundColor: '#FFFFFF',
    borderRadius: RADIUS.md,
    padding: 9,
    gap: 2,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  guidanceItemHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  guidanceItemTitle: { fontSize: 13, fontWeight: '800', color: COLORS.text },
  guidanceItemDetail: { fontSize: 12.5, color: COLORS.textSecondary, lineHeight: 18 },
  sourceCaption: { fontSize: 12, fontWeight: '600', color: COLORS.textMuted, marginTop: 2 },

  refTargetBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#FFFFFF',
    borderRadius: RADIUS.md,
    padding: 10,
    borderWidth: 1,
    borderColor: '#BCE3DC',
  },
  applyRefBtn: {
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.primaryDeep,
    alignItems: 'center',
    justifyContent: 'center',
  },
  applyRefBtnActive: {
    backgroundColor: COLORS.successBg,
    borderWidth: 1,
    borderColor: COLORS.successBorder,
  },
  applyRefBtnText: { fontSize: 12.5, fontWeight: '800', color: '#FFFFFF' },
  applyRefBtnTextActive: { color: COLORS.successText },
  disclaimerBox: {
    fontSize: 12,
    color: COLORS.textMuted,
    lineHeight: 17,
    fontStyle: 'italic',
    marginTop: 4,
  },
  emptyGuidance: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: COLORS.neutralBg,
    borderRadius: RADIUS.md,
    padding: 12,
    borderWidth: 1,
    borderColor: COLORS.neutralBorder,
  },
  emptyGuidanceText: { flex: 1, fontSize: 12.5, color: COLORS.textMuted, lineHeight: 18 },

  targetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: 11,
  },
  targetSummary: { fontSize: 13.5, fontWeight: '800', color: COLORS.text },
  originBadge: {
    backgroundColor: COLORS.primarySoft,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: RADIUS.pill,
  },
  originBadgeText: { fontSize: 12, fontWeight: '700', color: COLORS.primaryDark },
  editTargetBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.primarySoft,
  },
  removeTargetBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.dangerBg,
  },
  addCustomTargetToggle: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 11,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.primaryDark,
    backgroundColor: COLORS.primarySoft,
  },
  addCustomTargetToggleText: { fontSize: 13.5, fontWeight: '800', color: COLORS.primaryDeep },
  customTargetForm: {
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.lg,
    padding: 12,
    gap: 8,
  },
  portionBox: {
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.lg,
    padding: 12,
    gap: 8,
    marginTop: 4,
  },
  portionBoxHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  clearPortionBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  clearPortionText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: COLORS.primaryDark,
  },
  cancelSmallBtn: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.neutralBg,
  },
  cancelSmallBtnText: { fontSize: 13, fontWeight: '700', color: COLORS.textSecondary },
  saveSmallBtn: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.primaryDeep,
  },
  saveSmallBtnText: { fontSize: 13, fontWeight: '700', color: '#FFFFFF' },

  footerRow: {
    flexDirection: 'row',
    gap: 10,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    paddingTop: 10,
  },
  secondaryBtn: {
    flex: 1,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.neutralBg,
  },
  secondaryBtnText: { fontSize: 14.5, fontWeight: '700', color: COLORS.textSecondary },
  primaryBtn: {
    flex: 1.4,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.primaryDeep,
  },
  primaryBtnText: { fontSize: 14.5, fontWeight: '800', color: '#FFFFFF' },
});
