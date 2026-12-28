import { AllergenDeclaration, FieldVerificationStatus } from '../../app/contracts';
import medicalAllergens from '../../fixtures/medicalAllergens.json';
import { OcrBasisParsed, OcrBoundingBox, OcrLineObservation } from './ocrTypes';

/**
 * Pure TypeScript normalization for Vietnamese nutrition labels (FR-10, FR-14, SRS §10)
 * and measurement/allergen guardrails (`datasets/medical/allergens.json`, `measurement_semantics.json`).
 * Zero native imports (Jest & Hermes safe).
 */

export function foldVietnamese(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

export function normalizeDecimalString(rawNumeric: string): string | null {
  const cleaned = rawNumeric.trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  const normalized = cleaned.replace(/,/g, '.');
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) {
    return null;
  }
  return normalized;
}

export function normalizeUnitToken(rawUnit: string | null | undefined): 'mg' | 'g' | 'mL' | 'kcal' | null {
  if (!rawUnit) return null;
  const cleaned = rawUnit.trim().replace(/[.,;:]+$/g, '').toLowerCase();
  if (cleaned === 'mg') return 'mg';
  if (cleaned === 'g') return 'g';
  if (cleaned === 'ml') return 'mL';
  if (cleaned === 'kcal') return 'kcal';
  return null;
}

/**
 * Parse label disclosure basis (`Theo 100 g`, `Trong 100g`, `Theo 1 khẩu phần (25 g)`).
 * Preserves g vs mL distinctly (SRS §10, §11).
 */
export function parseLabelBasis(lines: string[]): OcrBasisParsed | null {
  for (const line of lines) {
    const folded = foldVietnamese(line);
    const perMatch = folded.match(/(?:the[o0]|trong|per)\s+(\d+(?:[.,]\d+)?)\s*(g|ml)\b/i);
    if (perMatch) {
      const amt = normalizeDecimalString(perMatch[1]) ?? '100';
      const unitRaw = perMatch[2].toLowerCase() === 'ml' ? 'mL' : 'g';
      const kind =
        amt === '100'
          ? unitRaw === 'mL'
            ? 'per_100ml'
            : 'per_100g'
          : 'per_serving';
      return { amount: amt, unit: unitRaw, kind };
    }

    const servingMatch = folded.match(
      /(?:theo\s+1\s+kh\S{1,3}u\s+ph\S{1,3}n|kh\S{1,3}u\s+ph\S{1,3}n)\s*\(?(\d+(?:[.,]\d+)?)\s*(g|ml)\)?/i,
    );
    if (servingMatch) {
      const amt = normalizeDecimalString(servingMatch[1]) ?? '1';
      const unitRaw = servingMatch[2].toLowerCase() === 'ml' ? 'mL' : 'g';
      return { amount: amt, unit: unitRaw, kind: 'per_serving' };
    }
  }
  return null;
}

export interface NormalizedNutrientCandidate {
  field_key: string;
  raw_text: string;
  value: string | null;
  unit: string | null;
  basis: OcrBasisParsed | null;
  status: FieldVerificationStatus;
  bbox: OcrBoundingBox;
  confidence: number;
  suspect_token?: string | null;
  issue_note?: string | null;
}

interface NutrientSpec {
  field_key: string;
  label_pattern: RegExp;
  expected_units: Array<'mg' | 'g' | 'mL' | 'kcal'>;
}

// Per measurement_semantics.json: salt (`muoi`) is kept strictly separate from `sodium_mg`,
// and total carbohydrate / total sugars are never aliased to `available_carbohydrate_g` or `free_sugars_g`.
const NUTRIENT_SPECS: NutrientSpec[] = [
  {
    field_key: 'energy_kcal',
    label_pattern: /\b(?:nang\s+l[uo0]ng|nang\s+lugng|nang\s+luong|energy)\b/i,
    expected_units: ['kcal'],
  },
  {
    field_key: 'sodium_mg',
    label_pattern: /\b(?:natri|nati|sodium)\b/i,
    expected_units: ['mg', 'g'],
  },
  {
    field_key: 'salt_g',
    label_pattern: /\b(?:muoi|salt)\b/i,
    expected_units: ['g', 'mg'],
  },
  {
    field_key: 'saturated_fat_g',
    label_pattern: /\b(?:chat\s+beo\s+bao\s+hoa|saturated\s+fat)\b/i,
    expected_units: ['g', 'mg'],
  },
  {
    field_key: 'fat_g',
    label_pattern: /\b(?:chat\s+beo|ch[ia]t\s+bd?[eo]|chat\s+be0|fat)\b/i,
    expected_units: ['g', 'mg'],
  },
  {
    field_key: 'carbohydrate_g',
    label_pattern: /\bcarbohydrat(?:e)?\b/i,
    expected_units: ['g', 'mg'],
  },
  {
    field_key: 'total_sugars_g',
    label_pattern: /\b(?:duong\s+tong\s*so|duong|total\s+sugars?|sugars?)\b/i,
    expected_units: ['g', 'mg'],
  },
  {
    field_key: 'protein_g',
    label_pattern: /\b(?:chat\s*dam|protein)\b/i,
    expected_units: ['g', 'mg'],
  },
  {
    field_key: 'potassium_mg',
    label_pattern: /\b(?:kali|potassium)\b/i,
    expected_units: ['mg', 'g'],
  },
  {
    field_key: 'phosphorus_mg',
    label_pattern: /\b(?:phot\s*pho|phospho(?:rus)?)\b/i,
    expected_units: ['mg', 'g'],
  },
];

