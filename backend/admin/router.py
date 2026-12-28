"""Web Admin authentication, /v1/admin/me, CSRF, and RBAC-guarded endpoints."""

from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request, Response
import httpx
from pydantic import BaseModel, Field

from backend.identity.audit import AuditLogger
from backend.identity.config import IdentitySettings
from backend.identity.guards import (
    get_request_id,
    require_admin_session,
    require_csrf,
    require_reauthenticated,
    require_roles,
)
from backend.identity.models import (
    ADMIN_ROLES,
    AdminMeResponse,
    AdminRole,
    ApiError,
    ApiErrorCode,
    SessionRecord,
)
from backend.identity.oidc import OidcTokenVerifier, generate_pkce_pair, token_sha256
from backend.identity.session import SessionStore
from .products import router as products_router
from .overview import router as overview_router
from .users import users_router

router = APIRouter(prefix="/v1/admin", tags=["admin"])
router.include_router(users_router)
router.include_router(overview_router)
router.include_router(products_router)


class AdminCallbackRequest(BaseModel):
    """OIDC callback payload supporting authorization code exchange or verified dev token."""

    code: str | None = None
    state: str | None = None
    id_token: str | None = None
    mark_reauthenticated: bool = True


class ReauthRequest(BaseModel):
    """Re-authentication payload supporting PKCE prompt=login code or dev token."""

    code: str | None = None
    state: str | None = None
    id_token: str | None = None




def _to_me_response(session: SessionRecord) -> AdminMeResponse:
    return AdminMeResponse(
        actor_id=session.actor.actor_id,
        username=session.actor.username,
        roles=[r for r in session.actor.roles if r in ADMIN_ROLES],
        reauthenticated_at=session.reauthenticated_at,
        session_expires_at=session.expires_at,
    )


async def _exchange_keycloak_code(
    settings: IdentitySettings,
    code: str,
    code_verifier: str,
) -> str:
    token_url = f"{settings.oidc_issuer.rstrip('/')}/protocol/openid-connect/token"
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.post(
            token_url,
            data={
                "grant_type": "authorization_code",
                "client_id": settings.admin_client_id,
                "client_secret": settings.admin_client_secret,
                "code": code,
                "redirect_uri": settings.admin_redirect_uri,
                "code_verifier": code_verifier,
            },
        )
    if resp.status_code != 200:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Không thể xác thực mã đăng nhập Keycloak.",
            reason_code="oidc_code_exchange_failed",
        )
    payload = resp.json()
    token = payload.get("id_token") or payload.get("access_token")
    if not token:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Thiếu token từ Keycloak.",
            reason_code="missing_oidc_token",
        )
    return str(token)


@router.get("/auth/login-url")
def get_admin_login_url(request: Request, reauth: bool = False) -> dict[str, str]:
    """Generate Keycloak Authorization Code + PKCE URL for Web Admin login or re-auth."""
    settings: IdentitySettings = request.app.state.identity_settings
    store: SessionStore = request.app.state.session_store
    verifier, challenge = generate_pkce_pair()
    state = store.create_pkce_state(verifier)
    query: dict[str, str] = {
        "client_id": settings.admin_client_id,
        "response_type": "code",
        "scope": "openid profile email",
        "redirect_uri": settings.admin_redirect_uri,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    }
    if reauth:
        query["prompt"] = "login"
        query["max_age"] = "0"
    params = urlencode(query)
    auth_endpoint = f"{settings.oidc_issuer.rstrip('/')}/protocol/openid-connect/auth"
    return {"authorization_url": f"{auth_endpoint}?{params}", "state": state}


@router.get("/auth/callback")
async def admin_auth_callback_get(
    code: str,
    state: str,
    request: Request,
    response: Response,
) -> dict[str, object]:
    """Handle browser OIDC Authorization Code + PKCE redirect callback."""
    return await admin_auth_callback(
        AdminCallbackRequest(code=code, state=state),
        request,
        response,
    )


