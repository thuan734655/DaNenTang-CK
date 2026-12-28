"""Web Admin account, staff role, and device metadata routes (FastAPI + Keycloak Admin REST)."""

from dataclasses import dataclass
import hashlib
import json
from typing import Any, Literal

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field

from backend.identity.audit import AuditLogger
from backend.identity.config import IdentitySettings
from backend.identity.guards import (
    get_request_id,
    require_csrf,
    require_reauthenticated,
    require_roles,
)
from backend.identity.keycloak_admin import (
    KeycloakAdminClient,
    KeycloakAdminError,
    KeycloakConflictError,
    KeycloakNotFoundError,
    KeycloakTimeoutError,
    KeycloakUserRecord,
    KeycloakValidationError,
    MANAGED_REALM_ROLES,
)
from backend.identity.models import (
    ADMIN_ROLES,
    AdminRole,
    ApiError,
    ApiErrorCode,
    SessionRecord,
)
from backend.identity.oidc import AccountStatusChecker, InMemoryAccountStatusChecker
from backend.identity.session import SessionStore
from backend.sync.models import AdminDeviceMetadata
from backend.sync.store import SyncStore

users_router = APIRouter(tags=["admin-users"])


class AdminUserItem(BaseModel):
    """Non-secret user view exposed to authorized Web Admin staff."""

    user_id: str
    username: str
    email: str | None = None
    first_name: str | None = None
    last_name: str | None = None
    enabled: bool
    email_verified: bool
    roles: list[str]
    required_actions: list[str] = Field(default_factory=list)
    account_type: Literal["staff", "family"]
    state_version: str
    created_at: str | None = None


class AdminUserListResponse(BaseModel):
    """Cursor-paginated user directory response."""

    items: list[AdminUserItem]
    next_cursor: str | None = None
    requested_by: str


class CreateAdminUserRequest(BaseModel):
    """Create or invite a Keycloak account without returning any credentials."""

    username: str = Field(..., min_length=3, max_length=128)
    email: str | None = Field(default=None, max_length=255)
    first_name: str | None = Field(default=None, max_length=128)
    last_name: str | None = Field(default=None, max_length=128)
    enabled: bool = True
    invite: bool = True
    roles: list[str] = Field(default_factory=lambda: ["family_user"])
    temporary_password: str | None = Field(default=None, min_length=8, max_length=128)
    reason: str = Field(default="", max_length=500)


class UpdateAdminUserRequest(BaseModel):
    """Update non-credential user profile fields with optional optimistic version check."""

    email: str | None = Field(default=None, max_length=255)
    first_name: str | None = Field(default=None, max_length=128)
    last_name: str | None = Field(default=None, max_length=128)
    email_verified: bool | None = None
    expected_version: str | None = None
    reason: str = Field(default="", max_length=500)


class AccountActionRequest(BaseModel):
    """Optional optimistic version and audit reason for lock/unlock/logout actions."""

    expected_version: str | None = None
    reason: str = Field(default="", max_length=500)


class ResetPasswordRequest(BaseModel):
    """Password reset / required action email trigger payload."""

    actions: list[str] = Field(default_factory=lambda: ["UPDATE_PASSWORD"])
    expected_version: str | None = None
    reason: str = Field(default="", max_length=500)


class UpdateStaffRolesRequest(BaseModel):
    """Staff role assignment payload."""

    roles: list[AdminRole] = Field(default_factory=list)
    expected_version: str | None = None
    reason: str = Field(default="", max_length=500)


class AdminUserMutationResponse(BaseModel):
    """Response for user create/update/disable/enable mutations."""

    user: AdminUserItem
    request_id: str
    reconciled: bool = False
    idempotent_replay: bool = False


class ResetPasswordResponse(BaseModel):
    """Response confirming Keycloak reset-password flow without leaking secrets."""

    user_id: str
    actions: list[str]
    sent: bool
    request_id: str
    reconciled: bool = False
    idempotent_replay: bool = False


class LogoutSessionsResponse(BaseModel):
    """Response confirming revocation of Keycloak and Web Admin sessions."""

    user_id: str
    sessions_revoked: bool
    admin_sessions_revoked: int
    request_id: str
    reconciled: bool = False
    idempotent_replay: bool = False


class UpdateStaffRolesResponse(BaseModel):
    """Response confirming staff role assignment."""

    staff_id: str
    roles: list[str]
    updated_by: str
    state_version: str
    request_id: str
    reconciled: bool = False
    idempotent_replay: bool = False
    revoked_admin_sessions: int = 0


class AdminUserDevicesResponse(BaseModel):
    """Technical device metadata returned via admin.device_summary (no keys or payloads)."""

    user_id: str
    account_id: str | None = None
    items: list[AdminDeviceMetadata]


@dataclass
class _TrackedOperation:
    actor_subject: str
    action: str
    resource_id: str
    payload_digest: str
    status: Literal["accepted", "succeeded", "failed_timeout", "failed"]
    result: Any = None


