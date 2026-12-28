import { APP_CONFIG } from '../app/config';
import { FamilyClinicalContext } from '../app/contracts';
import {
  ALLERGEN_CATALOG,
  parseVietnameseHealthDescription,
  SELECTABLE_CONDITION_IDS,
  stripPiiFromHealthDescription,
} from './medicalCatalog';

export interface ProfileAssistCitation {
  source_id: string;
  scope: string;
  text: string;
}

export interface ProfileAssistResult {
  mode: 'ai_rag' | 'local_rules_fallback' | 'offline_on_device';
  role_label?: string;
  suggested_conditions: string[];
  suggested_allergens: string[];
  suggested_context: Partial<FamilyClinicalContext>;
  advice_summary_vi: string;
  citations: ProfileAssistCitation[];
  disclaimer_vi: string;
}

const VALID_ALLERGEN_SET = new Set<string>(ALLERGEN_CATALOG.map((a) => a.id));
const VALID_CONDITION_SET = new Set<string>(SELECTABLE_CONDITION_IDS);

export async function requestProfileAssist(
  rawDescription: string,
  options?: { fetchImpl?: typeof fetch; baseUrl?: string; timeoutMs?: number },
): Promise<ProfileAssistResult> {
  const scrubbed = stripPiiFromHealthDescription(rawDescription);
  const local = parseVietnameseHealthDescription(scrubbed);
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.baseUrl ?? APP_CONFIG.apiBaseUrl).replace(/\/+$/, '');
  const timeoutMs = options?.timeoutMs ?? 20000;

  const localFallbackSummary =
    local.detected_summary_vi.length > 0
      ? `Đã nhận diện ngay trên máy: ${local.detected_summary_vi.join(' · ')}.`
      : 'Chưa nhận diện rõ bệnh lý hoặc chỉ số từ mô tả; bạn có thể chọn trực tiếp ở các bước bên dưới.';

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const resp = await fetchFn(`${baseUrl}/v1/knowledge/profile-assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: scrubbed }),
      ...(controller ? { signal: controller.signal } : {}),
    });

    if (!resp.ok) {
      throw new Error(`HTTP_${resp.status}`);
    }

    const data = (await resp.json()) as {
      mode?: 'ai_rag' | 'local_rules_fallback';
      suggested_conditions?: string[];
      suggested_allergens?: string[];
      suggested_context?: Partial<FamilyClinicalContext>;
      advice_summary_vi?: string;
      citations?: ProfileAssistCitation[];
      disclaimer_vi?: string;
    };

    const mergedConditions = Array.from(
      new Set([
        ...local.condition_ids,
        ...(data.suggested_conditions ?? []).filter((c) => VALID_CONDITION_SET.has(c)),
      ]),
    );
    const mergedAllergens = Array.from(
      new Set([
        ...local.allergen_ids,
        ...(data.suggested_allergens ?? []).filter((a) => VALID_ALLERGEN_SET.has(a)),
      ]),
    );

    const mergedCtx: Partial<FamilyClinicalContext> = {
      ...data.suggested_context,
      ...local.clinical_context_patch,
    };

    return {
      mode: data.mode === 'ai_rag' ? 'ai_rag' : 'local_rules_fallback',
      role_label: local.role_label,
      suggested_conditions: mergedConditions,
      suggested_allergens: mergedAllergens,
      suggested_context: mergedCtx,
      advice_summary_vi: data.advice_summary_vi?.trim() || localFallbackSummary,
      citations: Array.isArray(data.citations) ? data.citations : [],
      disclaimer_vi:
        data.disclaimer_vi ??
        'Gợi ý tham khảo được tổng hợp từ nguồn y khoa chuẩn; vui lòng kiểm tra lại từng mục trước khi lưu.',
    };
  } catch {
    return {
      mode: 'offline_on_device',
      role_label: local.role_label,
      suggested_conditions: local.condition_ids,
      suggested_allergens: local.allergen_ids,
      suggested_context: local.clinical_context_patch,
      advice_summary_vi: localFallbackSummary,
      citations: [],
      disclaimer_vi:
        'Đang sử dụng bộ phân tích ngoại tuyến ngay trên máy; mọi thông tin cá nhân không rời khỏi thiết bị.',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
