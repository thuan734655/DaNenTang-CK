import { CatalogLookupResponse, FamilyProfileSnapshot } from '../app/contracts';
import { VN_UNLISTED_OPTIONAL_NUTRIENTS } from '../features/ocr/capturePlanner';
import { ALLERGEN_LABELS_VI, CONDITION_LABELS_VI } from '../profile/medicalCatalog';
import { CATALOG_STATUS_TOKENS, CatalogStatusToken, COLORS } from './theme';

/**
 * Pure presentation formatters turning internal contracts/keys into clear Vietnamese copy
 * suitable for everyday consumers aged 18-60.
 */

export function formatDisplayBarcode(
  rawCode?: string | null,
  gtin13?: string | null,
  gtin14?: string | null,
): string {
  const cleanGtin13 = gtin13?.trim();
  if (cleanGtin13) {
    return cleanGtin13;
  }
  const cleanRaw = rawCode?.trim();
  const clean14 = gtin14?.trim();
  if (clean14) {
    if (/^0\d{13}$/.test(clean14)) {
      return clean14.slice(1);
    }
    return clean14;
  }
  return cleanRaw ?? '';
}

export function formatAllergenChipText(type: 'contains' | 'may_contain', text: string): string {
  const trimmed = text.trim();
  const normalized = trimmed
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (normalized.startsWith('co chua') || normalized.startsWith('co the chua')) {
    return trimmed;
  }
  return `${type === 'contains' ? 'Có chứa' : 'Có thể chứa'}: ${trimmed}`;
}

export function resolveCatalogBadgeToken(
  lookup: CatalogLookupResponse,
  needsOcr?: boolean,
): CatalogStatusToken {
  const hasCoreMissing =
    needsOcr !== undefined
      ? needsOcr
      : lookup.missing_fields.some((f) => !VN_UNLISTED_OPTIONAL_NUTRIENTS.has(f));

  if (lookup.status === 'found' && hasCoreMissing) {
    return {
      bg: COLORS.warningBg,
      border: COLORS.warningBorder,
      text: COLORS.warningText,
      icon: 'information-circle',
      label: 'Thiếu chỉ số trên nhãn',
    };
  }
  return CATALOG_STATUS_TOKENS[lookup.status];
}

const MISSING_FIELD_LABELS_VI: Record<string, string> = {
  verified_allergens: 'Chưa xác minh cảnh báo dị nguyên',
  allergen_declaration: 'Chưa xác minh cảnh báo dị nguyên',
  sodium_mg: 'Thiếu chỉ số Natri',
  salt_g: 'Thiếu chỉ số Muối',
  carbohydrate_g: 'Thiếu chỉ số Carbohydrate',
  total_sugars_g: 'Thiếu chỉ số Đường tổng số',
  protein_g: 'Thiếu chỉ số Chất đạm',
  fat_g: 'Thiếu chỉ số Chất béo',
  saturated_fat_g: 'Thiếu chỉ số Chất béo bão hòa',
  potassium_mg: 'Thiếu chỉ số Kali',
  glycemic_index: 'Chưa có chỉ số đường huyết (GI)',
  gi_verified: 'Chưa có chỉ số đường huyết (GI)',
  available_carbohydrate_g: 'Chưa có Carbohydrate khả dụng',
  personal_sodium_target: 'Chưa đặt hạn mức Natri cá nhân',
  daily_sodium_total: 'Chưa xác nhận tổng Natri đã dùng trong ngày',
  daily_sodium_mg: 'Chưa xác nhận tổng Natri đã dùng trong ngày',
  daily_protein_g: 'Chưa xác nhận tổng Chất đạm đã dùng trong ngày',
  daily_potassium_mg: 'Chưa xác nhận tổng Kali đã dùng trong ngày',
  daily_carbohydrate_g: 'Chưa xác nhận tổng Carbohydrate đã dùng trong ngày',
  daily_total_sugars_g: 'Chưa xác nhận tổng Đường đã dùng trong ngày',
  context_weight_kg: 'Chưa nhập cân nặng (kg) trong hồ sơ',
  context_age_years: 'Chưa nhập độ tuổi trong hồ sơ',
  context_pregnancy: 'Chưa chọn trạng thái thai kỳ trong hồ sơ',
  context_ckd_stage: 'Chưa chọn giai đoạn bệnh thận trong hồ sơ',
  conflicting_personal_targets: 'Hai mục tiêu dinh dưỡng cá nhân đang mâu thuẫn nhau',
  gout_purine_amount: 'Nhãn chưa công bố hàm lượng purin cụ thể',
  density: 'Chưa có tỷ trọng quy đổi g ↔ mL',
  product_catalog: 'Chưa có bản ghi sản phẩm trong kho',
  product_label: 'Chưa có dữ liệu nhãn sản phẩm',
};

export function formatPortionSourceVi(
  source?: 'user' | 'label' | 'profile_default',
): string {
  if (source === 'user') return 'Bạn vừa chỉnh';
  if (source === 'label') return 'Tham chiếu từ nhãn';
  return 'Khẩu phần hồ sơ';
}

