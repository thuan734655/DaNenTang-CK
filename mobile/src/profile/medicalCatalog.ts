import Decimal from 'decimal.js';

import { FamilyClinicalContext, PersonalTargetRule } from '../app/contracts';

/**
 * Pure clinical catalog, BMI calculator, verified medical guidance engine,
 * and on-device Vietnamese profile parser (SRS FR-02, FR-16..FR-20, NFR-05, NFR-08).
 * Zero native imports (Jest & Hermes safe).
 */

export type AllergenGroupKind = 'fda_major' | 'extended';

export interface AllergenCatalogItem {
  id: string;
  label_vi: string;
  subtitle_vi?: string;
  group: AllergenGroupKind;
  parent_id?: string;
  keywords: string[];
}

export const ALLERGEN_CATALOG: readonly AllergenCatalogItem[] = [
  // 9 nhóm dị nguyên chính theo chuẩn FDA
  {
    id: 'milk',
    label_vi: 'Sữa bò',
    subtitle_vi: 'Sữa bột, váng sữa, đạm sữa',
    group: 'fda_major',
    keywords: ['sua', 'sua bo', 'sua bot', 'dam sua', 'whey', 'casein', 'milk', 'dairy'],
  },
  {
    id: 'egg',
    label_vi: 'Trứng',
    subtitle_vi: 'Trứng gà, lòng trắng trứng',
    group: 'fda_major',
    keywords: ['trung', 'trung ga', 'long trang trung', 'egg', 'eggs'],
  },
  {
    id: 'fish',
    label_vi: 'Cá',
    subtitle_vi: 'Các loại cá & nước mắm từ cá',
    group: 'fda_major',
    keywords: ['ca', 'fish', 'ca hoi', 'ca ngu', 'nuoc mam'],
  },
  {
    id: 'crustacean',
    label_vi: 'Giáp xác',
    subtitle_vi: 'Tôm, cua, ghẹ, tôm hùm',
    group: 'fda_major',
    keywords: ['giap xac', 'tom', 'cua', 'ghe', 'tom hum', 'crustacean', 'shrimp', 'crab', 'lobster'],
  },
  {
    id: 'tree_nut',
    label_vi: 'Hạt cây nói chung',
    subtitle_vi: 'Nhóm các loại hạt mọc trên cây',
    group: 'fda_major',
    keywords: ['hat cay', 'tree nut', 'tree nuts'],
  },
  {
    id: 'wheat',
    label_vi: 'Lúa mì',
    subtitle_vi: 'Bột mì, bánh mì từ lúa mì',
    group: 'fda_major',
    keywords: ['lua mi', 'bot mi', 'bot lua mi', 'wheat', 'wheat flour'],
  },
  {
    id: 'peanut',
    label_vi: 'Đậu phộng (Lạc)',
    subtitle_vi: 'Lạc nhân, bơ đậu phộng',
    group: 'fda_major',
    keywords: ['dau phong', 'lac', 'dau lac', 'peanut', 'peanuts', 'groundnut'],
  },
  {
    id: 'soy',
    label_vi: 'Đậu nành',
    subtitle_vi: 'Đậu tương, sữa đậu nành, đậu phụ',
    group: 'fda_major',
    keywords: ['dau nanh', 'dau tuong', 'sua dau nanh', 'soy', 'soya', 'soybean'],
  },
  {
    id: 'sesame',
    label_vi: 'Mè (Vừng)',
    subtitle_vi: 'Hạt mè, dầu mè',
    group: 'fda_major',
    keywords: ['me', 'vung', 'hat me', 'hat vung', 'sesame'],
  },
  // 19 nhóm mở rộng theo Codex / EU & FDA bổ sung
  {
    id: 'coconut',
    label_vi: 'Dừa',
    subtitle_vi: 'Cơm dừa, nước cốt dừa',
    group: 'extended',
    keywords: ['dua', 'nuoc cot dua', 'coconut'],
  },
  {
    id: 'mollusk',
    label_vi: 'Nhuyễn thể',
    subtitle_vi: 'Mực, bạch tuộc, sò, hàu, nghêu, ốc',
    group: 'extended',
    keywords: ['nhuyen the', 'muc', 'bach tuoc', 'hau', 'ngheu', 'so', 'oc', 'mollusk', 'mollusc'],
  },
  {
    id: 'mustard',
    label_vi: 'Mù tạt',
    subtitle_vi: 'Hạt mù tạt, sốt mù tạt',
    group: 'extended',
    keywords: ['mu tat', 'hat mu tat', 'mustard'],
  },
  {
    id: 'celery',
    label_vi: 'Cần tây',
    subtitle_vi: 'Rau cần tây, hạt cần tây',
    group: 'extended',
    keywords: ['can tay', 'celery', 'celeriac'],
  },
  {
    id: 'sulfite',
    label_vi: 'Sulfite',
    subtitle_vi: 'Chất bảo quản gốc lưu huỳnh (≥ 10 mg/kg)',
    group: 'extended',
    keywords: ['sulfite', 'sulphite', 'sunfit', 'sulfur dioxide', 'luu huynh'],
  },
  {
    id: 'oats',
    label_vi: 'Yến mạch',
    group: 'extended',
    keywords: ['yen mach', 'oat', 'oats'],
  },
  {
    id: 'barley',
    label_vi: 'Đại mạch (Lúa mạch)',
    group: 'extended',
    keywords: ['dai mach', 'lua mach', 'barley', 'mach nha'],
  },
  {
    id: 'rye',
    label_vi: 'Lúa mạch đen',
    group: 'extended',
    keywords: ['lua mach den', 'rye'],
  },
  {
    id: 'buckwheat',
    label_vi: 'Kiều mạch',
    subtitle_vi: 'Tam giác mạch',
    group: 'extended',
    keywords: ['kieu mach', 'tam giac mach', 'buckwheat'],
  },
  {
    id: 'lupin',
    label_vi: 'Đậu lupin',
    group: 'extended',
    keywords: ['dau lupin', 'lupin', 'lupine'],
  },
  {
    id: 'almond',
    label_vi: 'Hạnh nhân',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['hanh nhan', 'hat hanh nhan', 'almond'],
  },
  {
    id: 'walnut',
    label_vi: 'Hạt óc chó',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['oc cho', 'hat oc cho', 'walnut'],
  },
  {
    id: 'cashew',
    label_vi: 'Hạt điều',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['hat dieu', 'cashew'],
  },
  {
    id: 'pecan',
    label_vi: 'Hạt hồ đào (Pecan)',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['pecan', 'hat pecan', 'ho dao'],
  },
  {
    id: 'pistachio',
    label_vi: 'Hạt dẻ cười',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['hat de cuoi', 'de cuoi', 'ho tran', 'pistachio'],
  },
  {
    id: 'hazelnut',
    label_vi: 'Hạt phỉ',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['hat phi', 'hazelnut'],
  },
  {
    id: 'brazil_nut',
    label_vi: 'Hạt Brazil',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['hat brazil', 'brazil nut'],
  },
  {
    id: 'macadamia',
    label_vi: 'Hạt mắc ca',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['mac ca', 'hat mac ca', 'macca', 'macadamia'],
  },
  {
    id: 'pine_nut',
    label_vi: 'Hạt thông',
    group: 'extended',
    parent_id: 'tree_nut',
    keywords: ['hat thong', 'pine nut'],
  },
];

