import { useEffect, useState, type FormEvent } from 'react'
import { RefreshCw, Shield, ShieldCheck } from 'lucide-react'
import {
  ApiError,
  apiRequest,
  login,
  newRequestId,
  type AdminMeResponse,
  type AdminUserItem,
  type AdminUserListResponse,
  type UpdateStaffRolesResponse,
} from '../../api'

const STAFF_ROLE_OPTIONS = [
  { id: 'system_admin', label: 'Quản trị hệ thống (system_admin)' },
  { id: 'catalog_editor', label: 'Biên tập catalog (catalog_editor)' },
  { id: 'catalog_reviewer', label: 'Duyệt catalog (catalog_reviewer)' },
  { id: 'dataset_editor', label: 'Biên tập dataset (dataset_editor)' },
  { id: 'knowledge_reviewer', label: 'Duyệt tri thức (knowledge_reviewer)' },
  { id: 'clinical_reviewer', label: 'Duyệt lâm sàng (clinical_reviewer)' },
  { id: 'release_publisher', label: 'Phát hành gói (release_publisher)' },
  { id: 'account_operator', label: 'Vận hành tài khoản (account_operator)' },
  { id: 'auditor', label: 'Kiểm toán nhật ký (auditor)' },
] as const

export function StaffRolesPage({ me }: { me: AdminMeResponse }) {
  const [staff, setStaff] = useState<AdminUserItem[]>([])
  const [availableRoles, setAvailableRoles] = useState<string[]>(
    STAFF_ROLE_OPTIONS.map((r) => r.id),
  )
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  const [editing, setEditing] = useState<AdminUserItem | null>(null)
  const [draftRoles, setDraftRoles] = useState<string[]>([])
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [needReauth, setNeedReauth] = useState(false)
  const [retryReqId, setRetryReqId] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    Promise.all([
      apiRequest<AdminUserListResponse>('/users?account_type=staff&limit=100', {
        signal: controller.signal,
      }),
      apiRequest<{ roles: string[] }>('/roles', { signal: controller.signal }),
    ])
      .then(([usersRes, rolesRes]) => {
        setStaff(usersRes.items)
        if (rolesRes.roles.length > 0) setAvailableRoles(rolesRes.roles)
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError((err as Error).message)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [reloadTick])

  const enabledSystemAdmins = staff.filter(
    (u) => u.enabled && u.roles.includes('system_admin'),
  )

  function openRoleEditor(member: AdminUserItem) {
    setEditing(member)
    setDraftRoles(member.roles.filter((r) => availableRoles.includes(r)))
    setReason('')
    setModalError(null)
    setNeedReauth(false)
    setRetryReqId(null)
  }

  function toggleRole(roleId: string) {
    setDraftRoles((prev) =>
      prev.includes(roleId) ? prev.filter((r) => r !== roleId) : [...prev, roleId],
    )
  }

  async function submitRoles(e?: FormEvent, reuseRequestId?: string) {
    e?.preventDefault()
    if (!editing) return
    const reqId = reuseRequestId ?? newRequestId()
    setSaving(true)
    setModalError(null)
    setNeedReauth(false)
    setRetryReqId(null)
    try {
      const res = await apiRequest<UpdateStaffRolesResponse>(
        `/staff/${encodeURIComponent(editing.user_id)}/roles`,
        {
          method: 'PUT',
          requestId: reqId,
          body: {
            roles: draftRoles,
            expected_version: editing.state_version,
            reason: reason.trim(),
          },
        },
      )
      setEditing(null)
      setNotice(
        `Đã cập nhật vai trò cho ${editing.username}${res.reconciled ? ' (đã đối soát sau timeout)' : ''}.`,
      )
      setReloadTick((n) => n + 1)
    } catch (err) {
      const apiErr = err as ApiError
      if (apiErr.status === 403 && apiErr.reasonCode === 'reauth_required') {
        setNeedReauth(true)
      }
      if (apiErr.status === 504 || apiErr.code === 'EXTERNAL_TIMEOUT') {
        setRetryReqId(reqId)
      }
      setModalError(apiErr.message)
    } finally {
      setSaving(false)
    }
  }

  const isRemovingLastAdmin =
    editing !== null &&
    editing.enabled &&
    editing.roles.includes('system_admin') &&
    !draftRoles.includes('system_admin') &&
    enabledSystemAdmins.length <= 1

  return (
    <>
      <header>
        <div>
          <h1>Phân quyền vai trò nhân viên</h1>
          <span className="muted">
            Chỉ quản trị viên hệ thống (<code>system_admin</code>) có phiên xác thực lại mới được
            thay đổi vai trò. Hệ thống chặn tự cấp quyền và gỡ quản trị viên cuối cùng.
          </span>
        </div>
        <div className="row">
          <button type="button" onClick={() => void login(true)}>
            <ShieldCheck />
            Xác thực lại phiên
          </button>
          <button type="button" onClick={() => setReloadTick((n) => n + 1)}>
            <RefreshCw />
            Làm mới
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
        {loading ? (
          <p className="empty" role="status">
            Đang tải danh sách nhân viên…
          </p>
        ) : error ? (
          <div className="banner error" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setReloadTick((n) => n + 1)}>
              Thử lại
            </button>
          </div>
        ) : staff.length === 0 ? (
          <p className="empty">Chưa có tài khoản nhân viên nào.</p>
        ) : (
          <div className="scroll" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th>Nhân viên</th>
                  <th>Trạng thái</th>
                  <th>Vai trò hiện tại</th>
                  <th>Phân quyền</th>
                </tr>
              </thead>
              <tbody>
                {staff.map((member) => {
                  const isSelf = member.user_id === me.actor_id
                  return (
                    <tr key={member.user_id}>
                      <td>
                        <strong>{member.username}</strong>
                        <div className="muted">{member.email ?? member.user_id}</div>
                      </td>
                      <td>
                        <span className={`pill ${member.enabled ? 'active' : 'locked'}`}>
                          {member.enabled ? 'Hoạt động' : 'Đã khóa'}
                        </span>
                      </td>
                      <td>
                        <div className="pill-group">
                          {member.roles.map((r) => (
                            <span key={r} className="pill">
                              {r}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        {isSelf ? (
                          <span className="muted">Tài khoản hiện tại (chặn tự sửa quyền)</span>
                        ) : (
                          <button type="button" onClick={() => openRoleEditor(member)}>
                            <Shield />
                            Chỉnh vai trò
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {editing && (
        <dialog
          aria-label="Cập nhật vai trò nhân viên"
          ref={(el) => {
            if (el && !el.open) el.showModal()
          }}
          onClose={() => setEditing(null)}
        >
          <header style={{ marginBottom: 12 }}>
            <div>
              <h2 style={{ marginBottom: 2 }}>Vai trò của {editing.username}</h2>
              <span className="mono muted">Phiên bản: {editing.state_version}</span>
            </div>
            <button type="button" onClick={() => setEditing(null)}>
              Đóng
            </button>
          </header>

          {isRemovingLastAdmin && (
            <div className="banner warn" role="alert" style={{ marginBottom: 12 }}>
              <span>
                Cảnh báo: Đây là quản trị viên hệ thống đang hoạt động cuối cùng. Thao tác gỡ{' '}
                <code>system_admin</code> sẽ bị hệ thống từ chối.
              </span>
            </div>
          )}

          {modalError && (
            <div className="banner error" role="alert" style={{ marginBottom: 12 }}>
              <span>{modalError}</span>
              <div className="row">
                {needReauth && (
                  <button type="button" className="primary" onClick={() => void login(true)}>
                    Xác thực lại ngay
                  </button>
                )}
                {retryReqId && (
                  <button
                    type="button"
                    className="primary"
                    disabled={saving}
                    onClick={() => void submitRoles(undefined, retryReqId)}
                  >
                    Đối soát & thử lại
                  </button>
                )}
              </div>
            </div>
          )}

          <form className="form-grid" onSubmit={(e) => void submitRoles(e)}>
            <div className="role-grid">
              {STAFF_ROLE_OPTIONS.filter((opt) => availableRoles.includes(opt.id)).map((opt) => (
                <label key={opt.id} className="role-option">
                  <input
                    type="checkbox"
                    checked={draftRoles.includes(opt.id)}
                    onChange={() => toggleRole(opt.id)}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
            <label>
              Lý do thay đổi quyền (audit)
              <input
                type="text"
                placeholder="Ví dụ: Phân công kiểm duyệt catalog"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setEditing(null)}>
                Hủy
              </button>
              <button type="submit" className="primary" disabled={saving}>
                Lưu vai trò
              </button>
            </div>
          </form>
        </dialog>
      )}
    </>
  )
}