class AdminOperationTracker:
    """Tracks explicit request/idempotency keys for external Keycloak timeout reconciliation."""

    def __init__(self) -> None:
        self._ops: dict[str, _TrackedOperation] = {}

    def lookup(
        self,
        *,
        op_key: str | None,
        actor_subject: str,
        action: str,
        resource_id: str,
        payload_digest: str,
    ) -> _TrackedOperation | None:
        if not op_key:
            return None
        existing = self._ops.get(op_key)
        if existing is None:
            return None
        if (
            existing.actor_subject != actor_subject
            or existing.action != action
            or existing.resource_id != resource_id
            or existing.payload_digest != payload_digest
        ):
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Mã yêu cầu đã được sử dụng cho thao tác hoặc dữ liệu khác.",
                reason_code="request_id_reused",
            )
        return existing

    def mark_accepted(
        self,
        *,
        op_key: str | None,
        actor_subject: str,
        action: str,
        resource_id: str,
        payload_digest: str,
    ) -> None:
        if not op_key:
            return
        self._ops[op_key] = _TrackedOperation(
            actor_subject=actor_subject,
            action=action,
            resource_id=resource_id,
            payload_digest=payload_digest,
            status="accepted",
        )

    def mark_succeeded(self, op_key: str | None, result: Any) -> None:
        if not op_key or op_key not in self._ops:
            return
        self._ops[op_key].status = "succeeded"
        self._ops[op_key].result = result

    def mark_failed(self, op_key: str | None, *, timed_out: bool) -> None:
        if not op_key or op_key not in self._ops:
            return
        self._ops[op_key].status = "failed_timeout" if timed_out else "failed"


def _payload_digest(data: dict[str, Any]) -> str:
    canonical = json.dumps(data, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _to_admin_user_item(rec: KeycloakUserRecord) -> AdminUserItem:
    return AdminUserItem(
        user_id=rec.user_id,
        username=rec.username,
        email=rec.email,
        first_name=rec.first_name,
        last_name=rec.last_name,
        enabled=rec.enabled,
        email_verified=rec.email_verified,
        roles=[r for r in rec.roles if r in MANAGED_REALM_ROLES],
        required_actions=list(rec.required_actions),
        account_type=rec.account_type,
        state_version=rec.state_version,
        created_at=rec.created_at.isoformat() if rec.created_at else None,
    )


def _get_keycloak_admin(request: Request) -> KeycloakAdminClient:
    return request.app.state.keycloak_admin


def _get_tracker(request: Request) -> AdminOperationTracker:
    return request.app.state.admin_op_tracker


def _get_op_key(request: Request) -> str | None:
    return getattr(request.state, "idempotency_key", None)


def _is_system_admin(session: SessionRecord) -> bool:
    return AdminRole.SYSTEM_ADMIN.value in session.actor.roles


def _audit(
    request: Request,
    session: SessionRecord,
    *,
    action: str,
    resource_type: Literal["user", "device", "role", "audit"],
    resource_id: str,
    outcome: Literal["accepted", "succeeded", "denied", "failed"],
    reason_code: str,
) -> None:
    audit: AuditLogger = request.app.state.audit_logger
    audit.record(
        request_id=get_request_id(request),
        actor_issuer=session.actor.issuer,
        actor_subject=session.actor.subject,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        outcome=outcome,
        reason_code=reason_code,
    )


def _raise_mapped_keycloak_error(
    request: Request,
    session: SessionRecord,
    *,
    action: str,
    resource_type: Literal["user", "device", "role", "audit"],
    resource_id: str,
    exc: KeycloakAdminError,
    op_key: str | None = None,
) -> None:
    tracker = _get_tracker(request)
    is_timeout = isinstance(exc, KeycloakTimeoutError)
    tracker.mark_failed(op_key, timed_out=is_timeout)
    _audit(
        request,
        session,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        outcome="failed",
        reason_code=exc.reason_code,
    )
    if is_timeout:
        raise ApiError(
            504,
            ApiErrorCode.EXTERNAL_TIMEOUT,
            "Keycloak phản hồi quá thời gian, vui lòng thử lại với cùng mã yêu cầu để đối soát.",
            reason_code=exc.reason_code,
        ) from exc
    if isinstance(exc, KeycloakNotFoundError):
        raise ApiError(
            404,
            ApiErrorCode.NOT_FOUND,
            exc.message,
            reason_code=exc.reason_code,
        ) from exc
    if isinstance(exc, KeycloakConflictError):
        raise ApiError(
            409,
            ApiErrorCode.VERSION_CONFLICT,
            exc.message,
            reason_code=exc.reason_code,
        ) from exc
    if isinstance(exc, KeycloakValidationError):
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            exc.message,
            reason_code=exc.reason_code,
        ) from exc
    raise ApiError(
        503,
        ApiErrorCode.EXTERNAL_UNAVAILABLE,
        exc.message,
        reason_code=exc.reason_code,
    ) from exc


def _load_target_user_with_scope(
    request: Request,
    session: SessionRecord,
    user_id: str,
    *,
    action: str,
    resource_type: Literal["user", "device", "role"] = "user",
) -> KeycloakUserRecord:
    kc = _get_keycloak_admin(request)
    try:
        target = kc.get_user(user_id)
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action=action,
            resource_type=resource_type,
            resource_id=user_id,
            exc=exc,
        )
    if target is None:
        _audit(
            request,
            session,
            action=action,
            resource_type=resource_type,
            resource_id=user_id,
            outcome="failed",
            reason_code="user_not_found",
        )
        raise ApiError(
            404,
            ApiErrorCode.NOT_FOUND,
            "Không tìm thấy tài khoản trên Keycloak.",
            reason_code="user_not_found",
        )
    if target.account_type == "staff" and not _is_system_admin(session):
        _audit(
            request,
            session,
            action=action,
            resource_type=resource_type,
            resource_id=user_id,
            outcome="denied",
            reason_code="staff_account_out_of_scope",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Account operator chỉ được quản lý tài khoản gia đình.",
            reason_code="staff_account_out_of_scope",
        )
    return target


