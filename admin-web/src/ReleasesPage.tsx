import { AlertTriangle, ArrowLeft, Download, ExternalLink, History, PackageCheck, RefreshCw, Search, X } from 'lucide-react'
import { KnowledgeBody } from './KnowledgeBody'
import './releases.css'
import { useEffect, useState, useRef } from 'react'
import { apiRequest, type AdminMeResponse } from './api'

const KIND_LABELS: Record<string, string> = {
  study: 'Tài liệu nghiên cứu',
  purine: 'Hàm lượng purine',
  gi_raw: 'Chỉ số GI gốc',
  gi_reviewed: 'Chỉ số GI đã rà soát',
  rule: 'Quy tắc đánh giá',
  fact: 'Nhận định y khoa',
  chunk: 'Đoạn trích giải thích',
  condition: 'Bệnh lý',
  concept: 'Khái niệm dinh dưỡng',
  policy: 'Nguyên tắc đánh giá',
  review_decision: 'Kết quả rà soát mẫu',
  comorbidity: 'Bệnh đồng mắc',
  assessment_path: 'Hướng đánh giá',
  unsafe_equivalence: 'Cảnh báo dễ nhầm lẫn',
  allergen_dictionary: 'Từ điển dị nguyên',
}

interface EligibleItem {
  item_id: number
  kind: string
  external_id: string
  version: string
  review_id: number
}

interface EligibleExplanation {
  content: string
  rule_id: number
  job_id: number
  review_id: number
  content_hash: string
}

interface ReleaseSummary {
  release_no: number
  schema_version: number
  digest: string
  key_id: string
  effective_at: string
  withdrawn: boolean
  items_count: number
  explanations_count: number
}

