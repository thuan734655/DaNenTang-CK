import { useEffect, useState, type FormEvent } from 'react'
import {
  KeyRound,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Smartphone,
  Unlock,
  UserCheck,
  UserX,
} from 'lucide-react'
import {
  ApiError,
  apiRequest,
  login,
  newRequestId,
  type AdminMeResponse,
  type AdminUserDevicesResponse,
  type AdminUserItem,
  type AdminUserListResponse,
  type AdminUserMutationResponse,
  type LogoutSessionsResponse,
  type ResetPasswordResponse,
} from '../../api'

const ROLE_LABELS: Record<string, string> = {
  family_user: 'Tài khoản gia đình',
  system_admin: 'Quản trị hệ thống',
  catalog_editor: 'Biên tập catalog',
  catalog_reviewer: 'Duyệt catalog',
  dataset_editor: 'Biên tập dataset',
  knowledge_reviewer: 'Duyệt tri thức',
  clinical_reviewer: 'Duyệt lâm sàng',
  release_publisher: 'Phát hành gói',
  account_operator: 'Vận hành tài khoản',
  auditor: 'Kiểm toán nhật ký',
}

const DEVICE_STATE_LABELS: Record<string, { label: string; cls: string }> = {
  trusted: { label: 'Tin cậy (trusted)', cls: 'trusted' },
  pending: { label: 'Chờ ghép (pending)', cls: 'pending' },
  revoked: { label: 'Đã thu hồi (revoked)', cls: 'revoked' },
}

interface PendingRetry {
  label: string
  requestId: string
  run: () => Promise<void>
}