def _check_expected_version(
    request: Request,
    session: SessionRecord,
    target: KeycloakUserRecord,
    expected_version: str | None,
    *,
    action: str,
    resource_type: Literal["user", "role"] = "user",
) -> None:
    if expected_version and expected_version != target.state_version:
        _audit(
            request,
            session,
            action=action,
            resource_type=resource_type,
            resource_id=target.user_id,
            outcome="denied",
            reason_code="version_conflict",
        )
        raise ApiError(
            409,
            ApiErrorCode.VERSION_CONFLICT,
            "Phiên bản tài khoản đã thay đổi, vui lòng tải lại trước khi thao tác.",
            reason_code="version_conflict",
        )


def _sync_local_account_status(request: Request, user_id: str, *, enabled: bool) -> int:
    settings: IdentitySettings = request.app.state.identity_settings
    account_status: AccountStatusChecker = request.app.state.account_status
    if isinstance(account_status, InMemoryAccountStatusChecker):
        account_status.set_disabled(settings.oidc_issuer, user_id, not enabled)
    if not enabled:
        store: SessionStore = request.app.state.session_store
        return store.revoke_sessions_for_subject(settings.oidc_issuer, user_id)
    return 0


@users_router.get("/users", response_model=AdminUserListResponse)
def list_users(
    request: Request,
    q: str | None = Query(default=None, max_length=128),
    enabled: bool | None = Query(default=None),
    role: str | None = Query(default=None, max_length=64),
    account_type: Literal["all", "staff", "family"] = Query(default="all"),
    cursor: str | None = Query(default=None),
    limit: int = Query(default=20, ge=1, le=100),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="user.list_users",
            resource_type="user",
        )
    ),
) -> AdminUserListResponse:
    """List and search accounts via Keycloak Admin REST with role-scoped visibility."""
    offset = 0
    if cursor is not None and cursor != "":
        try:
            offset = int(cursor)
            if offset < 0:
                raise ValueError
        except ValueError as exc:
            raise ApiError(
                422,
                ApiErrorCode.VALIDATION_ERROR,
                "Con trỏ phân trang không hợp lệ.",
                reason_code="invalid_cursor",
            ) from exc

    is_admin = _is_system_admin(session)
    if not is_admin and (account_type == "staff" or (role and role in ADMIN_ROLES)):
        _audit(
            request,
            session,
            action="user.list_users",
            resource_type="user",
            resource_id="all",
            outcome="denied",
            reason_code="staff_account_out_of_scope",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Account operator chỉ được tra cứu tài khoản gia đình.",
            reason_code="staff_account_out_of_scope",
        )

    effective_type: Literal["all", "staff", "family"] = account_type if is_admin else "family"
    kc = _get_keycloak_admin(request)
    try:
        rows = kc.list_users(
            q=q,
            enabled=enabled,
            role=role,
            account_type=effective_type,
            first=offset,
            max_results=limit + 1,
        )
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="user.list_users",
            resource_type="user",
            resource_id="all",
            exc=exc,
        )

    has_more = len(rows) > limit
    page_rows = rows[:limit]
    next_cursor = str(offset + limit) if has_more else None
    _audit(
        request,
        session,
        action="user.list_users",
        resource_type="user",
        resource_id="all",
        outcome="succeeded",
        reason_code="list_ok",
    )
    return AdminUserListResponse(
        items=[_to_admin_user_item(u) for u in page_rows],
        next_cursor=next_cursor,
        requested_by=session.actor.actor_id,
    )


