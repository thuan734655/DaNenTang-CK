import {
  ProfileEvaluationOutcome,
  ResolvedExplanation,
  ResolvedExplanationSource,
} from '../app/contracts';
import rawRagChunks from '../fixtures/ragChunks.json';

/**
 * Pure-TS offline knowledge package verifier and rule-version-matched explanation selector
 * (`FR-25`, `TC-10`, `TC-11`, `TC-23`, `docs/contracts/knowledge-manifest.sample.json`).
 * Zero native imports (Jest & Hermes safe).
 */

export interface KnowledgeChunkRecord {
  id: string;
  version: number;
  status: string;
  topic: string;
  language: string;
  source_url: string;
  source_scope: string;
  text: string;
  rule_ids?: string[];
}

export interface KnowledgePackageRecord {
  installedAt?: string;
  release_no: number;
  schema_version: number;
  rules_version: string;
  rule_versions?: Record<string, string>;
  effective_at: string;
  digest: string;
  expected_digest?: string;
  key_id: string;
  signature_valid: boolean;
  withdrawn: boolean;
  chunks: KnowledgeChunkRecord[];
}

export interface KnowledgeActivationResult {
  accepted: boolean;
  activePackage: KnowledgePackageRecord | null;
  rejectedReasonVi: string | null;
  droppedDraftIds: string[];
}

const APPROVED_CHUNK_STATUSES = new Set(['approved', 'approved_fixture', 'published']);

function isApprovedChunk(chunk: KnowledgeChunkRecord): boolean {
  return APPROVED_CHUNK_STATUSES.has(chunk.status.trim().toLowerCase());
}

export function verifyAndActivatePackage(params: {
  candidate: KnowledgePackageRecord | null;
  currentActive: KnowledgePackageRecord | null;
  nowIso?: string;
}): KnowledgeActivationResult {
  const { candidate, currentActive, nowIso = new Date().toISOString() } = params;
  if (!candidate) {
    return {
      accepted: false,
      activePackage: currentActive,
      rejectedReasonVi: 'Không nhận được gói tri thức mới; giữ gói đang dùng hoặc chuyển sang mẫu an toàn.',
      droppedDraftIds: [],
    };
  }

  if (candidate.schema_version !== 1) {
    return {
      accepted: false,
      activePackage: currentActive,
      rejectedReasonVi: `Phiên bản lược đồ gói (${candidate.schema_version}) không tương thích.`,
      droppedDraftIds: [],
    };
  }

  if (candidate.withdrawn) {
    return {
      accepted: false,
      activePackage: currentActive?.release_no === candidate.release_no ? null : currentActive,
      rejectedReasonVi: `Gói tri thức #${candidate.release_no} đã bị thu hồi; không kích hoạt bản này.`,
      droppedDraftIds: [],
    };
  }

  if (!candidate.signature_valid) {
    return {
      accepted: false,
      activePackage: currentActive,
      rejectedReasonVi: 'Chữ ký Ed25519 của gói tri thức không hợp lệ; từ chối nạp gói bị chỉnh sửa.',
      droppedDraftIds: [],
    };
  }

  if (
    !/^[0-9a-f]{64}$/i.test(candidate.digest) ||
    (candidate.expected_digest && candidate.digest.toLowerCase() !== candidate.expected_digest.toLowerCase())
  ) {
    return {
      accepted: false,
      activePackage: currentActive,
      rejectedReasonVi: 'Hàm băm SHA-256 của gói tri thức không khớp; từ chối kích hoạt.',
      droppedDraftIds: [],
    };
  }

  if (Date.parse(candidate.effective_at) > Date.parse(nowIso)) {
    return {
      accepted: false,
      activePackage: currentActive,
      rejectedReasonVi: 'Gói tri thức chưa tới thời điểm hiệu lực.',
      droppedDraftIds: [],
    };
  }

  const droppedDraftIds: string[] = [];
  const approvedChunks = candidate.chunks.filter((c) => {
    if (isApprovedChunk(c)) return true;
    droppedDraftIds.push(c.id);
    return false;
  });

  const activated: KnowledgePackageRecord = {
    ...candidate,
    chunks: approvedChunks,
  };

  return {
    accepted: true,
    activePackage: activated,
    rejectedReasonVi: null,
    droppedDraftIds,
  };
}

