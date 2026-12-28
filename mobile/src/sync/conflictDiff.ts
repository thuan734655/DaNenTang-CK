import { ConflictFieldKey, FamilyClinicalContext, PersonalTargetRule } from '../app/contracts';

export interface SyncedSnapshotBase {
  display_name: string;
  avatar_label?: string;
  role_label?: string;
  allergen_ids?: string[];
  custom_allergens?: string[];
  condition_ids?: string[];
  clinical_context?: FamilyClinicalContext;
  personal_targets?: PersonalTargetRule[];
  rules: string[];
  portion?: {
    amount: string;
    unit: string;
  };
}

export const CONFLICT_FIELD_LABELS_VI: Record<ConflictFieldKey, string> = {
  display_name: 'Tên hiển thị',
  avatar_label: 'Ký hiệu đại diện',
  role_label: 'Vai trò gia đình',
  allergen_ids: 'Dị nguyên',
  custom_allergens: 'Dị nguyên tự nhập',
  condition_ids: 'Bệnh lý nền',
  clinical_context: 'Thể trạng & bối cảnh y tế',
  personal_targets: 'Mục tiêu dinh dưỡng cá nhân',
  rules: 'Quy tắc theo dõi',
  portion: 'Khẩu phần mặc định',
};

export function toSnapshotBase(snap: SyncedSnapshotBase): SyncedSnapshotBase {
  return {
    display_name: snap.display_name,
    ...(snap.avatar_label !== undefined ? { avatar_label: snap.avatar_label } : {}),
    ...(snap.role_label !== undefined ? { role_label: snap.role_label } : {}),
    ...(snap.allergen_ids !== undefined ? { allergen_ids: [...snap.allergen_ids] } : {}),
    ...(snap.custom_allergens !== undefined ? { custom_allergens: [...snap.custom_allergens] } : {}),
    ...(snap.condition_ids !== undefined ? { condition_ids: [...snap.condition_ids] } : {}),
    ...(snap.clinical_context !== undefined
      ? { clinical_context: { ...snap.clinical_context } }
      : {}),
    ...(snap.personal_targets !== undefined
      ? { personal_targets: snap.personal_targets.map((t) => ({ ...t })) }
      : {}),
    rules: [...snap.rules],
    ...(snap.portion ? { portion: { ...snap.portion } } : {}),
  };
}

export function extractEffectiveAllergens(
  snap: Pick<SyncedSnapshotBase, 'allergen_ids' | 'rules'>,
): string[] {
  const set = new Set<string>();
  for (const alg of snap.allergen_ids ?? []) {
    const clean = alg.trim();
    if (clean) set.add(clean);
  }
  for (const r of snap.rules ?? []) {
    if (r.startsWith('declared-')) {
      const alg = r.slice('declared-'.length).trim();
      if (alg) set.add(alg);
    }
  }
  return Array.from(set).sort();
}

export function extractNonAllergenRules(snap: Pick<SyncedSnapshotBase, 'rules'>): string[] {
  return Array.from(
    new Set((snap.rules ?? []).filter((r) => !r.startsWith('declared-'))),
  ).sort();
}

function normalizeScalar(value: string | undefined): string {
  return (value ?? '').trim();
}