@users_router.post("/users", response_model=AdminUserMutationResponse)
def create_user(
    body: CreateAdminUserRequest,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="user.create_user",
            resource_type="user",
        )
    ),
) -> AdminUserMutationResponse:
    """Create or invite a Keycloak account with staff-role guard and timeout reconciliation."""
    requested_roles = sorted(set(body.roles or ["family_user"]))
    unknown = [r for r in requested_roles if r not in MANAGED_REALM_ROLES]
    if unknown:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "Danh sách vai trò chứa giá trị không hợp lệ.",
            reason_code="unknown_role",
        )

    has_staff_roles = any(r in ADMIN_ROLES for r in requested_roles)
    if has_staff_roles and "family_user" in requested_roles:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "Không được gán chung vai trò nhân viên và tài khoản gia đình.",
            reason_code="family_staff_separation",
        )

    if has_staff_roles:
        if not _is_system_admin(session):
            _audit(
                request,
                session,
                action="user.create_user",
                resource_type="user",
                resource_id=body.username,
                outcome="denied",
                reason_code="insufficient_role",
            )
            raise ApiError(
                403,
                ApiErrorCode.FORBIDDEN,
                "Chỉ quản trị viên hệ thống mới được tạo tài khoản nhân viên.",
                reason_code="insufficient_role",
            )
        require_reauthenticated(request, session)

    req_id = get_request_id(request)
    op_key = _get_op_key(request)
    tracker = _get_tracker(request)
    digest = _payload_digest(
        {
            "username": body.username.strip().lower(),
            "email": (body.email or "").strip().lower(),
            "first_name": body.first_name or "",
            "last_name": body.last_name or "",
            "enabled": body.enabled,
            "invite": body.invite,
            "roles": requested_roles,
        }
    )
    prior = tracker.lookup(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.create_user",
        resource_id=body.username.strip().lower(),
        payload_digest=digest,
    )
    if prior is not None and prior.status == "succeeded":
        cached: AdminUserMutationResponse = prior.result
        return cached.model_copy(update={"request_id": req_id, "idempotent_replay": True})

    kc = _get_keycloak_admin(request)
    if prior is not None and prior.status in {"accepted", "failed_timeout"}:
        try:
            existing = kc.find_user_by_username(body.username)
        except KeycloakAdminError as exc:
            _raise_mapped_keycloak_error(
                request,
                session,
                action="user.create_user",
                resource_type="user",
                resource_id=body.username,
                exc=exc,
                op_key=op_key,
            )
        if existing is not None:
            # The first attempt may have timed out after creating the user but before
            # the realm-role mapping landed: backfill any missing requested role.
            existing_managed_roles = {r for r in existing.roles if r in MANAGED_REALM_ROLES}
            missing_roles = [r for r in requested_roles if r not in existing_managed_roles]
            if missing_roles:
                try:
                    existing = kc.set_user_realm_roles(
                        existing.user_id,
                        roles=sorted(existing_managed_roles | set(missing_roles)),
                    )
                except KeycloakAdminError as exc:
                    _raise_mapped_keycloak_error(
                        request,
                        session,
                        action="user.create_user",
                        resource_type="user",
                        resource_id=existing.user_id,
                        exc=exc,
                        op_key=op_key,
                    )
            _sync_local_account_status(request, existing.user_id, enabled=existing.enabled)
            _audit(
                request,
                session,
                action="user.create_user",
                resource_type="user",
                resource_id=existing.user_id,
                outcome="succeeded",
                reason_code="reconciled_after_timeout",
            )
            res = AdminUserMutationResponse(
                user=_to_admin_user_item(existing),
                request_id=req_id,
                reconciled=True,
            )
            tracker.mark_succeeded(op_key, res)
            return res

    required_actions: list[str] = []
    if body.invite:
        required_actions.append("UPDATE_PASSWORD")
        if body.email:
            required_actions.append("VERIFY_EMAIL")

    tracker.mark_accepted(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.create_user",
        resource_id=body.username.strip().lower(),
        payload_digest=digest,
    )
    _audit(
        request,
        session,
        action="user.create_user",
        resource_type="user",
        resource_id=body.username[:255],
        outcome="accepted",
        reason_code="pending_external_call",
    )

    try:
        created = kc.create_user(
            username=body.username,
            email=body.email,
            first_name=body.first_name,
            last_name=body.last_name,
            enabled=body.enabled,
            roles=requested_roles,
            required_actions=required_actions,
            temporary_password=body.temporary_password,
        )
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="user.create_user",
            resource_type="user",
            resource_id=body.username,
            exc=exc,
            op_key=op_key,
        )

    _sync_local_account_status(request, created.user_id, enabled=created.enabled)
    _audit(
        request,
        session,
        action="user.create_user",
        resource_type="user",
        resource_id=created.user_id,
        outcome="succeeded",
        reason_code="user_created",
    )
    res = AdminUserMutationResponse(user=_to_admin_user_item(created), request_id=req_id)
    tracker.mark_succeeded(op_key, res)
    return res


@users_router.get("/users/{user_id}", response_model=AdminUserItem)
def get_user_detail(
    user_id: str,
    request: Request,
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="user.read_user",
            resource_type="user",
        )
    ),
) -> AdminUserItem:
    """Get non-secret account metadata from Keycloak."""
    target = _load_target_user_with_scope(
        request, session, user_id, action="user.read_user"
    )
    _audit(
        request,
        session,
        action="user.read_user",
        resource_type="user",
        resource_id=target.user_id,
        outcome="succeeded",
        reason_code="read_ok",
    )
    return _to_admin_user_item(target)


@users_router.patch("/users/{user_id}", response_model=AdminUserMutationResponse)
def update_user_detail(
    user_id: str,
    body: UpdateAdminUserRequest,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="user.update_user",
            resource_type="user",
        )
    ),
) -> AdminUserMutationResponse:
    """Update non-credential user fields with expected_version check and timeout reconciliation."""
    req_id = get_request_id(request)
    op_key = _get_op_key(request)
    tracker = _get_tracker(request)
    digest = _payload_digest(
        {
            "email": body.email,
            "first_name": body.first_name,
            "last_name": body.last_name,
            "email_verified": body.email_verified,
            "expected_version": body.expected_version,
        }
    )
    prior = tracker.lookup(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.update_user",
        resource_id=user_id,
        payload_digest=digest,
    )
    if prior is not None and prior.status == "succeeded":
        cached: AdminUserMutationResponse = prior.result
        return cached.model_copy(update={"request_id": req_id, "idempotent_replay": True})

    target = _load_target_user_with_scope(
        request, session, user_id, action="user.update_user"
    )
    if prior is not None and prior.status in {"accepted", "failed_timeout"}:
        matches_email = body.email is None or (target.email or "") == body.email.strip().lower()
        matches_first = body.first_name is None or (target.first_name or "") == body.first_name.strip()
        matches_last = body.last_name is None or (target.last_name or "") == body.last_name.strip()
        matches_ver = body.email_verified is None or target.email_verified is body.email_verified
        if matches_email and matches_first and matches_last and matches_ver:
            _audit(
                request,
                session,
                action="user.update_user",
                resource_type="user",
                resource_id=target.user_id,
                outcome="succeeded",
                reason_code="reconciled_after_timeout",
            )
            res = AdminUserMutationResponse(
                user=_to_admin_user_item(target),
                request_id=req_id,
                reconciled=True,
            )
            tracker.mark_succeeded(op_key, res)
            return res

    _check_expected_version(
        request,
        session,
        target,
        body.expected_version,
        action="user.update_user",
    )

    tracker.mark_accepted(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.update_user",
        resource_id=user_id,
        payload_digest=digest,
    )
    _audit(
        request,
        session,
        action="user.update_user",
        resource_type="user",
        resource_id=target.user_id,
        outcome="accepted",
        reason_code="pending_external_call",
    )

    kc = _get_keycloak_admin(request)
    try:
        updated = kc.update_user(
            user_id,
            email=body.email,
            first_name=body.first_name,
            last_name=body.last_name,
            email_verified=body.email_verified,
        )
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="user.update_user",
            resource_type="user",
            resource_id=user_id,
            exc=exc,
            op_key=op_key,
        )

    _audit(
        request,
        session,
        action="user.update_user",
        resource_type="user",
        resource_id=updated.user_id,
        outcome="succeeded",
        reason_code="user_updated",
    )
    res = AdminUserMutationResponse(user=_to_admin_user_item(updated), request_id=req_id)
    tracker.mark_succeeded(op_key, res)
    return res


