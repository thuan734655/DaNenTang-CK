import { useEffect, useState, type FormEvent } from 'react'
import {
  ArrowRight, Box, CheckCircle2, ChevronLeft, ChevronRight, Database, FileClock,
  Layers, RefreshCw, Search, ShieldAlert, TriangleAlert,
} from 'lucide-react'
import { ApiError, apiRequest, type AdminMeResponse, type AuditEventRecord } from './api'
import type { components } from './api.generated'

type Dashboard = components['schemas']['Dashboard']
type AuditPage = components['schemas']['AuditPage']

function loadError(path: string, error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 422 && path.startsWith('/audit?')) {
      return 'Kiểm tra lại bộ lọc và khoảng thời gian.'
    }
    if (error.status === 403) return 'Bạn không có quyền truy cập nội dung này.'
  }
  return 'Không thể tải dữ liệu. Vui lòng thử lại.'
}

function useData<T>(path: string) {
  const [revision, setRevision] = useState(0)
  const [state, setState] = useState<{ data?: T; error?: string; time?: Date }>({})

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setState({})
    apiRequest<T>(path, { signal })
      .then((data) => {
        if (!signal.aborted) setState({ data, time: new Date() })
      })
      .catch((error) => {
        if (!signal.aborted) setState({ error: loadError(path, error) })
      })
    return () => controller.abort()
  }, [path, revision])

  return { ...state, refresh: () => setRevision((n) => n + 1) }
}

function Feedback({ error, retry }: { error?: string; retry: () => void }) {
  if (!error) return <section className="card" role="status">Đang tải dữ liệu…</section>
  return (
    <div className="banner error" role="status">
      <span>{error}</span>
      <button type="button" onClick={retry}>Thử lại</button>
    </div>
  )
}

const outcomes = {
  accepted: 'Đã tiếp nhận',
  succeeded: 'Thành công',
  denied: 'Từ chối',
  failed: 'Thất bại',
}
const actions: Record<string, string> = {
  'admin.read_dashboard': 'Xem trang tổng quan',
  'auth.admin_login': 'Đăng nhập quản trị',
  'auth.admin_logout': 'Đăng xuất quản trị',
  'auth.admin_reauth': 'Xác thực lại phiên làm việc',
  'auth.csrf_check': 'Kiểm tra bảo mật phiên',
  'auth.read_me': 'Xem thông tin tài khoản hiện tại',
  'auth.reauth_check': 'Kiểm tra yêu cầu xác thực lại',
  'auth.session_check': 'Kiểm tra phiên đăng nhập',
  'audit.read_events': 'Xem nhật ký quản trị',
  'catalog.read_products': 'Xem danh sách sản phẩm',
  'catalog.write_products': 'Chỉnh sửa thông tin sản phẩm',
  'catalog.create_product': 'Tạo sản phẩm mới',
  'catalog.create_label_draft': 'Tạo bản nháp nhãn sản phẩm',
  'catalog.review_label': 'Kiểm duyệt nhãn sản phẩm',
  'catalog.publish_label': 'Công bố nhãn sản phẩm',
  'catalog.request_verification': 'Yêu cầu xác minh nhãn sản phẩm',
  'catalog.withdraw_product': 'Thu hồi sản phẩm',
  'catalog.discard_label': 'Hủy bản nháp nhãn sản phẩm',
  'dataset.list': 'Xem danh sách bộ dữ liệu',
  'dataset.read': 'Xem chi tiết bộ dữ liệu',
  'dataset.upload': 'Tải lên bộ dữ liệu bệnh lý',
  'dataset.import': 'Nhập bộ dữ liệu vào hệ thống',
  'dataset.validate': 'Kiểm tra hợp lệ bộ dữ liệu',
  'device.list_devices': 'Xem danh sách thiết bị',
  'knowledge.list': 'Xem danh sách tri thức',
  'knowledge.read': 'Xem chi tiết mục tri thức',
  'knowledge.review': 'Kiểm duyệt mục tri thức',
  'knowledge.approve': 'Phê duyệt mục tri thức',
  'knowledge.reject': 'Từ chối mục tri thức',
  'knowledge.withdraw': 'Rút mục tri thức',
  'knowledge.list_explanations': 'Xem bản nháp lời giải thích',
  'knowledge.review_explanation': 'Duyệt lời giải thích cho người dùng',
  'knowledge.list_sources': 'Xem nguồn tham chiếu',
  'knowledge.eligible': 'Xem mục đủ điều kiện phát hành',
  'knowledge.list_releases': 'Xem lịch sử gói phát hành',
  'knowledge.release_detail': 'Xem chi tiết gói phát hành',
  'knowledge.release_publish': 'Ký và phát hành gói tri thức',
  'knowledge.release_withdraw': 'Thu hồi gói phát hành',
  'rag.list_jobs': 'Xem tiến trình soạn giải thích',
  'rag.read_job': 'Xem chi tiết tiến trình giải thích',
  'rag.create_job': 'Tạo tiến trình soạn giải thích AI',
  'rag.run_job': 'Chạy tiến trình soạn giải thích AI',
  'rag.retry_job': 'Thử lại tiến trình giải thích',
  'role.list_roles': 'Xem danh sách vai trò',
  'role.update_staff_roles': 'Cập nhật vai trò nhân viên',
  'user.list_users': 'Xem danh sách tài khoản',
  'user.read_user': 'Xem chi tiết tài khoản',
  'user.create_user': 'Tạo tài khoản mới',
  'user.update_user': 'Cập nhật thông tin tài khoản',
  'user.disable_user': 'Khóa tài khoản',
  'user.enable_user': 'Mở khóa tài khoản',
  'user.reset_password': 'Đặt lại mật khẩu tài khoản',
  'user.logout_sessions': 'Đăng xuất các phiên của tài khoản',
  'sync.device_register': 'Đăng ký thiết bị đồng bộ',
  'sync.device_revoke': 'Thu hồi quyền thiết bị',
  'sync.pairing_create': 'Tạo mã ghép nối thiết bị',
  'sync.pairing_confirm': 'Xác nhận ghép nối thiết bị',
  'sync.submit': 'Đồng bộ dữ liệu thiết bị',
}

