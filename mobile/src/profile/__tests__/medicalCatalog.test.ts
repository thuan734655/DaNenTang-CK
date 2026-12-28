import {
  ALLERGEN_CATALOG,
  ALLERGEN_LABELS_VI,
  buildClinicalGuidance,
  computeBmiSummary,
  deriveRulesFromMedicalProfile,
  parseVietnameseHealthDescription,
  reconcilePreservedLegacyRules,
  searchAllergens,
  stripPiiFromHealthDescription,
} from '../medicalCatalog';

describe('medicalCatalog — 28 allergens, BMI, guidance, and Vietnamese parser', () => {
  it('exposes all 28 canonical allergens (9 FDA major + 19 extended) and Vietnamese search', () => {
    expect(ALLERGEN_CATALOG).toHaveLength(28);
    expect(ALLERGEN_CATALOG.filter((a) => a.group === 'fda_major')).toHaveLength(9);
    expect(ALLERGEN_CATALOG.filter((a) => a.group === 'extended')).toHaveLength(19);
    expect(ALLERGEN_LABELS_VI.crustacean).toBe('Giáp xác');
    expect(ALLERGEN_LABELS_VI.coconut).toBe('Dừa');

    expect(searchAllergens('tôm').some((a) => a.id === 'crustacean')).toBe(true);
    expect(searchAllergens('hanh nhan').some((a) => a.id === 'almond')).toBe(true);
    expect(searchAllergens('mè').some((a) => a.id === 'sesame')).toBe(true);
  });

  it('computes BMI accurately for adults and guards pediatric cases', () => {
    const adult = computeBmiSummary('168', '74', 45);
    expect(adult).not.toBeNull();
    expect(adult?.bmiFormatted).toBe('26,2');
    expect(adult?.categoryLabel).toBe('Thừa cân');

    const child = computeBmiSummary('120', '24', 7);
    expect(child).not.toBeNull();
    expect(child?.categoryLabel).toContain('trẻ em');
    expect(child?.noteVi).toContain('biểu đồ tăng trưởng');

    expect(computeBmiSummary(null, '60', 30)).toBeNull();
    expect(computeBmiSummary('0', '60', 30)).toBeNull();
  });

  it('produces Gout + Hypertension guidance with Vitamin C safeguard and WHO/AHA targets', () => {
    const guidance = buildClinicalGuidance({
      condition_ids: ['gout', 'hypertension'],
      clinical_context: {
        sex: 'male',
        age_years: 45,
        height_cm: '168',
        weight_kg: '74',
        gout_status: 'confirmed_gout',
      },
    });

    expect(guidance.bmi?.bmiFormatted).toBe('26,2');
    expect(guidance.avoid_items.some((i) => i.id === 'gout-avoid-purine')).toBe(true);
    expect(guidance.avoid_items.some((i) => i.id === 'gout-avoid-alcohol')).toBe(true);
    expect(guidance.avoid_items.some((i) => i.id === 'gout-avoid-hfcs')).toBe(true);
    expect(guidance.avoid_items.some((i) => i.id === 'htn-avoid-licorice')).toBe(true);
    expect(guidance.prefer_and_notes.some((n) => n.id === 'gout-weight-management')).toBe(true);
    expect(guidance.prefer_and_notes.some((n) => n.id === 'gout-no-vitc-supplement')).toBe(true);
    expect(guidance.reference_targets.map((r) => r.id)).toContain('ref-sodium-who-2000');
    expect(guidance.reference_targets.map((r) => r.id)).toContain('ref-sodium-aha-1500');
  });

  it('triggers comorbidity safeguards for Gout+CKD and suppresses adult protein restriction in pediatric CKD', () => {
    const goutCkd = buildClinicalGuidance({
      condition_ids: ['gout', 'ckd'],
      clinical_context: { age_years: 60, weight_kg: '60', ckd_stage: 'G3b', ckd_therapy: 'non_dialysis' },
    });
    expect(goutCkd.comorbidity_alerts.some((a) => a.id === 'comorbid-gout-ckd')).toBe(true);
    const proteinRef = goutCkd.reference_targets.find((r) => r.id === 'ref-protein-ckd-08');
    expect(proteinRef?.title_vi).toContain('48 g/ngày');

    const childCkd = buildClinicalGuidance({
      condition_ids: ['ckd'],
      clinical_context: { age_years: 10, weight_kg: '32', ckd_stage: 'G3b', ckd_therapy: 'non_dialysis' },
    });
    expect(childCkd.prefer_and_notes.some((n) => n.id === 'ckd-pediatric-growth')).toBe(true);
    expect(childCkd.reference_targets.some((r) => r.rule.metric === 'protein_g')).toBe(false);
  });

  it('provides pregnancy 175 g carb reference target in gestational diabetes', () => {
    const gdm = buildClinicalGuidance({
      condition_ids: ['diabetes'],
      clinical_context: { sex: 'female', age_years: 29, pregnancy: true, diabetes_type: 'gestational' },
    });
    expect(gdm.reference_targets.some((r) => r.id === 'ref-carb-pregnancy-175')).toBe(true);
  });

  it('parses natural Vietnamese descriptions cleanly and scrubs PII', () => {
    const scrubbed = stripPiiFromHealthDescription(
      'Tên là Nguyễn Văn A, sđt 0912345678, bố 62 tuổi, cao 1m68, nặng 72 kg bị gout và tăng huyết áp, dị ứng tôm',
    );
    expect(scrubbed).not.toContain('Nguyễn Văn A');
    expect(scrubbed).not.toContain('0912345678');

    const parsed = parseVietnameseHealthDescription(
      'Bố 62 tuổi, cao 1m68, nặng 72 kg, bị gout và tăng huyết áp, dị ứng tôm, hạnh nhân',
    );
    expect(parsed.age_years).toBe(62);
    expect(parsed.sex).toBe('male');
    expect(parsed.height_cm).toBe('168');
    expect(parsed.weight_kg).toBe('72');
    expect(parsed.condition_ids).toEqual(expect.arrayContaining(['gout', 'hypertension']));
    expect(parsed.allergen_ids).toEqual(expect.arrayContaining(['crustacean', 'almond']));
  });

  it('derives safe rules without injecting the 150 mg demo red threshold', () => {
    const rules = deriveRulesFromMedicalProfile({
      allergen_ids: ['crustacean'],
      condition_ids: ['gout', 'hypertension'],
      personal_targets: [],
    });
    expect(rules).toContain('declared-crustacean');
    expect(rules).toContain('gout-purine');
    expect(rules).toContain('sodium-no-target');
    expect(rules).not.toContain('sodium-demo-portion');
  });

  it('reconciles legacy condition rules when unchecking or keeping conditions', () => {
    const legacy = [
      'declared-milk',
      'sodium-demo-portion',
      'sodium-demo-yellow',
      'missing-gi',
      'gout-purine',
      'ckd-potassium',
    ];

    // Unchecking hypertension & diabetes drops sodium-demo-* and missing-gi
    expect(reconcilePreservedLegacyRules(legacy, ['gout'])).toEqual([]);

    // Keeping hypertension preserves sodium-demo-* while dropping managed rules
    expect(reconcilePreservedLegacyRules(legacy, ['hypertension'])).toEqual([
      'sodium-demo-portion',
      'sodium-demo-yellow',
    ]);

    // Keeping diabetes preserves missing-gi
    expect(reconcilePreservedLegacyRules(legacy, ['diabetes'])).toEqual(['missing-gi']);
  });
});