export function createFixtureApprovedKnowledgePackage(): KnowledgePackageRecord {
  const all = rawRagChunks as KnowledgeChunkRecord[];
  const approved = all.filter(isApprovedChunk);
  return {
    release_no: 1,
    schema_version: 1,
    rules_version: 'fixture-v1',
    effective_at: '2026-01-01T00:00:00Z',
    digest: '0'.repeat(64),
    key_id: 'ng-kb-dev-ed25519-01',
    signature_valid: true,
    withdrawn: false,
    chunks: approved,
  };
}

function inferTopicFromOutcome(outcome: ProfileEvaluationOutcome): {
  topic: string;
  ruleId: string | null;
  ruleVersion: string;
} {
  const findings = outcome.findings ?? [];
  const primaryFinding =
    findings.find((f) => f.level === outcome.level) ?? findings[0] ?? null;

  const ruleId =
    primaryFinding?.rule_id ?? outcome.rule_versions?.[0]?.rule_id ?? null;
  const ruleVersion =
    primaryFinding?.rule_version ??
    outcome.rule_versions?.[0]?.version ??
    'fixture-v1';

  if (
    primaryFinding?.metric.startsWith('allergen:') ||
    primaryFinding?.metric.startsWith('custom_allergen:') ||
    outcome.missing.includes('verified_allergens')
  ) {
    return { topic: 'food_allergen', ruleId, ruleVersion };
  }
  if (
    primaryFinding?.metric === 'sodium' ||
    primaryFinding?.metric === 'sodium_mg' ||
    primaryFinding?.metric === 'sodium_day_projected' ||
    primaryFinding?.metric === 'hypertension_licorice' ||
    outcome.missing.includes('sodium_mg') ||
    outcome.missing.includes('personal_sodium_target') ||
    outcome.missing.includes('daily_sodium_total') ||
    outcome.missing.includes('daily_sodium_mg')
  ) {
    return { topic: 'sodium', ruleId, ruleVersion };
  }
  if (
    outcome.missing.includes('gi_verified') ||
    outcome.missing.includes('available_carbohydrate_g')
  ) {
    return { topic: 'glycemic_load', ruleId, ruleVersion };
  }
  if (
    primaryFinding?.metric === 'carbohydrate' ||
    primaryFinding?.metric === 'carbohydrate_g' ||
    primaryFinding?.metric === 'total_sugars' ||
    primaryFinding?.metric === 'total_sugars_g' ||
    ruleId?.startsWith('ref-carb-') ||
    ruleId?.startsWith('ref-sugar-')
  ) {
    return { topic: 'carbohydrate', ruleId, ruleVersion };
  }
  if (
    primaryFinding?.metric === 'potassium' ||
    primaryFinding?.metric === 'potassium_mg' ||
    primaryFinding?.metric === 'protein_g' ||
    primaryFinding?.metric === 'ckd_potassium_additive' ||
    primaryFinding?.metric === 'ckd_phosphate_additive' ||
    outcome.missing.includes('potassium_mg') ||
    ruleId?.startsWith('ref-protein-ckd')
  ) {
    return { topic: 'ckd', ruleId, ruleVersion };
  }
  if (
    primaryFinding?.metric === 'purine' ||
    primaryFinding?.metric === 'gout_alcohol' ||
    primaryFinding?.metric === 'gout_hfcs' ||
    primaryFinding?.metric === 'gout_purine_ingredient' ||
    outcome.missing.includes('gout_purine_amount')
  ) {
    return { topic: 'gout', ruleId, ruleVersion };
  }
  return { topic: 'label_reading', ruleId, ruleVersion };
}