@router.post("/auth/callback")
async def admin_auth_callback(
    body: AdminCallbackRequest,
    request: Request,
    response: Response,
) -> dict[str, object]:
    """Establish HttpOnly cookie session after OIDC verification."""
    settings: IdentitySettings = request.app.state.identity_settings
    store: SessionStore = request.app.state.session_store
    verifier: OidcTokenVerifier = request.app.state.token_verifier
    audit: AuditLogger = request.app.state.audit_logger
    req_id = get_request_id(request)

    raw_token: str | None = None
    if body.id_token is not None:
        if not settings.dev_hs256_secret:
            raise ApiError(
                401,
                ApiErrorCode.UNAUTHENTICATED,
                "Bắt buộc đăng nhập qua luồng OIDC Authorization Code + PKCE.",
                reason_code="pkce_required",
            )
        raw_token = body.id_token

    if not raw_token:
        if not body.code or not body.state:
            raise ApiError(
                401,
                ApiErrorCode.UNAUTHENTICATED,
                "Thiếu mã xác thực OIDC.",
                reason_code="missing_auth_code",
            )
        pkce_state = store.consume_pkce_state(body.state)
        if pkce_state is None:
            raise ApiError(
                401,
                ApiErrorCode.UNAUTHENTICATED,
                "Trạng thái PKCE không hợp lệ hoặc đã hết hạn.",
                reason_code="invalid_pkce_state",
            )
        raw_token = await _exchange_keycloak_code(settings, body.code, pkce_state.code_verifier)

    actor = verifier.verify_token(raw_token, expected_audience=settings.admin_client_id)
    staff_roles = [r for r in actor.roles if r in ADMIN_ROLES]
    if not staff_roles:
        audit.record(
            request_id=req_id,
            actor_issuer=actor.issuer,
            actor_subject=actor.subject,
            action="auth.admin_login",
            resource_type="user",
            resource_id=actor.subject,
            outcome="denied",
            reason_code="non_staff_account",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Tài khoản không có quyền truy cập Web Admin.",
            reason_code="non_staff_account",
        )

    reauth_initial = body.mark_reauthenticated if settings.dev_hs256_secret else True
    session = store.create_session(actor, reauthenticated=reauth_initial)
    store.register_consumed_token(session, token_sha256(raw_token))
    response.set_cookie(
        key=settings.session_cookie_name,
        value=session.session_id,
        httponly=True,
        secure=settings.cookie_secure,
        samesite=settings.cookie_samesite,  # type: ignore[arg-type]
        max_age=settings.session_ttl_seconds,
        path="/",
    )
    audit.record(
        request_id=req_id,
        actor_issuer=actor.issuer,
        actor_subject=actor.subject,
        action="auth.admin_login",
        resource_type="user",
        resource_id=actor.subject,
        outcome="succeeded",
        reason_code="login_ok",
    )
    return {
        "me": _to_me_response(session).model_dump(mode="json"),
        "csrf_token": session.csrf_token,
    }


@router.post("/auth/logout")
def admin_logout(
    request: Request,
    response: Response,
    session: SessionRecord = Depends(require_csrf),
) -> dict[str, bool]:
    """Revoke current server session and clear cookie."""
    settings: IdentitySettings = request.app.state.identity_settings
    store: SessionStore = request.app.state.session_store
    audit: AuditLogger = request.app.state.audit_logger
    store.revoke_session(session.session_id)
    response.delete_cookie(key=settings.session_cookie_name, path="/")
    audit.record(
        request_id=get_request_id(request),
        actor_issuer=session.actor.issuer,
        actor_subject=session.actor.subject,
        action="auth.admin_logout",
        resource_type="user",
        resource_id=session.actor.subject,
        outcome="succeeded",
        reason_code="logout_ok",
    )
    return {"logged_out": True}