export const ALLERGEN_LABELS_VI: Record<string, string> = {
  ...Object.fromEntries(ALLERGEN_CATALOG.map((item) => [item.id, item.label_vi])),
  tree_nuts: 'Hạt cây',
  mollusc: 'Nhuyễn thể',
};

export interface ConditionCatalogItem {
  id: 'gout' | 'diabetes' | 'hypertension' | 'ckd' | 'food_allergy';
  label_vi: string;
  short_vi: string;
  description_vi: string;
  selectable: boolean;
}

export const CONDITION_CATALOG: readonly ConditionCatalogItem[] = [
  {
    id: 'gout',
    label_vi: 'Bệnh Gout (Gút)',
    short_vi: 'Gout',
    description_vi: 'Theo dõi purin, nội tạng, hải sản, cồn và siro bắp giàu fructose',
    selectable: true,
  },
  {
    id: 'diabetes',
    label_vi: 'Đái tháo đường',
    short_vi: 'Đái tháo đường',
    description_vi: 'Theo dõi Carbohydrate, đường tổng số và chỉ số đường huyết',
    selectable: true,
  },
  {
    id: 'hypertension',
    label_vi: 'Tăng huyết áp',
    short_vi: 'Tăng huyết áp',
    description_vi: 'Theo dõi Natri (muối) và thành phần cam thảo trên nhãn',
    selectable: true,
  },
  {
    id: 'ckd',
    label_vi: 'Bệnh thận mạn (CKD)',
    short_vi: 'Thận mạn',
    description_vi: 'Theo dõi Kali, phụ gia Phốt pho, Natri và lượng đạm theo giai đoạn',
    selectable: true,
  },
  {
    id: 'food_allergy',
    label_vi: 'Dị ứng thực phẩm',
    short_vi: 'Dị ứng',
    description_vi: 'Tự động kích hoạt khi có dị nguyên đã khai báo',
    selectable: false,
  },
];

export const CONDITION_LABELS_VI: Record<string, string> = Object.fromEntries(
  CONDITION_CATALOG.map((item) => [item.id, item.label_vi]),
);

export const SELECTABLE_CONDITION_IDS = CONDITION_CATALOG.filter((c) => c.selectable).map(
  (c) => c.id,
);

export const CKD_STAGE_OPTIONS = [
  { id: 'G1', label: 'G1' },
  { id: 'G2', label: 'G2' },
  { id: 'G3a', label: 'G3a' },
  { id: 'G3b', label: 'G3b' },
  { id: 'G4', label: 'G4' },
  { id: 'G5', label: 'G5' },
  { id: 'unknown', label: 'Chưa rõ' },
] as const;

export const FAMILY_ROLE_PRESETS = [
  'Bản thân',
  'Vợ / Chồng',
  'Con nhỏ',
  'Bố / Mẹ',
  'Ông / Bà',
  'Khác',
] as const;

export function foldVietnameseText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

export function searchAllergens(query: string): AllergenCatalogItem[] {
  const clean = foldVietnameseText(query.trim());
  if (!clean) {
    return [...ALLERGEN_CATALOG];
  }
  return ALLERGEN_CATALOG.filter((item) => {
    const label = foldVietnameseText(item.label_vi);
    const sub = item.subtitle_vi ? foldVietnameseText(item.subtitle_vi) : '';
    if (label.includes(clean) || sub.includes(clean) || item.id.includes(clean)) {
      return true;
    }
    return item.keywords.some((kw) => kw.includes(clean));
  });
}

export interface BmiSummary {
  bmi: number;
  bmiFormatted: string;
  categoryLabel: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral';
  noteVi: string;
}

export function computeBmiSummary(
  heightCm?: string | null,
  weightKg?: string | null,
  ageYears?: number | null,
): BmiSummary | null {
  if (!heightCm || !weightKg) return null;
  const hStr = heightCm.trim().replace(/,/g, '.');
  const wStr = weightKg.trim().replace(/,/g, '.');
  if (!/^\d+(?:\.\d+)?$/.test(hStr) || !/^\d+(?:\.\d+)?$/.test(wStr)) {
    return null;
  }
  try {
    const hCm = new Decimal(hStr);
    const wKg = new Decimal(wStr);
    if (!hCm.isFinite() || !wKg.isFinite() || hCm.lte(30) || hCm.gt(260) || wKg.lte(1) || wKg.gt(400)) {
      return null;
    }
    const hMeters = hCm.div(100);
    const bmiDec = wKg.div(hMeters.mul(hMeters));
    const bmi = Number(bmiDec.toFixed(1));
    const bmiFormatted = bmiDec.toFixed(1).replace('.', ',');

    if (typeof ageYears === 'number' && Number.isFinite(ageYears) && ageYears < 18) {
      return {
        bmi,
        bmiFormatted,
        categoryLabel: 'Chỉ số tham khảo theo tuổi trẻ em',
        tone: 'neutral',
        noteVi:
          'Trẻ dưới 18 tuổi cần đối chiếu biểu đồ tăng trưởng theo tuổi và giới tính cùng bác sĩ nhi khoa.',
      };
    }

    if (bmi < 18.5) {
      return {
        bmi,
        bmiFormatted,
        categoryLabel: 'Thiếu cân',
        tone: 'warning',
        noteVi: 'BMI dưới 18,5 — lưu ý bảo đảm đủ năng lượng và đạm phù hợp thể trạng.',
      };
    }
    if (bmi < 23) {
      return {
        bmi,
        bmiFormatted,
        categoryLabel: 'Bình thường',
        tone: 'success',
        noteVi: 'Thể trạng cân đối (tham chiếu ngưỡng người trưởng thành Châu Á 18,5–22,9).',
      };
    }
    if (bmi < 25) {
      return {
        bmi,
        bmiFormatted,
        categoryLabel: 'Nguy cơ thừa cân',
        tone: 'warning',
        noteVi: 'BMI từ 23,0–24,9 — nên ưu tiên thực phẩm ít đường thêm và cân đối năng lượng.',
      };
    }
    if (bmi < 30) {
      return {
        bmi,
        bmiFormatted,
        categoryLabel: 'Thừa cân',
        tone: 'warning',
        noteVi: 'BMI 25,0–29,9 — kiểm soát cân nặng lành mạnh hỗ trợ giảm gánh nặng chuyển hóa.',
      };
    }
    return {
      bmi,
      bmiFormatted,
      categoryLabel: 'Béo phì',
      tone: 'danger',
      noteVi: 'BMI từ 30,0 trở lên — nên tham khảo kế hoạch dinh dưỡng cá nhân hóa từ chuyên gia.',
    };
  } catch {
    return null;
  }
}