const actionByLabel = Object.fromEntries(
  Object.entries(actions).map(([code, label]) => [label.toLowerCase(), code]),
)

const resourceTypes: Record<string, string> = {
  audit: 'Nhật ký quản trị',
  dataset: 'Bộ dữ liệu',
  device: 'Thiết bị',
  explanation: 'Lời giải thích',
  knowledge_item: 'Mục tri thức',
  label: 'Nhãn sản phẩm',
  product: 'Sản phẩm',
  rag_job: 'Tiến trình giải thích',
  release: 'Gói phát hành',
  role: 'Vai trò',
  session: 'Phiên đăng nhập',
  user: 'Tài khoản',
}

const knownActors: Record<string, { name: string; role: string }> = {
  '10000000-0000-4000-8000-000000000001': { name: 'family-dev-001', role: 'Tài khoản gia đình' },
  '20000000-0000-4000-8000-000000000001': { name: 'admin-dev', role: 'Quản trị viên hệ thống' },
  '20000000-0000-4000-8000-000000000002': { name: 'catalog-editor-001', role: 'Biên tập viên sản phẩm' },
  '20000000-0000-4000-8000-000000000003': { name: 'catalog-reviewer-001', role: 'Kiểm duyệt viên sản phẩm' },
  '20000000-0000-4000-8000-000000000004': { name: 'account-operator-001', role: 'Quản lý tài khoản' },
  '20000000-0000-4000-8000-000000000005': { name: 'clinical-reviewer-001', role: 'Chuyên gia lâm sàng' },
  '20000000-0000-4000-8000-000000000006': { name: 'auditor-001', role: 'Kiểm toán viên' },
}

