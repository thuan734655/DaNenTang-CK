"""FastAPI guards for Web Admin session, CSRF, RBAC, re-auth, and Mobile Bearer JWT."""

from collections.abc import Callable
from datetime import datetime, timedelta, timezone
import uuid

from fastapi import Depends, Request

from .audit import AuditLogger
from .config import IdentitySettings
from .models import (
    ADMIN_ROLES,
    ApiError,
    ApiErrorCode,
    AuthenticatedActor,
    ResourceType,
    SessionRecord,
)
from .oidc import AccountStatusChecker, OidcTokenVerifier
from .session import SessionStore


def get_request_id(request: Request) -> str:
    """Return validated UUID request_id attached by request middleware."""
    raw = getattr(request.state, "request_id", None)
    if raw:
        return str(raw)
    return str(uuid.uuid4())


def _get_settings(request: Request) -> IdentitySettings:
    return request.app.state.identity_settings


def _get_session_store(request: Request) -> SessionStore:
    return request.app.state.session_store


def _get_audit_logger(request: Request) -> AuditLogger:
    return request.app.state.audit_logger


def _get_account_status(request: Request) -> AccountStatusChecker:
    return request.app.state.account_status


def _get_token_verifier(request: Request) -> OidcTokenVerifier:
    return request.app.state.token_verifier


def require_admin_session(request: Request) -> SessionRecord:
    """Validate cookie-backed admin session and verify account is not locked."""
    settings = _get_settings(request)
    store = _get_session_store(request)
    audit = _get_audit_logger(request)
    account_status = _get_account_status(request)
    req_id = get_request_id(request)

    session_id = request.cookies.get(settings.session_cookie_name)
    session = store.get_active_session(session_id)
    if session is None:
        audit.record(
            request_id=req_id,
            actor_issuer="anonymous",
            actor_subject="anonymous",
            action="auth.session_check",
            resource_type="audit",
            resource_id="admin_session",
            outcome="denied",
            reason_code="unauthenticated",
        )
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Phiên đăng nhập không hợp lệ hoặc đã hết hạn.",
            reason_code="unauthenticated",
        )

    if not account_status.is_active(session.actor.issuer, session.actor.subject):
        store.revoke_session(session.session_id)
        audit.record(
            request_id=req_id,
            actor_issuer=session.actor.issuer,
            actor_subject=session.actor.subject,
            action="auth.session_check",
            resource_type="user",
            resource_id=session.actor.subject,
            outcome="denied",
            reason_code="account_disabled",
        )
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Tài khoản đã bị khóa hoặc vô hiệu hóa.",
            reason_code="account_disabled",
        )

    return session


def require_csrf(
    request: Request,
    session: SessionRecord = Depends(require_admin_session),
) -> SessionRecord:
    """Verify X-CSRF-Token header on state-changing Web Admin requests."""
    if request.method.upper() in {"POST", "PUT", "PATCH", "DELETE"}:
        settings = _get_settings(request)
        store = _get_session_store(request)
        audit = _get_audit_logger(request)
        provided = request.headers.get(settings.csrf_header_name)
        if not store.verify_csrf(session, provided):
            audit.record(
                request_id=get_request_id(request),
                actor_issuer=session.actor.issuer,
                actor_subject=session.actor.subject,
                action="auth.csrf_check",
                resource_type="audit",
                resource_id=request.url.path,
                outcome="denied",
                reason_code="csrf_mismatch",
            )
            raise ApiError(
                403,
                ApiErrorCode.FORBIDDEN,
                "Thiếu hoặc sai mã CSRF cho thao tác ghi.",
                reason_code="csrf_mismatch",
            )
    return session


def require_roles(
    *allowed_roles: str,
    action: str = "auth.authorize",
    resource_type: ResourceType = "audit",
) -> Callable[..., SessionRecord]:
    """Enforce staff roles and block family accounts on Web Admin routes."""
    allowed = set(allowed_roles)

    def _dependency(
        request: Request,
        session: SessionRecord = Depends(require_admin_session),
    ) -> SessionRecord:
        audit = _get_audit_logger(request)
        req_id = get_request_id(request)
        actor_roles = set(session.actor.roles)
        staff_roles = actor_roles & ADMIN_ROLES

        # Family accounts or actors without any matching admin role are denied and audited.
        if not staff_roles or (allowed and not (staff_roles & allowed)):
            audit.record(
                request_id=req_id,
                actor_issuer=session.actor.issuer,
                actor_subject=session.actor.subject,
                action=action,
                resource_type=resource_type,
                resource_id=request.url.path,
                outcome="denied",
                reason_code="insufficient_role",
            )
            raise ApiError(
                403,
                ApiErrorCode.FORBIDDEN,
                "Tài khoản không có quyền thực hiện thao tác này.",
                reason_code="insufficient_role",
            )
        return session

    return _dependency


def require_reauthenticated(
    request: Request,
    session: SessionRecord = Depends(require_admin_session),
) -> SessionRecord:
    """Require a fresh reauthenticated_at timestamp for sensitive operations."""
    settings = _get_settings(request)
    audit = _get_audit_logger(request)
    now = datetime.now(timezone.utc)
    max_age = timedelta(seconds=settings.reauth_max_age_seconds)

    if session.reauthenticated_at is None or (now - session.reauthenticated_at) > max_age:
        audit.record(
            request_id=get_request_id(request),
            actor_issuer=session.actor.issuer,
            actor_subject=session.actor.subject,
            action="auth.reauth_check",
            resource_type="role",
            resource_id=request.url.path,
            outcome="denied",
            reason_code="reauth_required",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Thao tác nhạy cảm yêu cầu xác thực lại phiên.",
            reason_code="reauth_required",
        )
    return session


def require_mobile_bearer(request: Request) -> AuthenticatedActor:
    """Validate OIDC Bearer JWT for mobile app endpoints (issuer, audience, active account)."""
    audit = _get_audit_logger(request)
    settings = _get_settings(request)
    verifier = _get_token_verifier(request)
    req_id = get_request_id(request)

    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        audit.record(
            request_id=req_id,
            actor_issuer="anonymous",
            actor_subject="anonymous",
            action="mobile.bearer_check",
            resource_type="user",
            resource_id="mobile_bearer",
            outcome="denied",
            reason_code="missing_bearer",
        )
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Phiên đăng nhập không hợp lệ hoặc đã hết hạn.",
            reason_code="missing_bearer",
        )

    token = auth_header.removeprefix("Bearer ").strip()
    try:
        return verifier.verify_token(token, expected_audience=settings.mobile_client_id)
    except ApiError as err:
        audit.record(
            request_id=req_id,
            actor_issuer=settings.oidc_issuer,
            actor_subject="unknown",
            action="mobile.bearer_check",
            resource_type="user",
            resource_id="mobile_bearer",
            outcome="denied",
            reason_code=err.reason_code,
        )
        raise
