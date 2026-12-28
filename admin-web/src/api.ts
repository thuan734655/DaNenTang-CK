/**
 * Typed Web Admin API client for /v1/admin with same-origin cookie session,
 * CSRF token attachment, and request_id propagation for timeout reconciliation.
 */

import type { components } from './api.generated'

export interface AdminMeResponse {
  actor_id: string
  username: string
  roles: string[]
  reauthenticated_at: string | null
  session_expires_at: string
}

export interface AdminUserItem {
  user_id: string
  username: string
  email: string | null
  first_name: string | null
  last_name: string | null
  enabled: boolean
  email_verified: boolean
  roles: string[]
  required_actions: string[]
  account_type: 'staff' | 'family'
  state_version: string
  created_at: string | null
}

export interface AdminUserListResponse {
  items: AdminUserItem[]
  next_cursor: string | null
  requested_by: string
}

export interface AdminUserMutationResponse {
  user: AdminUserItem
  request_id: string
  reconciled: boolean
  idempotent_replay: boolean
}

export interface ResetPasswordResponse {
  user_id: string
  actions: string[]
  sent: boolean
  request_id: string
  reconciled: boolean
  idempotent_replay: boolean
}

export interface LogoutSessionsResponse {
  user_id: string
  sessions_revoked: boolean
  admin_sessions_revoked: number
  request_id: string
  reconciled: boolean
  idempotent_replay: boolean
}

export interface UpdateStaffRolesResponse {
  staff_id: string
  roles: string[]
  updated_by: string
  state_version: string
  request_id: string
  reconciled: boolean
  idempotent_replay: boolean
}

export interface AdminDeviceMetadata {
  device_id: string
  state: 'pending' | 'trusted' | 'revoked'
  added_at: string
  revoked_at: string | null
}

export interface AdminUserDevicesResponse {
  user_id: string
  account_id: string | null
  items: AdminDeviceMetadata[]
}

export type AuditEventRecord = components['schemas']['AuditEventRecord']

export interface CreateAdminUserPayload {
  username: string
  email?: string | null
  first_name?: string | null
  last_name?: string | null
  enabled?: boolean
  invite?: boolean
  roles?: string[]
  temporary_password?: string | null
  reason?: string
}

export interface UpdateAdminUserPayload {
  email?: string | null
  first_name?: string | null
  last_name?: string | null
  email_verified?: boolean
  expected_version?: string
  reason?: string
}

let csrfToken = ''

export function newRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    public reasonCode?: string,
    public requestId?: string,
  ) {
    super(message)
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  contentType?: string
  signal?: AbortSignal
  requestId?: string
}

export async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST')
  const isBinary = opts.body instanceof Blob || opts.body instanceof ArrayBuffer
  const headers: Record<string, string> = {}
  const requestId = opts.requestId
  if (requestId) {
    headers['X-Request-Id'] = requestId
  }
  if (method !== 'GET') {
    if (opts.contentType || !isBinary) {
      headers['Content-Type'] = opts.contentType ?? 'application/json'
    }
    if (csrfToken) {
      headers['X-CSRF-Token'] = csrfToken
    }
  }

  const response = await fetch(`/v1/admin${path}`, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: opts.signal,
    headers,
    ...(opts.body === undefined
      ? {}
      : { body: isBinary ? (opts.body as BodyInit) : JSON.stringify(opts.body) }),
  })

  const respCsrf = response.headers.get('X-CSRF-Token')
  if (respCsrf) {
    csrfToken = respCsrf
  }

  if (response.status === 401) {
    csrfToken = ''
    window.dispatchEvent(new Event('session-ended'))
  }

  if (!response.ok) {
    let payload: { detail?: string | { msg?: string }[]; code?: string; message?: string; reason_code?: string } = {}
    try {
      payload = await response.json()
    } catch {
      payload = {}
    }
    if ([404, 409, 422].includes(response.status) && /^\/(products|labels)/.test(path)) {
      const detail = payload.detail
      const message = typeof detail === 'string' ? detail : detail?.[0]?.msg?.replace('Value error, ', '')
      if (message) payload.message = message
    }
    const fallbackMessage =
      response.status === 403
        ? 'Bạn không có quyền thực hiện thao tác này.'
        : response.status === 401
          ? 'Phiên đã hết hạn. Vui lòng đăng nhập lại.'
          : response.status === 409
            ? 'Trạng thái bản ghi đã thay đổi hoặc bị xung đột.'
            : response.status === 504
              ? 'Keycloak phản hồi quá thời gian, có thể thử lại đối soát với cùng mã yêu cầu.'
              : 'Không thể hoàn tất yêu cầu. Vui lòng thử lại.'
    throw new ApiError(
      response.status,
      payload.message ?? fallbackMessage,
      payload.code,
      payload.reason_code,
      response.headers.get('X-Request-Id') ?? requestId,
    )
  }

  if (response.status === 204) {
    return undefined as T
  }
  const data = (await response.json()) as T
  if (path === '/auth/callback' && typeof data === 'object' && data !== null && 'csrf_token' in data) {
    const token = (data as { csrf_token?: string }).csrf_token
    if (token) csrfToken = token
  }
  return data
}

export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return apiRequest<T>(path, {
    method: body === undefined ? 'GET' : 'POST',
    body,
    signal,
  })
}

export async function login(reauth = false): Promise<void> {
  const query = reauth ? '?reauth=true' : ''
  const data = await apiRequest<{ state: string; authorization_url: string }>(`/auth/login-url${query}`)
  sessionStorage.setItem('oidc-state', data.state)
  sessionStorage.setItem('oidc-mode', reauth ? 'reauth' : 'login')
  const auth = new URL(data.authorization_url)
  auth.searchParams.set('prompt', 'login')
  location.assign(auth)
}

export async function initSession(): Promise<AdminMeResponse> {
  if (location.pathname === '/auth/callback') {
    const params = new URLSearchParams(location.search)
    const state = sessionStorage.getItem('oidc-state')
    const mode = sessionStorage.getItem('oidc-mode')
    sessionStorage.removeItem('oidc-state')
    sessionStorage.removeItem('oidc-mode')
    history.replaceState(null, '', '/')
    const code = params.get('code')
    if (!state || state !== params.get('state') || !code) {
      throw new Error('Đăng nhập bị hủy hoặc trạng thái OIDC không hợp lệ.')
    }
    if (mode === 'reauth') {
      // A full page reload on the Keycloak redirect clears the in-memory CSRF token,
      // so prime it from the existing cookie session before the guarded POST.
      await apiRequest<AdminMeResponse>('/me')
      await apiRequest('/auth/reauthenticate', { method: 'POST', body: { state, code } })
    } else {
      await apiRequest('/auth/callback', { method: 'POST', body: { state, code } })
    }
  }
  return apiRequest<AdminMeResponse>('/me')
}