const actorIdsByName = Object.fromEntries(
  Object.entries(knownActors).map(([id, info]) => [info.name.toLowerCase(), id]),
)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const reasonCodes: Record<string, string> = {
  ok: 'Hợp lệ',
  login_ok: 'Đăng nhập thành công (login_ok)',
  logout_ok: 'Đăng xuất thành công (logout_ok)',
  list_ok: 'Truy xuất danh sách thành công (list_ok)',
  read_ok: 'Đọc dữ liệu thành công (read_ok)',
  create_ok: 'Tạo mới thành công (create_ok)',
  update_ok: 'Cập nhật thành công (update_ok)',
  review_ok: 'Kiểm duyệt thành công (review_ok)',
  insufficient_role: 'Không đủ quyền truy cập (insufficient_role)',
  unauthenticated: 'Chưa đăng nhập (unauthenticated)',
  reauth_required: 'Cần xác thực lại (reauth_required)',
  invalid_csrf: 'Phiên bảo mật không hợp lệ (invalid_csrf)',
  not_found: 'Không tìm thấy dữ liệu (not_found)',
  forbidden: 'Bị từ chối truy cập (forbidden)',
  validation_error: 'Dữ liệu đầu vào không hợp lệ',
}

function resolveActor(subject: string, me?: AdminMeResponse) {
  const known = knownActors[subject]
  if (known) return known
  if (me && subject === me.actor_id) return { name: me.username, role: 'Tài khoản đang đăng nhập' }
  return null
}

function formatActorShort(subject: string, me?: AdminMeResponse) {
  const resolved = resolveActor(subject, me)
  if (resolved) return resolved
  if (subject === 'anonymous') return { name: 'Chưa đăng nhập', role: '' }
  if (UUID_RE.test(subject)) return { name: `Tài khoản …${subject.slice(-6)}`, role: '' }
  return { name: subject, role: '' }
}

function formatActorFull(subject: string, me?: AdminMeResponse) {
  const resolved = resolveActor(subject, me)
  if (resolved) return `${resolved.name} — ${resolved.role} (${subject})`
  if (subject === 'anonymous') return 'Chưa đăng nhập (anonymous)'
  return subject
}

function formatIssuer(issuer: string) {
  const match = issuer.match(/\/realms\/([^/]+)$/)
  if (match) return `Cổng đăng nhập (${match[1]})`
  return issuer
}

function formatAction(action: string) {
  return actions[action] ?? action
}

function formatResource(type: string, id: string) {
  const label = resourceTypes[type] ?? type
  if (!id) return label
  if (id === 'all') return `${label} · Tất cả`
  if (/^\d+$/.test(id)) return `${label} #${id}`
  return `${label} · ${id}`
}

function formatReason(code: string) {
  if (reasonCodes[code]) return reasonCodes[code]
  if (code.endsWith('_ok')) return `Hoàn tất hợp lệ (${code})`
  return code
}