function normalizePortion(portion: SyncedSnapshotBase['portion']): string {
  if (!portion) return '';
  return `${portion.amount.trim()}|${portion.unit.trim()}`;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeSortedStrings(values: string[] | undefined): string[] {
  return Array.from(new Set((values ?? []).map((s) => s.trim()).filter(Boolean))).sort();
}

function normalizeClinicalContextJson(ctx: FamilyClinicalContext | undefined): string {
  if (!ctx) return '';
  const cleaned: Record<string, unknown> = {};
  for (const key of Object.keys(ctx).sort()) {
    const val = ctx[key as keyof FamilyClinicalContext];
    if (val !== undefined && val !== null && val !== '') {
      cleaned[key] = typeof val === 'string' ? val.trim() : val;
    }
  }
  return Object.keys(cleaned).length > 0 ? JSON.stringify(cleaned) : '';
}

function normalizeTargetsJson(targets: PersonalTargetRule[] | undefined): string {
  if (!targets || targets.length === 0) return '';
  const normalized = [...targets]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((t) => ({
      id: t.id,
      metric: t.metric,
      unit: t.unit,
      basis: t.basis,
      operator: t.operator,
      threshold: t.threshold ?? null,
      min_inclusive: t.min_inclusive ?? null,
      max_inclusive: t.max_inclusive ?? null,
      level: t.level ?? null,
    }));
  return JSON.stringify(normalized);
}

function fieldValueEqual(
  key: ConflictFieldKey,
  a: SyncedSnapshotBase,
  b: SyncedSnapshotBase,
): boolean {
  switch (key) {
    case 'display_name':
      return normalizeScalar(a.display_name) === normalizeScalar(b.display_name);
    case 'avatar_label':
      return normalizeScalar(a.avatar_label) === normalizeScalar(b.avatar_label);
    case 'role_label':
      return normalizeScalar(a.role_label) === normalizeScalar(b.role_label);
    case 'allergen_ids':
      return arraysEqual(extractEffectiveAllergens(a), extractEffectiveAllergens(b));
    case 'custom_allergens':
      return arraysEqual(
        normalizeSortedStrings(a.custom_allergens),
        normalizeSortedStrings(b.custom_allergens),
      );
    case 'condition_ids':
      return arraysEqual(
        normalizeSortedStrings(a.condition_ids),
        normalizeSortedStrings(b.condition_ids),
      );
    case 'clinical_context':
      return normalizeClinicalContextJson(a.clinical_context) === normalizeClinicalContextJson(b.clinical_context);
    case 'personal_targets':
      return normalizeTargetsJson(a.personal_targets) === normalizeTargetsJson(b.personal_targets);
    case 'rules':
      return arraysEqual(extractNonAllergenRules(a), extractNonAllergenRules(b));
    case 'portion':
      return normalizePortion(a.portion) === normalizePortion(b.portion);
  }
}

const ALL_COMPARE_FIELDS: ConflictFieldKey[] = [
  'display_name',
  'avatar_label',
  'role_label',
  'allergen_ids',
  'custom_allergens',
  'condition_ids',
  'clinical_context',
  'personal_targets',
  'rules',
  'portion',
];

/**
 * Compute affected conflicting fields using 3-way comparison when common ancestor `base`
 * is available, falling back to conservative 2-way comparison when `base` is absent.
 * Satisfies FR-30 / TC-14: only fields genuinely in conflict are marked insufficient.
 */
export function computeConflictingFields(params: {
  base?: SyncedSnapshotBase | null;
  head?: SyncedSnapshotBase | null;
  branch?: SyncedSnapshotBase | null;
  branchKind: 'put' | 'delete';
}): ConflictFieldKey[] {
  if (params.branchKind === 'delete' || !params.head || !params.branch) {
    return ['display_name', 'allergen_ids', 'rules', 'portion'];
  }

  const { base, head, branch } = params;
  const conflicts: ConflictFieldKey[] = [];

  for (const key of ALL_COMPARE_FIELDS) {
    if (fieldValueEqual(key, head, branch)) {
      continue;
    }
    if (base) {
      const headChanged = !fieldValueEqual(key, head, base);
      const branchChanged = !fieldValueEqual(key, branch, base);
      if (headChanged && branchChanged) {
        conflicts.push(key);
      }
    } else {
      conflicts.push(key);
    }
  }

  return conflicts;
}

export function ensureRulesSyncWithAllergens(
  nonAllergenOrAllRules: string[],
  allergenIds: string[],
): string[] {
  const seen = new Set<string>(nonAllergenOrAllRules);
  const out = [...nonAllergenOrAllRules];
  for (const alg of allergenIds) {
    const ruleId = `declared-${alg}`;
    if (!seen.has(ruleId)) {
      seen.add(ruleId);
      out.push(ruleId);
    }
  }
  return out;
}

/**
 * Produce a converged snapshot from head + branch (and optional per-field choices).
 */
export function mergeConflictingSnapshots(params: {
  head: SyncedSnapshotBase;
  branch: SyncedSnapshotBase;
  base?: SyncedSnapshotBase | null;
  fieldChoices?: Partial<Record<ConflictFieldKey, 'head' | 'branch' | 'union'>>;
}): SyncedSnapshotBase {
  const { head, branch, base, fieldChoices } = params;

  const pickScalar = (key: 'display_name' | 'avatar_label' | 'role_label'): string | undefined => {
    const choice = fieldChoices?.[key];
    if (choice === 'branch') return branch[key];
    if (choice === 'head') return head[key];
    if (base) {
      const headChanged = normalizeScalar(head[key]) !== normalizeScalar(base[key]);
      const branchChanged = normalizeScalar(branch[key]) !== normalizeScalar(base[key]);
      if (!headChanged && branchChanged) return branch[key];
    }
    return head[key];
  };

  const pickPortion = (): SyncedSnapshotBase['portion'] => {
    const choice = fieldChoices?.portion;
    if (choice === 'branch') return branch.portion ? { ...branch.portion } : undefined;
    if (choice === 'head') return head.portion ? { ...head.portion } : undefined;
    if (base) {
      const headChanged = normalizePortion(head.portion) !== normalizePortion(base.portion);
      const branchChanged = normalizePortion(branch.portion) !== normalizePortion(base.portion);
      if (!headChanged && branchChanged) {
        return branch.portion ? { ...branch.portion } : undefined;
      }
    }
    return head.portion ? { ...head.portion } : undefined;
  };

  const headAllergens = extractEffectiveAllergens(head);
  const branchAllergens = extractEffectiveAllergens(branch);
  let mergedAllergens: string[];
  const allergenChoice = fieldChoices?.allergen_ids ?? 'union';
  if (allergenChoice === 'head') {
    mergedAllergens = headAllergens;
  } else if (allergenChoice === 'branch') {
    mergedAllergens = branchAllergens;
  } else {
    mergedAllergens = Array.from(new Set([...headAllergens, ...branchAllergens])).sort();
  }

  const headNonAlgRules = extractNonAllergenRules(head);
  const branchNonAlgRules = extractNonAllergenRules(branch);
  let mergedNonAlgRules: string[];
  const rulesChoice = fieldChoices?.rules ?? 'union';
  if (rulesChoice === 'head') {
    mergedNonAlgRules = headNonAlgRules;
  } else if (rulesChoice === 'branch') {
    mergedNonAlgRules = branchNonAlgRules;
  } else {
    mergedNonAlgRules = Array.from(new Set([...headNonAlgRules, ...branchNonAlgRules])).sort();
  }

  const mergeUnionStrings = (
    key: 'custom_allergens' | 'condition_ids',
  ): string[] | undefined => {
    const headList = normalizeSortedStrings(head[key]);
    const branchList = normalizeSortedStrings(branch[key]);
    const choice = fieldChoices?.[key] ?? 'union';
    let out: string[];
    if (choice === 'head') {
      out = headList;
    } else if (choice === 'branch') {
      out = branchList;
    } else {
      out = Array.from(new Set([...headList, ...branchList])).sort();
    }
    if (head[key] === undefined && branch[key] === undefined && out.length === 0) {
      return undefined;
    }
    return out;
  };

  const pickClinicalContext = (): FamilyClinicalContext | undefined => {
    const choice = fieldChoices?.clinical_context;
    if (choice === 'branch') return branch.clinical_context ? { ...branch.clinical_context } : undefined;
    if (choice === 'head') return head.clinical_context ? { ...head.clinical_context } : undefined;
    if (base) {
      const headChanged =
        normalizeClinicalContextJson(head.clinical_context) !==
        normalizeClinicalContextJson(base.clinical_context);
      const branchChanged =
        normalizeClinicalContextJson(branch.clinical_context) !==
        normalizeClinicalContextJson(base.clinical_context);
      if (!headChanged && branchChanged) {
        return branch.clinical_context ? { ...branch.clinical_context } : undefined;
      }
    }
    if (head.clinical_context || branch.clinical_context) {
      return { ...(branch.clinical_context ?? {}), ...(head.clinical_context ?? {}) };
    }
    return undefined;
  };

  const pickPersonalTargets = (): PersonalTargetRule[] | undefined => {
    const choice = fieldChoices?.personal_targets;
    if (choice === 'branch') {
      return branch.personal_targets?.map((t) => ({ ...t }));
    }
    if (choice === 'head') {
      return head.personal_targets?.map((t) => ({ ...t }));
    }
    const byId = new Map<string, PersonalTargetRule>();
    for (const t of branch.personal_targets ?? []) byId.set(t.id, { ...t });
    for (const t of head.personal_targets ?? []) byId.set(t.id, { ...t });
    if (head.personal_targets === undefined && branch.personal_targets === undefined) {
      return undefined;
    }
    return Array.from(byId.values());
  };

  const displayName = (pickScalar('display_name') ?? head.display_name).trim() || head.display_name;
  const avatarLabel = pickScalar('avatar_label');
  const roleLabel = pickScalar('role_label');
  const portion = pickPortion();
  const mergedCustomAllergens = mergeUnionStrings('custom_allergens');
  const mergedConditionIds = mergeUnionStrings('condition_ids');
  const mergedClinicalContext = pickClinicalContext();
  const mergedPersonalTargets = pickPersonalTargets();

  return {
    display_name: displayName,
    ...(avatarLabel !== undefined ? { avatar_label: avatarLabel } : {}),
    ...(roleLabel !== undefined ? { role_label: roleLabel } : {}),
    allergen_ids: mergedAllergens,
    ...(mergedCustomAllergens !== undefined ? { custom_allergens: mergedCustomAllergens } : {}),
    ...(mergedConditionIds !== undefined ? { condition_ids: mergedConditionIds } : {}),
    ...(mergedClinicalContext !== undefined ? { clinical_context: mergedClinicalContext } : {}),
    ...(mergedPersonalTargets !== undefined ? { personal_targets: mergedPersonalTargets } : {}),
    rules: ensureRulesSyncWithAllergens(mergedNonAlgRules, mergedAllergens),
    ...(portion ? { portion } : {}),
  };
}