export interface GuidanceItem {
  id: string;
  title_vi: string;
  detail_vi: string;
  source_label_vi: string;
  severity?: 'info' | 'caution';
}

export interface ReferenceTargetSuggestion {
  id: string;
  title_vi: string;
  subtitle_vi: string;
  source_label_vi: string;
  rule: PersonalTargetRule;
}

export interface ClinicalGuidanceInput {
  condition_ids: string[];
  allergen_ids?: string[];
  custom_allergens?: string[];
  clinical_context?: FamilyClinicalContext;
}

export interface ClinicalGuidanceSummary {
  bmi: BmiSummary | null;
  comorbidity_alerts: GuidanceItem[];
  avoid_items: GuidanceItem[];
  prefer_and_notes: GuidanceItem[];
  reference_targets: ReferenceTargetSuggestion[];
  disclaimer_vi: string;
}

function isAdultContext(ageYears?: number | null): boolean {
  return ageYears === undefined || ageYears === null || ageYears >= 18;
}

export function buildClinicalGuidance(input: ClinicalGuidanceInput): ClinicalGuidanceSummary {
  const condSet = new Set(input.condition_ids ?? []);
  const ctx = input.clinical_context ?? {};
  const bmi = computeBmiSummary(ctx.height_cm, ctx.weight_kg, ctx.age_years);
  const ageYears = ctx.age_years ?? null;
  const isChild = typeof ageYears === 'number' && ageYears < 18;
  const isElderly = typeof ageYears === 'number' && ageYears >= 65;
  const isPregnant = ctx.pregnancy === true || ctx.diabetes_type === 'gestational';
  const isAdult = isAdultContext(ageYears);

  const comorbidityAlerts: GuidanceItem[] = [];
  const avoidItems: GuidanceItem[] = [];
  const preferAndNotes: GuidanceItem[] = [];
  const referenceTargets: ReferenceTargetSuggestion[] = [];

  // 1. Cảnh báo đồng mắc an toàn
  if (condSet.has('gout') && condSet.has('ckd')) {
    comorbidityAlerts.push({
      id: 'comorbid-gout-ckd',
      title_vi: 'Đồng mắc Gout + Bệnh thận mạn',
      detail_vi:
        'Không tự áp dụng lời khuyên “uống thật nhiều nước” hay tăng đạm/kali khi quản lý gout; lượng dịch và đạm phải tuân theo kế hoạch điều trị thận.',
      source_label_vi: 'NICE NG219 · NIDDK',
      severity: 'caution',
    });
  }
  if (condSet.has('hypertension') && condSet.has('ckd')) {
    comorbidityAlerts.push({
      id: 'comorbid-htn-ckd',
      title_vi: 'Đồng mắc Tăng huyết áp + Bệnh thận mạn',
      detail_vi:
        'Tránh tự ý dùng muối ăn thay thế chứa Kali (KCl) để giảm mặn vì người suy giảm chức năng thận có nguy cơ tăng kali máu.',
      source_label_vi: 'WHO 2025 · Bộ Y tế QĐ 2388',
      severity: 'caution',
    });
  }
  if (condSet.has('diabetes') && condSet.has('ckd')) {
    comorbidityAlerts.push({
      id: 'comorbid-dm-ckd',
      title_vi: 'Đồng mắc Đái tháo đường + Bệnh thận mạn',
      detail_vi:
        'Cần cân đối đồng thời lượng tinh bột (Carbohydrate), muối và chất đạm theo giai đoạn lọc máu hay chưa lọc máu.',
      source_label_vi: 'KDIGO 2022 · ADA 2026',
      severity: 'caution',
    });
  }

  // 2. Dị ứng thực phẩm (nếu có khai báo)
  const allergenCount = (input.allergen_ids?.length ?? 0) + (input.custom_allergens?.length ?? 0);
  if (allergenCount > 0) {
    avoidItems.push({
      id: 'avoid-allergen-cross-contact',
      title_vi: 'Dòng “Có chứa” và cảnh báo tiếp xúc chéo “Có thể chứa”',
      detail_vi:
        'Ứng dụng luôn kiểm tra dị nguyên đã khai báo ở cả bảng thành phần lẫn dòng cảnh báo tiếp xúc chéo trên bao bì, không phụ thuộc vào khẩu phần lớn hay nhỏ.',
      source_label_vi: 'FDA · Codex CXC 80',
    });
  }

  // 3. Bệnh Gout
  if (condSet.has('gout')) {
    avoidItems.push(
      {
        id: 'gout-avoid-purine',
        title_vi: 'Thực phẩm giàu purin (nội tạng, một số hải sản, nước dùng đậm)',
        detail_vi:
          'Hạn chế gan, thận, óc, cá trích, cá mòi, cá cơm, tôm cua đậm đặc hoặc chiết xuất men. Lưu ý nhãn thực phẩm hiếm khi ghi số mg purin.',
        source_label_vi: 'Bộ Y tế QĐ 361 · ACR 2020',
      },
      {
        id: 'gout-avoid-alcohol',
        title_vi: 'Đồ uống có cồn (bia, rượu)',
        detail_vi: 'Khuyến nghị hạn chế bia, rượu vì làm tăng nguy cơ khởi phát cơn gout cấp.',
        source_label_vi: 'ACR 2020 PICO 41 · Bộ Y tế QĐ 361',
      },
      {
        id: 'gout-avoid-hfcs',
        title_vi: 'Nước ngọt và thực phẩm chứa siro bắp giàu fructose (HFCS)',
        detail_vi:
          'Tránh đồ uống hoặc bánh kẹo ghi “High Fructose Corn Syrup / Siro bắp giàu fructose”.',
        source_label_vi: 'ACR 2020 PICO 43',
      },
    );

    if (ctx.gout_status === 'asymptomatic_hyperuricemia') {
      preferAndNotes.push({
        id: 'gout-asymptomatic-note',
        title_vi: 'Tăng axit uric máu chưa có cơn gout',
        detail_vi:
          'Hướng dẫn ACR 2020 phân biệt tăng urat không triệu chứng với gout đã chẩn đoán. Nên ăn uống lành mạnh, cân bằng và tái khám theo hẹn.',
        source_label_vi: 'ACR 2020 · NICE NG219',
      });
    } else {
      preferAndNotes.push({
        id: 'gout-balanced-diet',
        title_vi: 'Chế độ ăn cân bằng hỗ trợ điều trị urat máu',
        detail_vi:
          'Ưu tiên rau củ, đạm ít purin (trứng, sữa ít béo nếu không dị ứng) và duy trì điều trị thuốc hạ urat theo đơn bác sĩ.',
        source_label_vi: 'NICE NG219',
      });
    }

    if (bmi && bmi.bmi >= 23 && !isChild) {
      preferAndNotes.push({
        id: 'gout-weight-management',
        title_vi: `Cân nhắc kiểm soát cân nặng lành mạnh (BMI ${bmi.bmiFormatted})`,
        detail_vi:
          'Giảm cân từ từ, an toàn (tránh nhịn đói cấp tốc) được khuyến nghị hỗ trợ cho người gout có BMI cao.',
        source_label_vi: 'ACR 2020 PICO 46',
      });
    }

    preferAndNotes.push({
      id: 'gout-no-vitc-supplement',
      title_vi: 'Không tự ý uống viên bổ sung Vitamin C để trị gout',
      detail_vi:
        'Hướng dẫn ACR 2020 khuyến nghị không dùng thêm thực phẩm chức năng bổ sung Vitamin C chỉ để kiểm soát gout.',
      source_label_vi: 'ACR 2020 PICO 48',
      severity: 'caution',
    });
  }

  // 4. Tăng huyết áp
  if (condSet.has('hypertension')) {
    avoidItems.push(
      {
        id: 'htn-avoid-sodium',
        title_vi: 'Thực phẩm chế biến mặn, nhiều muối & gia vị giàu Natri',
        detail_vi:
          'Mỗi 1 g muối ăn tương đương khoảng 400 mg Natri. Cần chú ý mì ăn liền, đồ hộp, xúc xích, nước chấm và hạt nêm.',
        source_label_vi: 'WHO 2026 · Bộ Y tế QĐ 5904',
      },
      {
        id: 'htn-avoid-licorice',
        title_vi: 'Thành phần chứa cam thảo thật (Glycyrrhizin)',
        detail_vi:
          'Chiết xuất cam thảo có thể làm tăng huyết áp và gây tác dụng nghiêm trọng ở người tăng huyết áp hoặc bệnh thận.',
        source_label_vi: 'NCCIH',
        severity: 'caution',
      },
    );

    if (isPregnant) {
      preferAndNotes.push({
        id: 'htn-pregnancy-note',
        title_vi: 'Lưu ý riêng trong thai kỳ',
        detail_vi:
          'NICE không khuyến nghị ăn kiêng muối quá ngặt chỉ để dự phòng tăng huyết áp thai kỳ; tránh tự dùng muối thay thế giàu kali.',
        source_label_vi: 'NICE NG133 · WHO 2025',
      });
    } else if (isChild) {
      preferAndNotes.push({
        id: 'htn-pediatric-dash',
        title_vi: 'Áp dụng chế độ ăn DASH theo độ tuổi',
        detail_vi:
          'Với trẻ em tăng huyết áp, mức Natri hằng ngày được điều chỉnh giảm theo nhu cầu năng lượng của trẻ — cần hỏi bác sĩ nhi khoa trước khi đặt mốc số.',
        source_label_vi: 'AAP 2017 · WHO 2026',
      });
    } else {
      preferAndNotes.push({
        id: 'htn-dash-pattern',
        title_vi: 'Ưu tiên mô hình ăn lành mạnh DASH',
        detail_vi:
          'Tăng rau xanh, trái cây tươi, ngũ cốc nguyên cám và thực phẩm ít chế biến sẵn giúp ổn định huyết áp bền vững.',
        source_label_vi: 'AHA/ACC 2025',
      });

      referenceTargets.push(
        {
          id: 'ref-sodium-who-2000',
          title_vi: 'Natri tối đa dưới 2.000 mg / ngày',
          subtitle_vi: 'Mốc khuyến nghị phổ quát cho người trưởng thành (tương đương < 5 g muối/ngày)',
          source_label_vi: 'WHO 2026',
          rule: {
            id: 'ref-sodium-who-2000',
            metric: 'sodium_mg',
            unit: 'mg',
            basis: 'per_day',
            operator: '>',
            threshold: '2000',
            level: 'RED',
            source_id: 'WHO-SODIUM-2026',
            label_vi: 'Giới hạn Natri trong ngày (WHO < 2.000 mg)',
            origin: 'reference_applied',
          },
        },
        {
          id: 'ref-sodium-aha-1500',
          title_vi: 'Mốc lý tưởng Natri dưới 1.500 mg / ngày',
          subtitle_vi: 'Mức kiểm soát chặt hơn được AHA/ACC gợi ý cho phần lớn người trưởng thành tăng huyết áp',
          source_label_vi: 'AHA/ACC 2025',
          rule: {
            id: 'ref-sodium-aha-1500',
            metric: 'sodium_mg',
            unit: 'mg',
            basis: 'per_day',
            operator: '>',
            threshold: '1500',
            level: 'YELLOW',
            source_id: 'AHA-ACC-HTN-2025',
            label_vi: 'Mức Natri lý tưởng (AHA < 1.500 mg/ngày)',
            origin: 'reference_applied',
          },
        },
      );
    }
  }

  // 5. Đái tháo đường
  if (condSet.has('diabetes')) {
    avoidItems.push(
      {
        id: 'dm-avoid-sugary-drinks',
        title_vi: 'Nước ngọt, trà đóng chai và thực phẩm nhiều đường tự do',
        detail_vi:
          'WHO khuyến nghị đường tự do dưới 10% tổng năng lượng; hạn chế tối đa nước giải khát có đường và mật ong/siro thêm vào.',
        source_label_vi: 'ADA 2026 · WHO Free Sugars',
      },
      {
        id: 'dm-beware-sugar-free',
        title_vi: 'Cảnh giác nhãn “Không đường / Sugar-free”',
        detail_vi:
          'Sản phẩm ghi “không đường” vẫn có thể chứa nhiều tinh bột (Carbohydrate). Luôn đọc tổng lượng Carbohydrate và kích thước khẩu phần.',
        source_label_vi: 'ADA · NIDDK',
      },
    );

    preferAndNotes.push({
      id: 'dm-prefer-fiber-carbs',
      title_vi: 'Ưu tiên nguồn tinh bột giàu chất xơ & đếm Carbohydrate tổng',
      detail_vi:
        'Ưu tiên ngũ cốc nguyên hạt, đậu, rau xanh; dùng tổng Carbohydrate thay cho “Net carbs” để tránh tính thiếu phần chuyển hóa.',
      source_label_vi: 'Bộ Y tế QĐ 5481 · ADA 2026',
    });

    if (ctx.uses_insulin === true || ctx.diabetes_type === 'type1') {
      preferAndNotes.push({
        id: 'dm-insulin-consistency',
        title_vi: 'Giữ ổn định lượng Carbohydrate theo bữa tiêm Insulin',
        detail_vi:
          'Nếu dùng phác đồ insulin liều cố định, hãy giữ nhất quán thời điểm ăn và lượng Carbohydrate mỗi bữa theo kế hoạch bác sĩ.',
        source_label_vi: 'ADA 2026 Rec 5.27–5.28',
      });
    }

    if (isPregnant) {
      preferAndNotes.push({
        id: 'dm-pregnancy-note',
        title_vi: 'Đái tháo đường thai kỳ cần đủ năng lượng cho mẹ và bé',
        detail_vi:
          'Không cắt bỏ hoàn toàn tinh bột; chia nhỏ bữa ăn trong ngày và theo dõi đường huyết sau ăn.',
        source_label_vi: 'Bộ Y tế QĐ 1470 · ADA 2026',
      });
      referenceTargets.push({
        id: 'ref-carb-pregnancy-175',
        title_vi: 'Tinh bột tối thiểu 175 g / ngày (Thai kỳ)',
        subtitle_vi: 'Mốc tham chiếu tối thiểu bảo đảm nhu cầu glucid cho mẹ và thai nhi',
        source_label_vi: 'Bộ Y tế QĐ 1470 · ADA 2026',
        rule: {
          id: 'ref-carb-pregnancy-175',
          metric: 'carbohydrate_g',
          unit: 'g',
          basis: 'per_day',
          operator: '<',
          threshold: '175',
          level: 'YELLOW',
          requires_context: ['pregnancy'],
          source_id: 'VN-MOH-GDM-1470',
          label_vi: 'Tinh bột tối thiểu thai kỳ (≥ 175 g/ngày)',
          origin: 'reference_applied',
        },
      });
    }

    referenceTargets.push({
      id: 'ref-sugar-serving-10',
      title_vi: 'Lưu ý nếu Đường tổng > 10 g / khẩu phần',
      subtitle_vi: 'Mốc tham khảo thực hành giúp nhận diện nhanh đồ uống/bánh kẹo nhiều đường (có thể chỉnh theo bác sĩ)',
      source_label_vi: 'ADA 2026 · WHO',
      rule: {
        id: 'ref-sugar-serving-10',
        metric: 'total_sugars_g',
        unit: 'g',
        basis: 'per_serving',
        operator: '>',
        threshold: '10',
        level: 'YELLOW',
        source_id: 'ADA-SOC-2026-S5',
        label_vi: 'Cảnh báo đường tổng (> 10 g/khẩu phần)',
        origin: 'reference_applied',
      },
    });
  }

  // 6. Bệnh thận mạn (CKD)
  if (condSet.has('ckd')) {
    avoidItems.push(
      {
        id: 'ckd-avoid-phosphates',
        title_vi: 'Phụ gia chứa Phốt pho (Phosphat) trên bảng thành phần',
        detail_vi:
          'Phốt pho vô cơ từ phụ gia (VD: E338–E343, E450–E452, sodium/potassium phosphate) hấp thu rất nhanh — nên kiểm tra kỹ mục thành phần.',
        source_label_vi: 'NIDDK · KDIGO CKD-MBD',
      },
      {
        id: 'ckd-avoid-kcl',
        title_vi: 'Muối thay thế chứa Kali (Potassium chloride / E508)',
        detail_vi:
          'Các sản phẩm gắn mác “giảm muối” thường thay Na bằng Kali — có thể gây nguy hiểm nếu thận lọc kém hoặc đang tăng kali máu.',
        source_label_vi: 'WHO 2025 · KDIGO 2024',
        severity: 'caution',
      },
    );

    if (isChild) {
      preferAndNotes.push({
        id: 'ckd-pediatric-growth',
        title_vi: 'Không tự ý kiêng đạm ở trẻ em mắc CKD',
        detail_vi:
          'KDIGO lưu ý việc hạn chế đạm ở trẻ em có nguy cơ ảnh hưởng tăng trưởng; mục tiêu đạm & năng lượng phải do bác sĩ nhi – thận đặt riêng.',
        source_label_vi: 'KDIGO 2024 PP 3.3.1.4',
        severity: 'caution',
      });
    } else if (ctx.ckd_therapy === 'transplant') {
      preferAndNotes.push({
        id: 'ckd-transplant-note',
        title_vi: 'Chế độ ăn sau ghép thận phụ thuộc thuốc chống thải ghép',
        detail_vi:
          'Không tự áp dụng ngưỡng giảm đạm của giai đoạn chưa ghép; giữ vệ sinh an toàn thực phẩm kỹ và hỏi đội ngũ ghép thận về tương tác bưởi/lựu/thảo dược.',
        source_label_vi: 'NKF Transplant Nutrition',
      });
    } else if (ctx.ckd_therapy === 'dialysis') {
      preferAndNotes.push({
        id: 'ckd-dialysis-fluid',
        title_vi: 'Lưu ý tổng lượng dịch (gồm cả canh, súp, kem, thạch) & nhu cầu đạm cao hơn',
        detail_vi:
          'Người đang lọc máu cần tính cả nước trong súp/cháo vào lượng dịch ngày, đồng thời nhu cầu đạm thường cao hơn giai đoạn trước lọc máu.',
        source_label_vi: 'NIDDK · KDIGO 2022',
      });
      if (isAdult) {
        const w = ctx.weight_kg ? Number(ctx.weight_kg.replace(',', '.')) : NaN;
        const estGrams = Number.isFinite(w) && w > 0 ? ` (≈ ${(w * 1.2).toFixed(0)} g/ngày theo ${ctx.weight_kg} kg)` : '';
        referenceTargets.push({
          id: 'ref-protein-ckd-dialysis-12',
          title_vi: `Chất đạm tham khảo 1,2 g/kg/ngày${estGrams}`,
          subtitle_vi: 'Dải tham khảo KDIGO 1,0–1,2 g/kg/ngày dành cho người trưởng thành đang lọc máu',
          source_label_vi: 'KDIGO 2022 · ADA 2026',
          rule: {
            id: 'ref-protein-ckd-dialysis-12',
            metric: 'protein_g',
            unit: 'g',
            basis: 'per_kg_day',
            operator: '>',
            threshold: '1.2',
            level: 'YELLOW',
            requires_context: ['weight_kg'],
            source_id: 'KDIGO-DIABETES-CKD-2022',
            label_vi: 'Đạm tham khảo lọc máu (1,2 g/kg/ngày)',
            origin: 'reference_applied',
          },
        });
      }
    } else {
      if (isElderly) {
        preferAndNotes.push({
          id: 'ckd-elderly-frailty',
          title_vi: 'Người cao tuổi (≥ 65) cần tránh kiêng đạm quá mức gây suy mòn',
          detail_vi:
            'KDIGO lưu ý người cao tuổi suy yếu hoặc thiểu cơ có thể cần mức đạm và năng lượng cao hơn, không nên tự ý ăn quá ít đạm.',
          source_label_vi: 'KDIGO 2024 PP 3.3.1.5',
          severity: 'caution',
        });
      } else {
        preferAndNotes.push({
          id: 'ckd-protein-supervision',
          title_vi: 'Tránh nạp đạm quá cao (> 1,3 g/kg/ngày) & theo dõi Kali xét nghiệm',
          detail_vi:
            'Chế độ ăn giảm đạm sâu cần bác sĩ/chuyên gia dinh dưỡng theo dõi; mức Kali điều chỉnh dựa trên kali máu thực tế.',
          source_label_vi: 'KDIGO 2024 · Bộ Y tế QĐ 2388',
        });
      }

      const stage = ctx.ckd_stage ?? 'unknown';
      const allowProteinRef =
        isAdult && !isElderly && (stage === 'unknown' || ['G3a', 'G3b', 'G4', 'G5'].includes(stage));
      if (allowProteinRef) {
        const w = ctx.weight_kg ? Number(ctx.weight_kg.replace(',', '.')) : NaN;
        const estGrams =
          Number.isFinite(w) && w > 0
            ? ` (≈ ${(w * 0.8).toFixed(0)} g/ngày theo ${ctx.weight_kg} kg)`
            : '';
        referenceTargets.push({
          id: 'ref-protein-ckd-08',
          title_vi: `Chất đạm tham khảo 0,8 g/kg/ngày${estGrams}`,
          subtitle_vi: 'Gợi ý KDIGO 2024 cho người lớn CKD G3–G5 chưa lọc máu, chuyển hóa ổn định',
          source_label_vi: 'KDIGO 2024 Rec 3.3.1.1',
          rule: {
            id: 'ref-protein-ckd-08',
            metric: 'protein_g',
            unit: 'g',
            basis: 'per_kg_day',
            operator: '>',
            threshold: '0.8',
            level: 'YELLOW',
            requires_context: ['weight_kg'],
            source_id: 'KDIGO-CKD-2024',
            label_vi: 'Đạm tham khảo CKD (0,8 g/kg/ngày)',
            origin: 'reference_applied',
          },
        });
      }
    }

    if (isAdult && !referenceTargets.some((t) => t.rule.metric === 'sodium_mg')) {
      referenceTargets.push({
        id: 'ref-sodium-ckd-2000',
        title_vi: 'Natri dưới 2.000 mg / ngày (KDIGO)',
        subtitle_vi: 'Trừ trường hợp bệnh thận gây mất muối đặc biệt theo chỉ định bác sĩ',
        source_label_vi: 'KDIGO 2024 Rec 3.3.2.1',
        rule: {
          id: 'ref-sodium-ckd-2000',
          metric: 'sodium_mg',
          unit: 'mg',
          basis: 'per_day',
          operator: '>',
          threshold: '2000',
          level: 'RED',
          source_id: 'KDIGO-CKD-2024',
          label_vi: 'Giới hạn Natri CKD (KDIGO < 2.000 mg/ngày)',
          origin: 'reference_applied',
        },
      });
    }
  }

  return {
    bmi,
    comorbidity_alerts: comorbidityAlerts,
    avoid_items: avoidItems,
    prefer_and_notes: preferAndNotes,
    reference_targets: referenceTargets,
    disclaimer_vi:
      'Thông tin trên được tổng hợp từ hướng dẫn y khoa chuẩn (WHO, KDIGO, ACR, ADA, AHA, Bộ Y tế VN) nhằm hỗ trợ đọc nhãn thực phẩm — không thay thế chẩn đoán hay đơn dinh dưỡng cá nhân của bác sĩ.',
  };
}