export function ReleasesPage({ me }: { me: AdminMeResponse }) {
  const [eligibleItems, setEligibleItems] = useState<EligibleItem[]>([])
  const [eligibleExps, setEligibleExps] = useState<EligibleExplanation[]>([])
  const [releases, setReleases] = useState<ReleaseSummary[]>([])
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [chosen, setChosen] = useState<number[]>([])
  const [jobs, setJobs] = useState<number[]>([])
  const [filter, setFilter] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [recall, setRecall] = useState<number | null>(null)
  const [recallReason, setRecallReason] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const visible = eligibleItems.filter(i =>
    [i.external_id, i.item_id, i.kind, KIND_LABELS[i.kind], i.version].join(' ').toLowerCase().includes(filter.trim().toLowerCase()))
  const selected = new Set(chosen)
  const hiddenCount = chosen.length - visible.filter(i => selected.has(i.item_id)).length
  const missingRule = eligibleExps.some(e => jobs.includes(e.job_id) && !selected.has(e.rule_id))
  const all = visible.length > 0 && visible.every(i => selected.has(i.item_id))
  const roles = new Set(me.roles)
  const canPublish = roles.has('release_publisher') || roles.has('system_admin')

  async function loadAll() {
    const [elgRes, relRes] = await Promise.all([
      apiRequest<{ items: EligibleItem[]; explanations: EligibleExplanation[] }>('/knowledge/eligible'),
      apiRequest<{ items: ReleaseSummary[] }>('/knowledge/releases'),
    ])
    setEligibleItems(elgRes.items)
    setEligibleExps(elgRes.explanations)
    setReleases(relRes.items)
    setChosen(ids => ids.filter(id => elgRes.items.some(i => i.item_id === id)))
    setJobs(ids => ids.filter(id => elgRes.explanations.some(e => e.job_id === id)))
    setLoaded(true)
  }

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

  useEffect(() => {
    void run(loadAll)
  }, [])

  async function publishSelected() {
    if (!reason.trim()) return
    const res = await apiRequest<{ release_no: number; digest: string }>('/knowledge/releases', {
      method: 'POST',
      body: {
        item_ids: chosen,
        explanation_job_ids: jobs,
        reason: reason.trim(),
      },
    })
    setChosen([])
    setJobs([])
    setNotice(`Đã ký và phát hành gói #${res.release_no} (${res.digest.slice(0, 16)}…).`)
    setReason('')
    await loadAll()
  }

  async function withdrawRelease(releaseNo: number) {
    if (!recallReason.trim()) return
    await apiRequest(`/knowledge/releases/${releaseNo}/withdraw`, {
      method: 'POST',
      body: { reason: recallReason.trim() },
    })
    setNotice(`Đã thu hồi gói #${releaseNo}.`)
    dialog.current?.close()
    await loadAll()
  }

  return (
    <>
      <header className="release-head">
        <div>
          <h1>Phát hành gói tri thức</h1>
          <span className="muted">
            Chọn nội dung đã duyệt để phân phối cho ứng dụng di động.
          </span>
        </div>
        <button type="button" disabled={busy} onClick={() => void run(loadAll)}>
          <RefreshCw size={16}/> Làm mới
        </button>
      </header>

      {notice && (
        <div role="status" className="banner">
          {notice}
        </div>
      )}
      {error && !recall && (
        <div role="alert" className="banner error">
          {error}
        </div>
      )}

      {!loaded && busy && <p role="status">Đang tải dữ liệu…</p>}
      {loaded && <>
      <div className="release-layout">
      <section className="card release-card">
        <div className="row">
          <h2>{canPublish ? 'Chọn nội dung' : 'Nội dung đủ điều kiện'}</h2>
          <span className="pill active">{eligibleItems.length} mục · {eligibleExps.length} giải thích</span>
        </div>
        {eligibleItems.length > 0 ? <>
          <div className="release-tools">
            <label className="release-search"><Search size={17}/><input type="search" aria-label="Tìm mục tri thức" placeholder="Tìm mã, loại, phiên bản…"
              value={filter} onChange={e => setFilter(e.target.value)} /></label>
            {canPublish && <button disabled={busy || !(chosen.length + jobs.length)}
              onClick={() => { setChosen([]); setJobs([]) }}>Bỏ chọn tất cả</button>}
          </div>
          <div className="scroll release-grid">
            <table aria-label="Mục đủ điều kiện">
              <thead><tr>
                {canPublish && <th><label className="release-check"><input type="checkbox" ref={el => { if (el) el.indeterminate = !all && visible.some(i => selected.has(i.item_id)) }} aria-label="Chọn tất cả kết quả đang hiển thị"
                  disabled={busy || !visible.length} checked={all}
                  onChange={() => {
                    const ids = new Set(visible.map(i => i.item_id))
                    setChosen(all ? chosen.filter(id => !ids.has(id)) : [...new Set([...chosen, ...ids])])
                  }}/></label></th>}
                <th>Mã số</th><th>Mã tri thức</th><th>Loại</th><th>Phiên bản</th><th>Chi tiết</th>
              </tr></thead>
              <tbody>{visible.map(i => <tr key={i.item_id} className={selected.has(i.item_id) ? 'selected' : ''}>
                {canPublish && <td><label className="release-check"><input type="checkbox" aria-label={`Chọn mục ${i.item_id}`} disabled={busy}
                  checked={selected.has(i.item_id)} onChange={e => setChosen(e.target.checked ?
                    [...chosen, i.item_id] : chosen.filter(id => id !== i.item_id))}/></label></td>}
                <td>{i.item_id}</td><td>{i.external_id}</td><td>{KIND_LABELS[i.kind] ?? i.kind}</td><td>{i.version}</td>
                <td><a href={`#/knowledge/${i.item_id}`} target="_blank" rel="noopener">Xem mục <ExternalLink size={14}/></a></td>
              </tr>)}</tbody>
            </table>
            {!visible.length && <p className="empty">Không tìm thấy mục phù hợp.</p>}
          </div>
        </> : <p className="empty">Chưa có mục đủ điều kiện. Hãy kiểm tra các mục đã duyệt.</p>}
        {eligibleExps.length > 0 && <details><summary>Bản giải thích ({eligibleExps.length})</summary>
          {eligibleExps.map(e => <label className="inline" key={e.job_id}>
            {canPublish && <input type="checkbox" disabled={busy} checked={jobs.includes(e.job_id)}
              onChange={ev => setJobs(ev.target.checked ? [...jobs, e.job_id] : jobs.filter(id => id !== e.job_id))}/>}
            #{e.job_id} · Quy tắc #{e.rule_id} · {e.content}
          </label>)}
        </details>}
      </section>
      {canPublish && <section className="card release-card release-sign">
        <h2><PackageCheck size={20}/> Gói sắp phát hành</h2>
        <div className="release-summary" aria-live="polite">
          <div>Mục tri thức <strong>{chosen.length} / {eligibleItems.length}</strong></div>
          <div>Bản giải thích <strong>{jobs.length} / {eligibleExps.length}</strong></div>
        </div>
        {hiddenCount > 0 && <p role="status">Có {hiddenCount} mục đã chọn ngoài bộ lọc. <button className="link" onClick={() => setFilter('')}>Xóa bộ lọc</button></p>}
        {missingRule && <p role="alert">Hãy chọn cả quy tắc của mỗi bản giải thích.</p>}
        <label>Lý do phát hành (bắt buộc)
          <textarea rows={3} placeholder="Mô tả nội dung cập nhật…" required
            value={reason} disabled={busy} onChange={e => setReason(e.target.value)}/>
        </label>
        <button className="primary" disabled={busy || !reason.trim() || !chosen.length || missingRule}
          onClick={() => void run(publishSelected)}>Ký & phát hành gói</button>
      </section>}
      </div>
      <section className="card release-card release-history">
        <h2><History size={20}/> Lịch sử phát hành ({releases.length})</h2>
        {!releases.length ? <p className="empty">Chưa có gói tri thức nào được phát hành.</p> :
          <div className="scroll"><table><thead><tr>
            <th>Gói</th><th>Hiệu lực từ</th><th>Tri thức</th><th>Giải thích</th><th>Trạng thái</th><th>Thao tác</th>
          </tr></thead><tbody>{releases.map(r => <tr key={r.release_no}>
            <td><strong>#{r.release_no}</strong></td><td>{date(r.effective_at)}</td>
            <td data-label="Mục tri thức">{r.items_count}</td><td data-label="Bản giải thích">{r.explanations_count}</td>
            <td><ReleaseStatus release={r}/></td>
            <td><div className="actions">
              <a href={`#/releases/${r.release_no}`}>Xem chi tiết</a>
              {canPublish && !r.withdrawn && <button className="danger" disabled={busy}
                onClick={() => { setError(''); setRecall(r.release_no); setRecallReason(''); dialog.current?.showModal() }}>Thu hồi</button>}
            </div></td>
          </tr>)}</tbody></table></div>}
      </section>
      <dialog className="release-dialog" ref={dialog} aria-labelledby="recall-title" aria-describedby="recall-impact"
        onCancel={e => { if (busy) e.preventDefault() }} onClose={() => { setRecall(null); setError('') }}>
        <form onSubmit={e => { e.preventDefault(); if (recall && !busy && recallReason.trim()) void run(() => withdrawRelease(recall)) }}>
          <div className="recall-top">
            <span><AlertTriangle size={22}/></span>
            <h2 id="recall-title">Thu hồi gói #{recall}?</h2>
            <button type="button" aria-label="Đóng" disabled={busy} onClick={() => dialog.current?.close()}><X size={20}/></button>
          </div>
          <p id="recall-impact">Sau khi thu hồi, thiết bị sẽ không thể tải gói này. Bạn vẫn có thể xem nội dung trong lịch sử phát hành.</p>
          <label>Lý do thu hồi (bắt buộc)
            <textarea required autoFocus rows={4} placeholder="Nhập lý do để lưu vào lịch sử…"
              value={recallReason} disabled={busy} onChange={e => setRecallReason(e.target.value)}/>
          </label>
          {error && <div role="alert" className="banner error">{error}</div>}
          <footer>
            <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>Hủy</button>
            <button className="danger" disabled={busy || !recallReason.trim() || !recall}>
              {busy ? 'Đang thu hồi…' : 'Xác nhận thu hồi'}
            </button>
          </footer>
        </form>
      </dialog>
      </>}
    </>
  )
}

