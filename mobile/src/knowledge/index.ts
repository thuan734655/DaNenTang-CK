import {
  KnowledgePackageStatus,
  ProfileEvaluationOutcome,
  ResolvedExplanation,
} from '../app/contracts';
import {
  KnowledgeActivationResult,
  KnowledgePackageRecord,
  createFixtureApprovedKnowledgePackage,
  resolveProfileExplanation,
  verifyAndActivatePackage,
} from './explanationEngine';

export interface KnowledgeModuleContract {
  readonly owner: 'KB-05';
  readonly isStub: boolean;
  getPackageStatus(): Promise<KnowledgePackageStatus>;
  getActivePackage?(): KnowledgePackageRecord | null;
  activatePackage?(candidate: KnowledgePackageRecord | null, nowIso?: string): KnowledgeActivationResult;
  resolveExplanation?(
    outcome: ProfileEvaluationOutcome,
    options?: { topicOverride?: string; hostError?: boolean },
  ): ResolvedExplanation;
}

let activeFixturePackage: KnowledgePackageRecord | null = createFixtureApprovedKnowledgePackage();
let lastPackageNotice =
  'Đã nạp bộ giải thích chuẩn hóa offline từ gói mẫu đã duyệt; chờ KB-05 cài gói ký từ SQLite.';

export const stubKnowledgeModule: KnowledgeModuleContract = {
  owner: 'KB-05',
  isStub: true,
  async getPackageStatus(): Promise<KnowledgePackageStatus> {
    return {
      installed: false,
      release_no: activeFixturePackage?.release_no ?? null,
      schema_version: activeFixturePackage?.schema_version ?? 1,
      mode: 'fixture_fallback',
      note: lastPackageNotice,
    };
  },
  getActivePackage(): KnowledgePackageRecord | null {
    return activeFixturePackage;
  },
  activatePackage(candidate: KnowledgePackageRecord | null, nowIso?: string): KnowledgeActivationResult {
    const res = verifyAndActivatePackage({
      candidate,
      currentActive: activeFixturePackage,
      nowIso,
    });
    activeFixturePackage = res.activePackage;
    if (res.rejectedReasonVi) {
      lastPackageNotice = res.rejectedReasonVi;
    } else if (res.accepted && res.activePackage) {
      lastPackageNotice = `Đang dùng gói tri thức #${res.activePackage.release_no} (${res.activePackage.rules_version}).`;
    }
    return res;
  },
  resolveExplanation(outcome, options) {
    return resolveProfileExplanation(outcome, activeFixturePackage, options);
  },
};

export * from './explanationEngine';
export * from './liveKnowledgeService';
export * from './packageLoader';