export function extractNutrientCandidates(
  lines: OcrLineObservation[],
  basis: OcrBasisParsed | null,
): NormalizedNutrientCandidate[] {
  const candidates: NormalizedNutrientCandidate[] = [];

  for (const line of lines) {
    const folded = foldVietnamese(line.text);
    // Avoid matching heading lines such as "THANH PHAN DINH DUONG Trong 100g" as total sugars
    if (/dinh\s+d[uo0]ng|nutrition/.test(folded)) continue;

    for (const spec of NUTRIENT_SPECS) {
      const lm = folded.match(spec.label_pattern);
      if (!lm || lm.index === undefined) continue;
      // Avoid matching `fat_g` when `saturated_fat_g` already matched
      if (spec.field_key === 'fat_g' && /bao\s+hoa|saturated/.test(folded)) continue;

      const tail = folded.slice(lm.index + lm[0].length).replace(/^\s*[:\-–]\s*/, '').trim();
      if (!tail) continue;

      const tokens = tail.split(/\s+/);
      const numTokRaw = tokens[0]?.replace(/[;]+$/g, '') ?? '';
      // Must contain at least one digit so pure-word headings aren't misread
      if (!/\d/.test(numTokRaw)) continue;

      // Support joined value+unit such as "200mg" or "1,4g"
      let valPart = numTokRaw;
      let unitPart = tokens[1] ?? null;
      const joined = numTokRaw.match(/^([0-9oOlIsSbB.,]+?)([a-zA-Z]+)$/);
      if (joined && !tokens[1]) {
        valPart = joined[1];
        unitPart = joined[2];
      }

      const normalizedVal = normalizeDecimalString(valPart);
      const normalizedUnit = normalizeUnitToken(unitPart);
      const unitAllowed =
        normalizedUnit !== null && spec.expected_units.includes(normalizedUnit);

      if (normalizedVal !== null && unitAllowed) {
        candidates.push({
          field_key: spec.field_key,
          raw_text: line.text,
          value: normalizedVal,
          unit: normalizedUnit,
          basis,
          status: 'verified_label',
          bbox: line.bbox,
          confidence: Number(line.confidence.toFixed(4)),
        });
      } else if (normalizedVal === null && unitAllowed) {
        // Classic OCR glyph confusion (e.g. "4O0 mg") — never coerce without matching catalog evidence (TC-03)
        candidates.push({
          field_key: spec.field_key,
          raw_text: line.text,
          value: null,
          unit: normalizedUnit,
          basis,
          status: 'needs_verification',
          bbox: line.bbox,
          confidence: Number(line.confidence.toFixed(4)),
          suspect_token: valPart,
          issue_note: `Ký tự số "${valPart}" nghi nhiễu OCR — cần đối chiếu đúng phiên bản nhãn.`,
        });
      } else if (normalizedVal !== null) {
        // Numeric value readable, unit unreadable/ambiguous (e.g. "Carbohydrat 86,5 9", "360,2 kical")
        candidates.push({
          field_key: spec.field_key,
          raw_text: line.text,
          value: normalizedVal,
          unit: null,
          basis,
          status: 'needs_verification',
          bbox: line.bbox,
          confidence: Number(line.confidence.toFixed(4)),
          issue_note: unitPart
            ? `Đơn vị "${unitPart}" đọc chưa rõ — cần kiểm tra trước khi dùng.`
            : 'Thiếu đơn vị đo — cần kiểm tra lại.',
        });
      }
      break;
    }
  }

  return candidates;
}

export interface AmbiguousAllergenTerm {
  term: string;
  reason_vi: string;
}

export interface ExtractedAllergenResult {
  declarations: AllergenDeclaration[];
  ambiguous_terms: AmbiguousAllergenTerm[];
  status: FieldVerificationStatus;
  raw_text: string;
}