@users_router.post("/users/{user_id}/disable", response_model=AdminUserMutationResponse)
def disable_user(
    user_id: str,
    request: Request,
    body: AccountActionRequest | None = None,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="user.disable_user",
            resource_type="user",
        )
    ),
    _reauth: SessionRecord = Depends(require_reauthenticated),
) -> AdminUserMutationResponse:
    """Lock an account in Keycloak, revoke active sessions, and block future sync requests."""
    payload = body or AccountActionRequest()
    req_id = get_request_id(request)
    op_key = _get_op_key(request)
    tracker = _get_tracker(request)
    digest = _payload_digest({"expected_version": payload.expected_version})
    prior = tracker.lookup(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.disable_user",
        resource_id=user_id,
        payload_digest=digest,
    )
    if prior is not None and prior.status == "succeeded":
        cached: AdminUserMutationResponse = prior.result
        return cached.model_copy(update={"request_id": req_id, "idempotent_replay": True})

    if user_id in {session.actor.subject, session.actor.actor_id}:
        _audit(
            request,
            session,
            action="user.disable_user",
            resource_type="user",
            resource_id=user_id,
            outcome="denied",
            reason_code="self_disable_blocked",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Không được tự khóa tài khoản của chính mình.",
            reason_code="self_disable_blocked",
        )

    target = _load_target_user_with_scope(
        request, session, user_id, action="user.disable_user"
    )
    kc = _get_keycloak_admin(request)
    if prior is not None and prior.status in {"accepted", "failed_timeout"} and not target.enabled:
        try:
            if kc.list_user_sessions(target.user_id):
                kc.logout_user_sessions(target.user_id)
        except KeycloakAdminError as exc:
            _raise_mapped_keycloak_error(
                request,
                session,
                action="user.disable_user",
                resource_type="user",
                resource_id=user_id,
                exc=exc,
                op_key=op_key,
            )
        _sync_local_account_status(request, target.user_id, enabled=False)
        _audit(
            request,
            session,
            action="user.disable_user",
            resource_type="user",
            resource_id=target.user_id,
            outcome="succeeded",
            reason_code="reconciled_after_timeout",
        )
        res = AdminUserMutationResponse(
            user=_to_admin_user_item(target),
            request_id=req_id,
            reconciled=True,
        )
        tracker.mark_succeeded(op_key, res)
        return res

    _check_expected_version(
        request,
        session,
        target,
        payload.expected_version,
        action="user.disable_user",
    )

    if AdminRole.SYSTEM_ADMIN.value in target.roles and target.enabled:
        try:
            other_admins = kc.count_enabled_users_with_role(
                AdminRole.SYSTEM_ADMIN.value,
                exclude_user_id=target.user_id,
            )
        except KeycloakAdminError as exc:
            _raise_mapped_keycloak_error(
                request,
                session,
                action="user.disable_user",
                resource_type="user",
                resource_id=user_id,
                exc=exc,
                op_key=op_key,
            )
        if other_admins == 0:
            _audit(
                request,
                session,
                action="user.disable_user",
                resource_type="user",
                resource_id=target.user_id,
                outcome="denied",
                reason_code="last_system_admin_protected",
            )
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Không thể khóa quản trị viên hệ thống đang hoạt động cuối cùng.",
                reason_code="last_system_admin_protected",
            )

    tracker.mark_accepted(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.disable_user",
        resource_id=user_id,
        payload_digest=digest,
    )
    _audit(
        request,
        session,
        action="user.disable_user",
        resource_type="user",
        resource_id=target.user_id,
        outcome="accepted",
        reason_code="pending_external_call",
    )

    try:
        updated = kc.set_user_enabled(user_id, enabled=False)
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="user.disable_user",
            resource_type="user",
            resource_id=user_id,
            exc=exc,
            op_key=op_key,
        )

    _sync_local_account_status(request, updated.user_id, enabled=False)
    _audit(
        request,
        session,
        action="user.disable_user",
        resource_type="user",
        resource_id=updated.user_id,
        outcome="succeeded",
        reason_code="user_disabled",
    )
    res = AdminUserMutationResponse(user=_to_admin_user_item(updated), request_id=req_id)
    tracker.mark_succeeded(op_key, res)
    return res


