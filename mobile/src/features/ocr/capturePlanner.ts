import { CatalogLookupResponse, FamilyProfileSnapshot } from '../../app/contracts';
import { OcrRegionKind } from './ocrTypes';
import { ReconciledProductEvidence, isFieldStatusUsable } from './reconciliation';

/**
 * Targeted region capture planner (`FR-09`, SRS §6.1, `TC-04`, `TC-05`, `TC-07`, `TC-20`).
 * Never triggers label camera capture when only knowledge/profile data (GI, personal limit,
 * density, purine, daily total) is missing.
 */

export const VN_UNLISTED_OPTIONAL_NUTRIENTS = new Set([
  'potassium_mg',
  'phosphorus_mg',
  'saturated_fat_g',
  'potassium',
  'phosphorus',
  'saturated_fat',
]);

export type NonLabelMissingCode =
  | 'missing_gi'
  | 'missing_available_carb'
  | 'missing_density'
  | 'missing_personal_target'
  | 'missing_daily_total'
  | 'missing_purine'
  | 'missing_unlisted_electrolytes';

export interface NonLabelMissingItem {
  code: NonLabelMissingCode;
  label_vi: string;
  reason_vi: string;
  affected_profiles: string[];
}

const NUTRIENT_LABELS_VI: Record<string, string> = {
  sodium_mg: 'Natri',
  salt_g: 'Muối',
  carbohydrate_g: 'Carbohydrate',
  total_sugars_g: 'Đường tổng số',
  protein_g: 'Chất đạm',
  fat_g: 'Chất béo',
  saturated_fat_g: 'Chất béo bão hòa',
  energy_kcal: 'Năng lượng',
  potassium_mg: 'Kali',
  phosphorus_mg: 'Phốt pho',
};

export interface LabelCapturePlan {
  needs_ocr: boolean;
  required_regions: OcrRegionKind[];
  region_reasons: Partial<Record<OcrRegionKind, string>>;
  non_label_missing: NonLabelMissingItem[];
}

function addProfile(
  map: Map<NonLabelMissingCode, NonLabelMissingItem>,
  code: NonLabelMissingCode,
  label_vi: string,
  reason_vi: string,
  profileName: string,
): void {
  const existing = map.get(code);
  if (existing) {
    if (!existing.affected_profiles.includes(profileName)) {
      existing.affected_profiles.push(profileName);
    }
    return;
  }
  map.set(code, { code, label_vi, reason_vi, affected_profiles: [profileName] });
}