export function formatCalculationVi(calculation?: string | null): string {
  if (!calculation) return '';
  return calculation
    .replace(/\*/g, '×')
    .replace(/(\d)\.(\d)/g, '$1,$2');
}

export function formatMissingFieldVi(key: string): string {
  const normalized = key.trim();
  return MISSING_FIELD_LABELS_VI[normalized] ?? normalized;
}

export function formatProvenanceVi(provenance: string): string {
  const raw = provenance.trim();
  if (!raw) {
    return 'Dữ liệu NutriGuard đã kiểm duyệt';
  }
  if (raw.startsWith('user-label-photo:')) {
    return 'Từ ảnh nhãn đã xác minh';
  }
  if (
    raw.includes('verified-vn') ||
    raw.includes('synthetic-demo') ||
    raw.includes('demo-v1')
  ) {
    return 'Dữ liệu NutriGuard đã kiểm duyệt';
  }
  if (raw.startsWith('openfoodfacts-live')) {
    return 'Nguồn cộng đồng · Nên đối chiếu bao bì';
  }
  if (raw.startsWith('manual-label-entry')) {
    return 'Thông số nhãn bạn đã xác nhận';
  }
  if (raw.startsWith('ocr_image:') || raw.startsWith('ocr:') || raw.startsWith('ocr-local')) {
    return 'Từ ảnh nhãn bạn vừa chụp';
  }
  return 'Dữ liệu sản phẩm NutriGuard';
}

export function formatEvidenceRefListVi(refs: string[]): string {
  if (refs.length === 0) {
    return 'Dữ liệu sản phẩm NutriGuard';
  }
  const labels = new Set<string>();
  for (const r of refs) {
    if (r.startsWith('openfoodfacts-live')) {
      labels.add('Nguồn cộng đồng · Nên đối chiếu bao bì');
    } else if (r.startsWith('manual-label-entry')) {
      labels.add('Thông số nhãn bạn đã xác nhận');
    } else if (r.startsWith('ocr:') || r.startsWith('ocr_image:') || r.startsWith('ocr-local')) {
      labels.add('Ảnh nhãn bạn vừa chụp');
    } else if (
      r.includes('verified-vn') ||
      r.includes('synthetic-demo') ||
      r.includes('demo-v1')
    ) {
      labels.add('Dữ liệu NutriGuard đã kiểm duyệt');
    } else {
      labels.add(formatProvenanceVi(r));
    }
  }
  return Array.from(labels).join(' · ');
}

export function formatFriendlySyncState(state: string): {
  label: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral';
} {
  if (state === 'trusted') {
    return { label: 'Đã kết nối đồng bộ', tone: 'success' };
  }
  if (state === 'pending') {
    return { label: 'Chờ xác nhận từ máy chính', tone: 'warning' };
  }
  if (state === 'revoked') {
    return { label: 'Đã ngắt kết nối', tone: 'danger' };
  }
  return { label: 'Chưa bật đồng bộ', tone: 'neutral' };
}

const ALLERGEN_LABEL_VI: Record<string, string> = ALLERGEN_LABELS_VI;

export function formatProfileFocusTags(profile: FamilyProfileSnapshot): string[] {
  const tags: string[] = [];
  const allergenIds = new Set<string>(profile.allergen_ids ?? []);
  for (const r of profile.rules) {
    if (r.startsWith('declared-')) {
      allergenIds.add(r.slice('declared-'.length));
    }
  }
  const customAllergens = profile.custom_allergens ?? [];
  if (allergenIds.size > 0 || customAllergens.length > 0) {
    const names = [
      ...Array.from(allergenIds).map((id) => ALLERGEN_LABEL_VI[id] ?? id),
      ...customAllergens,
    ].slice(0, 3);
    tags.push(`Dị ứng ${names.join(', ')}`);
  }

  const condSet = new Set<string>(profile.condition_ids ?? []);
  if (condSet.has('gout') || profile.rules.includes('gout-purine')) {
    tags.push(CONDITION_LABELS_VI.gout ?? 'Bệnh Gout');
  }
  if (
    condSet.has('hypertension') ||
    profile.rules.some((r) => r.startsWith('sodium-'))
  ) {
    tags.push(CONDITION_LABELS_VI.hypertension ?? 'Tăng huyết áp');
  }
  if (
    condSet.has('diabetes') ||
    profile.rules.some((r) => r === 'missing-gi' || r === 'sugar-watch' || r.includes('diabetes'))
  ) {
    tags.push(CONDITION_LABELS_VI.diabetes ?? 'Đái tháo đường');
  }
  if (condSet.has('ckd') || profile.rules.includes('ckd-potassium')) {
    tags.push(CONDITION_LABELS_VI.ckd ?? 'Bệnh thận mạn');
  }

  if ((profile.personal_targets?.length ?? 0) > 0) {
    tags.push(`${profile.personal_targets!.length} mục tiêu dinh dưỡng`);
  }

  if (tags.length === 0 && profile.rules.length > 0) {
    tags.push('Theo dõi dinh dưỡng');
  }
  return tags;
}
