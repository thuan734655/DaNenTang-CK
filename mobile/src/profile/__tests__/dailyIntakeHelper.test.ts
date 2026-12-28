import { CatalogProductRecord, FamilyProfileSnapshot } from '../../app/contracts';
import { evaluateSingleProfile } from '../../domain';
import { FamilyEvaluationController } from '../../features/results/familyEvaluationController';
import demoCatalog from '../../fixtures/demoCatalog.json';
import {
  buildDailyProgressSummary,
  computeDailyLogPlan,
  getLocalDateString,
} from '../dailyIntakeHelper';

function getDemoProduct(id: string): CatalogProductRecord {
  const found = (demoCatalog.products as CatalogProductRecord[]).find((p) => p.id === id);
  if (!found) {
    throw new Error(`Missing demo product ${id}`);
  }
  return found;
}

describe('Phase 4B: Daily intake helper & non-double-counting lifecycle (TC-19, FR-35)', () => {
  const oatOriginal = getDemoProduct('oat-original'); // 400 mg sodium / 100 g

  test('computeDailyLogPlan accumulates across meals accurately using Decimal', () => {
    const profile: FamilyProfileSnapshot = {
      id: 'htn-1',
      display_name: 'Bà Nội',
      rules: ['sodium-demo-day'],
      portion: { amount: '37.5', unit: 'g' },
      local_version: 1,
      source: 'sqlite',
      daily_confirmations: [],
    };
    const today = getLocalDateString();

    const meal1Eval = evaluateSingleProfile(oatOriginal, profile);
    const plan1 = computeDailyLogPlan({
      product: oatOriginal,
      profile,
      portion: meal1Eval.portion,
      existingConfirmations: [],
      dailyProjection: meal1Eval.daily_projection,
      localDate: today,
    });

    expect(plan1).toHaveLength(1);
    expect(plan1[0].metric).toBe('sodium_mg');
    expect(plan1[0].portionAmount).toBe('150');
    expect(plan1[0].existingTodayAmount).toBe('0');
    expect(plan1[0].nextTotalAmount).toBe('150');
    expect(plan1[0].dailyLimit).toBe('1000');
    expect(plan1[0].percentAfterLog).toBe(15);

    // Simulate logging meal 1, then scanning a second 50 g serving (200 mg) later today
    const plan2 = computeDailyLogPlan({
      product: oatOriginal,
      profile,
      portion: { amount: '50', unit: 'g' },
      existingConfirmations: [
        {
          entry_id: 'daily-1',
          profile_id: profile.id,
          local_date: today,
          timezone: 'Asia/Ho_Chi_Minh',
          confirmed_at: new Date().toISOString(),
          metric: 'sodium_mg',
          amount: '150',
          unit: 'mg',
          scope: 'day',
          includes_current_portion: false,
        },
      ],
      localDate: today,
    });

    expect(plan2[0].portionAmount).toBe('200');
    expect(plan2[0].existingTodayAmount).toBe('150');
    expect(plan2[0].nextTotalAmount).toBe('350');
    expect(plan2[0].percentAfterLog).toBe(35);
  });

  test('computes per_kg_day personal targets and unit conversions accurately', () => {
    const ckdProfile: FamilyProfileSnapshot = {
      id: 'ckd-1',
      display_name: 'Chú Tư',
      rules: [],
      condition_ids: ['ckd'],
      clinical_context: { weight_kg: '60', ckd_stage: 'G3' },
      personal_targets: [
        {
          id: 'ckd-protein-limit',
          metric: 'protein_g',
          basis: 'per_kg_day',
          operator: '>',
          threshold: '0.8',
          unit: 'g',
          level: 'YELLOW',
          requires_context: ['weight_kg'],
          label_vi: 'Giới hạn chất đạm theo cân nặng',
        },
      ],
      portion: { amount: '50', unit: 'g' },
      local_version: 1,
      source: 'sqlite',
      daily_confirmations: [],
    };

    const plan = computeDailyLogPlan({
      product: oatOriginal,
      profile: ckdProfile,
      portion: { amount: '50', unit: 'g' },
      existingConfirmations: [
        {
          entry_id: 'daily-p1',
          profile_id: ckdProfile.id,
          local_date: getLocalDateString(),
          timezone: 'Asia/Ho_Chi_Minh',
          confirmed_at: new Date().toISOString(),
          metric: 'protein_g',
          amount: '40',
          unit: 'g',
          scope: 'day',
          includes_current_portion: false,
        },
      ],
      localDate: getLocalDateString(),
    });

    const proteinItem = plan.find((i) => i.metric === 'protein_g');
    expect(proteinItem).toBeDefined();
    expect(proteinItem?.dailyLimit).toBe('48'); // 0.8 * 60 kg
    expect(proteinItem?.existingTodayAmount).toBe('40');
    expect(Number(proteinItem?.portionAmount)).toBeGreaterThan(0);
    expect(Number(proteinItem?.nextTotalAmount)).toBeGreaterThan(40);
  });

  test('scanning never auto-increments and logging does not double-count current scan (TC-19)', async () => {
    const today = getLocalDateString();
    const initialProfile: FamilyProfileSnapshot = {
      id: 'htn-tc19',
      display_name: 'Ông Ngoại',
      rules: ['sodium-demo-day'],
      portion: { amount: '37.5', unit: 'g' },
      local_version: 1,
      source: 'sqlite',
      daily_confirmations: [
        {
          entry_id: 'daily-seed',
          profile_id: 'htn-tc19',
          local_date: today,
          timezone: 'Asia/Ho_Chi_Minh',
          confirmed_at: new Date().toISOString(),
          metric: 'sodium_mg',
          amount: '800',
          unit: 'mg',
          scope: 'day',
          includes_current_portion: false,
        },
      ],
    };

    const controller = new FamilyEvaluationController();
    const res1 = await controller.evaluateFamilyAsync(
      {
        scan_id: 'scan-turn-1',
        product: oatOriginal,
        profiles: [initialProfile],
        rules_release: 'medical-ref-v1',
      },
      (p, profs, opts) => profs.map((prof) => evaluateSingleProfile(p, prof, opts)),
    );
    expect(res1.accepted).toBe(true);
    // 800 prior + 150 this portion = 950 mg (< 1000 mg limit -> GREEN)
    expect(res1.outcomes[0].level).toBe('GREEN');
    expect(res1.outcomes[0].daily_projection?.projected_if_consumed).toBe('950');

    // User taps 1-tap log: persisted store saves 950 with includes_current_portion=false for future scans,
    // while active scan sets includes_current_portion=true so current scan doesn't double-count (950 + 150).
    const afterLog = controller.updateMemberDailyConfirmed(
      initialProfile.id,
      '950',
      'mg',
      true,
      (p, prof, opts) => evaluateSingleProfile(p, prof, opts),
    );
    expect(afterLog[0].daily_projection?.consumed_today).toBe('950');
    expect(afterLog[0].daily_projection?.projected_if_consumed).toBe('950');
    expect(afterLog[0].daily_projection?.includes_current_portion).toBe(true);

    const summaryAfterLog = buildDailyProgressSummary(afterLog[0].daily_projection, []);
    expect(summaryAfterLog?.isOverLimit).toBe(false);
    expect(summaryAfterLog?.isNearLimit).toBe(true); // 95%

    // Next scan (new scan_id) loads persisted 950 (includes_current_portion=false) + adds 150 -> 1100 RED
    const updatedProfileFromSqlite: FamilyProfileSnapshot = {
      ...initialProfile,
      daily_confirmations: [
        {
          entry_id: 'daily-seed',
          profile_id: 'htn-tc19',
          local_date: today,
          timezone: 'Asia/Ho_Chi_Minh',
          confirmed_at: new Date().toISOString(),
          metric: 'sodium_mg',
          amount: '950',
          unit: 'mg',
          scope: 'day',
          includes_current_portion: false,
        },
      ],
    };

    const res2 = await controller.evaluateFamilyAsync(
      {
        scan_id: 'scan-turn-2',
        product: oatOriginal,
        profiles: [updatedProfileFromSqlite],
        rules_release: 'medical-ref-v1',
      },
      (p, profs, opts) => profs.map((prof) => evaluateSingleProfile(p, prof, opts)),
    );
    expect(res2.accepted).toBe(true);
    expect(res2.outcomes[0].daily_projection?.projected_if_consumed).toBe('1100');
    expect(res2.outcomes[0].level).toBe('RED');
  });
});