@users_router.post("/users/{user_id}/enable", response_model=AdminUserMutationResponse)
def enable_user(
    user_id: str,
    request: Request,
    body: AccountActionRequest | None = None,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="user.enable_user",
            resource_type="user",
        )
    ),
) -> AdminUserMutationResponse:
    """Unlock/enable an account in Keycloak and restore active status."""
    payload = body or AccountActionRequest()
    req_id = get_request_id(request)
    op_key = _get_op_key(request)
    tracker = _get_tracker(request)
    digest = _payload_digest({"expected_version": payload.expected_version})
    prior = tracker.lookup(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.enable_user",
        resource_id=user_id,
        payload_digest=digest,
    )
    if prior is not None and prior.status == "succeeded":
        cached: AdminUserMutationResponse = prior.result
        return cached.model_copy(update={"request_id": req_id, "idempotent_replay": True})

    target = _load_target_user_with_scope(
        request, session, user_id, action="user.enable_user"
    )
    if prior is not None and prior.status in {"accepted", "failed_timeout"} and target.enabled:
        _sync_local_account_status(request, target.user_id, enabled=True)
        _audit(
            request,
            session,
            action="user.enable_user",
            resource_type="user",
            resource_id=target.user_id,
            outcome="succeeded",
            reason_code="reconciled_after_timeout",
        )
        res = AdminUserMutationResponse(
            user=_to_admin_user_item(target),
            request_id=req_id,
            reconciled=True,
        )
        tracker.mark_succeeded(op_key, res)
        return res

    _check_expected_version(
        request,
        session,
        target,
        payload.expected_version,
        action="user.enable_user",
    )

    tracker.mark_accepted(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.enable_user",
        resource_id=user_id,
        payload_digest=digest,
    )
    _audit(
        request,
        session,
        action="user.enable_user",
        resource_type="user",
        resource_id=target.user_id,
        outcome="accepted",
        reason_code="pending_external_call",
    )

    kc = _get_keycloak_admin(request)
    try:
        updated = kc.set_user_enabled(user_id, enabled=True)
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="user.enable_user",
            resource_type="user",
            resource_id=user_id,
            exc=exc,
            op_key=op_key,
        )

    _sync_local_account_status(request, updated.user_id, enabled=True)
    _audit(
        request,
        session,
        action="user.enable_user",
        resource_type="user",
        resource_id=updated.user_id,
        outcome="succeeded",
        reason_code="user_enabled",
    )
    res = AdminUserMutationResponse(user=_to_admin_user_item(updated), request_id=req_id)
    tracker.mark_succeeded(op_key, res)
    return res


@users_router.post("/users/{user_id}/reset-password", response_model=ResetPasswordResponse)
def reset_user_password(
    user_id: str,
    request: Request,
    body: ResetPasswordRequest | None = None,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="user.reset_password",
            resource_type="user",
        )
    ),
) -> ResetPasswordResponse:
    """Trigger Keycloak password reset required-action flow without returning secrets."""
    payload = body or ResetPasswordRequest()
    allowed_actions = {"UPDATE_PASSWORD", "VERIFY_EMAIL", "CONFIGURE_TOTP"}
    actions = [a for a in payload.actions if a in allowed_actions] or ["UPDATE_PASSWORD"]

    req_id = get_request_id(request)
    op_key = _get_op_key(request)
    tracker = _get_tracker(request)
    digest = _payload_digest({"actions": sorted(actions), "expected_version": payload.expected_version})
    prior = tracker.lookup(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.reset_password",
        resource_id=user_id,
        payload_digest=digest,
    )
    if prior is not None and prior.status == "succeeded":
        cached: ResetPasswordResponse = prior.result
        return cached.model_copy(update={"request_id": req_id, "idempotent_replay": True})

    target = _load_target_user_with_scope(
        request, session, user_id, action="user.reset_password"
    )
    reconciled = False
    if prior is not None and prior.status in {"accepted", "failed_timeout"}:
        if all(a in target.required_actions for a in actions):
            _audit(
                request,
                session,
                action="user.reset_password",
                resource_type="user",
                resource_id=target.user_id,
                outcome="succeeded",
                reason_code="reconciled_after_timeout",
            )
            res = ResetPasswordResponse(
                user_id=target.user_id,
                actions=actions,
                sent=True,
                request_id=req_id,
                reconciled=True,
            )
            tracker.mark_succeeded(op_key, res)
            return res
        reconciled = True

    _check_expected_version(
        request,
        session,
        target,
        payload.expected_version,
        action="user.reset_password",
    )

    tracker.mark_accepted(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.reset_password",
        resource_id=user_id,
        payload_digest=digest,
    )
    _audit(
        request,
        session,
        action="user.reset_password",
        resource_type="user",
        resource_id=target.user_id,
        outcome="accepted",
        reason_code="pending_external_call",
    )

    kc = _get_keycloak_admin(request)
    try:
        kc.send_reset_password(user_id, actions=actions)
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="user.reset_password",
            resource_type="user",
            resource_id=user_id,
            exc=exc,
            op_key=op_key,
        )

    _audit(
        request,
        session,
        action="user.reset_password",
        resource_type="user",
        resource_id=target.user_id,
        outcome="succeeded",
        reason_code="reset_password_sent",
    )
    res = ResetPasswordResponse(
        user_id=target.user_id,
        actions=actions,
        sent=True,
        request_id=req_id,
        reconciled=reconciled,
    )
    tracker.mark_succeeded(op_key, res)
    return res