export function planLabelCapture(params: {
  lookup: CatalogLookupResponse | null;
  profiles: FamilyProfileSnapshot[];
  reconciled?: ReconciledProductEvidence | null;
}): LabelCapturePlan {
  const { lookup, profiles, reconciled } = params;
  const nonLabel = new Map<NonLabelMissingCode, NonLabelMissingItem>();
  const product = reconciled?.effective_product ?? lookup?.product ?? null;

  // 1. Collect knowledge / profile-side missing items (never trigger label OCR)
  for (const profile of profiles) {
    const hasGiRule =
      profile.rules.includes('missing-gi') || profile.rules.includes('sugar-watch');
    if (hasGiRule) {
      addProfile(
        nonLabel,
        'missing_gi',
        'Thiếu chỉ số GI / carbohydrate khả dụng',
        'Nhãn thực phẩm không in chỉ số đường huyết (GI); dữ liệu GI cần tra từ gói tri thức chuẩn hóa chứ không chụp bổ sung trên nhãn.',
        profile.display_name,
      );
    }

    if (profile.rules.includes('sodium-no-target')) {
      addProfile(
        nonLabel,
        'missing_personal_target',
        'Chưa có ngưỡng natri cá nhân',
        'Hồ sơ chưa thiết lập ngưỡng natri mục tiêu — cần bổ sung trong hồ sơ, không cần chụp lại nhãn.',
        profile.display_name,
      );
    }

    if (profile.rules.includes('sodium-demo-day')) {
      const hasDaily = (profile.daily_confirmations ?? []).length > 0;
      if (!hasDaily) {
        addProfile(
          nonLabel,
          'missing_daily_total',
          'Chưa xác nhận tổng lượng đã dùng trong ngày',
          'Cần xác nhận tổng natri đã dùng trong ngày trên máy để tính tổng dự kiến.',
          profile.display_name,
        );
      }
    }

    if (product && profile.portion && profile.portion.unit !== product.measure_basis.unit && !product.density) {
      addProfile(
        nonLabel,
        'missing_density',
        'Thiếu hệ số quy đổi g ↔ mL (tỷ trọng)',
        `Khẩu phần dùng đơn vị ${profile.portion.unit} khác cơ sở nhãn (${product.measure_basis.unit}) và thiếu tỷ trọng quy đổi.`,
        profile.display_name,
      );
    }
  }

  if (!lookup) {
    return {
      needs_ocr: false,
      required_regions: [],
      region_reasons: {},
      non_label_missing: Array.from(nonLabel.values()),
    };
  }

  const required: OcrRegionKind[] = [];
  const reasons: Partial<Record<OcrRegionKind, string>> = {};
  const addRegion = (region: OcrRegionKind, reason: string) => {
    if (!required.includes(region)) {
      required.push(region);
      reasons[region] = reason;
    }
  };

  const isCommunityFallback = product?.provenance === 'openfoodfacts-live';

  // Helper to check resolved field status from reconciled state or catalog lookup
  const isFieldReady = (fieldKey: string): boolean => {
    const rec = reconciled?.fields[fieldKey];
    if (rec) {
      if (isFieldStatusUsable(rec.status)) return true;
      if (
        isCommunityFallback &&
        rec.status === 'needs_verification' &&
        rec.value !== null &&
        rec.value !== undefined &&
        !rec.region_state
      ) {
        return true;
      }
      return false;
    }
    if (!product) return false;
    if (product.status !== 'published' && !isCommunityFallback) return false;
    const val = product.nutrients[fieldKey];
    return val !== null && val !== undefined;
  };

  const allergenReady = reconciled
    ? isFieldStatusUsable(reconciled.allergen_status)
    : lookup.status === 'found' && product?.status === 'published';

  const anyTracksAllergens = profiles.some(
    (p) =>
      (p.allergen_ids?.length ?? 0) > 0 ||
      (p.custom_allergens?.length ?? 0) > 0 ||
      p.rules.some((r) => r.startsWith('declared-')),
  );
  const communityHasMatchedAllergen =
    isCommunityFallback &&
    Boolean(
      product?.declared_allergens?.some((a) =>
        profiles.some(
          (p) =>
            (p.allergen_ids ?? []).includes(a.id) || p.rules.includes(`declared-${a.id}`),
        ),
      ),
    );

  // Priority 1: Allergens (if needs_verification / not_found / glare retake)
  if (!allergenReady) {
    if (reconciled?.allergen_region_state && reconciled.allergen_region_state !== 'clear') {
      addRegion(
        'allergens',
        'Vùng cảnh báo dị nguyên lần chụp trước chưa rõ/lóa — hãy chụp lại đúng khung Cảnh báo dị nguyên.',
      );
    } else if (lookup.status === 'needs_verification') {
      if (!isCommunityFallback || (anyTracksAllergens && !communityHasMatchedAllergen)) {
        addRegion(
          'allergens',
          isCommunityFallback
            ? 'Dữ liệu cộng đồng chưa xác thực dị nguyên — hãy chụp vùng Cảnh báo dị nguyên trên bao bì để kiểm tra.'
            : 'Bản ghi trong kho cần xác minh lại phiên bản — ưu tiên chụp vùng Cảnh báo dị nguyên trên bao bì.',
        );
      }
    } else if (lookup.status === 'not_found' || lookup.status === 'network_error') {
      addRegion(
        'allergens',
        'Chưa có dữ liệu dị nguyên công bố — hãy chụp vùng Cảnh báo dị nguyên.',
      );
    }
  }

  // Priority 2: Nutrition table (only missing label-readable nutrients, e.g. rice-partial sodium_mg)
  if (lookup.status === 'not_found' || lookup.status === 'network_error') {
    const hasUsableSodium = isFieldReady('sodium_mg');
    if (!hasUsableSodium) {
      addRegion(
        'nutrition',
        'Chưa có bảng giá trị dinh dưỡng trên kho — hãy chụp Bảng giá trị dinh dưỡng.',
      );
    }
  } else {
    const isPublishedCatalogRecord =
      lookup.status === 'found' && product?.status === 'published';

    const missingElectrolytesOnVerified =
      isPublishedCatalogRecord &&
      lookup.missing_fields.some(
        (f) =>
          f === 'potassium_mg' ||
          f === 'phosphorus_mg' ||
          f === 'potassium' ||
          f === 'phosphorus',
      );
    if (missingElectrolytesOnVerified) {
      for (const profile of profiles) {
        const needsCkdElectrolytes =
          (profile.condition_ids ?? []).includes('ckd') ||
          profile.rules.includes('ckd-potassium') ||
          (profile.personal_targets ?? []).some((t) => t.metric === 'potassium_mg');
        if (needsCkdElectrolytes) {
          addProfile(
            nonLabel,
            'missing_unlisted_electrolytes',
            'Nhà sản xuất không công bố Kali/Phốt pho trên bao bì',
            'Bao bì gốc tại Việt Nam không in hàm lượng Kali và Phốt pho; không cần chụp lại nhãn — người bệnh thận mạn nên kiểm tra kỹ thành phần và phụ gia.',
            profile.display_name,
          );
        }
      }
    }

    const missingLabelFields = lookup.missing_fields.filter(
      (f) =>
        f !== 'ingredients_text' &&
        !isFieldReady(f) &&
        !(isPublishedCatalogRecord && VN_UNLISTED_OPTIONAL_NUTRIENTS.has(f)),
    );
    const profileNeededNutrients = new Set<string>();
    for (const p of profiles) {
      if (
        p.rules.includes('sodium-demo-portion') ||
        p.rules.includes('sodium-demo-yellow') ||
        p.rules.includes('sodium-no-target') ||
        p.rules.includes('sodium-demo-inclusive') ||
        p.rules.includes('sodium-demo-day')
      ) {
        profileNeededNutrients.add('sodium_mg');
      }
      if (p.rules.includes('missing-gi') || p.rules.includes('sugar-watch')) {
        profileNeededNutrients.add('carbohydrate_g');
      }
    }

    const conflictedOrUnverifiedNutrients = reconciled
      ? Object.values(reconciled.fields)
          .filter(
            (f) =>
              f.kind === 'nutrient' &&
              (f.status === 'conflicting' ||
                (!isCommunityFallback &&
                  f.status === 'needs_verification' &&
                  (f.evidence.some((e) => e.source_type === 'ocr_image') ||
                    profileNeededNutrients.has(f.field_key)))),
          )
          .map((f) => f.field_key)
      : [];

    const neededNutritionFields = Array.from(
      new Set([...missingLabelFields, ...conflictedOrUnverifiedNutrients]),
    );
    if (neededNutritionFields.length > 0) {
      const labelList = neededNutritionFields
        .map((k) => NUTRIENT_LABELS_VI[k] ?? k)
        .join(', ');
      addRegion(
        'nutrition',
        `Còn thiếu hoặc cần xác minh (${labelList}) — chỉ cần chụp Bảng giá trị dinh dưỡng.`,
      );
    }

    const needsIngredientScan =
      isCommunityFallback &&
      (!product?.ingredients || !product.ingredients.trim()) &&
      profiles.some(
        (p) =>
          (p.condition_ids ?? []).some((c) => c === 'gout' || c === 'ckd' || c === 'hypertension') ||
          (p.custom_allergens?.length ?? 0) > 0,
      );
    if (needsIngredientScan) {
      addRegion(
        'ingredients',
        'Dữ liệu cộng đồng còn thiếu danh sách thành phần — hãy chụp vùng Thành phần nguyên liệu.',
      );
    }
  }

  return {
    needs_ocr: required.length > 0,
    required_regions: required,
    region_reasons: reasons,
    non_label_missing: Array.from(nonLabel.values()),
  };
}
