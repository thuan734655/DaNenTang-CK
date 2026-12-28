import { ArrowLeft, BookOpen, ClipboardCheck, ExternalLink, History, RefreshCw, Link2 } from 'lucide-react'
import './knowledge-review.css'
import { useEffect, useRef, useState } from 'react'
import { fieldLabel } from './KnowledgeBody'
import { KnowledgeAssessment, type AssessmentItem } from './KnowledgeAssessment'
import { ExplainableSection, SectionHelpHint } from './SectionHelp'
import { apiRequest, type AdminMeResponse } from './api'

interface KnowledgeItemSummary {
  item_id: number
  kind: string
  external_id: string
  version: string
  topic: string
  language: string
  channel: 'real' | 'demo'
  digest: string
  batch_id: number | null
  status: 'pending' | 'approved' | 'rejected' | 'withdrawn'
  citation_count: number
  preview?: string
}

interface KnowledgeItemDetail extends KnowledgeItemSummary {
  body: Record<string, unknown>
  sha256: string
  batch_manifest_hash: string | null
  citations: Array<{ source_id: number; external_id: string; title: string; version: string; locator: string; uri: string; issuer: string; checked_on: string }>
  related_items: Array<AssessmentItem & { relation: string; description: string | null; unit: string | null }>
  reviews: Array<{ review_id: number; actor: string; capacity: string; verdict: string; reviewed_at: string; reason: string }>
  previous_version: { item_id: number; version: string } | null
  diff: Array<{ field: string; before: unknown; after: unknown }>
  affected_releases: Array<{ release_no: number; effective_at: string; withdrawn: boolean }>
}

interface ExplanationDraft {
  job_id: number
  rule_id: number
  job_state: string
  content: string
  digest: string
  status: string
  citations: Array<{ chunk_id: number; external_id: string; version: string; text: string }>
}

interface SourceRecord {
  source_id: number
  external_id: string
  version: string
  title: string
  issuer: string
  checked_on: string
  batch_id: number | null
}

interface RagJobSummary {
  job_id: number
  rule_id: number
  host_alias: string
  model: string
  state: string
  attempts: number
  error_code: string | null
}

interface EligibleSummary {
  items: Array<{ item_id: number; kind: string; external_id: string; version: string }>
  explanations: Array<{ job_id: number; review_id: number; content_hash: string }>
}

const STATUS_LABELS: Record<string, string> = {
  pending: 'Chờ duyệt',
  approved: 'Đã duyệt',
  rejected: 'Từ chối',
  withdrawn: 'Đã rút',
}

const ASSESSMENT_KINDS = new Set([
  'purine', 'gi_raw', 'gi_reviewed', 'rule', 'condition', 'assessment_path', 'fact', 'policy',
])

function useKnowledgeRequest() {
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function run(work: () => Promise<void>) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await work()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thực hiện được yêu cầu.')
    } finally {
      setBusy(false)
    }
  }

  return { busy, error, notice, setNotice, run }
}

