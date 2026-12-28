import fs from 'fs';
import path from 'path';

import {
  AggregateConditionLevel,
  assessConditionReadiness,
  aggregateConditionLevels,
  resolveComorbidities,
} from '../conditionMatrix';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const cases = JSON.parse(
  fs.readFileSync(
    path.join(REPO_ROOT, 'datasets/medical/condition_cases.json'),
    'utf-8',
  ),
) as {
  assessment_cases: Array<{
    id: string;
    path_id: string;
    inputs_present: string[];
    status: 'ready' | 'insufficient_data' | 'unsupported_basis';
    missing?: string[];
    target_basis?: string;
  }>;
  profile_cases: Array<{
    id: string;
    condition_ids: string[];
    expected_comorbidities: string[];
    unsupported_condition_ids: string[];
  }>;
  aggregate_cases: Array<{
    id: string;
    outcomes: AggregateConditionLevel[];
    expected: AggregateConditionLevel;
  }>;
};
const profiles = JSON.parse(
  fs.readFileSync(
    path.join(REPO_ROOT, 'datasets/medical/condition_profiles.json'),
    'utf-8',
  ),
) as {
  conditions: Array<{
    id: string;
    assessment_paths: Array<{
      id: string;
      inputs: string[];
      target_bases?: string[];
    }>;
  }>;
  comorbidities: Array<{ id: string; condition_ids: string[] }>;
  policies: {
    additional_inputs_by_target_basis: Record<string, string[]>;
  };
};

const pathsById = new Map(
  profiles.conditions.flatMap((condition) =>
    condition.assessment_paths.map((assessmentPath) => [
      assessmentPath.id,
      assessmentPath,
    ]),
  ),
);

describe('KB-02 condition matrix', () => {
  test('runs all 37 assessment, profile and aggregation cases from the medical dataset', () => {
    expect(
      cases.assessment_cases.length +
        cases.profile_cases.length +
        cases.aggregate_cases.length,
    ).toBe(37);

    for (const testCase of cases.assessment_cases) {
      const assessmentPath = pathsById.get(testCase.path_id);
      if (!assessmentPath) throw new Error(`Unknown path: ${testCase.path_id}`);
      expect(
        assessConditionReadiness(
          assessmentPath,
          profiles.policies,
          testCase.inputs_present,
          testCase.target_basis,
        ),
      ).toEqual({
        status: testCase.status,
        missing: testCase.missing ?? [],
      });
    }

    const supportedIds = new Set(profiles.conditions.map((condition) => condition.id));
    for (const testCase of cases.profile_cases) {
      const actualComorbidities = resolveComorbidities(
        testCase.condition_ids,
        profiles.comorbidities,
      ).sort();
      expect(actualComorbidities).toEqual(
        [...testCase.expected_comorbidities].sort(),
      );
      expect(
        testCase.condition_ids.filter((id) => !supportedIds.has(id)),
      ).toEqual(testCase.unsupported_condition_ids);
    }

    for (const testCase of cases.aggregate_cases) {
      expect(aggregateConditionLevels(testCase.outcomes)).toBe(testCase.expected);
    }
  });
});