function buildFallbackExplanation(
  outcome: ProfileEvaluationOutcome,
  ruleId: string | null,
  ruleVersion: string,
  fallbackReasonVi: string | null,
): ResolvedExplanation {
  const portionLabel = outcome.portion
    ? `${outcome.portion.amount.replace('.', ',')} ${outcome.portion.unit}`
    : 'khẩu phần đang xét';

  const findings = outcome.findings ?? [];
  const primary = findings.find((f) => f.level === outcome.level) ?? findings[0] ?? null;

  if (outcome.level === 'NOT_EVALUATED') {
    return {
      mode: 'template_fallback',
      rule_id: null,
      rule_version: ruleVersion,
      headline_vi: 'Hồ sơ chưa chọn yếu tố theo dõi',
      general_note_vi:
        'Thêm dị nguyên hoặc chỉ số dinh dưỡng muốn kiểm soát trong tab Hồ sơ để ứng dụng đối chiếu khi quét.',
      sources: [],
      fallback_reason_vi: fallbackReasonVi,
    };
  }

  if (outcome.daily_projection && outcome.daily_projection.projected_if_consumed !== null) {
    const dp = outcome.daily_projection;
    const projVi = dp.projected_if_consumed!.replace('.', ',');
    return {
      mode: 'template_fallback',
      rule_id: ruleId,
      rule_version: ruleVersion,
      headline_vi: `Mẫu giải thích an toàn · ${dp.label_vi}`,
      general_note_vi: `Với ${portionLabel} (đóng góp ${dp.portion_contribution.replace('.', ',')} ${dp.unit}), tổng ${dp.label_vi.toLowerCase()} đạt ${projVi} ${dp.unit} so với ngưỡng ${dp.daily_limit} ${dp.unit}/ngày.`,
      sources: [],
      fallback_reason_vi: fallbackReasonVi,
    };
  }

  if (primary && primary.value && primary.threshold && (primary.operator === '>' || primary.operator === '>=')) {
    return {
      mode: 'template_fallback',
      rule_id: primary.rule_id,
      rule_version: primary.rule_version,
      headline_vi: 'Mẫu giải thích định lượng đã kiểm',
      general_note_vi: `Khẩu phần ${portionLabel} cung cấp ${primary.value.replace('.', ',')} ${primary.unit ?? ''}, ${
        outcome.level === 'RED' ? 'vượt ngưỡng tham chiếu' : 'trong ngưỡng tham chiếu'
      } ${primary.operator} ${primary.threshold} ${primary.unit ?? ''}.`,
      sources: [],
      fallback_reason_vi: fallbackReasonVi,
    };
  }

  if (outcome.missing.length > 0) {
    return {
      mode: 'template_fallback',
      rule_id: ruleId,
      rule_version: ruleVersion,
      headline_vi: 'Mẫu giải thích dữ kiện còn thiếu',
      general_note_vi:
        'Kết luận chỉ dựa trên phần dữ kiện đã xác minh; các chỉ số chưa công bố hoặc thiếu ngưỡng sẽ không mặc định bằng 0 hay kết luận an toàn.',
      sources: [],
      fallback_reason_vi: fallbackReasonVi,
    };
  }

  return {
    mode: 'template_fallback',
    rule_id: ruleId,
    rule_version: ruleVersion,
    headline_vi: 'Mẫu giải thích đọc nhãn chuẩn hóa',
    general_note_vi:
      'Kết quả được đối chiếu trực tiếp từ thành phần, khai báo dị nguyên và bảng dinh dưỡng theo khẩu phần đang chọn.',
    sources: [],
    fallback_reason_vi: fallbackReasonVi,
  };
}