export function KnowledgePage({ me }: { me: AdminMeResponse }) {
  const [items, setItems] = useState<KnowledgeItemSummary[]>([])
  const restore = useRef(history.state?.knowledgeList)
  const { busy, error, notice, setNotice, run } = useKnowledgeRequest()
  const [explanations, setExplanations] = useState<ExplanationDraft[]>([])
  const [sources, setSources] = useState<SourceRecord[]>([])
  const [ragJobs, setRagJobs] = useState<RagJobSummary[]>([])
  const [eligible, setEligible] = useState<EligibleSummary>({ items: [], explanations: [] })
  const [kindFilter, setKindFilter] = useState<string>(restore.current?.kindFilter ?? '')
  const [statusFilter, setStatusFilter] = useState<string>(restore.current?.statusFilter ?? '')
  const [cursor, setCursor] = useState<number>(restore.current?.cursor ?? 0)
  const [pageSize, setPageSize] = useState<number>(restore.current?.pageSize ?? 50)
  const [totalItems, setTotalItems] = useState<number>(0)
  const [nextCursor, setNextCursor] = useState<number | null>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)
  const [explanationReason, setExplanationReason] = useState('')
  const [selectedRuleId, setSelectedRuleId] = useState<string>('')
  const [ragQuery, setRagQuery] = useState('')
  const [loaded, setLoaded] = useState(false)
  const roles = new Set(me.roles)
  const canReviewGeneral = roles.has('knowledge_reviewer') || roles.has('system_admin')
  const retryableErrors = new Set(['host_timeout', 'host_network', 'host_unavailable', 'attempts_exhausted'])

  async function loadAll() {
    const params = new URLSearchParams({ cursor: String(cursor), limit: String(pageSize) })
    if (kindFilter) params.set('kind', kindFilter)
    if (statusFilter) params.set('status', statusFilter)
    const [listRes, expRes, srcRes, jobRes, elgRes] = await Promise.all([
      apiRequest<{ items: KnowledgeItemSummary[]; total?: number; next_cursor?: number | null }>(`/knowledge/items?${params.toString()}`),
      apiRequest<{ items: ExplanationDraft[] }>('/knowledge/explanations'),
      apiRequest<{ items: SourceRecord[] }>('/knowledge/sources'),
      apiRequest<{ items: RagJobSummary[] }>('/rag/jobs'),
      apiRequest<EligibleSummary>('/knowledge/eligible'),
    ])
    setItems(listRes.items)
    setTotalItems(listRes.total ?? listRes.items.length)
    setNextCursor(listRes.next_cursor ?? null)
    setExplanations(expRes.items)
    setSources(srcRes.items)
    setRagJobs(jobRes.items)
    setEligible(elgRes)
    setLoaded(true)
  }

  useEffect(() => {
    void run(loadAll)
  }, [kindFilter, statusFilter, cursor, pageSize])

  useEffect(() => {
    if (!loaded || busy || !restore.current) return
    const target = document.getElementById(`knowledge-item-${restore.current.itemId}`)
    target?.focus()
    target?.scrollIntoView({ block: 'center' })
    restore.current = null
  }, [loaded, busy])

  function openItem(itemId: number) {
    history.replaceState({ ...history.state, knowledgeList: { kindFilter, statusFilter, cursor, pageSize, itemId } }, '')
    location.hash = `/knowledge/${itemId}`
    history.replaceState({ fromKnowledgeList: true }, '')
  }

  function goToCursor(next: number) {
    setCursor(Math.max(0, next))
    listScrollRef.current?.scrollTo({ top: 0 })
  }

  async function submitExplanationReview(draft: ExplanationDraft, verdict: 'approve' | 'reject') {
    if (!explanationReason.trim()) return
    await apiRequest(`/knowledge/explanations/${draft.job_id}/review`, {
      method: 'POST',
      body: { verdict, expected_digest: draft.digest, reason: explanationReason.trim() },
    })
    setNotice(`Đã ${verdict === 'approve' ? 'duyệt' : 'từ chối'} bản nháp #${draft.job_id}.`)
    setExplanationReason('')
    await loadAll()
  }

  async function retryRagJob(jobId: number) {
    await apiRequest(`/rag/jobs/${jobId}/retry`, { method: 'POST' })
    setNotice(`Đã đưa yêu cầu soạn giải thích #${jobId} vào hàng đợi thử lại.`)
    await loadAll()
  }

  async function generateRagDraft(ruleId: number) {
    const res = await apiRequest<{ job_id: number; state: string; error_code: string | null }>('/rag/jobs', {
      method: 'POST',
      body: { rule_id: ruleId, query: ragQuery.trim(), run_now: true },
    })
    if (res.state === 'review') {
      setNotice(`AI đã soạn xong bản nháp #${res.job_id} và đưa vào danh sách chờ duyệt.`)
      setRagQuery('')
    } else if (res.state === 'failed') {
      setNotice(`Tiến trình #${res.job_id} gặp lỗi: ${JOB_ERROR_LABELS[res.error_code ?? ''] ?? res.error_code ?? 'Không xác định'}.`)
    } else {
      setNotice(`Đã tạo tiến trình soạn giải thích #${res.job_id} (${JOB_STATE_LABELS[res.state] ?? res.state}).`)
    }
    await loadAll()
  }

  async function runQueuedRagJob(jobId: number) {
    const res = await apiRequest<{ job_id: number; state: string; error_code: string | null }>(`/rag/jobs/${jobId}/run`, {
      method: 'POST',
    })
    if (res.state === 'review') {
      setNotice(`Đã chạy xong tiến trình #${res.job_id}; bản nháp mới đang chờ duyệt.`)
    } else {
      setNotice(`Tiến trình #${res.job_id}: ${JOB_STATE_LABELS[res.state] ?? res.state}${res.error_code ? ` (${JOB_ERROR_LABELS[res.error_code] ?? res.error_code})` : ''}.`)
    }
    await loadAll()
  }

  const heading = (
    <>
      <header>
        <div>
          <h1>Duyệt & rút tri thức</h1>
          <span className="muted">
            Quản lý quy tắc dinh dưỡng, tài liệu nguồn và lời giải thích cho người dùng trước khi phát hành.
          </span>
        </div>
        <button type="button" disabled={busy} onClick={() => void run(loadAll)}>
          Làm mới
        </button>
      </header>

      {notice && (
        <div role="status" className="banner">
          {notice}
        </div>
      )}
      {error && (
        <div role="alert" className="banner error">
          {error}
        </div>
      )}

      {busy && <div role="status" className="banner">Đang xử lý dữ liệu tri thức…</div>}
    </>
  )
  if (!loaded) return heading

  const hasPendingExplanations = explanations.some(e => e.status === 'pending')
  const failedJobsCount = ragJobs.filter(j => j.state === 'failed').length
  const approvedRules = eligible.items.filter(i => i.kind === 'rule')
  const activeRuleId = selectedRuleId && approvedRules.some(r => String(r.item_id) === selectedRuleId)
    ? selectedRuleId
    : String(approvedRules[0]?.item_id ?? '')

  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize))
  const currentPage = Math.min(totalPages, Math.floor(cursor / pageSize) + 1)
  const rangeStart = totalItems === 0 ? 0 : cursor + 1
  const rangeEnd = Math.min(totalItems, cursor + items.length)
  const lastPageCursor = Math.max(0, (totalPages - 1) * pageSize)

  return (
    <>
      {heading}
      <div className="kb-list-stage">
        <div className="kb-list-main">
          <ExplainableSection
            className="card kb-ready-strip"
            side="right"
            title="Sẵn sàng đưa vào gói phát hành"
            summary="Tổng hợp số mục tri thức và lời giải thích đã đạt chuẩn để đóng gói đưa xuống ứng dụng người dùng."
            bullets={[
              'Chỉ bao gồm các mục đã được phê duyệt, chưa bị rút và thuộc kênh phát hành chính thức.',
              'Bạn có thể đóng gói các mục này ở trang Phát hành gói.',
            ]}
          >
            <div className="kb-ready-row">
              <strong>Sẵn sàng phát hành:</strong>
              <span>{eligible.items.length} mục tri thức · {eligible.explanations.length} lời giải thích</span>
              <SectionHelpHint />
            </div>
          </ExplainableSection>

          <ExplainableSection
            side="right"
            title="Danh sách mục tri thức"
            summary="Chứa các quy tắc y khoa, số đo thực phẩm, bệnh lý và tài liệu nghiên cứu đang lưu trong hệ thống."
            bullets={[
              'Lọc nhanh theo loại hoặc trạng thái (Chờ duyệt / Đã duyệt) ở phía trên.',
              'Bấm vào tiêu đề hoặc nút Xem chi tiết để đối chiếu bằng chứng và phê duyệt.',
            ]}
          >
            <div className="kb-head-row">
              <h2>Danh sách mục tri thức</h2>
              <SectionHelpHint />
            </div>
            <div className="filters">
              <label>
                Loại{' '}
                <select
                  id="knowledge-kind"
                  value={kindFilter}
                  onChange={(e) => {
                    setKindFilter(e.target.value)
                    setCursor(0)
                  }}
                  disabled={busy}
                >
                  <option value="">Tất cả</option>
                  {Object.entries(kinds).map(([value, title]) => (
                    <option key={value} value={value}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Trạng thái{' '}
                <select
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value)
                    setCursor(0)
                  }}
                  disabled={busy}
                >
                  <option value="">Tất cả</option>
                  <option value="pending">Chờ duyệt</option>
                  <option value="approved">Đã duyệt</option>
                  <option value="rejected">Từ chối</option>
                  <option value="withdrawn">Đã rút</option>
                </select>
              </label>
            </div>

            {items.length === 0 ? (
              <p className="empty">Chưa có mục tri thức phù hợp bộ lọc.</p>
            ) : (
              <>
                <div className="scroll knowledge-list" ref={listScrollRef} tabIndex={0}>
                  <table>
                    <thead>
                      <tr>
                        <th>Mã</th>
                        <th>Loại</th>
                        <th>Nội dung tóm tắt</th>
                        <th>Phiên bản</th>
                        <th>Trạng thái</th>
                        <th>Chi tiết</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => (
                        <tr key={item.item_id}>
                          <td>#{item.item_id}</td>
                          <td>{kinds[item.kind] || item.kind}</td>
                          <td className="kb-preview">
                            <a
                              href={`#/knowledge/${item.item_id}`}
                              title={item.external_id}
                              onClick={e => {
                                if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
                                  e.preventDefault()
                                  openItem(item.item_id)
                                }
                              }}
                            >
                              {studyTitle(item.preview ?? '') || item.preview || purposes[item.kind] || item.external_id}
                            </a>
                            {item.channel === 'demo' && <span className="pill pending">Dữ liệu mẫu</span>}
                          </td>
                          <td>{item.version}</td>
                          <td>{STATUS_LABELS[item.status] ?? item.status}</td>
                          <td>
                            <button
                              id={`knowledge-item-${item.item_id}`}
                              type="button"
                              disabled={busy}
                              onClick={() => openItem(item.item_id)}
                            >
                              Xem chi tiết
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="kb-pager">
                  <span className="muted">
                    Hiển thị {rangeStart}–{rangeEnd} / {totalItems} mục · Trang {currentPage}/{totalPages}
                  </span>
                  <div className="kb-pager-controls">
                    <label className="kb-page-size">
                      Mỗi trang{' '}
                      <select
                        value={String(pageSize)}
                        disabled={busy}
                        onChange={(e) => {
                          setPageSize(Number(e.target.value))
                          setCursor(0)
                          listScrollRef.current?.scrollTo({ top: 0 })
                        }}
                      >
                        <option value="25">25</option>
                        <option value="50">50</option>
                        <option value="100">100</option>
                      </select>
                    </label>
                    <button type="button" disabled={busy || cursor === 0} onClick={() => goToCursor(0)}>
                      Trang đầu
                    </button>
                    <button type="button" disabled={busy || cursor === 0} onClick={() => goToCursor(cursor - pageSize)}>
                      Trang trước
                    </button>
                    <button type="button" disabled={busy || nextCursor === null} onClick={() => nextCursor !== null && goToCursor(nextCursor)}>
                      Trang sau
                    </button>
                    <button type="button" disabled={busy || nextCursor === null} onClick={() => goToCursor(lastPageCursor)}>
                      Trang cuối
                    </button>
                  </div>
                </div>
              </>
            )}
          </ExplainableSection>

          <ExplainableSection
            side="right"
            title="Bản nháp lời giải thích cho người dùng"
            summary="Các câu giải thích dễ hiểu do AI soạn sẵn dựa trên quy tắc và tài liệu nguồn đã duyệt, chờ kiểm duyệt viên xác nhận."
            bullets={[
              'Người dùng trên app sẽ đọc trực tiếp nội dung này kèm trích dẫn khi quét sản phẩm.',
              'Nhập lý do rồi bấm Duyệt hoặc Từ chối đối với các bản nháp đang chờ duyệt.',
            ]}
          >
            <div className="kb-head-row">
              <h2>Bản nháp lời giải thích cho người dùng</h2>
              <SectionHelpHint />
            </div>
            {canReviewGeneral && approvedRules.length > 0 && (
              <div className="filters" style={{ marginBottom: 14 }}>
                <label>
                  Chọn quy tắc đã duyệt để AI soạn giải thích
                  <select value={activeRuleId} onChange={(e) => setSelectedRuleId(e.target.value)} disabled={busy}>
                    {approvedRules.map((rule) => {
                      const matched = items.find(i => i.item_id === rule.item_id)
                      const title = matched?.preview || rule.external_id
                      const totalPages = Math.max(1, Math.ceil(totalItems / pageSize))
  const currentPage = Math.min(totalPages, Math.floor(cursor / pageSize) + 1)
  const rangeStart = totalItems === 0 ? 0 : cursor + 1
  const rangeEnd = Math.min(totalItems, cursor + items.length)
  const lastPageCursor = Math.max(0, (totalPages - 1) * pageSize)

  return (
                        <option key={rule.item_id} value={String(rule.item_id)}>
                          #{rule.item_id} · {title}
                        </option>
                      )
                    })}
                  </select>
                </label>
                <label>
                  Từ khóa tìm đoạn trích (tùy chọn)
                  <input
                    type="text"
                    placeholder="Để trống để tự dùng nội dung quy tắc…"
                    value={ragQuery}
                    onChange={(e) => setRagQuery(e.target.value)}
                    disabled={busy}
                  />
                </label>
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !activeRuleId}
                  onClick={() => void run(() => generateRagDraft(Number(activeRuleId)))}
                >
                  Gọi AI soạn giải thích
                </button>
              </div>
            )}
            {canReviewGeneral && hasPendingExplanations && (
              <div className="actions">
                <input
                  type="text"
                  placeholder="Nhập lý do duyệt / từ chối bản nháp (bắt buộc)"
                  value={explanationReason}
                  onChange={(e) => setExplanationReason(e.target.value)}
                  disabled={busy}
                />
              </div>
            )}
            {explanations.length === 0 ? (
              <p className="empty">Chưa có bản nháp giải thích.</p>
            ) : (
              <div className="scroll" tabIndex={0}>
                <table>
                  <thead>
                    <tr>
                      <th>Mã</th>
                      <th>Nội dung hiển thị cho người dùng</th>
                      <th>Trích dẫn</th>
                      <th>Trạng thái</th>
                      <th>Thao tác</th>
                    </tr>
                  </thead>
                  <tbody>
                    {explanations.map((exp) => (
                      <tr key={exp.job_id}>
                        <td>#{exp.job_id}</td>
                        <td>{exp.content}</td>
                        <td title={exp.citations.map((c) => c.external_id).join(', ')}>
                          {exp.citations.length ? `${exp.citations.length} đoạn trích` : '—'}
                        </td>
                        <td>{STATUS_LABELS[exp.status] ?? exp.status}</td>
                        <td>
                          {canReviewGeneral ? (
                            <div className="actions">
                              <button
                                type="button"
                                disabled={busy || !explanationReason.trim() || exp.status !== 'pending'}
                                onClick={() => void run(() => submitExplanationReview(exp, 'approve'))}
                              >
                                Duyệt
                              </button>
                              <button
                                type="button"
                                disabled={busy || !explanationReason.trim() || exp.status !== 'pending'}
                                onClick={() => void run(() => submitExplanationReview(exp, 'reject'))}
                              >
                                Từ chối
                              </button>
                            </div>
                          ) : (
                            'Chỉ xem'
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </ExplainableSection>

          <ExplainableSection
            side="right"
            title="Tiến trình soạn giải thích tự động"
            summary="Theo dõi hàng đợi xử lý khi AI tạo lời giải thích từ các quy tắc y khoa. Nếu có lỗi kết nối, bạn có thể bấm Thử lại."
            bullets={[
              'Trạng thái Chờ duyệt nghĩa là AI đã soạn xong và đẩy lên bảng Bản nháp phía trên.',
              'Mở rộng khung này khi cần kiểm tra tiến trình bị lỗi hoặc đang xếp hàng.',
            ]}
          >
            <details className="kb-collapse-card" open={failedJobsCount > 0}>
              <summary className="kb-collapse-summary">
                <span>Tiến trình soạn giải thích tự động ({ragJobs.length})</span>
                {failedJobsCount > 0 && <span className="pill failed">{failedJobsCount} lỗi</span>}
                <SectionHelpHint />
              </summary>
              {ragJobs.length === 0 ? (
                <p className="empty">Chưa có yêu cầu soạn giải thích tự động.</p>
              ) : (
                <div className="scroll" tabIndex={0}>
                  <table>
                    <thead>
                      <tr>
                        <th>Mã</th>
                        <th>Quy tắc áp dụng</th>
                        <th>Mô hình AI</th>
                        <th>Trạng thái</th>
                        <th>Số lần thử</th>
                        <th>Lý do lỗi</th>
                        <th>Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ragJobs.map((j) => (
                        <tr key={j.job_id}>
                          <td>#{j.job_id}</td>
                          <td>#{j.rule_id}</td>
                          <td>{j.host_alias} / {j.model}</td>
                          <td>{JOB_STATE_LABELS[j.state] ?? j.state}</td>
                          <td>{j.attempts}</td>
                          <td>{j.error_code ? (JOB_ERROR_LABELS[j.error_code] ?? j.error_code) : '—'}</td>
                          <td>
                            {canReviewGeneral && j.state === 'queued' ? (
                              <button type="button" className="primary" disabled={busy} onClick={() => void run(() => runQueuedRagJob(j.job_id))}>
                                Chạy ngay
                              </button>
                            ) : canReviewGeneral && j.state === 'failed' && retryableErrors.has(j.error_code ?? '') ? (
                              <button type="button" disabled={busy} onClick={() => void run(() => retryRagJob(j.job_id))}>
                                Thử lại
                              </button>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </details>
          </ExplainableSection>

          <ExplainableSection
            side="right"
            title="Nguồn tham chiếu"
            summary="Thư viện các tổ chức y tế, bảng thành phần và tài liệu gốc được hệ thống dùng làm căn cứ trích dẫn."
            bullets={[
              'Mở khung này khi bạn muốn rà soát danh mục toàn bộ tài liệu gốc đã nhập vào hệ thống.',
            ]}
          >
            <details className="kb-collapse-card">
              <summary className="kb-collapse-summary">
                <span>Nguồn tham chiếu ({sources.length})</span>
                <SectionHelpHint />
              </summary>
              {sources.length === 0 ? (
                <p className="empty">Chưa có nguồn tham chiếu.</p>
              ) : (
                <div className="scroll" tabIndex={0}>
                  <table>
                    <thead>
                      <tr>
                        <th>Mã nguồn</th>
                        <th>Tiêu đề</th>
                        <th>Đơn vị phát hành</th>
                        <th>Phiên bản</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sources.map((s) => (
                        <tr key={s.source_id}>
                          <td>{s.external_id}</td>
                          <td>{s.title}</td>
                          <td>{s.issuer}</td>
                          <td>{s.version}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </details>
          </ExplainableSection>
        </div>

      </div>
    </>
  )
}

const kinds: Record<string, string> = {
  study: 'Tài liệu nghiên cứu', purine: 'Hàm lượng purine', gi_raw: 'Chỉ số GI gốc', gi_reviewed: 'Chỉ số GI đã rà soát',
  rule: 'Quy tắc đánh giá', fact: 'Nhận định y khoa', chunk: 'Đoạn trích giải thích', condition: 'Bệnh lý', concept: 'Khái niệm dinh dưỡng',
  policy: 'Nguyên tắc đánh giá', review_decision: 'Kết quả rà soát mẫu', comorbidity: 'Bệnh đồng mắc',
  assessment_path: 'Hướng đánh giá', unsafe_equivalence: 'Cảnh báo dễ nhầm lẫn', allergen_dictionary: 'Từ điển dị nguyên',
}
const verdicts: Record<string, string> = {approve: 'Phê duyệt', reject: 'Từ chối', withdraw: 'Rút tri thức'}
const relations: Record<string, string> = {
  cites_study: 'Dẫn nghiên cứu này', study: 'Nghiên cứu được dẫn',
  references: 'Tham chiếu đến', reverse_references: 'Được dẫn bởi',
  requires: 'Phụ thuộc vào', reverse_requires: 'Được yêu cầu bởi',
  applies_to: 'Áp dụng cho', reverse_applies_to: 'Được áp dụng bởi',
  evidence: 'Căn cứ y khoa', reverse_evidence: 'Là căn cứ của',
}
const JOB_STATE_LABELS: Record<string, string> = {
  queued: 'Đang chờ xử lý',
  running: 'Đang soạn',
  review: 'Chờ duyệt',
  approved: 'Đã duyệt',
  rejected: 'Đã từ chối',
  failed: 'Gặp lỗi',
}
const JOB_ERROR_LABELS: Record<string, string> = {
  host_timeout: 'Hết thời gian kết nối AI',
  host_network: 'Lỗi mạng kết nối AI',
  host_unavailable: 'Dịch vụ AI tạm gián đoạn',
  attempts_exhausted: 'Đã thử lại tối đa',
  host_auth: 'Lỗi xác thực dịch vụ AI',
  host_http: 'Máy chủ AI trả về lỗi HTTP',
  invalid_host_config: 'Cấu hình địa chỉ máy chủ AI không hợp lệ',
  invalid_output: 'Phản hồi AI không đúng định dạng',
  invalid_citation: 'Trích dẫn không khớp tài liệu nguồn',
  rule_withdrawn: 'Quy tắc đã bị rút',
  context_withdrawn: 'Tài liệu nguồn đã bị rút',
  llm_api_key_missing: 'Chưa cấu hình LLM_API_KEY trong file .env',
  no_eligible_context: 'Chưa có đoạn trích nguồn đã duyệt phù hợp',
}

function formatDiffValue(val: unknown): string {
  if (val == null || val === '') return 'Chưa có'
  if (typeof val === 'boolean') return val ? 'Có' : 'Không'
  if (Array.isArray(val)) return val.length ? val.map(formatDiffValue).join(', ') : 'Danh sách trống'
  if (typeof val === 'object') return JSON.stringify(val)
  return String(val)
}

function safeSource(uri: string) {
  try {
    const url = new URL(uri)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch { return undefined }
}

const purposes: Record<string, string> = {
  study: 'Tài liệu nghiên cứu dùng để kiểm tra nguồn của các số liệu. Duyệt nghiên cứu không tự động duyệt các số liệu trích dẫn.',
  purine: 'Kết quả đo purine trong một mẫu thực phẩm hoặc đồ uống.',
  gi_raw: 'Chỉ số đường huyết (GI) gốc do nguồn công bố cho mẫu thử, cần rà soát trước khi áp dụng.',
  gi_reviewed: 'Chỉ số đường huyết (GI) của mẫu đã rà soát.',
  concept: 'Định nghĩa một đại lượng hoặc thông tin cần đọc trên nhãn sản phẩm.',
  fact: 'Nhận định y khoa có nguồn dẫn để làm căn cứ giải thích.',
  chunk: 'Đoạn văn bản ngắn được trích từ tài liệu chuẩn để AI viện dẫn khi giải thích cho người dùng.',
  condition: 'Mô tả một tình trạng bệnh lý và các hướng đánh giá liên quan.',
  policy: 'Nguyên tắc sử dụng dữ liệu khi đánh giá từng hồ sơ sức khỏe.',
  assessment_path: 'Hướng dẫn cách kết hợp dữ liệu đầu vào để đánh giá sản phẩm cho từng bệnh lý.',
  allergen_dictionary: 'Danh sách từ khóa trên nhãn giúp nhận diện chất gây dị ứng.',
  comorbidity: 'Cách xử lý ưu tiên khi một người mắc nhiều bệnh lý cùng lúc.',
  unsafe_equivalence: 'Cảnh báo hai thông tin dễ nhầm lẫn khi đọc nhãn sản phẩm.',
  review_decision: 'Kết luận rà soát và bằng chứng giải thích đối với mẫu.',
  rule: 'Quy tắc dùng để đối chiếu thành phần sản phẩm với hồ sơ bệnh lý của người dùng và đưa ra mức cảnh báo.',
}

const examples: Record<string, string> = {
  food_sodium: 'Mì Hảo Hảo Gà Vàng ghi 1.746 mg natri mỗi gói 74 g. Nửa gói tương ứng 873 mg natri.',
  total_sugars: 'Fami Nguyên Chất có 9,3 g đường tổng số mỗi 100 mL. Một hộp 200 mL có 18,6 g.',
  total_carbohydrate: 'Fami Canxi ít đường có 6,7 g carbohydrate mỗi 100 mL. Một hộp 200 mL có 13,4 g.',
}

function studyTitle(citation: string) {
  const titles: [string, string][] = [
    ['Determination of purine contents of alcoholic beverages', 'Xác định hàm lượng purine trong đồ uống có cồn'],
    ['Determination of purines and pyrimidines in beer samples', 'Xác định purine và pyrimidine trong mẫu bia'],
    ['Determination of total purine and purine base content of 80 food products', 'Đo tổng purine và các bazơ purine trong 80 sản phẩm thực phẩm'],
  ]
  return titles.find(([text]) => citation.includes(text))?.[1]
}

function overview(item: KnowledgeItemDetail) {
  const b = item.body
  const translated = studyTitle(String(b.citation ?? ''))
  const summary = [b.label_vi, b.description_en, b.statement_vi, b.text, b.behavior_vi, b.finding_vi, b.use_vi, b.boundary_vi, b.citation]
    .find((v): v is string => typeof v === 'string' && !!v.trim())
  return translated || summary || item.external_id
}

function introBullets(item: KnowledgeItemDetail): string[] {
  const bullets: string[] = []
  if (item.kind === 'concept' && item.channel === 'real' && Object.hasOwn(examples, item.external_id)) {
    bullets.push(`Ví dụ trên nhãn: ${examples[item.external_id]}`)
  }
  if (item.kind === 'study') {
    const samples = (item.related_items ?? []).filter(r => r.relation === 'cites_study')
    bullets.push(samples.length ? `Có ${samples.length} mẫu thực phẩm trích dẫn nghiên cứu này ở bên dưới.` : 'Chưa có mẫu thực phẩm nào dẫn nghiên cứu này.')
  }
  bullets.push(`Mã định danh: ${item.external_id}`)
  return bullets
}

const checks = ['Đã kiểm tra tài liệu nguồn', 'Nội dung khớp với nguồn', 'Đã kiểm tra số liệu và đơn vị nếu có',
  'Đã xác định phạm vi áp dụng', 'Không còn mâu thuẫn chưa giải quyết']

export function KnowledgeDetailPage({ me, itemId }: { me: AdminMeResponse; itemId: string }) {
  const [selected, setSelected] = useState<KnowledgeItemDetail | null>(null)
  const [checked, setChecked] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [showRawJson, setShowRawJson] = useState(false)
  const confirm = useRef<HTMLDialogElement>(null)
  const [reason, setReason] = useState('')
  const { busy, error, notice, setNotice, run } = useKnowledgeRequest()
  const roles = new Set(me.roles)
  const canReviewGeneral = roles.has('knowledge_reviewer') || roles.has('system_admin')
  const canReviewClinical = roles.has('clinical_reviewer')

  async function loadDetail() {
    setChecked([])
    setShowRawJson(false)
    setSelected(await apiRequest<KnowledgeItemDetail>(`/knowledge/items/${itemId}`))
  }

  useEffect(() => {
    window.scrollTo(0, 0)
    document.getElementById('content')?.focus()
    void run(loadDetail)
  }, [itemId])

  function backToList() {
    if (history.state?.fromKnowledgeList) history.back()
    else location.hash = '/knowledge'
  }

  async function submitItemReview(verdict: 'approve' | 'reject' | 'withdraw') {
    if (!selected || !reason.trim()) return
    const res = await apiRequest<{ verdict: string; affected_releases: Array<{ release_no: number }> }>(
      `/knowledge/items/${selected.item_id}/review`,
      {
        method: 'POST',
        body: { verdict, expected_digest: selected.digest, reason: reason.trim() },
      },
    )
    const affectedText =
      res.affected_releases.length > 0
        ? ` Gói bị ảnh hưởng: ${res.affected_releases.map((r) => `#${r.release_no}`).join(', ')}.`
        : ''
    setNotice(`Đã ghi nhận quyết định “${verdicts[verdict]}” cho mục #${selected.item_id}.${affectedText}`)
    confirm.current?.close()
    setReason('')
    await loadDetail()
  }

  const dedupedRelated = selected
    ? [...new Map((selected.related_items ?? []).map(r => [r.item_id, r])).values()]
    : []
  const extraRelatedAll = (selected?.related_items ?? []).filter(r => !ASSESSMENT_KINDS.has(r.kind))
  const extraRelated = extraRelatedAll.filter(i =>
    [i.item_id, i.external_id, i.description, i.kind, kinds[i.kind]].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const canReview = selected?.kind === 'rule' ? canReviewClinical : canReviewGeneral
  const approved = selected?.status === 'approved'
  const blocked = selected?.channel === 'demo' || !selected?.citations.length
  const disabled = busy || !reason.trim()
  const canSeePackages = me.roles.some(r => ['system_admin', 'release_publisher', 'clinical_reviewer', 'knowledge_reviewer'].includes(r))

  return <>
    <header className="kb-toolbar">
      <button type="button" onClick={backToList}><ArrowLeft size={17}/> Về danh sách</button>
      <button type="button" disabled={busy} onClick={() => void run(loadDetail)}><RefreshCw size={16}/> Làm mới</button>
    </header>
    {busy && <div role="status" className="banner">Đang xử lý mục #{itemId}…</div>}
    {error && !selected && <div role="alert" className="banner error">{error}</div>}
    {notice && <div role="status" className="banner ok">{notice}</div>}
    {selected && <div className="knowledge-detail kb-review">
      <div className="kb-column">
        <ExplainableSection
          className="card kb-intro"
          side="right"
          title={kinds[selected.kind] || 'Mục tri thức'}
          summary={purposes[selected.kind] || 'Thông tin tóm tắt của mục tri thức đang xem.'}
          bullets={introBullets(selected)}
        >
          <div className="row">
            <div className="kb-head-row">
              <strong>{kinds[selected.kind] || selected.kind} · #{itemId}</strong>
              <SectionHelpHint />
            </div>
            <span className={`pill ${approved ? 'active' : selected.status === 'pending' ? 'pending' : 'revoked'}`}>{STATUS_LABELS[selected.status]}</span>
          </div>
          <h1 id="knowledge-title" title={selected.external_id}>{overview(selected)}</h1>
          <div className="kb-meta">
            <span>Phiên bản {selected.version}</span>
            {selected.batch_id != null && <span>Đợt nhập #{selected.batch_id}</span>}
            {selected.channel === 'demo' && <span className="pill pending">Dữ liệu mẫu</span>}
            {typeof selected.body.year === 'number' && <span>Năm {selected.body.year}</span>}
            {typeof selected.body.basis_unit === 'string' && selected.body.basis_unit && <span>Đơn vị: {selected.body.basis_unit}</span>}
            {selected.kind.startsWith('gi_') && ['number', 'string'].includes(typeof selected.body.gi_mean) && (
              <span>GI trung bình: {String(selected.body.gi_mean)}</span>
            )}
          </div>
        </ExplainableSection>

        <KnowledgeAssessment key={selected.item_id} item={selected} related={dedupedRelated} />

        <ExplainableSection
          side="right"
          title="Tài liệu nguồn"
          summary="Danh sách tài liệu khoa học hoặc quy chuẩn y tế làm căn cứ cho mục này."
          bullets={[
            'Mọi mục muốn phê duyệt đều phải gắn ít nhất một tài liệu nguồn hợp lệ.',
            'Bấm Mở tài liệu nguồn để kiểm tra trực tiếp văn bản gốc khi cần.',
          ]}
        >
          <div className="kb-head-row">
            <h2><BookOpen/> Tài liệu nguồn ({selected.citations.length})</h2>
            <SectionHelpHint />
          </div>
          {!selected.citations.length && <p className="kb-subtle-note">Chưa có nguồn dẫn. Cần bổ sung nguồn trước khi duyệt.</p>}
          {selected.citations.map((c, idx) => <article className="kb-source" key={idx}>
            <strong>{c.title}</strong>
            <div className="kb-meta"><span>{c.issuer}</span><span>{c.external_id}</span><span>Phiên bản {c.version}</span></div>
            <div className="row"><span>Vị trí tham chiếu <code>{c.locator}</code></span>
              {safeSource(c.uri) ? <a href={safeSource(c.uri)} target="_blank" rel="noopener noreferrer">Mở tài liệu nguồn <ExternalLink size={15}/></a> :
                <span className="muted">Không có liên kết web hợp lệ</span>}</div>
          </article>)}
        </ExplainableSection>

        {extraRelatedAll.length > 0 && (
          <ExplainableSection
            side="right"
            title="Dữ liệu liên quan khác"
            summary="Các đoạn trích văn bản hoặc tài liệu bổ trợ liên kết với mục này (ví dụ đoạn trích dùng cho AI giải thích)."
            bullets={[
              'Các mục thực phẩm và quy tắc chính đã được hiển thị ở phần Đối chiếu phía trên.',
            ]}
          >
            <div className="kb-head-row">
              <h2><Link2/> Dữ liệu liên quan khác ({extraRelatedAll.length})</h2>
              <SectionHelpHint />
            </div>
            {extraRelatedAll.length > 5 && (
              <input type="search" aria-label="Tìm dữ liệu liên quan" placeholder="Tìm theo tên hoặc nội dung…" value={query} onChange={e => setQuery(e.target.value)} />
            )}
            <div className="kb-related">
              {extraRelated.map(r => <a key={r.item_id + r.relation} href={`#/knowledge/${r.item_id}`} target="_blank" rel="noopener">
                <div><strong>#{r.item_id} · {r.description || r.external_id}</strong>
                  <small>{relations[r.relation] ?? r.relation} · {kinds[r.kind] ?? r.kind} · Phiên bản {r.version}{r.unit && ' · ' + r.unit}</small>
                </div><ExternalLink size={16}/></a>)}
              {!extraRelated.length && <p>Không có kết quả phù hợp.</p>}
            </div>
          </ExplainableSection>
        )}

        <ExplainableSection
          side="right"
          title="Lịch sử kiểm duyệt"
          summary="Nhật ký ghi lại ai đã duyệt, từ chối hoặc rút mục này vào thời điểm nào và lý do cụ thể."
        >
          <div className="kb-head-row">
            <h2><History/> Lịch sử kiểm duyệt</h2>
            <SectionHelpHint />
          </div>
          {!selected.reviews.length ? (
            <p className="muted">Chưa có quyết định kiểm duyệt nào.</p>
          ) : (
            selected.reviews.map(r => <article key={r.review_id}>
              <strong>{verdicts[r.verdict] ?? r.verdict}</strong> · {new Date(r.reviewed_at).toLocaleString('vi-VN')}
              <small>Người duyệt: {r.actor}</small><p>{r.reason}</p>
            </article>)
          )}
        </ExplainableSection>

        <ExplainableSection
          side="right"
          title="Thông tin kỹ thuật & phiên bản"
          summary="Nơi đối chiếu thay đổi so với phiên bản trước, xem mã định danh hệ thống và dữ liệu gốc (JSON)."
          bullets={[
            'Giúp kỹ thuật viên kiểm tra toàn vẹn dữ liệu khi cần tra cứu sâu.',
          ]}
        >
          <details className="kb-collapse-card">
            <summary className="kb-collapse-summary">
              <span>
                Thông tin kỹ thuật & phiên bản
                {selected.previous_version && selected.diff.length > 0 ? ` (${selected.diff.length} thay đổi)` : ''}
              </span>
              <SectionHelpHint />
            </summary>
            <div className="kb-tech-body">
              <div className="kb-meta">
                <span>Mã hệ thống: <code>{selected.external_id}</code></span>
              </div>
              {selected.previous_version && (
                !selected.diff.length ? (
                  <p className="muted">Nội dung không đổi so với phiên bản {selected.previous_version.version}.</p>
                ) : (
                  <table>
                    <thead><tr><th>Trường thông tin</th><th>Trước</th><th>Sau</th></tr></thead>
                    <tbody>
                      {selected.diff.map(d => <tr key={d.field}><td>{fieldLabel(d.field)}</td>
                        <td>{formatDiffValue(d.before)}</td><td>{formatDiffValue(d.after)}</td></tr>)}
                    </tbody>
                  </table>
                )
              )}
              {selected.affected_releases.length > 0 && (
                <div className="kb-meta" style={{ marginTop: 8 }}>
                  <span>Gói phát hành:</span>
                  {selected.affected_releases.map(r => (
                    <span key={r.release_no}>
                      {canSeePackages ? <a href={`#/releases/${r.release_no}`}>Gói #{r.release_no}</a> : `Gói #${r.release_no}`}
                      {' '}({r.withdrawn ? 'Đã thu hồi' : 'Chưa thu hồi'})
                    </span>
                  ))}
                </div>
              )}
              <div className="row" style={{ marginTop: 12 }}>
                <span className="muted">Mã toàn vẹn: <code>{selected.digest}</code></span>
                <button type="button" onClick={() => setShowRawJson(v => !v)}>
                  {showRawJson ? 'Ẩn dữ liệu gốc (JSON)' : 'Xem dữ liệu gốc (JSON)'}
                </button>
              </div>
              {showRawJson && <pre>{JSON.stringify(selected.body, null, 2)}</pre>}
            </div>
          </details>
        </ExplainableSection>

        {canReview && selected.status !== 'withdrawn' && (
          <ExplainableSection
            className="card kb-decision"
            side="right"
            title="Quyết định kiểm duyệt"
            summary="Nơi người có thẩm quyền phê duyệt, từ chối hoặc rút mục tri thức khỏi phát hành."
            bullets={[
              'Quy tắc đánh giá cần Chuyên gia lâm sàng; các mục khác do Kiểm duyệt viên tri thức xử lý.',
              'Cần tích đủ 5 tiêu chí kiểm tra và ghi rõ lý do trước khi bấm Phê duyệt.',
            ]}
          >
            <div className="kb-head-row">
              <h2><ClipboardCheck/> Quyết định kiểm duyệt</h2>
              <SectionHelpHint />
            </div>
            {!approved && <fieldset disabled={busy}>
              <legend>Kiểm tra trước khi duyệt · {checked.length}/{checks.length}</legend>
              {checks.map(c => <label key={c}><input type="checkbox" checked={checked.includes(c)}
                onChange={e => setChecked(e.target.checked ? [...checked,c] : checked.filter(v => v !== c))}/>{c}</label>)}
            </fieldset>}
            <label>{approved ? 'Lý do rút' : 'Nhận xét và lý do'} (bắt buộc)
              <textarea rows={4} disabled={busy} placeholder="Ghi căn cứ cho quyết định…" value={reason} onChange={e => setReason(e.target.value)}/>
            </label>
            {approved ? <button className="danger" disabled={disabled} onClick={() => confirm.current?.showModal()}>Rút khỏi phát hành</button> : <>
              <small>{blocked ? 'Không thể duyệt dữ liệu mẫu hoặc mục thiếu nguồn.' : 'Đánh dấu đủ 5 tiêu chí để duyệt. Khi từ chối, chỉ cần nêu lý do.'}</small>
              <div className="kb-buttons">
                <button className="danger" disabled={disabled} onClick={() => void run(() => submitItemReview('reject'))}>Từ chối</button>
                <button className="primary" disabled={disabled || blocked || checked.length !== checks.length}
                  onClick={() => void run(() => submitItemReview('approve'))}>Phê duyệt</button>
              </div>
            </>}
            {error && <div role="alert" className="banner error">{error}</div>}
          </ExplainableSection>
        )}
      </div>

      <dialog className="kb-confirm" ref={confirm} aria-labelledby="withdraw-title" onCancel={e => { if (busy) e.preventDefault() }}>
        <h2 id="withdraw-title">Rút mục #{itemId} khỏi phát hành?</h2>
        <p>Các gói chứa mục này sẽ không thể tải về. Số gói chưa thu hồi bị ảnh hưởng là {selected.affected_releases.filter(r => !r.withdrawn).length}.</p>
        <p>{reason}</p>
        {error && <div role="alert" className="banner error">{error}</div>}
        <div className="kb-buttons"><button disabled={busy} onClick={() => confirm.current?.close()}>Hủy</button>
          <button className="danger" disabled={disabled || !approved || !canReview} onClick={() => void run(() => submitItemReview('withdraw'))}>Xác nhận rút</button></div>
      </dialog>
    </div>}
  </>
}