export function UsersPage({ me }: { me: AdminMeResponse }) {
  const isSystemAdmin = me.roles.includes('system_admin')

  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all')
  const [typeFilter, setTypeFilter] = useState<'all' | 'family' | 'staff'>(
    isSystemAdmin ? 'all' : 'family',
  )
  const [cursor, setCursor] = useState<string | null>(null)
  const [cursorHistory, setCursorHistory] = useState<string[]>([])
  const [listData, setListData] = useState<AdminUserListResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  const [selectedUser, setSelectedUser] = useState<AdminUserItem | null>(null)
  const [devices, setDevices] = useState<AdminUserDevicesResponse | null>(null)
  const [devicesLoading, setDevicesLoading] = useState(false)
  const [devicesError, setDevicesError] = useState<string | null>(null)

  const [editEmail, setEditEmail] = useState('')
  const [editFirstName, setEditFirstName] = useState('')
  const [editLastName, setEditLastName] = useState('')
  const [editEmailVerified, setEditEmailVerified] = useState(false)
  const [actionReason, setActionReason] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [needReauth, setNeedReauth] = useState(false)
  const [pendingRetry, setPendingRetry] = useState<PendingRetry | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [newUsername, setNewUsername] = useState('')
  const [newEmail, setNewEmail] = useState('')
  const [newFirstName, setNewFirstName] = useState('')
  const [newLastName, setNewLastName] = useState('')
  const [newInvite, setNewInvite] = useState(true)
  const [newTempPass, setNewTempPass] = useState('')
  const [newAccountKind, setNewAccountKind] = useState<'family' | 'staff'>('family')
  const [newStaffRoles, setNewStaffRoles] = useState<string[]>(['catalog_editor'])
  const [createError, setCreateError] = useState<string | null>(null)
  const [createNeedReauth, setCreateNeedReauth] = useState(false)
  const [createRetryReqId, setCreateRetryReqId] = useState<string | null>(null)
  const [createBusy, setCreateBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    const params = new URLSearchParams()
    params.set('limit', '20')
    if (appliedQuery.trim()) params.set('q', appliedQuery.trim())
    if (statusFilter === 'enabled') params.set('enabled', 'true')
    if (statusFilter === 'disabled') params.set('enabled', 'false')
    if (isSystemAdmin && typeFilter !== 'all') params.set('account_type', typeFilter)
    if (cursor) params.set('cursor', cursor)

    apiRequest<AdminUserListResponse>(`/users?${params.toString()}`, {
      signal: controller.signal,
    })
      .then((res) => {
        setListData(res)
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError((err as Error).message)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [appliedQuery, statusFilter, typeFilter, cursor, isSystemAdmin, reloadTick])

  function openUserDetail(user: AdminUserItem) {
    setSelectedUser(user)
    setEditEmail(user.email ?? '')
    setEditFirstName(user.first_name ?? '')
    setEditLastName(user.last_name ?? '')
    setEditEmailVerified(user.email_verified)
    setActionReason('')
    setDetailError(null)
    setNeedReauth(false)
    setPendingRetry(null)
    loadDevices(user.user_id)
  }

  function loadDevices(userId: string) {
    setDevices(null)
    setDevicesError(null)
    setDevicesLoading(true)
    apiRequest<AdminUserDevicesResponse>(`/users/${encodeURIComponent(userId)}/devices`)
      .then((res) => setDevices(res))
      .catch((err) => setDevicesError((err as Error).message))
      .finally(() => setDevicesLoading(false))
  }

  function handleSearchSubmit(e: FormEvent) {
    e.preventDefault()
    setCursor(null)
    setCursorHistory([])
    setAppliedQuery(query)
  }

  async function runMutationWithRetry(
    label: string,
    exec: (requestId: string) => Promise<void>,
    reqId = newRequestId(),
  ) {
    setActionBusy(true)
    setDetailError(null)
    setNeedReauth(false)
    setPendingRetry(null)
    try {
      await exec(reqId)
      setReloadTick((n) => n + 1)
    } catch (err) {
      const apiErr = err as ApiError
      if (apiErr.status === 403 && apiErr.reasonCode === 'reauth_required') {
        setNeedReauth(true)
      }
      if (apiErr.status === 504 || apiErr.code === 'EXTERNAL_TIMEOUT') {
        setPendingRetry({
          label,
          requestId: reqId,
          run: () => runMutationWithRetry(label, exec, reqId),
        })
      }
      setDetailError(apiErr.message)
    } finally {
      setActionBusy(false)
    }
  }

  async function handleSaveUser(e: FormEvent) {
    e.preventDefault()
    if (!selectedUser) return
    const target = selectedUser
    await runMutationWithRetry('Cập nhật tài khoản', async (requestId) => {
      const res = await apiRequest<AdminUserMutationResponse>(
        `/users/${encodeURIComponent(target.user_id)}`,
        {
          method: 'PATCH',
          requestId,
          body: {
            email: editEmail.trim() || null,
            first_name: editFirstName.trim(),
            last_name: editLastName.trim(),
            email_verified: editEmailVerified,
            expected_version: target.state_version,
            reason: actionReason.trim(),
          },
        },
      )
      setSelectedUser(res.user)
      setNotice(
        res.reconciled
          ? `Đã đối soát cập nhật tài khoản ${res.user.username} (mã ${res.request_id}).`
          : `Đã cập nhật tài khoản ${res.user.username}.`,
      )
    })
  }

  async function handleToggleEnabled(enable: boolean) {
    if (!selectedUser) return
    const target = selectedUser
    const endpoint = enable ? 'enable' : 'disable'
    const label = enable ? 'Mở khóa tài khoản' : 'Khóa tài khoản'
    await runMutationWithRetry(label, async (requestId) => {
      const res = await apiRequest<AdminUserMutationResponse>(
        `/users/${encodeURIComponent(target.user_id)}/${endpoint}`,
        {
          method: 'POST',
          requestId,
          body: {
            expected_version: target.state_version,
            reason: actionReason.trim(),
          },
        },
      )
      setSelectedUser(res.user)
      setNotice(
        `${enable ? 'Đã mở khóa' : 'Đã khóa'} tài khoản ${res.user.username}${res.reconciled ? ' (đã đối soát sau timeout)' : ''}.`,
      )
    })
  }

  async function handleResetPassword() {
    if (!selectedUser) return
    const target = selectedUser
    await runMutationWithRetry('Đặt lại mật khẩu', async (requestId) => {
      const res = await apiRequest<ResetPasswordResponse>(
        `/users/${encodeURIComponent(target.user_id)}/reset-password`,
        {
          method: 'POST',
          requestId,
          body: {
            actions: ['UPDATE_PASSWORD'],
            expected_version: target.state_version,
            reason: actionReason.trim(),
          },
        },
      )
      setNotice(
        `Đã gửi yêu cầu đặt lại mật khẩu qua Keycloak cho ${target.username} (mã ${res.request_id}).`,
      )
    })
  }

  async function handleLogoutSessions() {
    if (!selectedUser) return
    const target = selectedUser
    await runMutationWithRetry('Kết thúc phiên', async (requestId) => {
      const res = await apiRequest<LogoutSessionsResponse>(
        `/users/${encodeURIComponent(target.user_id)}/logout-sessions`,
        {
          method: 'POST',
          requestId,
          body: {
            expected_version: target.state_version,
            reason: actionReason.trim(),
          },
        },
      )
      setNotice(
        `Đã kết thúc phiên đăng nhập của ${target.username}${res.reconciled ? ' (đã đối soát)' : ''}.`,
      )
    })
  }

  async function handleCreateUser(e?: FormEvent, reuseRequestId?: string) {
    e?.preventDefault()
    const targetRoles =
      isSystemAdmin && newAccountKind === 'staff' ? newStaffRoles : ['family_user']
    if (isSystemAdmin && newAccountKind === 'staff' && targetRoles.length === 0) {
      setCreateError('Vui lòng chọn ít nhất một vai trò cho tài khoản nhân viên.')
      return
    }
    const reqId = reuseRequestId ?? newRequestId()
    setCreateBusy(true)
    setCreateError(null)
    setCreateNeedReauth(false)
    setCreateRetryReqId(null)
    try {
      const res = await apiRequest<AdminUserMutationResponse>('/users', {
        method: 'POST',
        requestId: reqId,
        body: {
          username: newUsername.trim(),
          email: newEmail.trim() || null,
          first_name: newFirstName.trim() || null,
          last_name: newLastName.trim() || null,
          invite: newInvite,
          roles: targetRoles,
          temporary_password: newTempPass ? newTempPass : null,
        },
      })
      setNewUsername('')
      setNewEmail('')
      setNewFirstName('')
      setNewLastName('')
      setNewTempPass('')
      setNewAccountKind('family')
      setNewStaffRoles(['catalog_editor'])
      setCreateOpen(false)
      setNotice(
        `Đã tạo tài khoản ${res.user.username}${res.reconciled ? ' (đã đối soát sau timeout)' : ''}.`,
      )
      setReloadTick((n) => n + 1)
    } catch (err) {
      const apiErr = err as ApiError
      if (apiErr.status === 403 && apiErr.reasonCode === 'reauth_required') {
        setCreateNeedReauth(true)
      }
      if (apiErr.status === 504 || apiErr.code === 'EXTERNAL_TIMEOUT') {
        setCreateRetryReqId(reqId)
      }
      setCreateError(apiErr.message)
    } finally {
      setCreateBusy(false)
    }
  }

  return (
    <>
      <header>
        <div>
          <h1>Quản lý tài khoản và thiết bị</h1>
          <span className="muted">
            {isSystemAdmin
              ? 'Phạm vi quản trị hệ thống: tài khoản gia đình, nhân viên và metadata thiết bị.'
              : 'Phạm vi vận hành tài khoản: chỉ quản lý tài khoản gia đình và xem trạng thái kỹ thuật thiết bị.'}
          </span>
        </div>
        <div className="row">
          <button type="button" onClick={() => setReloadTick((n) => n + 1)}>
            <RefreshCw />
            Làm mới
          </button>
          <button type="button" className="primary" onClick={() => setCreateOpen(true)}>
            <Plus />
            Tạo / mời tài khoản
          </button>
        </div>
      </header>

      {notice && (
        <div className="banner ok" role="status">
          <span>{notice}</span>
          <button type="button" className="link" onClick={() => setNotice(null)}>
            Đóng
          </button>
        </div>
      )}

      <section className="card">
        <form className="filters" onSubmit={handleSearchSubmit}>
          <label>
            Tìm kiếm tài khoản
            <input
              type="search"
              placeholder="Tên đăng nhập, email, họ tên hoặc UUID"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <label>
            Trạng thái
            <select
              value={statusFilter}
              onChange={(e) => {
                setCursor(null)
                setCursorHistory([])
                setStatusFilter(e.target.value as 'all' | 'enabled' | 'disabled')
              }}
            >
              <option value="all">Tất cả</option>
              <option value="enabled">Đang hoạt động</option>
              <option value="disabled">Đã khóa</option>
            </select>
          </label>
          {isSystemAdmin && (
            <label>
              Nhóm tài khoản
              <select
                value={typeFilter}
                onChange={(e) => {
                  setCursor(null)
                  setCursorHistory([])
                  setTypeFilter(e.target.value as 'all' | 'family' | 'staff')
                }}
              >
                <option value="all">Tất cả</option>
                <option value="family">Tài khoản gia đình</option>
                <option value="staff">Nhân viên quản trị</option>
              </select>
            </label>
          )}
          <div className="row">
            <button type="submit" className="primary">
              <Search />
              Tìm kiếm
            </button>
          </div>
        </form>

        {loading && !listData ? (
          <p className="empty" role="status">
            Đang tải danh sách tài khoản từ Keycloak…
          </p>
        ) : error ? (
          <div className="banner error" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setReloadTick((n) => n + 1)}>
              Thử lại
            </button>
          </div>
        ) : !listData || listData.items.length === 0 ? (
          <p className="empty">Không tìm thấy tài khoản phù hợp.</p>
        ) : (
          <>
            <div className="scroll" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    <th>Tên đăng nhập</th>
                    <th>Email</th>
                    <th>Phân loại</th>
                    <th>Vai trò</th>
                    <th>Trạng thái</th>
                    <th>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {listData.items.map((u) => (
                    <tr key={u.user_id}>
                      <td>
                        <strong>{u.username}</strong>
                        <div className="mono muted">{u.user_id}</div>
                      </td>
                      <td>{u.email ?? '—'}</td>
                      <td>{u.account_type === 'staff' ? 'Nhân viên' : 'Gia đình'}</td>
                      <td>
                        <div className="pill-group">
                          {u.roles.map((r) => (
                            <span key={r} className="pill">
                              {ROLE_LABELS[r] ?? r}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        {u.enabled ? (
                          <span className="pill active">
                            <UserCheck />
                            Đang hoạt động
                          </span>
                        ) : (
                          <span className="pill locked">
                            <UserX />
                            Đã khóa
                          </span>
                        )}
                      </td>
                      <td>
                        <button type="button" onClick={() => openUserDetail(u)}>
                          <Smartphone />
                          Chi tiết & thiết bị
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="row" style={{ marginTop: 16 }}>
              <span className="muted">Hiển thị {listData.items.length} tài khoản</span>
              <div className="row">
                <button
                  type="button"
                  disabled={cursorHistory.length === 0}
                  onClick={() => {
                    const prev = [...cursorHistory]
                    const prevCursor = prev.pop() ?? ''
                    setCursorHistory(prev)
                    setCursor(prevCursor || null)
                  }}
                >
                  Trang trước
                </button>
                <button
                  type="button"
                  disabled={!listData.next_cursor}
                  onClick={() => {
                    if (!listData.next_cursor) return
                    setCursorHistory((h) => [...h, cursor ?? ''])
                    setCursor(listData.next_cursor)
                  }}
                >
                  Trang sau
                </button>
              </div>
            </div>
          </>
        )}
      </section>

      {selectedUser && (
        <dialog
          aria-label="Chi tiết tài khoản và thiết bị"
          ref={(el) => {
            if (el && !el.open) el.showModal()
          }}
          onClose={() => setSelectedUser(null)}
        >
          <header style={{ marginBottom: 14 }}>
            <div>
              <h2 style={{ marginBottom: 2 }}>Tài khoản: {selectedUser.username}</h2>
              <span className="mono muted">{selectedUser.user_id}</span>
            </div>
            <button type="button" onClick={() => setSelectedUser(null)}>
              Đóng
            </button>
          </header>

          {detailError && (
            <div className="banner error" role="alert" style={{ marginBottom: 14 }}>
              <span>{detailError}</span>
              <div className="row">
                {needReauth && (
                  <button type="button" className="primary" onClick={() => void login(true)}>
                    Xác thực lại phiên
                  </button>
                )}
                {pendingRetry && (
                  <button
                    type="button"
                    className="primary"
                    disabled={actionBusy}
                    onClick={() => void pendingRetry.run()}
                  >
                    Đối soát & thử lại ({pendingRetry.label})
                  </button>
                )}
              </div>
            </div>
          )}

          <form className="form-grid" onSubmit={(e) => void handleSaveUser(e)}>
            <div className="two-col">
              <label>
                Email
                <input
                  type="email"
                  value={editEmail}
                  onChange={(e) => setEditEmail(e.target.value)}
                />
              </label>
              <label>
                Họ
                <input
                  type="text"
                  value={editLastName}
                  onChange={(e) => setEditLastName(e.target.value)}
                />
              </label>
              <label>
                Tên
                <input
                  type="text"
                  value={editFirstName}
                  onChange={(e) => setEditFirstName(e.target.value)}
                />
              </label>
              <label>
                Lý do thao tác (audit)
                <input
                  type="text"
                  placeholder="Ví dụ: Hỗ trợ cập nhật thông tin"
                  value={actionReason}
                  onChange={(e) => setActionReason(e.target.value)}
                />
              </label>
            </div>
            <label className="inline">
              <input
                type="checkbox"
                checked={editEmailVerified}
                onChange={(e) => setEditEmailVerified(e.target.checked)}
              />
              Email đã xác minh
            </label>
            <div className="row">
              <span className="mono muted">Phiên bản: {selectedUser.state_version}</span>
              <button type="submit" className="primary" disabled={actionBusy}>
                Lưu thông tin
              </button>
            </div>
          </form>

          <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '18px 0' }} />

          <h2>Thao tác bảo mật</h2>
          <div className="row" style={{ justifyContent: 'flex-start', marginBottom: 16 }}>
            {selectedUser.enabled ? (
              <button
                type="button"
                className="danger"
                disabled={actionBusy || selectedUser.user_id === me.actor_id}
                onClick={() => void handleToggleEnabled(false)}
              >
                <Lock />
                Khóa tài khoản
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={actionBusy}
                onClick={() => void handleToggleEnabled(true)}
              >
                <Unlock />
                Mở khóa tài khoản
              </button>
            )}
            <button type="button" disabled={actionBusy} onClick={() => void handleResetPassword()}>
              <KeyRound />
              Gửi đặt lại mật khẩu
            </button>
            <button type="button" disabled={actionBusy} onClick={() => void handleLogoutSessions()}>
              <LogOut />
              Kết thúc phiên
            </button>
          </div>

          <h2>Thiết bị đã ghép (metadata kỹ thuật)</h2>
          <p className="muted" style={{ marginTop: 0 }}>
            Chỉ hiển thị trạng thái kỹ thuật qua <code>admin.device_summary</code>. Hồ sơ sức khỏe,
            khóa E2EE và bản mã đồng bộ không bao giờ rời khỏi thiết bị.
          </p>
          {devicesLoading ? (
            <p className="muted" role="status">
              Đang tải trạng thái thiết bị…
            </p>
          ) : devicesError ? (
            <div className="banner error" role="alert">
              <span>{devicesError}</span>
              <button type="button" onClick={() => loadDevices(selectedUser.user_id)}>
                Thử lại
              </button>
            </div>
          ) : !devices || devices.items.length === 0 ? (
            <p className="empty">Tài khoản chưa đăng ký thiết bị đồng bộ nào.</p>
          ) : (
            <div className="scroll" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    <th>Mã thiết bị</th>
                    <th>Trạng thái</th>
                    <th>Ngày ghép</th>
                    <th>Thu hồi lúc</th>
                  </tr>
                </thead>
                <tbody>
                  {devices.items.map((d) => {
                    const meta = DEVICE_STATE_LABELS[d.state] ?? {
                      label: d.state,
                      cls: '',
                    }
                    return (
                      <tr key={d.device_id}>
                        <td className="mono">{d.device_id}</td>
                        <td>
                          <span className={`pill ${meta.cls}`}>{meta.label}</span>
                        </td>
                        <td>{new Date(d.added_at).toLocaleString('vi-VN')}</td>
                        <td>
                          {d.revoked_at ? new Date(d.revoked_at).toLocaleString('vi-VN') : '—'}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </dialog>
      )}

      {createOpen && (
        <dialog
          aria-label="Tạo hoặc mời tài khoản mới"
          ref={(el) => {
            if (el && !el.open) el.showModal()
          }}
          onClose={() => setCreateOpen(false)}
        >
          <header style={{ marginBottom: 14 }}>
            <h2 style={{ margin: 0 }}>
              {isSystemAdmin ? 'Tạo / mời tài khoản mới' : 'Tạo / mời tài khoản gia đình'}
            </h2>
            <button type="button" onClick={() => setCreateOpen(false)}>
              Đóng
            </button>
          </header>
          {createError && (
            <div className="banner error" role="alert" style={{ marginBottom: 12 }}>
              <div className="row" style={{ justifyContent: 'flex-start' }}>
                <ShieldAlert />
                <span>{createError}</span>
              </div>
              <div className="row">
                {createNeedReauth && (
                  <button type="button" className="primary" onClick={() => void login(true)}>
                    Xác thực lại phiên
                  </button>
                )}
                {createRetryReqId && (
                  <button
                    type="button"
                    className="primary"
                    disabled={createBusy}
                    onClick={() => void handleCreateUser(undefined, createRetryReqId)}
                  >
                    Đối soát & thử lại
                  </button>
                )}
              </div>
            </div>
          )}
          <form className="form-grid" onSubmit={(e) => void handleCreateUser(e)}>
            {isSystemAdmin && (
              <label>
                Phân loại tài khoản
                <select
                  value={newAccountKind}
                  onChange={(e) => setNewAccountKind(e.target.value as 'family' | 'staff')}
                >
                  <option value="family">Tài khoản gia đình (family_user)</option>
                  <option value="staff">Tài khoản nhân viên (chọn vai trò bên dưới)</option>
                </select>
              </label>
            )}
            {isSystemAdmin && newAccountKind === 'staff' && (
              <div>
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>
                  Vai trò nhân viên (tách khỏi tài khoản gia đình)
                </div>
                <div className="role-grid">
                  {Object.entries(ROLE_LABELS)
                    .filter(([id]) => id !== 'family_user')
                    .map(([id, label]) => (
                      <label key={id} className="role-option">
                        <input
                          type="checkbox"
                          checked={newStaffRoles.includes(id)}
                          onChange={() =>
                            setNewStaffRoles((prev) =>
                              prev.includes(id) ? prev.filter((r) => r !== id) : [...prev, id],
                            )
                          }
                        />
                        <span>
                          {label} (<code>{id}</code>)
                        </span>
                      </label>
                    ))}
                </div>
              </div>
            )}
            <label>
              Tên đăng nhập (bắt buộc)
              <input
                required
                minLength={3}
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
              />
            </label>
            <label>
              Email
              <input
                type="email"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
              />
            </label>
            <div className="two-col">
              <label>
                Họ
                <input
                  value={newLastName}
                  onChange={(e) => setNewLastName(e.target.value)}
                />
              </label>
              <label>
                Tên
                <input
                  value={newFirstName}
                  onChange={(e) => setNewFirstName(e.target.value)}
                />
              </label>
            </div>
            <label>
              Mật khẩu tạm thời (tùy chọn, không hiển thị lại)
              <input
                type="password"
                minLength={8}
                autoComplete="new-password"
                value={newTempPass}
                onChange={(e) => setNewTempPass(e.target.value)}
              />
            </label>
            <label className="inline">
              <input
                type="checkbox"
                checked={newInvite}
                onChange={(e) => setNewInvite(e.target.checked)}
              />
              Đánh dấu yêu cầu thiết lập mật khẩu khi đăng nhập lần đầu
            </label>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setCreateOpen(false)}>
                Hủy
              </button>
              <button type="submit" className="primary" disabled={createBusy}>
                Tạo tài khoản
              </button>
            </div>
          </form>
        </dialog>
      )}
    </>
  )
}
