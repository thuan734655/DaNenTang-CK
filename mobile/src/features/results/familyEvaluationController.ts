import {
  CatalogProductRecord,
  FamilyProfileSnapshot,
  ProfileEvaluationOutcome,
  ReconciledProductEvidence,
} from '../../app/contracts';
import { EvaluatorOptions } from '../../domain';

/**
 * Pure-TS family evaluation orchestrator enforcing snapshot coherence (`FR-04`, `FR-05`,
 * `TC-01`, `TC-06`, `TC-07`, `TC-19`). Zero native imports.
 */

export interface EvaluationSnapshotMeta {
  scan_id: string;
  label_revision: number;
  evidence_revision: number;
  rules_release: string;
  profile_versions: Record<string, number>;
}

export interface FamilyEvaluationRequest {
  scan_id: string;
  product: CatalogProductRecord | null;
  profiles: FamilyProfileSnapshot[];
  reconciled?: ReconciledProductEvidence | null;
  rules_release?: string;
  initialPortionOverrides?: Record<string, { amount: string; unit: string }>;
  initialPortionSources?: Record<string, 'user' | 'label' | 'profile_default'>;
}

export interface FamilyEvaluationDispatchResult {
  accepted: boolean;
  reason?: 'stale_snapshot';
  outcomes: ProfileEvaluationOutcome[];
}

export function buildSnapshotMeta(request: FamilyEvaluationRequest): EvaluationSnapshotMeta {
  const effectiveProduct = request.reconciled?.effective_product ?? request.product;
  const versions: Record<string, number> = {};
  for (const p of request.profiles) {
    versions[p.id] = p.local_version;
  }
  return {
    scan_id: request.scan_id,
    label_revision: effectiveProduct?.revision ?? 0,
    evidence_revision: request.reconciled?.evidence_revision ?? 0,
    rules_release: request.rules_release ?? 'fixture-v1',
    profile_versions: versions,
  };
}

export function isOutcomeFresh(
  outcome: ProfileEvaluationOutcome,
  snapshot: EvaluationSnapshotMeta,
): boolean {
  if (outcome.scan_id && outcome.scan_id !== snapshot.scan_id) {
    return false;
  }
  const expectedProfileRev = snapshot.profile_versions[outcome.profile_id];
  if (expectedProfileRev === undefined) {
    return false;
  }
  const expectedInputRev = `eval-p${expectedProfileRev}-r${snapshot.label_revision}-e${snapshot.evidence_revision}`;
  if (outcome.input_revision !== expectedInputRev) {
    return false;
  }
  if (
    outcome.snapshot_key &&
    !outcome.snapshot_key.includes(`:r${snapshot.rules_release}:`)
  ) {
    return false;
  }
  return true;
}

export class FamilyEvaluationController {
  private generation = 0;
  private activeSnapshot: EvaluationSnapshotMeta | null = null;
  private activeProduct: CatalogProductRecord | null = null;
  private activeReconciled: ReconciledProductEvidence | null = null;
  private activeProfiles: FamilyProfileSnapshot[] = [];
  private portionOverrides: Record<string, { amount: string; unit: string }> = {};
  private portionSources: Record<string, 'user' | 'label' | 'profile_default'> = {};
  private dailyOverrides: Record<
    string,
    { amount: string | null; unit: string; includes_current_portion?: boolean }
  > = {};
  private outcomes: ProfileEvaluationOutcome[] = [];

  getOutcomes(): ProfileEvaluationOutcome[] {
    return this.outcomes;
  }

  getActiveSnapshot(): EvaluationSnapshotMeta | null {
    return this.activeSnapshot;
  }

  getGeneration(): number {
    return this.generation;
  }

  getPortionOverrides(): Record<string, { amount: string; unit: string }> {
    return { ...this.portionOverrides };
  }

  getDailyOverrides(): Record<
    string,
    { amount: string | null; unit: string; includes_current_portion?: boolean }
  > {
    return { ...this.dailyOverrides };
  }

  private buildEvaluatorOptions(): EvaluatorOptions {
    return {
      reconciled: this.activeReconciled,
      portionOverrides: { ...this.portionOverrides },
      portionSources: { ...this.portionSources },
      dailyOverrides: { ...this.dailyOverrides },
      scanId: this.activeSnapshot?.scan_id,
      rulesRelease: this.activeSnapshot?.rules_release,
    };
  }

  /**
   * Starts a new scan turn (or updates active snapshot when inputs change).
   * Any older in-flight async evaluation will automatically become stale.
   */
  beginTurn(request: FamilyEvaluationRequest): EvaluationSnapshotMeta {
    const nextSnapshot = buildSnapshotMeta(request);
    const sameScan = this.activeSnapshot?.scan_id === nextSnapshot.scan_id;
    if (!sameScan) {
      this.portionOverrides = request.initialPortionOverrides
        ? { ...request.initialPortionOverrides }
        : {};
      this.portionSources = request.initialPortionSources
        ? { ...request.initialPortionSources }
        : {};
      // TC-19: repeat scans never carry over auto-incremented totals; only user-confirmed
      // daily confirmations on the profile itself persist, untouched.
      this.dailyOverrides = {};
      this.outcomes = [];
    } else if (request.initialPortionOverrides) {
      for (const [profileId, portion] of Object.entries(request.initialPortionOverrides)) {
        if (!this.portionOverrides[profileId]) {
          this.portionOverrides[profileId] = { ...portion };
          this.portionSources[profileId] =
            request.initialPortionSources?.[profileId] ?? 'label';
        }
      }
    }
    this.generation += 1;
    this.activeSnapshot = nextSnapshot;
    this.activeProduct = request.product;
    this.activeReconciled = request.reconciled ?? null;
    this.activeProfiles = request.profiles;
    return nextSnapshot;
  }