interface MedicalAllergenGroup {
  id: string;
  label_vi: string;
  terms: string[];
}

const ALL_ALLERGEN_GROUPS: MedicalAllergenGroup[] = [
  ...medicalAllergens.groups,
  ...medicalAllergens.separately_tracked,
  ...medicalAllergens.additional_groups,
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeTerm(foldedText: string, foldedTerm: string): boolean {
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(foldedTerm)}(?:$|[^a-z0-9])`, 'i');
  return pattern.test(foldedText);
}

function detectDeclarationType(
  foldedText: string,
  fallbackType: 'contains' | 'may_contain',
): 'contains' | 'may_contain' {
  // Check may_contain BEFORE contains because "có thể chứa" contains "chứa"
  const mayContainTerms = [
    ...medicalAllergens.definitions.find((d) => d.id === 'may_contain')!.terms,
    'co the chura', // common PP-OCRv4 ch output for "có thể chứa"
    'co the chua',
  ];
  for (const t of mayContainTerms) {
    if (containsWholeTerm(foldedText, foldVietnamese(t))) {
      return 'may_contain';
    }
  }
  const containsTerms = [
    ...medicalAllergens.definitions.find((d) => d.id === 'contains')!.terms,
    'co chura',
    'co chua',
  ];
  for (const t of containsTerms) {
    if (containsWholeTerm(foldedText, foldVietnamese(t))) {
      return 'contains';
    }
  }
  return fallbackType;
}

/**
 * Extract canonical allergens grounded in `datasets/medical/allergens.json`.
 * Keeps `may_contain` vs `contains` distinct and respects `do_not_infer` guardrails.
 */
export function extractAllergensFromLines(
  lines: string[],
  region: 'allergens' | 'ingredients',
): ExtractedAllergenResult {
  const rawText = lines.join('\n').trim();
  if (!rawText) {
    return { declarations: [], ambiguous_terms: [], status: 'missing', raw_text: '' };
  }

  const found = new Map<string, AllergenDeclaration>();
  const ambiguous: AmbiguousAllergenTerm[] = [];
  const defaultType: 'contains' | 'may_contain' = 'contains';

  for (const line of lines) {
    const folded = foldVietnamese(line);
    const declType =
      region === 'ingredients' ? detectDeclarationType(folded, 'contains') : detectDeclarationType(folded, defaultType);

    const matchedThisLine = new Set<string>();
    for (const group of ALL_ALLERGEN_GROUPS) {
      const hit = group.terms.some((term) => containsWholeTerm(folded, foldVietnamese(term)));
      if (!hit) continue;
      matchedThisLine.add(group.id);
      const existing = found.get(group.id);
      const prefix = declType === 'may_contain' ? 'Có thể chứa' : 'Có chứa';
      const canonicalText = `${prefix} ${group.label_vi}.`;
      // Upgrade may_contain -> contains if declared directly in both
      if (!existing || (existing.type === 'may_contain' && declType === 'contains')) {
        found.set(group.id, {
          id: group.id,
          type: declType,
          text: canonicalText,
        });
      }
    }

    for (const rule of medicalAllergens.do_not_infer) {
      const fTerm = foldVietnamese(rule.term);
      if (!containsWholeTerm(folded, fTerm)) continue;
      // Avoid flagging "hạt" if a specific tree_nut/peanut/sesame already matched in the same line
      if (fTerm === 'hat' && matchedThisLine.size > 0) continue;
      if (!ambiguous.some((a) => a.term === rule.term)) {
        ambiguous.push({ term: rule.term, reason_vi: rule.reason_vi });
      }
    }
  }

  const declarations = Array.from(found.values());
  let status: FieldVerificationStatus = 'verified_label';
  if (declarations.length === 0 && ambiguous.length > 0) {
    status = 'needs_verification';
  }

  return {
    declarations,
    ambiguous_terms: ambiguous,
    status,
    raw_text: rawText,
  };
}

export interface NormalizedIngredientEntry {
  raw_text: string;
  canonical_name: string | null;
  status: FieldVerificationStatus;
}

export interface NormalizedAdditiveEntry {
  raw_text: string;
  code: string;
  canonical_name: string | null;
  functional_group: string | null;
  status: FieldVerificationStatus;
}

const APPROVED_ADDITIVES_VI: Record<string, { name: string; group: string }> = {
  '102': { name: 'Tartrazin', group: 'Phẩm màu tổng hợp' },
  '132': { name: 'Indigotin (Indigo carmine)', group: 'Phẩm màu tổng hợp' },
  '322': { name: 'Lecithin', group: 'Chất nhũ hóa' },
  '330': { name: 'Acid citric', group: 'Chất điều chỉnh độ acid' },
  '339': { name: 'Natri phosphat', group: 'Phụ gia phosphat' },
  '341': { name: 'Calci phosphat', group: 'Phụ gia phosphat' },
  '414': { name: 'Gôm Arabic (Acacia)', group: 'Chất làm dày' },
  '450': { name: 'Diphosphat', group: 'Phụ gia phosphat' },
  '451': { name: 'Triphosphat', group: 'Phụ gia phosphat' },
  '452': { name: 'Polyphosphat', group: 'Phụ gia phosphat' },
  '500': { name: 'Natri cacbonat', group: 'Chất điều chỉnh độ acid' },
  '621': { name: 'Mononatri L-glutamat (MSG)', group: 'Chất điều vị' },
  '901': { name: 'Sáp ong', group: 'Chất làm bóng' },
  '903': { name: 'Sáp Carnauba', group: 'Chất làm bóng' },
  '904': { name: 'Shellac', group: 'Chất làm bóng' },
  '951': { name: 'Aspartam', group: 'Chất tạo ngọt tổng hợp' },
};

const CANONICAL_INGREDIENTS_VI: Array<{ aliases: string[]; canonical: string }> = [
  { aliases: ['yen mach'], canonical: 'Yến mạch' },
  { aliases: ['duong', 'duong kinh'], canonical: 'Đường' },
  { aliases: ['dau thuc vat'], canonical: 'Dầu thực vật' },
  { aliases: ['cacao', 'bot cacao'], canonical: 'Cacao' },
  { aliases: ['gao', 'bot gao'], canonical: 'Gạo' },
  { aliases: ['rong bien'], canonical: 'Rong biển' },
  { aliases: ['bot mi'], canonical: 'Bột mì' },
  { aliases: ['sua', 'sua bot'], canonical: 'Sữa' },
  { aliases: ['dau nanh', 'lecithin dau nanh'], canonical: 'Đậu nành' },
  { aliases: ['nuoc', 'nuoc tinh khiet'], canonical: 'Nước' },
  { aliases: ['nuoc cam'], canonical: 'Nước cam' },
  { aliases: ['chuoi'], canonical: 'Chuối' },
  { aliases: ['hat bi'], canonical: 'Hạt bí' },
  { aliases: ['bot nam'], canonical: 'Bột nấm' },
  { aliases: ['xylitol'], canonical: 'Xylitol' },
  { aliases: ['maltitol'], canonical: 'Maltitol' },
];

/**
 * Normalize ingredient names, synonyms, and E/INS additive codes (FR-14).
 * Preserves verbatim `raw_text`; unmapped additives/terms stay `needs_verification`.
 */
export function normalizeIngredientsAndAdditives(rawText: string): {
  ingredients: NormalizedIngredientEntry[];
  additives: NormalizedAdditiveEntry[];
} {
  const cleaned = rawText
    .replace(/^TH[ÀA]NH PH[ẦA]N\s*[:\-]?\s*/i, '')
    .replace(/^thanh phan\s*[:\-]?\s*/i, '')
    .trim();

  const additives: NormalizedAdditiveEntry[] = [];
  const seenCodes = new Set<string>();
  const codeRegex = /\b(?:INS|E)\s*-?\s*(\d{3,4}[a-z]?)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = codeRegex.exec(cleaned)) !== null) {
    const rawCode = m[0].trim();
    const digits = m[1].toLowerCase();
    const baseNum = digits.replace(/[a-z]+$/, '');
    const key = digits;
    if (seenCodes.has(key)) continue;
    seenCodes.add(key);

    const mapped = APPROVED_ADDITIVES_VI[digits] ?? APPROVED_ADDITIVES_VI[baseNum] ?? null;
    additives.push({
      raw_text: rawCode,
      code: `INS ${digits.toUpperCase()}`,
      canonical_name: mapped?.name ?? null,
      functional_group: mapped?.group ?? null,
      status: mapped ? 'verified_label' : 'needs_verification',
    });
  }

  const ingredients: NormalizedIngredientEntry[] = [];
  const rawTokens = cleaned
    .split(/[,;.]/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const tok of rawTokens) {
    const folded = foldVietnamese(tok);
    const match = CANONICAL_INGREDIENTS_VI.find((entry) =>
      entry.aliases.some((alias) => containsWholeTerm(folded, alias)),
    );
    ingredients.push({
      raw_text: tok,
      canonical_name: match?.canonical ?? null,
      status: match ? 'verified_label' : 'needs_verification',
    });
  }

  return { ingredients, additives };
}
