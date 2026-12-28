export type ConditionReadinessStatus =
  | 'ready'
  | 'insufficient_data'
  | 'unsupported_basis';

export interface ConditionAssessmentPath {
  id: string;
  inputs: string[];
  target_bases?: string[];
}

export interface ConditionAssessmentPolicy {
  additional_inputs_by_target_basis: Record<string, string[]>;
}

export interface ConditionReadinessResult {
  status: ConditionReadinessStatus;
  missing: string[];
}

export const SUPPORTED_CONDITION_IDS = new Set([
  'food_allergy',
  'diabetes',
  'hypertension',
  'gout',
  'ckd',
]);

export function assessConditionReadiness(
  path: ConditionAssessmentPath,
  policy: ConditionAssessmentPolicy,
  inputsPresent: string[],
  targetBasis?: string,
): ConditionReadinessResult {
  const allowedBases = path.target_bases;
  if (targetBasis && allowedBases && !allowedBases.includes(targetBasis)) {
    return { status: 'unsupported_basis', missing: [] };
  }

  const basisInputs = targetBasis
    ? policy.additional_inputs_by_target_basis[targetBasis] ?? []
    : [];
  const present = new Set(inputsPresent);
  const missing = [...new Set([...path.inputs, ...basisInputs])].filter(
    (input) => !present.has(input),
  );
  return {
    status: missing.length === 0 ? 'ready' : 'insufficient_data',
    missing,
  };
}

export function resolveComorbidities(
  conditionIds: string[],
  definitions: Array<{ id: string; condition_ids: string[] }>,
): string[] {
  const declared = new Set(conditionIds);
  return definitions
    .filter((definition) => definition.condition_ids.every((id) => declared.has(id)))
    .map((definition) => definition.id);
}

export type AggregateConditionLevel =
  | 'red'
  | 'yellow'
  | 'insufficient_data'
  | 'green'
  | 'unsupported_condition'
  | 'not_assessed';

export function aggregateConditionLevels(
  levels: AggregateConditionLevel[],
): AggregateConditionLevel {
  if (levels.length === 0) return 'not_assessed';
  if (levels.includes('red')) return 'red';
  if (levels.includes('yellow')) return 'yellow';
  if (
    levels.includes('insufficient_data') ||
    levels.includes('unsupported_condition')
  ) {
    return 'insufficient_data';
  }
  return 'green';
}