export function deriveRulesFromMedicalProfile(params: {
  allergen_ids?: string[];
  condition_ids?: string[];
  personal_targets?: PersonalTargetRule[];
  existing_rules?: string[];
}): string[] {
  const out = new Set<string>();
  for (const r of params.existing_rules ?? []) {
    // Keep non-allergen legacy rules ONLY if they don't duplicate/conflict with newly managed condition rules,
    // except explicitly retained demo rules that are not replaced.
    if (!r.startsWith('declared-')) {
      out.add(r);
    }
  }
  for (const alg of params.allergen_ids ?? []) {
    const clean = alg.trim();
    if (clean) out.add(`declared-${clean}`);
  }
  const condSet = new Set(params.condition_ids ?? []);
  const targets = params.personal_targets ?? [];

  if (condSet.has('gout')) {
    out.add('gout-purine');
  }
  if (condSet.has('ckd')) {
    out.add('ckd-potassium');
  }
  if (condSet.has('diabetes')) {
    if (!out.has('missing-gi')) {
      out.add('sugar-watch');
    }
  }
  if (condSet.has('hypertension')) {
    const hasSodiumDemo = Array.from(out).some((r) => r.startsWith('sodium-demo-'));
    const hasSodiumTarget = targets.some((t) => t.metric === 'sodium_mg');
    if (!hasSodiumDemo && !hasSodiumTarget) {
      // Uses safe per-serving sodium display instead of triggering the 150 mg demo red threshold
      out.add('sodium-no-target');
    } else if (hasSodiumTarget) {
      out.delete('sodium-no-target');
    }
  }
  return Array.from(out);
}