@users_router.post("/users/{user_id}/logout-sessions", response_model=LogoutSessionsResponse)
def logout_user_sessions(
    user_id: str,
    request: Request,
    body: AccountActionRequest | None = None,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="user.logout_sessions",
            resource_type="user",
        )
    ),
) -> LogoutSessionsResponse:
    """Terminate all active Keycloak and Web Admin sessions for an account."""
    payload = body or AccountActionRequest()
    req_id = get_request_id(request)
    op_key = _get_op_key(request)
    tracker = _get_tracker(request)
    digest = _payload_digest({"expected_version": payload.expected_version})
    prior = tracker.lookup(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.logout_sessions",
        resource_id=user_id,
        payload_digest=digest,
    )
    if prior is not None and prior.status == "succeeded":
        cached: LogoutSessionsResponse = prior.result
        return cached.model_copy(update={"request_id": req_id, "idempotent_replay": True})

    target = _load_target_user_with_scope(
        request, session, user_id, action="user.logout_sessions"
    )
    kc = _get_keycloak_admin(request)
    settings: IdentitySettings = request.app.state.identity_settings
    store: SessionStore = request.app.state.session_store

    if prior is not None and prior.status in {"accepted", "failed_timeout"}:
        try:
            active = kc.list_user_sessions(user_id)
        except KeycloakAdminError as exc:
            _raise_mapped_keycloak_error(
                request,
                session,
                action="user.logout_sessions",
                resource_type="user",
                resource_id=user_id,
                exc=exc,
                op_key=op_key,
            )
        if len(active) == 0:
            revoked_admin = store.revoke_sessions_for_subject(settings.oidc_issuer, user_id)
            _audit(
                request,
                session,
                action="user.logout_sessions",
                resource_type="user",
                resource_id=target.user_id,
                outcome="succeeded",
                reason_code="reconciled_after_timeout",
            )
            res = LogoutSessionsResponse(
                user_id=target.user_id,
                sessions_revoked=True,
                admin_sessions_revoked=revoked_admin,
                request_id=req_id,
                reconciled=True,
            )
            tracker.mark_succeeded(op_key, res)
            return res

    _check_expected_version(
        request,
        session,
        target,
        payload.expected_version,
        action="user.logout_sessions",
    )

    tracker.mark_accepted(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="user.logout_sessions",
        resource_id=user_id,
        payload_digest=digest,
    )
    _audit(
        request,
        session,
        action="user.logout_sessions",
        resource_type="user",
        resource_id=target.user_id,
        outcome="accepted",
        reason_code="pending_external_call",
    )

    try:
        kc.logout_user_sessions(user_id)
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="user.logout_sessions",
            resource_type="user",
            resource_id=user_id,
            exc=exc,
            op_key=op_key,
        )

    revoked_admin = store.revoke_sessions_for_subject(settings.oidc_issuer, user_id)
    _audit(
        request,
        session,
        action="user.logout_sessions",
        resource_type="user",
        resource_id=target.user_id,
        outcome="succeeded",
        reason_code="sessions_logged_out",
    )
    res = LogoutSessionsResponse(
        user_id=target.user_id,
        sessions_revoked=True,
        admin_sessions_revoked=revoked_admin,
        request_id=req_id,
    )
    tracker.mark_succeeded(op_key, res)
    return res


@users_router.get("/users/{user_id}/devices", response_model=AdminUserDevicesResponse)
def list_user_devices(
    user_id: str,
    request: Request,
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.ACCOUNT_OPERATOR,
            AdminRole.SYSTEM_ADMIN,
            action="device.list_devices",
            resource_type="device",
        )
    ),
) -> AdminUserDevicesResponse:
    """Return technical device metadata via admin.device_summary (strictly no keys/profiles)."""
    target = _load_target_user_with_scope(
        request,
        session,
        user_id,
        action="device.list_devices",
        resource_type="device",
    )
    settings: IdentitySettings = request.app.state.identity_settings
    sync_store: SyncStore = request.app.state.sync_store
    summary = sync_store.get_admin_device_summary(
        issuer=settings.oidc_issuer,
        subject=target.user_id,
    )
    _audit(
        request,
        session,
        action="device.list_devices",
        resource_type="device",
        resource_id=target.user_id,
        outcome="succeeded",
        reason_code="devices_listed",
    )
    return AdminUserDevicesResponse(
        user_id=target.user_id,
        account_id=summary.account_id,
        items=summary.items,
    )


