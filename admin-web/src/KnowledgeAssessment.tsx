import { useState } from 'react'
import { formatFieldValue, KnowledgeBody } from './KnowledgeBody'
import { ExplainableSection, SectionHelpHint } from './SectionHelp'
import { apiRequest } from './api'

type Evidence = { title: string; uri: string; locator: string; external_id: string; version: string }
export type AssessmentItem = {
  item_id: number; kind: string; external_id: string; version: string; status: string
  body: Record<string, unknown>; citations: Evidence[]
}

const statuses: Record<string, string> = { pending: 'Chờ duyệt', approved: 'Đã duyệt', rejected: 'Từ chối', withdrawn: 'Đã rút' }
const kindLabels: Record<string, string> = {
  rule: 'Quy tắc đánh giá',
  condition: 'Bệnh lý',
  assessment_path: 'Hướng đánh giá',
  fact: 'Nhận định y khoa',
  policy: 'Nguyên tắc đánh giá',
  purine: 'Hàm lượng purine',
  gi_raw: 'Chỉ số GI gốc',
  gi_reviewed: 'Chỉ số GI đã rà soát',
}
const scopeFields = ['condition_ids', 'population', 'allowed_populations', 'scope', 'contexts']
const outcomeFields = [
  'effect_level', 'behavior_vi', 'use_vi', 'statement_vi', 'text',
  'verified_match_outcome', 'missing_or_ambiguous_outcome', 'per_profile', 'personal_comparison',
]
const conditionFields = [
  'rule_type', 'metric', 'operator', 'threshold', 'value', 'unit', 'basis_unit',
  'required_inputs', 'inputs', 'target_bases', 'eligibility', 'limitations',
  'boundary_vi', 'clinical_approval', 'automatic_sku_match', 'assessment_paths',
]
const preferredOrder = [...scopeFields, ...outcomeFields, ...conditionFields]
const measurementKinds = new Set(['purine', 'gi_raw', 'gi_reviewed'])
const ruleSummaryFields = new Set([
  'metric', 'operator', 'threshold', 'value', 'unit', 'effect_level', 'rule_type',
  'required_inputs', 'condition_ids', 'population', 'target_bases', 'behavior_vi', 'use_vi',
])
const operatorSymbols: Record<string, string> = {
  gt: '>', gte: '≥', lt: '<', lte: '≤', eq: '=', approx_eq: '≈',
}