  async evaluateFamilyAsync(
    request: FamilyEvaluationRequest,
    runner: (
      product: CatalogProductRecord | null,
      profiles: FamilyProfileSnapshot[],
      options: EvaluatorOptions,
    ) => Promise<ProfileEvaluationOutcome[]> | ProfileEvaluationOutcome[],
  ): Promise<FamilyEvaluationDispatchResult> {
    const snapshot = this.beginTurn(request);
    const capturedGeneration = this.generation;

    const rawOutcomes = await runner(
      request.reconciled?.effective_product ?? request.product,
      request.profiles,
      this.buildEvaluatorOptions(),
    );

    if (
      capturedGeneration !== this.generation ||
      this.activeSnapshot?.scan_id !== snapshot.scan_id ||
      this.activeSnapshot?.label_revision !== snapshot.label_revision ||
      this.activeSnapshot?.evidence_revision !== snapshot.evidence_revision ||
      this.activeSnapshot?.rules_release !== snapshot.rules_release
    ) {
      return {
        accepted: false,
        reason: 'stale_snapshot',
        outcomes: this.outcomes,
      };
    }

    const validProfileIds = new Set(this.activeProfiles.map((p) => p.id));
    this.outcomes = rawOutcomes.filter(
      (o) => validProfileIds.has(o.profile_id) && isOutcomeFresh(o, snapshot),
    );

    return {
      accepted: true,
      outcomes: this.outcomes,
    };
  }

  /**
   * Recalculates ONLY `profileId` when user changes that member's portion (`FR-05`, `TC-07`).
   * Keeps all other members' outcome object references completely intact.
   */
  updateMemberPortion(
    profileId: string,
    portion: { amount: string; unit: string },
    singleRunner: (
      product: CatalogProductRecord | null,
      profile: FamilyProfileSnapshot,
      options: EvaluatorOptions,
    ) => ProfileEvaluationOutcome,
  ): ProfileEvaluationOutcome[] {
    const profile = this.activeProfiles.find((p) => p.id === profileId);
    if (!profile) {
      return this.outcomes;
    }

    this.portionOverrides[profileId] = { ...portion };
    this.portionSources[profileId] = 'user';

    const updated = singleRunner(
      this.activeReconciled?.effective_product ?? this.activeProduct,
      profile,
      this.buildEvaluatorOptions(),
    );

    const idx = this.outcomes.findIndex((o) => o.profile_id === profileId);
    if (idx === -1) {
      this.outcomes = [...this.outcomes, updated];
    } else {
      this.outcomes = this.outcomes.map((o, i) => (i === idx ? updated : o));
    }
    return this.outcomes;
  }

  /**
   * Updates user-confirmed consumed-today amount ONLY for `profileId` (`FR-35`, `TC-19`).
   */
  updateMemberDailyConfirmed(
    profileId: string,
    amount: string | null,
    unit: string,
    includesCurrentPortion: boolean,
    singleRunner: (
      product: CatalogProductRecord | null,
      profile: FamilyProfileSnapshot,
      options: EvaluatorOptions,
    ) => ProfileEvaluationOutcome,
  ): ProfileEvaluationOutcome[] {
    const profile = this.activeProfiles.find((p) => p.id === profileId);
    if (!profile) {
      return this.outcomes;
    }

    this.dailyOverrides[profileId] = {
      amount,
      unit,
      includes_current_portion: includesCurrentPortion,
    };

    const updated = singleRunner(
      this.activeReconciled?.effective_product ?? this.activeProduct,
      profile,
      this.buildEvaluatorOptions(),
    );

    const idx = this.outcomes.findIndex((o) => o.profile_id === profileId);
    if (idx === -1) {
      this.outcomes = [...this.outcomes, updated];
    } else {
      this.outcomes = this.outcomes.map((o, i) => (i === idx ? updated : o));
    }
    return this.outcomes;
  }

  /**
   * Immediately drops outcomes of deleted profiles and invalidates stale-versioned profiles
   * (`FR-03`, `FR-05`, `TC-01`).
   */
  syncProfiles(nextProfiles: FamilyProfileSnapshot[]): ProfileEvaluationOutcome[] {
    this.generation += 1;
    this.activeProfiles = nextProfiles;
    const byId = new Map(nextProfiles.map((p) => [p.id, p]));

    for (const key of Object.keys(this.portionOverrides)) {
      if (!byId.has(key)) {
        delete this.portionOverrides[key];
        delete this.portionSources[key];
      }
    }
    for (const key of Object.keys(this.dailyOverrides)) {
      if (!byId.has(key)) {
        delete this.dailyOverrides[key];
      }
    }

    if (this.activeSnapshot) {
      const nextVersions: Record<string, number> = {};
      for (const p of nextProfiles) {
        nextVersions[p.id] = p.local_version;
      }
      this.activeSnapshot = {
        ...this.activeSnapshot,
        profile_versions: nextVersions,
      };
      this.outcomes = this.outcomes.filter((o) => isOutcomeFresh(o, this.activeSnapshot!));
    } else {
      this.outcomes = this.outcomes.filter((o) => byId.has(o.profile_id));
    }
    return this.outcomes;
  }
}