function Events({ items, me }: { items: AuditEventRecord[]; me?: AdminMeResponse }) {
  const [detail, setDetail] = useState<AuditEventRecord>()
  if (!items.length) return <p className="empty">Không có sự kiện phù hợp.</p>
  return (
    <>
      <div className="scroll" tabIndex={0}>
        <table className="audit-table">
          <thead>
            <tr>
              <th>Thời gian</th>
              <th>Người thực hiện</th>
              <th>Hành động</th>
              <th>Đối tượng</th>
              <th>Kết quả</th>
              <th>Chi tiết</th>
            </tr>
          </thead>
          <tbody>
            {items.map((event, i) => {
              const actor = formatActorShort(event.actor_subject, me)
              return (
                <tr key={event.request_id + '-' + i}>
                  <td>{new Date(event.occurred_at).toLocaleString('vi-VN')}</td>
                  <td title={actor.role ? `${actor.name} · ${actor.role} (${event.actor_subject})` : event.actor_subject}>
                    <span>{actor.name}</span>
                    {actor.role && <span className="muted" style={{ display: 'block', fontSize: 12 }}>{actor.role}</span>}
                  </td>
                  <td title={event.action}>{formatAction(event.action)}</td>
                  <td title={`${event.resource_type} / ${event.resource_id}`}>{formatResource(event.resource_type, event.resource_id)}</td>
                  <td><span className={'pill ' + event.outcome}>{outcomes[event.outcome]}</span></td>
                  <td>
                    <button type="button" className="link" onClick={() => setDetail(event)}>
                      Xem <ChevronRight />
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {detail && (
        <dialog
          aria-label="Chi tiết sự kiện"
          ref={(el) => { if (el && !el.open) el.showModal() }}
          onClose={() => setDetail(undefined)}
        >
          <h2>Chi tiết sự kiện</h2>
          <dl>
            {Object.entries({
              'Mã yêu cầu': detail.request_id,
              'Thời gian': new Date(detail.occurred_at).toLocaleString('vi-VN'),
              'Người thực hiện': formatActorFull(detail.actor_subject, me),
              'Hệ thống xác thực': formatIssuer(detail.actor_issuer),
              'Hành động': actions[detail.action] ? `${actions[detail.action]} (${detail.action})` : detail.action,
              'Đối tượng': formatResource(detail.resource_type, detail.resource_id),
              'Kết quả': outcomes[detail.outcome],
              'Lý do': formatReason(detail.reason_code),
            }).map(([label, value]) => (
              <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
          <form method="dialog"><button>Đóng</button></form>
        </dialog>
      )}
    </>
  )
}

function CatalogStats({ catalog }: { catalog: NonNullable<Dashboard['catalog']> }) {
  const stats = [
    ['Đã công bố', catalog.published, '#108365'],
    ['Bản nháp', catalog.draft, '#6b81d3'],
    ['Cần xác minh', catalog.verification, '#eea835'],
    ['Đã thu hồi', catalog.withdrawn, '#ca5b55'],
  ] as const
  let sum = 0
  const stops = stats.map(([, count, color]) => {
    const from = sum
    sum += 100 * count / (catalog.total || 1)
    return color + ' ' + from + '% ' + sum + '%'
  })
  return (
    <section className="card">
      <h2>Trạng thái sản phẩm</h2>
      <div className="chart">
        <div className="ring" style={{ background: catalog.total ? 'conic-gradient(' + stops.join(',') + ')' : '#e8ecec' }}>
          <div><strong className="stat">{catalog.total}</strong>SKU</div>
        </div>
        <div className="legend">
          {stats.map(([label, count, color]) => (
            <div key={label}><i style={{ background: color }} />{label}<b>{count}</b></div>
          ))}
        </div>
      </div>
    </section>
  )
}

export function Overview({ me }: { me: AdminMeResponse }) {
  const { data, error, time, refresh } = useData<Dashboard>('/dashboard')
  const { catalog, dataset, rag, release, recent } = data ?? {}
  return (
    <>
      <header>
        <div>
          <h1>Tổng quan</h1>
          <span className="muted">
            {time ? 'Cập nhật lúc ' + time.toLocaleTimeString('vi-VN') : 'Dữ liệu vận hành'}
            {me.reauthenticated_at && ' · Xác thực lại gần nhất ' + new Date(me.reauthenticated_at).toLocaleString('vi-VN')}
          </span>
        </div>
        <button type="button" onClick={refresh}><RefreshCw />Làm mới</button>
      </header>
      {!data && <Feedback error={error} retry={refresh} />}
      {data && !Object.keys(data).length && (
        <section className="card">Chưa có số liệu cho vai trò của bạn.</section>
      )}
      {catalog && (
        <div className="tiles catalog-tiles">
          {[
            { name: 'Tổng số SKU', count: catalog.total, Icon: Box },
            { name: 'Đã công bố', count: catalog.published, Icon: CheckCircle2 },
            { name: 'Bản nháp', count: catalog.draft, Icon: FileClock },
            { name: 'Cần xác minh', count: catalog.verification, Icon: ShieldAlert },
          ].map(({ name, count, Icon }) => (
            <section key={name}>
              <span className="icon"><Icon /></span>
              <div>{name}<strong className="stat">{count}</strong></div>
            </section>
          ))}
        </div>
      )}
      {(catalog || dataset || rag || release) && (
        <div className="panels">
          {catalog && <CatalogStats catalog={catalog} />}
          {(dataset || rag || release) && (
            <section className="card">
              <h2>Dữ liệu và tri thức</h2>
              {dataset && (
                <>
                  <p><Database />Chờ duyệt nội dung<b>{dataset.pending_review}</b></p>
                  <p><FileClock />Lô đã kiểm tra, chờ nhập<b>{dataset.pending_import}</b></p>
                  <p><TriangleAlert />Lô nhập không hợp lệ<b>{dataset.invalid}</b></p>
                </>
              )}
              {rag && <p><ShieldAlert />Tác vụ RAG thất bại<b>{rag.failed}</b></p>}
              {release && (
                <p><Layers />Gói hiện hành<b>{release.current_version == null ? 'Chưa phát hành' : 'v' + release.current_version}</b></p>
              )}
            </section>
          )}
        </div>
      )}
      {recent && (
        <section className="card">
          <div className="row">
            <h2>Hoạt động gần đây</h2>
            <a className="audit-link" href="#/audit">Xem tất cả <ArrowRight /></a>
          </div>
          <Events items={recent} me={me} />
        </section>
      )}
    </>
  )
}

export function AuditLog({ me }: { me: AdminMeResponse }) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const { data, error, refresh } = useData<AuditPage>('/audit?limit=10&page=' + page + '&' + query)

  function search(filters: string) {
    setPage(1)
    setQuery(filters)
    refresh()
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const args = new URLSearchParams()
    new FormData(event.currentTarget).forEach((raw, key) => {
      let value = String(raw).trim()
      if (!value) return
      if (key === 'actor') {
        if (me && value.toLowerCase() === me.username.toLowerCase()) value = me.actor_id
        else value = actorIdsByName[value.toLowerCase()] ?? value
      }
      if (key === 'action') value = actionByLabel[value.toLowerCase()] ?? value
      args.set(key, key === 'start' || key === 'end' ? new Date(value).toISOString() : value)
    })
    search(args.toString())
  }

  return (
    <>
      <header>
        <div>
          <h1>Nhật ký quản trị</h1>
          <span className="muted">Theo dõi lịch sử thao tác và hoạt động quản trị trên hệ thống</span>
        </div>
        <button type="button" onClick={refresh}><RefreshCw />Làm mới</button>
      </header>
      <section className="card">
        <form className="filters audit-filters" onSubmit={submit} onReset={() => search('')}>
          <label>Người thực hiện<input name="actor" list="audit-actor-list" placeholder="Ví dụ: admin-dev, auditor-001…" /></label>
          <datalist id="audit-actor-list">
            {Object.values(knownActors).map(info => <option key={info.name} value={info.name} label={info.role} />)}
          </datalist>
          <label>Hành động<input name="action" list="audit-action-list" placeholder="Ví dụ: duyệt tri thức, đăng nhập…" /></label>
          <datalist id="audit-action-list">
            {Object.values(actions).map(label => <option key={label} value={label} />)}
          </datalist>
          <label>Đối tượng<input name="resource" placeholder="Ví dụ: tài khoản, tri thức, sản phẩm…" /></label>
          <label>Từ thời điểm<input type="datetime-local" name="start" /></label>
          <label>Đến trước<input type="datetime-local" name="end" /></label>
          <label>
            Kết quả
            <select name="outcome">
              <option value="">Tất cả</option>
              {Object.entries(outcomes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <div className="row">
            <button type="reset">Xóa bộ lọc</button>
            <button type="submit" className="primary"><Search />Tìm kiếm</button>
          </div>
        </form>
      </section>
      {!data ? <Feedback error={error} retry={refresh} /> : (
        <section className="card">
          <Events items={data.items} me={me} />
          <footer className="row audit-pages">
            <button disabled={page === 1} onClick={() => setPage(page - 1)}><ChevronLeft />Trước</button>
            Trang {page}
            <button disabled={!data.has_more} onClick={() => setPage(page + 1)}>Sau<ChevronRight /></button>
          </footer>
        </section>
      )}
    </>
  )
}