@users_router.put("/staff/{staff_id}/roles", response_model=UpdateStaffRolesResponse)
def update_staff_roles(
    staff_id: str,
    body: UpdateStaffRolesRequest,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.SYSTEM_ADMIN,
            action="role.update_staff_roles",
            resource_type="role",
        )
    ),
    _reauth: SessionRecord = Depends(require_reauthenticated),
) -> UpdateStaffRolesResponse:
    """Update staff roles via Keycloak Admin REST; enforces self-grant and last-admin guards."""
    req_id = get_request_id(request)
    if staff_id in {session.actor.subject, session.actor.actor_id}:
        _audit(
            request,
            session,
            action="role.update_staff_roles",
            resource_type="role",
            resource_id=staff_id,
            outcome="denied",
            reason_code="self_role_grant_blocked",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Không được tự cấp hoặc thay đổi vai trò của chính mình.",
            reason_code="self_role_grant_blocked",
        )

    target_roles = sorted({r.value for r in body.roles})
    if not target_roles:
        _audit(
            request,
            session,
            action="role.update_staff_roles",
            resource_type="role",
            resource_id=staff_id,
            outcome="denied",
            reason_code="empty_roles_use_disable",
        )
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "Danh sách vai trò không được rỗng; hãy dùng thao tác khóa tài khoản để ngừng hoạt động.",
            reason_code="empty_roles_use_disable",
        )
    op_key = _get_op_key(request)
    tracker = _get_tracker(request)
    digest = _payload_digest({"roles": target_roles, "expected_version": body.expected_version})
    prior = tracker.lookup(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="role.update_staff_roles",
        resource_id=staff_id,
        payload_digest=digest,
    )
    if prior is not None and prior.status == "succeeded":
        cached: UpdateStaffRolesResponse = prior.result
        return cached.model_copy(update={"request_id": req_id, "idempotent_replay": True})

    kc = _get_keycloak_admin(request)
    try:
        target = kc.get_user(staff_id)
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="role.update_staff_roles",
            resource_type="role",
            resource_id=staff_id,
            exc=exc,
            op_key=op_key,
        )

    if target is None:
        _audit(
            request,
            session,
            action="role.update_staff_roles",
            resource_type="role",
            resource_id=staff_id,
            outcome="failed",
            reason_code="user_not_found",
        )
        raise ApiError(
            404,
            ApiErrorCode.NOT_FOUND,
            "Không tìm thấy tài khoản nhân viên trên Keycloak.",
            reason_code="user_not_found",
        )

    if "family_user" in target.roles and target_roles:
        _audit(
            request,
            session,
            action="role.update_staff_roles",
            resource_type="role",
            resource_id=staff_id,
            outcome="denied",
            reason_code="family_staff_separation",
        )
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "Không được cấp vai trò quản trị cho tài khoản gia đình.",
            reason_code="family_staff_separation",
        )

    current_admin_roles = sorted(r for r in target.roles if r in ADMIN_ROLES)
    if prior is not None and prior.status in {"accepted", "failed_timeout"} and current_admin_roles == target_roles:
        # The Keycloak role update may have succeeded before its response timed out.
        # Revoke sessions on reconciliation too, so a demoted user cannot keep the
        # privileges cached in an existing Web Admin session.
        settings: IdentitySettings = request.app.state.identity_settings
        store: SessionStore = request.app.state.session_store
        revoked_admin_sessions = store.revoke_sessions_for_subject(settings.oidc_issuer, staff_id)
        try:
            kc.logout_user_sessions(staff_id)
        except KeycloakAdminError as exc:
            _raise_mapped_keycloak_error(
                request,
                session,
                action="role.update_staff_roles",
                resource_type="role",
                resource_id=staff_id,
                exc=exc,
                op_key=op_key,
            )
        _audit(
            request,
            session,
            action="role.update_staff_roles",
            resource_type="role",
            resource_id=staff_id,
            outcome="succeeded",
            reason_code="reconciled_after_timeout",
        )
        res = UpdateStaffRolesResponse(
            staff_id=staff_id,
            roles=current_admin_roles,
            updated_by=session.actor.actor_id,
            state_version=target.state_version,
            request_id=req_id,
            reconciled=True,
            revoked_admin_sessions=revoked_admin_sessions,
        )
        tracker.mark_succeeded(op_key, res)
        return res

    _check_expected_version(
        request,
        session,
        target,
        body.expected_version,
        action="role.update_staff_roles",
        resource_type="role",
    )

    removing_sys_admin = (
        AdminRole.SYSTEM_ADMIN.value in current_admin_roles
        and AdminRole.SYSTEM_ADMIN.value not in target_roles
    )
    if removing_sys_admin:
        try:
            remaining_admins = kc.count_enabled_users_with_role(
                AdminRole.SYSTEM_ADMIN.value,
                exclude_user_id=target.user_id,
            )
        except KeycloakAdminError as exc:
            _raise_mapped_keycloak_error(
                request,
                session,
                action="role.update_staff_roles",
                resource_type="role",
                resource_id=staff_id,
                exc=exc,
                op_key=op_key,
            )
        if remaining_admins == 0:
            _audit(
                request,
                session,
                action="role.update_staff_roles",
                resource_type="role",
                resource_id=staff_id,
                outcome="denied",
                reason_code="last_system_admin_protected",
            )
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Không thể gỡ vai trò system_admin của quản trị viên hệ thống cuối cùng.",
                reason_code="last_system_admin_protected",
            )

    tracker.mark_accepted(
        op_key=op_key,
        actor_subject=session.actor.subject,
        action="role.update_staff_roles",
        resource_id=staff_id,
        payload_digest=digest,
    )
    _audit(
        request,
        session,
        action="role.update_staff_roles",
        resource_type="role",
        resource_id=staff_id,
        outcome="accepted",
        reason_code="pending_external_call",
    )

    try:
        updated = kc.set_user_realm_roles(staff_id, roles=target_roles)
    except KeycloakAdminError as exc:
        _raise_mapped_keycloak_error(
            request,
            session,
            action="role.update_staff_roles",
            resource_type="role",
            resource_id=staff_id,
            exc=exc,
            op_key=op_key,
        )

    # Roles live in the session for its whole TTL: without revoking, a demoted
    # staff member keeps the old privileges until the session expires (8h).
    settings: IdentitySettings = request.app.state.identity_settings
    store: SessionStore = request.app.state.session_store
    revoked_roles = set(current_admin_roles) - set(target_roles)
    revoked_admin_sessions = store.revoke_sessions_for_subject(settings.oidc_issuer, staff_id)
    if revoked_roles:
        try:
            kc.logout_user_sessions(staff_id)
        except KeycloakAdminError as exc:
            # The local revocation already applied; surface the partial failure.
            _raise_mapped_keycloak_error(
                request,
                session,
                action="role.update_staff_roles",
                resource_type="role",
                resource_id=staff_id,
                exc=exc,
                op_key=op_key,
            )

    applied_roles = sorted(r for r in updated.roles if r in ADMIN_ROLES)
    _audit(
        request,
        session,
        action="role.update_staff_roles",
        resource_type="role",
        resource_id=staff_id,
        outcome="succeeded",
        reason_code="roles_updated",
    )
    res = UpdateStaffRolesResponse(
        staff_id=staff_id,
        roles=applied_roles,
        updated_by=session.actor.actor_id,
        state_version=updated.state_version,
        request_id=req_id,
        revoked_admin_sessions=revoked_admin_sessions,
    )
    tracker.mark_succeeded(op_key, res)
    return res