@router.post("/auth/reauthenticate", response_model=AdminMeResponse)
async def admin_reauthenticate(
    body: ReauthRequest,
    request: Request,
    session: SessionRecord = Depends(require_csrf),
) -> AdminMeResponse:
    """Refresh reauthenticated_at using a fresh, non-replayed OIDC token."""
    settings: IdentitySettings = request.app.state.identity_settings
    store: SessionStore = request.app.state.session_store
    verifier: OidcTokenVerifier = request.app.state.token_verifier
    audit: AuditLogger = request.app.state.audit_logger
    req_id = get_request_id(request)

    raw_token: str | None = None
    if body.id_token is not None:
        if not settings.dev_hs256_secret:
            raise ApiError(
                401,
                ApiErrorCode.UNAUTHENTICATED,
                "Xác thực lại bắt buộc qua luồng OIDC PKCE (prompt=login).",
                reason_code="pkce_required",
            )
        raw_token = body.id_token

    if not raw_token:
        if not body.code or not body.state:
            raise ApiError(
                401,
                ApiErrorCode.UNAUTHENTICATED,
                "Thiếu mã xác thực lại OIDC.",
                reason_code="missing_auth_code",
            )
        pkce_state = store.consume_pkce_state(body.state)
        if pkce_state is None:
            raise ApiError(
                401,
                ApiErrorCode.UNAUTHENTICATED,
                "Trạng thái PKCE không hợp lệ hoặc đã hết hạn.",
                reason_code="invalid_pkce_state",
            )
        raw_token = await _exchange_keycloak_code(settings, body.code, pkce_state.code_verifier)

    reauth_actor = verifier.verify_token(raw_token, expected_audience=settings.admin_client_id)
    if reauth_actor.subject != session.actor.subject or reauth_actor.issuer != session.actor.issuer:
        audit.record(
            request_id=req_id,
            actor_issuer=session.actor.issuer,
            actor_subject=session.actor.subject,
            action="auth.admin_reauth",
            resource_type="user",
            resource_id=session.actor.subject,
            outcome="denied",
            reason_code="subject_mismatch",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Danh tính xác thực lại không khớp với phiên hiện tại.",
            reason_code="subject_mismatch",
        )

    now = datetime.now(timezone.utc)
    auth_ts = reauth_actor.auth_time or reauth_actor.issued_at
    if auth_ts is None or (now - auth_ts) > timedelta(seconds=settings.reauth_token_max_age_seconds):
        audit.record(
            request_id=req_id,
            actor_issuer=session.actor.issuer,
            actor_subject=session.actor.subject,
            action="auth.admin_reauth",
            resource_type="user",
            resource_id=session.actor.subject,
            outcome="denied",
            reason_code="stale_reauth_token",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Token xác thực lại quá cũ, vui lòng đăng nhập lại.",
            reason_code="stale_reauth_token",
        )

    if not store.register_consumed_token(session, token_sha256(raw_token)):
        audit.record(
            request_id=req_id,
            actor_issuer=session.actor.issuer,
            actor_subject=session.actor.subject,
            action="auth.admin_reauth",
            resource_type="user",
            resource_id=session.actor.subject,
            outcome="denied",
            reason_code="reauth_token_replayed",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Token xác thực lại đã được sử dụng trước đó.",
            reason_code="reauth_token_replayed",
        )

    updated = store.mark_reauthenticated(session.session_id, now=now)
    assert updated is not None
    audit.record(
        request_id=req_id,
        actor_issuer=session.actor.issuer,
        actor_subject=session.actor.subject,
        action="auth.admin_reauth",
        resource_type="user",
        resource_id=session.actor.subject,
        outcome="succeeded",
        reason_code="reauth_ok",
    )
    return _to_me_response(updated)


@router.get("/me", response_model=AdminMeResponse)
def get_admin_me(
    response: Response,
    session: SessionRecord = Depends(
        require_roles(action="auth.read_me", resource_type="user")
    ),
) -> AdminMeResponse:
    """Return current verified staff session metadata per admin-me.sample.json."""
    response.headers["X-CSRF-Token"] = session.csrf_token
    return _to_me_response(session)




@router.get("/roles")
def list_roles(
    _session: SessionRecord = Depends(
        require_roles(
            *ADMIN_ROLES,
            action="role.list_roles",
            resource_type="role",
        )
    ),
) -> dict[str, object]:
    """Return available Web Admin staff roles per docs/WEB-ADMIN.md."""
    return {"roles": sorted(ADMIN_ROLES)}
