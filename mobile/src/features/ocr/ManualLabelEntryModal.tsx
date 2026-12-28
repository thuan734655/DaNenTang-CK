import { Ionicons } from '@expo/vector-icons';
import React, { useEffect, useMemo, useState } from 'react';
import {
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

import { CatalogProductRecord } from '../../app/contracts';
import { ALLERGEN_CATALOG, searchAllergens } from '../../profile/medicalCatalog';
import { COLORS, RADIUS, TABULAR_NUMS } from '../../ui/theme';
import { buildManualOcrRunResult } from './manualLabelBuilder';
import { OcrRunResult } from './ocrTypes';

export interface ManualLabelEntryModalProps {
  visible: boolean;
  scanId: string;
  labelRevision?: number;
  productIdHint?: string;
  barcodeDisplay?: string;
  initialProduct?: CatalogProductRecord | null;
  initialFromOcr?: OcrRunResult | null;
  onClose: () => void;
  onAccept: (result: OcrRunResult) => void;
}

export function ManualLabelEntryModal({
  visible,
  scanId,
  labelRevision = 1,
  productIdHint,
  barcodeDisplay,
  initialProduct,
  initialFromOcr,
  onClose,
  onAccept,
}: ManualLabelEntryModalProps) {
  const [productName, setProductName] = useState('');
  const [basisAmount, setBasisAmount] = useState('100');
  const [basisUnit, setBasisUnit] = useState<'g' | 'mL'>('g');

  const [energyKcal, setEnergyKcal] = useState('');
  const [sodiumMg, setSodiumMg] = useState('');
  const [carbohydrateG, setCarbohydrateG] = useState('');
  const [totalSugarsG, setTotalSugarsG] = useState('');
  const [proteinG, setProteinG] = useState('');
  const [potassiumMg, setPotassiumMg] = useState('');

  const [containsAllergens, setContainsAllergens] = useState<string[]>([]);
  const [mayContainAllergens, setMayContainAllergens] = useState<string[]>([]);
  const [confirmNoAllergens, setConfirmNoAllergens] = useState(false);
  const [allergenSearch, setAllergenSearch] = useState('');
  const [extendedOpen, setExtendedOpen] = useState(false);

  const [ingredientsText, setIngredientsText] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setErrorText(null);
    setAllergenSearch('');

    const ocrBasis = initialFromOcr?.fields.find((f) => f.basis)?.basis ?? null;
    const baseAmount =
      ocrBasis?.amount ?? initialProduct?.measure_basis.amount ?? '100';
    const baseUnit =
      (ocrBasis?.unit ?? initialProduct?.measure_basis.unit) === 'mL' ? 'mL' : 'g';

    setBasisAmount(baseAmount);
    setBasisUnit(baseUnit);

    setProductName(
      initialProduct?.name ??
        initialFromOcr?.product_name_override ??
        (barcodeDisplay ? `Sản phẩm mã ${barcodeDisplay}` : ''),
    );

    const pickNutrient = (key: string): string => {
      const fromOcr = initialFromOcr?.fields.find((f) => f.field_key === key && f.value !== null);
      if (fromOcr?.value) return fromOcr.value;
      const fromProd = initialProduct?.nutrients[key];
      return typeof fromProd === 'string' ? fromProd : '';
    };

    setEnergyKcal(pickNutrient('energy_kcal'));
    setSodiumMg(pickNutrient('sodium_mg'));
    setCarbohydrateG(pickNutrient('carbohydrate_g'));
    setTotalSugarsG(pickNutrient('total_sugars_g'));
    setProteinG(pickNutrient('protein_g'));
    setPotassiumMg(pickNutrient('potassium_mg'));

    const contains = (initialProduct?.declared_allergens ?? [])
      .filter((a) => a.type === 'contains')
      .map((a) => a.id);
    const mayContain = (initialProduct?.declared_allergens ?? [])
      .filter((a) => a.type === 'may_contain')
      .map((a) => a.id);
    setContainsAllergens(Array.from(new Set(contains)));
    setMayContainAllergens(Array.from(new Set(mayContain)));
    setConfirmNoAllergens(false);

    setExtendedOpen(
      [...contains, ...mayContain].some(
        (id) => ALLERGEN_CATALOG.find((a) => a.id === id)?.group === 'extended',
      ),
    );

    const ingOcr = initialFromOcr?.fields.find(
      (f) => f.field_key === 'ingredients_text' && f.value,
    )?.value;
    setIngredientsText(ingOcr ?? initialProduct?.ingredients ?? '');
  }, [visible, initialProduct, initialFromOcr, barcodeDisplay]);

  const filteredAllergens = useMemo(() => searchAllergens(allergenSearch), [allergenSearch]);
  const fdaAllergens = useMemo(
    () => filteredAllergens.filter((a) => a.group === 'fda_major'),
    [filteredAllergens],
  );
  const extendedAllergens = useMemo(
    () => filteredAllergens.filter((a) => a.group === 'extended'),
    [filteredAllergens],
  );

  const cycleAllergenState = (id: string) => {
    setConfirmNoAllergens(false);
    if (containsAllergens.includes(id)) {
      setContainsAllergens((p) => p.filter((x) => x !== id));
      setMayContainAllergens((p) => [...p, id]);
    } else if (mayContainAllergens.includes(id)) {
      setMayContainAllergens((p) => p.filter((x) => x !== id));
    } else {
      setContainsAllergens((p) => [...p, id]);
    }
  };

  const handleSubmit = () => {
    setErrorText(null);
    try {
      const result = buildManualOcrRunResult({
        scanId,
        labelRevision,
        productIdHint,
        productName: productName.trim() || undefined,
        basisAmount,
        basisUnit,
        nutrients: {
          energy_kcal: energyKcal,
          sodium_mg: sodiumMg,
          carbohydrate_g: carbohydrateG,
          total_sugars_g: totalSugarsG,
          protein_g: proteinG,
          potassium_mg: potassiumMg,
        },
        containsAllergens: confirmNoAllergens ? [] : containsAllergens,
        mayContainAllergens: confirmNoAllergens ? [] : mayContainAllergens,
        confirmNoAllergensOnLabel: confirmNoAllergens,
        ingredientsText,
      });
      onAccept(result);
      onClose();
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : 'Vui lòng kiểm tra lại các thông số vừa nhập.',
      );
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <View style={styles.sheet}>
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Nhập / Sửa thông số trên bao bì</Text>
              <Text style={styles.subtitle}>
                Điền nhanh các chỉ số in trên nhãn để ứng dụng kiểm tra ngay cho gia đình
              </Text>
            </View>
            <Pressable style={styles.closeBtn} onPress={onClose} accessibilityLabel="Đóng">
              <Ionicons name="close" size={20} color={COLORS.textSecondary} />
            </Pressable>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {errorText ? (
              <View style={styles.errorBox}>
                <Ionicons name="alert-circle" size={17} color={COLORS.dangerText} />
                <Text style={styles.errorText}>{errorText}</Text>
              </View>
            ) : null}

            {/* Product Name & Basis */}
            <View style={styles.sectionCard}>
              <Text style={styles.sectionTitle}>1. Thông tin sản phẩm & Định lượng</Text>
              <Text style={styles.inputLabel}>Tên sản phẩm</Text>
              <TextInput
                style={styles.input}
                value={productName}
                onChangeText={setProductName}
                placeholder="VD: Sữa tươi ít đường Vinamilk"
                placeholderTextColor={COLORS.textMuted}
              />

              <Text style={[styles.inputLabel, { marginTop: 6 }]}>
                Bảng dinh dưỡng trên bao bì ghi theo
              </Text>
              <View style={styles.rowAlign}>
                <Pressable
                  style={[
                    styles.presetBtn,
                    basisAmount === '100' && basisUnit === 'g' && styles.presetBtnActive,
                  ]}
                  onPress={() => {
                    setBasisAmount('100');
                    setBasisUnit('g');
                  }}
                >
                  <Text
                    style={[
                      styles.presetText,
                      basisAmount === '100' && basisUnit === 'g' && styles.presetTextActive,
                    ]}
                  >
                    100 g
                  </Text>
                </Pressable>
                <Pressable
                  style={[
                    styles.presetBtn,
                    basisAmount === '100' && basisUnit === 'mL' && styles.presetBtnActive,
                  ]}
                  onPress={() => {
                    setBasisAmount('100');
                    setBasisUnit('mL');
                  }}
                >
                  <Text
                    style={[
                      styles.presetText,
                      basisAmount === '100' && basisUnit === 'mL' && styles.presetTextActive,
                    ]}
                  >
                    100 mL
                  </Text>
                </Pressable>
                <TextInput
                  style={[styles.input, TABULAR_NUMS, { flex: 1 }]}
                  value={basisAmount}
                  onChangeText={setBasisAmount}
                  keyboardType="decimal-pad"
                  placeholder="100"
                  placeholderTextColor={COLORS.textMuted}
                />
                <View style={styles.unitSwitch}>
                  {(['g', 'mL'] as const).map((u) => (
                    <Pressable
                      key={u}
                      style={[styles.unitOption, basisUnit === u && styles.unitOptionActive]}
                      onPress={() => setBasisUnit(u)}
                    >
                      <Text
                        style={[
                          styles.unitOptionText,
                          basisUnit === u && styles.unitOptionTextActive,
                        ]}
                      >
                        {u}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            </View>

            {/* Nutrients 2-col grid */}
            <View style={styles.sectionCard}>
              <Text style={styles.sectionTitle}>2. Bảng giá trị dinh dưỡng (để trống nếu nhãn không ghi)</Text>
              <View style={styles.grid2}>
                <View style={styles.gridCol}>
                  <Text style={styles.inputLabel}>Natri (mg)</Text>
                  <TextInput
                    style={[styles.input, TABULAR_NUMS]}
                    value={sodiumMg}
                    onChangeText={setSodiumMg}
                    keyboardType="decimal-pad"
                    placeholder="VD: 120"
                    placeholderTextColor={COLORS.textMuted}
                  />
                </View>
                <View style={styles.gridCol}>
                  <Text style={styles.inputLabel}>Đường tổng số (g)</Text>
                  <TextInput
                    style={[styles.input, TABULAR_NUMS]}
                    value={totalSugarsG}
                    onChangeText={setTotalSugarsG}
                    keyboardType="decimal-pad"
                    placeholder="VD: 8,5"
                    placeholderTextColor={COLORS.textMuted}
                  />
                </View>
                <View style={styles.gridCol}>
                  <Text style={styles.inputLabel}>Carbohydrate (g)</Text>
                  <TextInput
                    style={[styles.input, TABULAR_NUMS]}
                    value={carbohydrateG}
                    onChangeText={setCarbohydrateG}
                    keyboardType="decimal-pad"
                    placeholder="VD: 24"
                    placeholderTextColor={COLORS.textMuted}
                  />
                </View>
                <View style={styles.gridCol}>
                  <Text style={styles.inputLabel}>Chất đạm (g)</Text>
                  <TextInput
                    style={[styles.input, TABULAR_NUMS]}
                    value={proteinG}
                    onChangeText={setProteinG}
                    keyboardType="decimal-pad"
                    placeholder="VD: 3,2"
                    placeholderTextColor={COLORS.textMuted}
                  />
                </View>
                <View style={styles.gridCol}>
                  <Text style={styles.inputLabel}>Năng lượng (kcal)</Text>
                  <TextInput
                    style={[styles.input, TABULAR_NUMS]}
                    value={energyKcal}
                    onChangeText={setEnergyKcal}
                    keyboardType="decimal-pad"
                    placeholder="VD: 140"
                    placeholderTextColor={COLORS.textMuted}
                  />
                </View>
                <View style={styles.gridCol}>
                  <Text style={styles.inputLabel}>Kali (mg)</Text>
                  <TextInput
                    style={[styles.input, TABULAR_NUMS]}
                    value={potassiumMg}
                    onChangeText={setPotassiumMg}
                    keyboardType="decimal-pad"
                    placeholder="VD: 150"
                    placeholderTextColor={COLORS.textMuted}
                  />
                </View>
              </View>
            </View>

            {/* Allergens */}
            <View style={styles.sectionCard}>
              <Text style={styles.sectionTitle}>3. Cảnh báo dị nguyên trên bao bì</Text>
              <Text style={styles.helperText}>
                Chạm 1 lần: “Có chứa” (đỏ) · Chạm 2 lần: “Có thể chứa” (vàng) · Chạm 3 lần: Bỏ chọn.
              </Text>

              <Pressable
                style={[styles.noAllergenBtn, confirmNoAllergens && styles.noAllergenBtnActive]}
                onPress={() => {
                  const next = !confirmNoAllergens;
                  setConfirmNoAllergens(next);
                  if (next) {
                    setContainsAllergens([]);
                    setMayContainAllergens([]);
                  }
                }}
              >
                <Ionicons
                  name={confirmNoAllergens ? 'checkbox' : 'square-outline'}
                  size={18}
                  color={confirmNoAllergens ? COLORS.successText : COLORS.textMuted}
                />
                <Text
                  style={[
                    styles.noAllergenText,
                    confirmNoAllergens && { color: COLORS.successText, fontWeight: '800' },
                  ]}
                >
                  Xác nhận nhãn không ghi dị nguyên nào
                </Text>
              </Pressable>

              <TextInput
                style={styles.input}
                value={allergenSearch}
                onChangeText={setAllergenSearch}
                placeholder="Tìm nhanh dị nguyên trên nhãn..."
                placeholderTextColor={COLORS.textMuted}
              />

              <View style={styles.chipWrap}>
                {fdaAllergens.map((alg) => {
                  const isContains = containsAllergens.includes(alg.id);
                  const isMay = mayContainAllergens.includes(alg.id);
                  return (
                    <Pressable
                      key={alg.id}
                      style={[
                        styles.algChip,
                        isContains && styles.algChipContains,
                        isMay && styles.algChipMay,
                      ]}
                      onPress={() => cycleAllergenState(alg.id)}
                    >
                      <Text
                        style={[
                          styles.algChipText,
                          isContains && { color: COLORS.dangerText, fontWeight: '800' },
                          isMay && { color: COLORS.warningText, fontWeight: '800' },
                        ]}
                      >
                        {isContains ? 'Chứa: ' : isMay ? 'Có thể: ' : ''}
                        {alg.label_vi}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {extendedAllergens.length > 0 ? (
                <Pressable
                  style={styles.expandToggle}
                  onPress={() => setExtendedOpen((p) => !p)}
                >
                  <Text style={styles.expandToggleText}>
                    {extendedOpen || allergenSearch.trim()
                      ? 'Thu gọn nhóm dị nguyên khác ▴'
                      : 'Mở rộng thêm 19 dị nguyên khác ▾'}
                  </Text>
                </Pressable>
              ) : null}

              {extendedOpen || allergenSearch.trim().length > 0 ? (
                <View style={styles.chipWrap}>
                  {extendedAllergens.map((alg) => {
                    const isContains = containsAllergens.includes(alg.id);
                    const isMay = mayContainAllergens.includes(alg.id);
                    return (
                      <Pressable
                        key={alg.id}
                        style={[
                          styles.algChip,
                          isContains && styles.algChipContains,
                          isMay && styles.algChipMay,
                        ]}
                        onPress={() => cycleAllergenState(alg.id)}
                      >
                        <Text
                          style={[
                            styles.algChipText,
                            isContains && { color: COLORS.dangerText, fontWeight: '800' },
                            isMay && { color: COLORS.warningText, fontWeight: '800' },
                          ]}
                        >
                          {isContains ? 'Chứa: ' : isMay ? 'Có thể: ' : ''}
                          {alg.label_vi}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </View>

            {/* Ingredients */}
            <View style={styles.sectionCard}>
              <Text style={styles.sectionTitle}>4. Thành phần nguyên liệu (tuỳ chọn)</Text>
              <Text style={styles.helperText}>
                Giúp phát hiện siro bắp giàu fructose (Gout), phụ gia Phốt pho / Kali (Thận mạn), cam thảo (Huyết áp) hoặc dị ứng riêng.
              </Text>
              <TextInput
                style={[styles.input, { minHeight: 72, textAlignVertical: 'top' }]}
                value={ingredientsText}
                onChangeText={setIngredientsText}
                multiline
                placeholder="VD: Nước, đường, siro bắp giàu fructose, chất ổn định E450..."
                placeholderTextColor={COLORS.textMuted}
              />
            </View>
          </ScrollView>

          <View style={styles.footerRow}>
            <Pressable style={styles.secondaryBtn} onPress={onClose}>
              <Text style={styles.secondaryBtnText}>Hủy</Text>
            </Pressable>
            <Pressable style={styles.primaryBtn} onPress={handleSubmit}>
              <Ionicons name="checkmark-circle" size={18} color="#FFFFFF" />
              <Text style={styles.primaryBtnText}>Xác nhận & Đánh giá ngay</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.58)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: RADIUS.xl,
    borderTopRightRadius: RADIUS.xl,
    maxHeight: '92%',
    paddingTop: 16,
    paddingHorizontal: 18,
    paddingBottom: 16,
    gap: 10,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { fontSize: 17.5, fontWeight: '800', color: COLORS.text },
  subtitle: { fontSize: 12.5, color: COLORS.textMuted, marginTop: 2 },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: COLORS.neutralBg,
    alignItems: 'center',
    justifyContent: 'center',
  },

  scroll: { flexGrow: 0 },
  scrollContent: { gap: 12, paddingBottom: 12 },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: COLORS.dangerBg,
    borderWidth: 1,
    borderColor: COLORS.dangerBorder,
    borderRadius: RADIUS.md,
    padding: 10,
  },
  errorText: { flex: 1, fontSize: 13, fontWeight: '700', color: COLORS.dangerText },

  sectionCard: {
    backgroundColor: COLORS.subtleSurface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.lg,
    padding: 12,
    gap: 8,
  },
  sectionTitle: { fontSize: 14, fontWeight: '800', color: COLORS.primaryDeep },
  inputLabel: { fontSize: 12.5, fontWeight: '700', color: COLORS.textSecondary },
  helperText: { fontSize: 12, color: COLORS.textMuted, lineHeight: 17 },
  input: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.md,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 14.5,
    color: COLORS.text,
  },
  rowAlign: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  presetBtn: {
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: '#FFFFFF',
  },
  presetBtnActive: { borderColor: COLORS.primaryDeep, backgroundColor: COLORS.primarySoft },
  presetText: { fontSize: 13, fontWeight: '700', color: COLORS.textSecondary },
  presetTextActive: { color: COLORS.primaryDeep },
  unitSwitch: {
    flexDirection: 'row',
    backgroundColor: COLORS.mutedSurface,
    borderRadius: RADIUS.md,
    padding: 3,
    gap: 3,
  },
  unitOption: { paddingHorizontal: 11, paddingVertical: 7, borderRadius: RADIUS.sm },
  unitOptionActive: { backgroundColor: '#FFFFFF' },
  unitOptionText: { fontSize: 13, fontWeight: '700', color: COLORS.textMuted },
  unitOptionTextActive: { color: COLORS.primaryDeep },

  grid2: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  gridCol: { width: '48%', gap: 4 },

  noAllergenBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: RADIUS.md,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
  },
  noAllergenBtnActive: {
    backgroundColor: COLORS.successBg,
    borderColor: COLORS.successBorder,
  },
  noAllergenText: { fontSize: 13, fontWeight: '600', color: COLORS.textSecondary },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  algChip: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: '#FFFFFF',
  },
  algChipContains: { borderColor: COLORS.dangerBorder, backgroundColor: COLORS.dangerBg },
  algChipMay: { borderColor: COLORS.warningBorder, backgroundColor: COLORS.warningBg },
  algChipText: { fontSize: 12.5, fontWeight: '600', color: COLORS.textSecondary },
  expandToggle: { alignSelf: 'flex-start', paddingVertical: 4 },
  expandToggleText: { fontSize: 12.5, fontWeight: '700', color: COLORS.primaryDeep },

  footerRow: {
    flexDirection: 'row',
    gap: 10,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    paddingTop: 10,
  },
  secondaryBtn: {
    flex: 0.7,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.neutralBg,
  },
  secondaryBtnText: { fontSize: 14.5, fontWeight: '700', color: COLORS.textSecondary },
  primaryBtn: {
    flex: 1.8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.primaryDeep,
  },
  primaryBtnText: { fontSize: 14.5, fontWeight: '800', color: '#FFFFFF' },
});