/**
 * Reconciles legacy/existing profile rules when saving edits from the 4-step editor.
 * Drops directly managed rules and removes condition-linked legacy rules (`sodium-*`,
 * `missing-gi`) if the user unchecked the corresponding condition.
 */
export function reconcilePreservedLegacyRules(
  existingRules: readonly string[] | undefined,
  selectedConditions: readonly string[],
): string[] {
  const condSet = new Set(selectedConditions);
  const keepHypertension = condSet.has('hypertension');
  const keepDiabetes = condSet.has('diabetes');

  return (existingRules ?? []).filter((rule) => {
    if (
      rule.startsWith('declared-') ||
      rule === 'gout-purine' ||
      rule === 'ckd-potassium' ||
      rule === 'sugar-watch' ||
      rule === 'sodium-no-target'
    ) {
      return false;
    }
    if (rule.startsWith('sodium-') && !keepHypertension) {
      return false;
    }
    if (rule === 'missing-gi' && !keepDiabetes) {
      return false;
    }
    return true;
  });
}

export interface ParsedProfileSuggestion {
  role_label?: string;
  age_years?: number;
  sex?: 'male' | 'female';
  height_cm?: string;
  weight_kg?: string;
  pregnancy?: boolean;
  condition_ids: string[];
  allergen_ids: string[];
  clinical_context_patch: Partial<FamilyClinicalContext>;
  detected_summary_vi: string[];
}