function isFilled(value: unknown): boolean {
  if (value == null || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

function orderedBody(item: AssessmentItem): Record<string, unknown> {
  const entries: [string, unknown][] = []
  const seen = new Set<string>()
  const skipRuleField = (key: string) => item.kind === 'rule' && ruleSummaryFields.has(key)

  const addKey = (key: string) => {
    if (seen.has(key) || skipRuleField(key)) return
    const value = item.body[key]
    if (!isFilled(value)) return
    seen.add(key)
    entries.push([key, value])
  }

  for (const key of preferredOrder) addKey(key)

  const remaining = Object.keys(item.body).filter(k => !seen.has(k))
  const skipLabel = item.kind !== 'condition' || remaining.length > 1
  for (const key of remaining) {
    if (key === 'usage') continue
    if (key === 'label_vi' && skipLabel) continue
    addKey(key)
  }
  return Object.fromEntries(entries)
}

function ruleEffectPill(level: string): string {
  const upper = level.toUpperCase()
  if (upper === 'RED') return 'revoked'
  if (upper === 'YELLOW') return 'pending'
  if (upper === 'GREEN') return 'active'
  return ''
}

function RuleSummary({ item, related }: { item: AssessmentItem; related: AssessmentItem[] }) {
  const b = item.body
  const metricRaw = typeof b.metric === 'string' ? b.metric : ''
  const ruleTypeRaw = typeof b.rule_type === 'string' ? b.rule_type : ''
  const metricLabel = metricRaw
    ? formatFieldValue('metric', metricRaw)
    : ruleTypeRaw
      ? formatFieldValue('rule_type', ruleTypeRaw)
      : 'Chưa chỉ định thành phần cụ thể'

  const declaredConditions = Array.isArray(b.condition_ids)
    ? b.condition_ids.map(id => formatFieldValue('condition_ids', String(id)))
    : []
  const linkedConditions = declaredConditions.length > 0
    ? []
    : related
        .filter(r => r.kind === 'condition')
        .map(r => String(r.body?.label_vi || formatFieldValue('condition_ids', r.external_id)))
  const conditions = [...new Set([...declaredConditions, ...linkedConditions])]
  const population = typeof b.population === 'string' ? b.population : ''

  const op = typeof b.operator === 'string' ? b.operator : ''
  const opSymbol = operatorSymbols[op] ?? op
  const thresholdVal = b.threshold ?? b.value
  const unitStr = typeof b.unit === 'string' && b.unit !== 'none' ? b.unit : ''
  const bases = Array.isArray(b.target_bases)
    ? b.target_bases.map(v => formatFieldValue('target_bases', String(v))).join(', ')
    : ''

  let conditionText = 'Chưa khai báo biểu thức so sánh cụ thể.'
  if (op === 'presence') {
    conditionText = `Khi phát hiện ${metricLabel.toLowerCase()} xuất hiện trên nhãn hoặc danh sách thành phần sản phẩm.`
  } else if (thresholdVal !== undefined && thresholdVal !== null && thresholdVal !== '') {
    conditionText = `Khi ${metricLabel} ${opSymbol} ${String(thresholdVal)}${unitStr ? ` ${unitStr}` : ''}${bases ? ` (${bases})` : ''}.`
  } else if (op) {
    conditionText = `Khi ${metricLabel} vượt ngưỡng khuyến nghị theo hồ sơ${unitStr ? ` (đơn vị: ${unitStr})` : ''}${bases ? ` (${bases})` : ''}.`
  }

  const evidenceFacts = related
    .filter(r => r.kind === 'fact' && typeof r.body?.statement_vi === 'string' && r.body.statement_vi.trim())
    .map(r => String(r.body.statement_vi))

  const effectRaw = typeof b.effect_level === 'string' ? b.effect_level : ''
  const guidance = [b.behavior_vi, b.use_vi].find((v): v is string => typeof v === 'string' && !!v.trim())
  const requiredInputs = Array.isArray(b.required_inputs)
    ? b.required_inputs.map(v => formatFieldValue('required_inputs', String(v)))
    : []

  return (
    <div className="kb-rule-summary">
      <div className="kb-rule-box">
        <span className="kb-rule-label">Thành phần cần soi trên sản phẩm</span>
        <strong className="kb-rule-value">{metricLabel}</strong>
      </div>

      <div className="kb-rule-box">
        <span className="kb-rule-label">Bệnh lý &amp; đối tượng áp dụng</span>
        <strong className="kb-rule-value">
          {conditions.length > 0 ? conditions.join(', ') : (population || 'Chưa khai báo đối tượng cụ thể')}
        </strong>
        {conditions.length > 0 && population && <small>{population}</small>}
      </div>

      <div className="kb-rule-box kb-rule-span">
        <span className="kb-rule-label">Điều kiện kích hoạt cảnh báo</span>
        <div className="kb-rule-trigger">
          <strong className="kb-rule-value">{conditionText}</strong>
          {effectRaw && (
            <span className={`pill ${ruleEffectPill(effectRaw)}`}>
              {formatFieldValue('effect_level', effectRaw)}
            </span>
          )}
        </div>
        {evidenceFacts.length > 0 && (
          <small className="kb-rule-evidence">Căn cứ ngưỡng: {evidenceFacts[0]}</small>
        )}
      </div>

      {guidance && (
        <div className="kb-rule-box kb-rule-span">
          <span className="kb-rule-label">Hướng xử lý / khuyến nghị</span>
          <p>{guidance}</p>
        </div>
      )}

      {requiredInputs.length > 0 && (
        <div className="kb-rule-box kb-rule-span">
          <span className="kb-rule-label">Dữ liệu cần có để đánh giá</span>
          <ul className="kb-rule-inputs">
            {requiredInputs.map((input, idx) => (
              <li key={idx}>{input}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function sourceUrl(uri: string) {
  try {
    const u = new URL(uri)
    if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) return u.href
  } catch { /* A missing source remains visible without a link. */ }
}

function EvidenceList({ citations }: { citations: Evidence[] }) {
  return citations.length ? <ul className="kb-evidence-list">{citations.map((c, i) => <li key={i}>
    <strong>{c.title}</strong><small>{c.external_id} · Phiên bản {c.version} · Vị trí: {c.locator || 'Chưa ghi vị trí cụ thể'}</small>
    {sourceUrl(c.uri) ? <a href={sourceUrl(c.uri)} target="_blank" rel="noopener noreferrer">Mở bằng chứng đối chiếu ↗</a>
      : <span>Chưa có liên kết web hợp lệ</span>}
  </li>)}</ul> : <p className="kb-missing">Chưa có bằng chứng liên kết cho mục này.</p>
}

function RelatedDetail({ item }: { item: AssessmentItem }) {
  const [detail, setDetail] = useState<AssessmentItem | null>(item.body ? item : null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function load() {
    setBusy(true)
    setError('')
    try { setDetail(await apiRequest<AssessmentItem>(`/knowledge/items/${item.item_id}`)) }
    catch (e) { setError(e instanceof Error ? e.message : 'Không tải được dữ liệu đối chiếu.') }
    finally { setBusy(false) }
  }

  return <details onToggle={e => { if (e.currentTarget.open && !detail && !busy && !error) void load() }}>
    <summary>{String(item.body?.label_vi || item.body?.statement_vi || item.body?.description_en || (item as AssessmentItem & { description?: string }).description || item.external_id)}
      <small>{kindLabels[item.kind] ?? item.kind} · Phiên bản {item.version} · {statuses[item.status] || item.status || 'Mở để xem trạng thái'}</small></summary>
    {busy && <p role="status">Đang tải số liệu và bằng chứng…</p>}
    {error && <div role="alert"><p>{error}</p><button onClick={() => void load()}>Thử tải lại</button></div>}
    {detail && <>
      <p className="kb-detail-status">Trạng thái: <strong>{statuses[detail.status] || detail.status}</strong></p>
      {detail.kind === 'rule' && <RuleSummary item={detail} related={[]} />}
      <KnowledgeBody body={orderedBody(detail)} title="Nội dung và số liệu đối chiếu" hideTitle allowRaw={false} omitEmpty />
      {measurementKinds.has(detail.kind) && (
        <p className="muted">Kết luận nên ăn hay cần tránh cần quy tắc bệnh lý có căn cứ và đúng phạm vi áp dụng.</p>
      )}
      <EvidenceList citations={detail.citations} />
    </>}
    <a href={`#/knowledge/${item.item_id}`} target="_blank" rel="noopener noreferrer">Mở trang chi tiết mục #{item.item_id} ↗</a>
  </details>
}

export function KnowledgeAssessment({ item, related }: { item: AssessmentItem; related: AssessmentItem[] }) {
  const [query, setQuery] = useState('')
  const foods = related.filter(r => measurementKinds.has(r.kind))
  const rules = related.filter(r => ['rule', 'condition', 'assessment_path', 'fact', 'policy'].includes(r.kind))
  const filtered = foods.filter(r => `${r.external_id} ${r.body?.label_vi ?? ''} ${r.body?.description_en ?? ''} ${(r as AssessmentItem & { description?: string }).description ?? ''}`.toLowerCase().includes(query.toLowerCase()))
  const cleanBody = orderedBody(item)
  const hasBody = Object.keys(cleanBody).length > 0

  return (
    <ExplainableSection
      className="card kb-assessment"
      ariaLabel="Đối chiếu trước khi duyệt"
      side="right"
      title="Đối chiếu nội dung & bằng chứng"
      summary="Hiển thị toàn bộ thông tin cốt lõi của mục tri thức này cùng các thực phẩm, quy tắc liên quan để bạn kiểm tra trước khi duyệt."
      bullets={[
        'Duyệt mục này không tự động duyệt các mục liên quan — mỗi mục giữ trạng thái riêng.',
        'Kiểm tra kỹ đối tượng áp dụng, điều kiện và số liệu trước khi quyết định.',
      ]}
    >
      <div className="kb-head-row">
        <h2>Đối chiếu bệnh lý, thực phẩm và bằng chứng</h2>
        <SectionHelpHint />
      </div>
      {item.kind === 'rule' && <RuleSummary item={item} related={related} />}
      {hasBody && <KnowledgeBody body={cleanBody} title="Nội dung đối chiếu" hideTitle allowRaw={false} omitEmpty />}
      {measurementKinds.has(item.kind) && (
        <p className="muted">Đây là số liệu thành phần của mẫu thực phẩm. Kết luận nên ăn hay cần tránh cần quy tắc bệnh lý có căn cứ và đúng phạm vi áp dụng.</p>
      )}

      {foods.length > 0 ? (
        <>
          <h3>Thực phẩm và số liệu liên quan ({foods.length})</h3>
          <input type="search" aria-label="Tìm thực phẩm đối chiếu" placeholder="Tìm tên thực phẩm hoặc mã dữ liệu…" value={query} onChange={e => setQuery(e.target.value)} />
          {!filtered.length && <p>Không có thực phẩm khớp tìm kiếm.</p>}
          <div className="kb-foods">{filtered.map(food => <RelatedDetail key={food.item_id} item={food} />)}</div>
        </>
      ) : item.kind === 'rule' && (
        <p className="kb-subtle-note">Chưa có bản ghi thực phẩm liên kết cho quy tắc này.</p>
      )}

      {rules.length > 0 && (
        <>
          <h3>Quy tắc và căn cứ liên quan ({rules.length})</h3>
          {rules.map(rule => <RelatedDetail key={rule.item_id} item={rule} />)}
        </>
      )}
    </ExplainableSection>
  )
}
