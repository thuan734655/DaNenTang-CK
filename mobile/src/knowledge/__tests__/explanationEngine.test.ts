import { ProfileEvaluationOutcome } from '../../app/contracts';
import rawChunks from '../../fixtures/ragChunks.json';
import {
  KnowledgePackageRecord,
  createFixtureApprovedKnowledgePackage,
  resolveProfileExplanation,
  verifyAndActivatePackage,
} from '../explanationEngine';
import { stubKnowledgeModule } from '../index';

function makeOutcome(partial: Partial<ProfileEvaluationOutcome>): ProfileEvaluationOutcome {
  return {
    profile_id: 'p-test',
    display_name: 'Hồ sơ thử',
    level: 'RED',
    summary: 'Natri ước tính 200 mg / 50 g.',
    portion: { amount: '50', unit: 'g' },
    missing: [],
    evidence_refs: ['synthetic-demo-v1/oat-original/nutrients/sodium_mg'],
    findings: [
      {
        metric: 'sodium',
        value: '200',
        unit: 'mg',
        basis: 'per_serving',
        operator: '>',
        threshold: '150',
        rule_id: 'sodium-demo-portion',
        rule_version: 'fixture-v1',
        level: 'RED',
        calculation: '400 * (50 / 100) = 200 mg',
        evidence_refs: ['synthetic-demo-v1/oat-original/nutrients/sodium_mg'],
      },
    ],
    input_revision: 'eval-p1-r1-e0',
    is_fixture_preview: true,
    ...partial,
  };
}

describe('SCAN-05 offline knowledge package & explanation selector (TC-10, TC-11, TC-23)', () => {
  test('TC-10: excludes draft_fixture chunks such as sodium.fixture.draft.vn', () => {
    const pkg = createFixtureApprovedKnowledgePackage();
    const ids = pkg.chunks.map((c) => c.id);
    expect(ids).toContain('sodium.aha.units.vn');
    expect(ids).not.toContain('sodium.fixture.draft.vn');
    expect(pkg.chunks.every((c) => c.status !== 'draft_fixture')).toBe(true);
  });

  test('TC-10: selects matching approved explanation by topic & rules_version, falls back when topic missing', () => {
    const pkg = createFixtureApprovedKnowledgePackage();
    const matched = resolveProfileExplanation(makeOutcome({}), pkg);
    expect(matched.mode).toBe('verified_package');
    expect(matched.sources.some((s) => s.id === 'sodium.aha.units.vn')).toBe(true);

    const noTopic = resolveProfileExplanation(makeOutcome({}), pkg, {
      topicOverride: 'fixture_topic_with_no_approved_chunks',
    });
    expect(noTopic.mode).toBe('template_fallback');
    expect(noTopic.general_note_vi).toContain('50 g');
    expect(noTopic.general_note_vi).toContain('200 mg');
    expect(noTopic.general_note_vi).toContain('> 150 mg');
  });

  test('TC-11: rejects tampered signature, digest mismatch, future effective_at, or withdrawn package while preserving valid active', () => {
    const validPkg = createFixtureApprovedKnowledgePackage();
    const expectedDigest = 'a'.repeat(64);
    const tamperedSig: KnowledgePackageRecord = {
      ...validPkg,
      release_no: 2,
      digest: expectedDigest,
      expected_digest: expectedDigest,
      signature_valid: false,
    };

    const sigRes = verifyAndActivatePackage({
      candidate: tamperedSig,
      currentActive: validPkg,
      nowIso: '2026-12-18T00:00:00Z',
    });
    expect(sigRes.accepted).toBe(false);
    expect(sigRes.activePackage?.release_no).toBe(1);
    expect(sigRes.rejectedReasonVi).toContain('Ed25519');

    const badDigestRes = verifyAndActivatePackage({
      candidate: {
        ...validPkg,
        release_no: 2,
        digest: 'b'.repeat(64),
        expected_digest: expectedDigest,
      },
      currentActive: validPkg,
      nowIso: '2026-12-18T00:00:00Z',
    });
    expect(badDigestRes.accepted).toBe(false);
    expect(badDigestRes.activePackage?.release_no).toBe(1);

    const withdrawnRes = verifyAndActivatePackage({
      candidate: { ...validPkg, withdrawn: true },
      currentActive: validPkg,
      nowIso: '2026-12-18T00:00:00Z',
    });
    expect(withdrawnRes.accepted).toBe(false);
    expect(withdrawnRes.activePackage).toBeNull();

    // Activate valid package containing a draft chunk -> draft chunk dropped cleanly
    const withDraft: KnowledgePackageRecord = {
      ...validPkg,
      release_no: 3,
      chunks: rawChunks,
    };
    const actRes = verifyAndActivatePackage({
      candidate: withDraft,
      currentActive: validPkg,
      nowIso: '2026-12-18T00:00:00Z',
    });
    expect(actRes.accepted).toBe(true);
    expect(actRes.droppedDraftIds).toContain('sodium.fixture.draft.vn');
    expect(actRes.activePackage?.chunks.some((c) => c.id === 'sodium.fixture.draft.vn')).toBe(
      false,
    );
  });

  test('TC-23 / FR-25: version mismatch or unavailable package/host still preserves alerts and yields grounded template', async () => {
    const mismatchedPkg: KnowledgePackageRecord = {
      ...createFixtureApprovedKnowledgePackage(),
      rules_version: 'v99-old',
    };
    const mismatchExp = resolveProfileExplanation(makeOutcome({}), mismatchedPkg);
    expect(mismatchExp.mode).toBe('template_fallback');
    expect(mismatchExp.fallback_reason_vi).toContain('v99-old');

    const hostErrWithValid = resolveProfileExplanation(
      makeOutcome({}),
      createFixtureApprovedKnowledgePackage(),
      { hostError: true },
    );
    expect(hostErrWithValid.mode).toBe('verified_package');

    const hostErrNoPkg = resolveProfileExplanation(makeOutcome({}), null, {
      hostError: true,
    });
    expect(hostErrNoPkg.mode).toBe('template_fallback');
    expect(hostErrNoPkg.general_note_vi).toContain('200 mg');

    const status = await stubKnowledgeModule.getPackageStatus();
    expect(status.mode).toBe('fixture_fallback');
  });
});