export function resolveProfileExplanation(
  outcome: ProfileEvaluationOutcome,
  activePackage: KnowledgePackageRecord | null,
  options?: {
    topicOverride?: string;
    hostError?: boolean;
  },
): ResolvedExplanation {
  const inferred = inferTopicFromOutcome(outcome);
  const topic = options?.topicOverride ?? inferred.topic;

  if (outcome.level === 'NOT_EVALUATED') {
    return buildFallbackExplanation(outcome, null, inferred.ruleVersion, null);
  }

  if (!activePackage || activePackage.withdrawn || !activePackage.signature_valid) {
    return buildFallbackExplanation(
      outcome,
      inferred.ruleId,
      inferred.ruleVersion,
      options?.hostError
        ? 'Máy chủ cập nhật tri thức tạm gián đoạn — đang dùng mẫu giải thích an toàn sẵn trên máy.'
        : 'Chưa có gói tri thức hợp lệ — đang dùng mẫu giải thích an toàn sẵn trên máy.',
    );
  }

  const hasRuleVersionsMap = activePackage.rule_versions !== undefined && activePackage.rule_versions !== null;
  if (hasRuleVersionsMap && inferred.ruleId && !(inferred.ruleId in activePackage.rule_versions!)) {
    return buildFallbackExplanation(
      outcome,
      inferred.ruleId,
      inferred.ruleVersion,
      `Gói tri thức không chứa quy tắc ${inferred.ruleId} — chuyển sang mẫu giải thích an toàn.`,
    );
  }

  const expectedRuleVersion =
    inferred.ruleId && activePackage.rule_versions && inferred.ruleId in activePackage.rule_versions
      ? activePackage.rule_versions[inferred.ruleId]
      : activePackage.rules_version;

  if (expectedRuleVersion !== inferred.ruleVersion) {
    return buildFallbackExplanation(
      outcome,
      inferred.ruleId,
      inferred.ruleVersion,
      `Phiên bản gói (${expectedRuleVersion}) lệch phiên bản quy tắc (${inferred.ruleVersion}) — chuyển sang mẫu giải thích an toàn.`,
    );
  }

  const candidateChunks = activePackage.chunks.filter((c) => {
    if (!isApprovedChunk(c)) return false;
    if (c.source_scope === 'published_explanation' && inferred.ruleId) {
      return (
        Array.isArray(c.rule_ids) &&
        c.rule_ids.includes(inferred.ruleId) &&
        (!options?.topicOverride || c.topic === options.topicOverride)
      );
    }
    return (
      c.topic === topic ||
      (!options?.topicOverride &&
        inferred.ruleId !== null &&
        Array.isArray(c.rule_ids) &&
        c.rule_ids.includes(inferred.ruleId))
    );
  });

  const rankChunk = (c: KnowledgeChunkRecord): number => {
    let score = 0;
    if (c.source_scope === 'published_explanation') score += 4;
    if (inferred.ruleId && Array.isArray(c.rule_ids) && c.rule_ids.includes(inferred.ruleId)) score += 2;
    if (c.topic === topic) score += 1;
    return score;
  };

  const matchedChunks = [...candidateChunks].sort((a, b) => rankChunk(b) - rankChunk(a));

  if (matchedChunks.length === 0) {
    return buildFallbackExplanation(
      outcome,
      inferred.ruleId,
      inferred.ruleVersion,
      'Chưa có đoạn giải thích đã duyệt cho chủ đề này — dùng mẫu đối chiếu định lượng có căn cứ.',
    );
  }

  const primaryChunk = matchedChunks[0];
  const sources: ResolvedExplanationSource[] = matchedChunks.slice(0, 2).map((c) => ({
    id: c.id,
    version: c.version,
    scope_vi: c.source_scope,
    url: c.source_url,
  }));

  return {
    mode: 'verified_package',
    rule_id: inferred.ruleId,
    rule_version: inferred.ruleVersion,
    headline_vi: primaryChunk.source_scope,
    general_note_vi: primaryChunk.text,
    sources,
    fallback_reason_vi: options?.hostError
      ? 'Đang giữ nguyên gói tri thức offline đã kiểm duyệt.'
      : null,
  };
}