export function stripPiiFromHealthDescription(text: string): string {
  return text
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/gi, '[email]')
    .replace(/(?:\+?84|0)\d[\d\s.-]{7,11}\d/g, '[sđt]')
    .replace(/\b(?:tên\s+là|họ\s+tên)\s+[^,.;\n]{2,40}/gi, 'thành viên')
    .trim();
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseVietnameseHealthDescription(text: string): ParsedProfileSuggestion {
  const raw = text.trim();
  const folded = foldVietnameseText(raw);
  const conditionSet = new Set<string>();
  const allergenSet = new Set<string>();
  const ctxPatch: Partial<FamilyClinicalContext> = {};
  const summary: string[] = [];

  let roleLabel: string | undefined;
  let ageYears: number | undefined;
  let sex: 'male' | 'female' | undefined;
  let heightCm: string | undefined;
  let weightKg: string | undefined;
  let pregnancy: boolean | undefined;

  // Role & sex heuristics
  if (/\b(?:ong noi|ong ngoai|\bong\b)/.test(folded)) {
    roleLabel = 'Ông / Bà';
    sex = 'male';
  } else if (/\b(?:ba noi|ba ngoai|\bba\b)/.test(folded)) {
    roleLabel = 'Ông / Bà';
    sex = 'female';
  } else if (/\b(?:bo toi|bo em|\bbo\b|\bba\b|cha)\b/.test(folded) && !/\bba bau\b/.test(folded)) {
    roleLabel = 'Bố / Mẹ';
    sex = 'male';
  } else if (/\b(?:me toi|me em|\bme\b|ma)\b/.test(folded)) {
    roleLabel = 'Bố / Mẹ';
    sex = 'female';
  } else if (/\b(?:vo|chong)\b/.test(folded)) {
    roleLabel = 'Vợ / Chồng';
    if (/\bvo\b/.test(folded)) sex = 'female';
    if (/\bchong\b/.test(folded)) sex = 'male';
  } else if (/\b(?:be trai|be gai|con trai|con gai|con nho|\bbe\b)\b/.test(folded)) {
    roleLabel = 'Con nhỏ';
    if (/\b(?:be trai|con trai)\b/.test(folded)) sex = 'male';
    if (/\b(?:be gai|con gai)\b/.test(folded)) sex = 'female';
  } else if (/\b(?:ban than|toi|minh)\b/.test(folded)) {
    roleLabel = 'Bản thân';
  }

  if (/\b(?:gioi tinh nam|\bnam\b)\b/.test(folded) && !/\bnam (?:o|nay|truoc|sau)\b/.test(folded)) {
    sex = 'male';
  } else if (/\b(?:gioi tinh nu|\bnu\b|phu nu)\b/.test(folded)) {
    sex = 'female';
  }

  // Pregnancy
  if (/\b(?:mang thai|co bau|ba bau|thai ky|thai phu|dang bau)\b/.test(folded)) {
    pregnancy = true;
    sex = 'female';
    ctxPatch.pregnancy = true;
    summary.push('Đang mang thai');
  }

  // Age: "62 tuổi", "62t", "tuổi 62"
  const ageMatch =
    folded.match(/\b(\d{1,3})\s*(?:tuoi|t\b)/) ?? folded.match(/\btuoi\s*[:=]?\s*(\d{1,3})\b/);
  if (ageMatch) {
    const parsedAge = Number(ageMatch[1]);
    if (Number.isInteger(parsedAge) && parsedAge >= 0 && parsedAge <= 120) {
      ageYears = parsedAge;
      ctxPatch.age_years = parsedAge;
      summary.push(`${parsedAge} tuổi`);
    }
  }

  // Height: "1m68", "1m6", "1,68m", "168 cm", "cao 168"
  const meterMatch = folded.match(/\b([12])\s*[m]\s*(\d{1,2})\b/);
  const decMeterMatch = folded.match(/\b([12][.,]\d{1,2})\s*m\b/);
  const cmMatch =
    folded.match(/\b(\d{2,3}(?:[.,]\d)?)\s*cm\b/) ??
    folded.match(/\bcao\s*(\d{2,3}(?:[.,]\d)?)\b/);

  if (meterMatch) {
    const mPart = Number(meterMatch[1]);
    const cmPart = meterMatch[2].length === 1 ? Number(meterMatch[2]) * 10 : Number(meterMatch[2]);
    const total = mPart * 100 + cmPart;
    if (total >= 40 && total <= 250) {
      heightCm = String(total);
    }
  } else if (decMeterMatch) {
    const meters = Number(decMeterMatch[1].replace(',', '.'));
    const total = Math.round(meters * 100);
    if (total >= 40 && total <= 250) {
      heightCm = String(total);
    }
  } else if (cmMatch) {
    const cm = Number(cmMatch[1].replace(',', '.'));
    if (cm >= 40 && cm <= 250) {
      heightCm = String(cm);
    }
  }
  if (heightCm) {
    ctxPatch.height_cm = heightCm;
    summary.push(`Cao ${heightCm} cm`);
  }

  // Weight: "72 kg", "72kg", "72 cân", "nặng 72"
  const weightMatch =
    folded.match(/\b(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:kg|ki|ky|can)\b/) ??
    folded.match(/\bnang\s*(\d{1,3}(?:[.,]\d{1,2})?)\b/);
  if (weightMatch) {
    const w = Number(weightMatch[1].replace(',', '.'));
    if (Number.isFinite(w) && w > 1 && w <= 350) {
      weightKg = weightMatch[1].replace(',', '.');
      ctxPatch.weight_kg = weightKg;
      summary.push(`Nặng ${weightKg} kg`);
    }
  }

  // Conditions + subfields
  if (/\b(?:gout|gut|benh gut|axit uric|acid uric|tang urat)\b/.test(folded)) {
    conditionSet.add('gout');
    if (/\b(?:chua co con|chi tang axit uric|chua chan doan|nghi ngo)\b/.test(folded)) {
      ctxPatch.gout_status = 'asymptomatic_hyperuricemia';
    } else if (/\b(?:gout|gut)\b/.test(folded)) {
      ctxPatch.gout_status = 'confirmed_gout';
    }
    summary.push('Bệnh Gout');
  }

  if (/\b(?:dai thao duong|tieu duong|duong huyet cao|diabetes)\b/.test(folded)) {
    conditionSet.add('diabetes');
    if (/\b(?:thai ky|mang thai|co bau)\b/.test(folded)) {
      ctxPatch.diabetes_type = 'gestational';
      pregnancy = true;
      sex = 'female';
      ctxPatch.pregnancy = true;
    } else if (/\b(?:tip 1|type 1|tuyp 1|loai 1)\b/.test(folded)) {
      ctxPatch.diabetes_type = 'type1';
    } else if (/\b(?:tip 2|type 2|tuyp 2|loai 2)\b/.test(folded)) {
      ctxPatch.diabetes_type = 'type2';
    } else if (/\b(?:tien dai thao duong|tien tieu duong)\b/.test(folded)) {
      ctxPatch.diabetes_type = 'prediabetes';
    }
    if (/\b(?:insulin|tiem insulin)\b/.test(folded)) {
      ctxPatch.uses_insulin = true;
    }
    summary.push('Đái tháo đường');
  }

  if (/\b(?:tang huyet ap|cao huyet ap|huyet ap cao|hypertension)\b/.test(folded)) {
    conditionSet.add('hypertension');
    summary.push('Tăng huyết áp');
  }

  if (/\b(?:benh than man|suy than|than man|ckd|chay than|loc mau|ghep than)\b/.test(folded)) {
    conditionSet.add('ckd');
    const stageMatch = folded.match(/\b(?:g|giai doan\s*)(1|2|3a|3b|3|4|5)\b/);
    if (stageMatch) {
      const s = stageMatch[1];
      ctxPatch.ckd_stage = s === '3' ? 'G3a' : `G${s}`;
    }
    if (/\b(?:chay than|loc mau|loc mang bung)\b/.test(folded)) {
      ctxPatch.ckd_therapy = 'dialysis';
    } else if (/\bghep than\b/.test(folded)) {
      ctxPatch.ckd_therapy = 'transplant';
    } else {
      ctxPatch.ckd_therapy = 'non_dialysis';
    }
    if (/\b(?:kieng kali|han che kali|tang kali)\b/.test(folded)) {
      ctxPatch.ckd_potassium_restricted = true;
    }
    if (/\b(?:kieng phot pho|kieng phospho|han che phospho)\b/.test(folded)) {
      ctxPatch.ckd_phosphorus_restricted = true;
    }
    summary.push('Bệnh thận mạn');
  }

  // Allergens across all 28 groups
  for (const item of ALLERGEN_CATALOG) {
    // Avoid false positive for ultra-short 'ca' unless explicitly near food/allergy context or multi-word
    const matched = item.keywords.some((kw) => {
      if (kw === 'ca' || kw === 'me') {
        const re = new RegExp(`(?:di ung|kieng|tranh|khong an)[^,.;]*\\b${escapeRegExp(kw)}\\b`);
        return re.test(folded);
      }
      const re = new RegExp(`\\b${escapeRegExp(kw)}\\b`);
      return re.test(folded);
    });
    if (matched) {
      allergenSet.add(item.id);
    }
  }
  if (allergenSet.size > 0) {
    summary.push(
      `Dị ứng: ${Array.from(allergenSet)
        .map((id) => ALLERGEN_LABELS_VI[id] ?? id)
        .join(', ')}`,
    );
  }

  if (sex) ctxPatch.sex = sex;

  return {
    role_label: roleLabel,
    age_years: ageYears,
    sex,
    height_cm: heightCm,
    weight_kg: weightKg,
    pregnancy,
    condition_ids: Array.from(conditionSet),
    allergen_ids: Array.from(allergenSet),
    clinical_context_patch: ctxPatch,
    detected_summary_vi: summary,
  };
}