const date = (value: string) => new Date(value).toLocaleString('vi-VN')

function ReleaseStatus({ release }: { release: Pick<ReleaseSummary, 'withdrawn' | 'effective_at'> }) {
  const future = Date.parse(release.effective_at) > Date.now()
  return <span className={`pill ${release.withdrawn ? 'revoked' : future ? 'pending' : 'active'}`}>
    {release.withdrawn ? 'Đã thu hồi' : future ? 'Chờ hiệu lực' : 'Đã phát hành'}
  </span>
}

interface ReleaseDetail extends Omit<ReleaseSummary, 'items_count' | 'explanations_count'> {
  publisher: string | null
  reason: string | null
  withdrawn_at: string | null
  withdrawn_by: string | null
  withdrawal_reason: string | null
  current: boolean
  signature: string
  items: {item_id: number; external_id: string; kind: string; version: string; body: Record<string, unknown>; withdrawn_at: string | null}[]
  explanations: {job_id: number; content: string}[]
}

export function ReleaseDetailPage({id}: {id: string}) {
  const [data, setData] = useState<ReleaseDetail>()
  const [error, setError] = useState('')
  useEffect(() => {
    window.scrollTo(0, 0)
    apiRequest<ReleaseDetail>(`/knowledge/releases/${id}`).then(setData).catch(e => setError(e.message))
  }, [id])
  return <>
    <header className="release-head"><div><a href="#/releases"><ArrowLeft size={16}/> Lịch sử phát hành</a><h1>Gói tri thức #{id}</h1></div>
      {data && !data.withdrawn && <a className="release-download" download={`goi-tri-thuc-${id}.json`}
        href={`/v1/knowledge/releases/${id}/package.bin`}><Download size={16}/> Tải gói JSON</a>}
    </header>
    {error ? <p role="alert" className="banner error">{error}</p> : !data ? <p role="status">Đang tải gói…</p> : <>
      <section className="card release-card">
        <div className="row"><h2>Thông tin phát hành</h2>
          {data.current && !data.withdrawn ? <span className="pill active">Đang hiệu lực</span> : <ReleaseStatus release={data}/>}
        </div>
        <dl className="release-facts">
          <div><dt>Hiệu lực từ</dt><dd>{date(data.effective_at)}</dd></div>
          <div><dt>Người phát hành</dt><dd>{data.publisher || 'Chưa ghi nhận'}</dd></div>
          <div><dt>Lý do phát hành</dt><dd>{data.reason || 'Chưa ghi nhận'}</dd></div>
        </dl>
        {data.withdrawn && <div className="banner error">{data.withdrawn_at ?
          <>Đã thu hồi lúc {date(data.withdrawn_at)} · Người thu hồi: {data.withdrawn_by || '—'}<br/>{data.withdrawal_reason}</> :
          'Gói ngừng phân phối vì có mục tri thức đã bị rút.'}</div>}
        <details><summary>Chữ ký và thông tin kỹ thuật</summary>
          <dl><dt>Phiên bản cấu trúc</dt><dd>{data.schema_version}</dd><dt>Mã khóa</dt><dd>{data.key_id}</dd>
            <dt>SHA-256</dt><dd><code>{data.digest}</code></dd><dt>Chữ ký Ed25519 (Base64)</dt><dd><code>{data.signature}</code></dd></dl>
        </details>
      </section>
      <section className="card release-card"><h2>Mục tri thức ({data.items.length})</h2>
        {data.items.map(i => <details key={i.item_id}>
          <summary>#{i.item_id} · {String(i.body?.label_vi || i.body?.statement_vi || i.external_id)} · {KIND_LABELS[i.kind] ?? i.kind} · Phiên bản {i.version}{i.withdrawn_at && ' · Đã rút'}</summary>
          <KnowledgeBody body={i.body} title="Nội dung trong gói"/>
          <a href={`#/knowledge/${i.item_id}`}>Xem nguồn và lịch sử duyệt</a>
        </details>)}
      </section>
      <section className="card release-card"><h2>Bản giải thích ({data.explanations.length})</h2>
        {data.explanations.map(e => <p key={e.job_id}><strong>#{e.job_id}</strong> · {e.content}</p>)}
        {!data.explanations.length && <p className="muted">Gói này không có bản giải thích.</p>}
      </section>
    </>}
  </>
}
