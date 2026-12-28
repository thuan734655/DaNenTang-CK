"""AD-TC-01 and ID-01 verification suite for Keycloak OIDC, sessions, CSRF, /me, and guards."""

from datetime import datetime, timedelta, timezone
import uuid

from fastapi.testclient import TestClient
import jwt

from backend.app import create_app
from backend.identity.audit import InMemoryAuditLogger
from backend.identity.config import IdentitySettings
from backend.identity.oidc import InMemoryAccountStatusChecker, KeycloakAccountStatusChecker

TEST_SECRET = "dev-test-hs256-secret-32-bytes-minimum!!"
ISSUER = "http://localhost:8080/realms/nutriguard-dev"


def _make_token(
    *,
    subject: str,
    username: str,
    roles: list[str],
    audience: str = "nutriguard-admin",
    issuer: str = ISSUER,
    expires_delta: timedelta = timedelta(minutes=15),
    issued_at_offset: timedelta = timedelta(seconds=0),
    auth_time_offset: timedelta | None = None,
) -> str:
    now = datetime.now(timezone.utc)
    iat = int((now + issued_at_offset).timestamp())
    payload = {
        "iss": issuer,
        "sub": subject,
        "aud": audience,
        "jti": str(uuid.uuid4()),
        "preferred_username": username,
        "actor_id": subject,
        "realm_access": {"roles": roles},
        "iat": iat,
        "auth_time": int((now + auth_time_offset).timestamp()) if auth_time_offset is not None else iat,
        "exp": int((now + expires_delta).timestamp()),
    }
    return jwt.encode(payload, TEST_SECRET, algorithm="HS256")


def _build_test_env():
    settings = IdentitySettings(
        oidc_issuer=ISSUER,
        dev_hs256_secret=TEST_SECRET,
        cookie_secure=False,
        reauth_max_age_seconds=900,
    )
    audit = InMemoryAuditLogger()
    account_status = InMemoryAccountStatusChecker()
    app = create_app(settings=settings, audit_logger=audit, account_status=account_status)
    client = TestClient(app)
    return client, audit, account_status, app


def _login_admin(
    client: TestClient,
    *,
    subject: str,
    username: str,
    roles: list[str],
    mark_reauthenticated: bool = True,
) -> tuple[str, dict]:
    token = _make_token(subject=subject, username=username, roles=roles)
    resp = client.post(
        "/v1/admin/auth/callback",
        json={"id_token": token, "mark_reauthenticated": mark_reauthenticated},
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    return data["csrf_token"], data["me"]


def test_unauthenticated_returns_401_and_audits():
    client, audit, _, _ = _build_test_env()
    resp = client.get("/v1/admin/me")
    assert resp.status_code == 401
    assert resp.json()["code"] == "UNAUTHENTICATED"
    events = audit.list_events()
    assert events[0].outcome == "denied"
    assert events[0].reason_code == "unauthenticated"


def test_family_account_blocked_from_admin_403():
    client, audit, _, _ = _build_test_env()
    token = _make_token(
        subject="10000000-0000-4000-8000-000000000001",
        username="family-dev-001",
        roles=["family_user"],
    )
    resp = client.post("/v1/admin/auth/callback", json={"id_token": token})
    assert resp.status_code == 403
    assert resp.json()["code"] == "FORBIDDEN"
    events = audit.list_events()
    assert events[0].outcome == "denied"
    assert events[0].actor_subject == "10000000-0000-4000-8000-000000000001"
    assert events[0].reason_code == "non_staff_account"


def test_catalog_editor_permissions_and_actor_derived_from_session(monkeypatch):
    client, audit, _, _ = _build_test_env()
    csrf, me = _login_admin(
        client,
        subject="staff-editor-001",
        username="catalog-editor-001",
        roles=["catalog_editor"],
    )
    assert me["actor_id"] == "staff-editor-001"
    assert me["roles"] == ["catalog_editor"]

    # CAT-04 rejects actor overrides and requires a complete snapshot.
    from backend.tests.test_cat04 import DRAFT
    from backend.admin import products
    def save(request, session, target, body, action):
        return dict(product_id=target,label_id=1,revision=2,status="draft",
                    created_by=session.actor.actor_id)
    monkeypatch.setattr(products,"command",save)
    spoofed = client.post("/v1/admin/products/sku-001/labels",
                          json={**DRAFT,"actor_id":"spoofed-admin"},headers={"X-CSRF-Token":csrf})
    assert spoofed.status_code == 422
    ok_resp = client.post(
        "/v1/admin/products/sku-001/labels",
        json=DRAFT,
        headers={"X-CSRF-Token": csrf},
    )
    assert ok_resp.status_code == 200
    assert ok_resp.json()["created_by"] == "staff-editor-001"

    # Denied: catalog_editor cannot list users or update staff roles.
    users_resp = client.get("/v1/admin/users")
    assert users_resp.status_code == 403
    assert users_resp.json()["code"] == "FORBIDDEN"

    roles_resp = client.put(
        "/v1/admin/staff/staff-other-002/roles",
        json={"roles": ["system_admin"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert roles_resp.status_code == 403

    latest = audit.list_events(limit=1)[0]
    assert latest.outcome == "denied"
    assert latest.actor_subject == "staff-editor-001"


def test_account_operator_cannot_review_label():
    client, audit, _, _ = _build_test_env()
    csrf, _ = _login_admin(
        client,
        subject="staff-op-001",
        username="account-operator-001",
        roles=["account_operator"],
    )
    assert client.get("/v1/admin/users").status_code == 200
    denied = client.post(
        "/v1/admin/labels/lbl-001/reviews",
        json={"verdict": "approved"},
        headers={"X-CSRF-Token": csrf},
    )
    assert denied.status_code == 403
    assert audit.list_events(limit=1)[0].outcome == "denied"


def test_csrf_required_for_cookie_writes():
    client, audit, _, _ = _build_test_env()
    _login_admin(
        client,
        subject="staff-editor-001",
        username="catalog-editor-001",
        roles=["catalog_editor"],
    )
    no_csrf = client.post("/v1/admin/products/sku-001/labels", json={"revision_note": "No CSRF"})
    assert no_csrf.status_code == 403
    assert audit.list_events(limit=1)[0].reason_code == "csrf_mismatch"


def test_logout_and_session_expiry_reject_subsequent_requests():
    client, _, _, app = _build_test_env()
    csrf, _ = _login_admin(
        client,
        subject="staff-admin-001",
        username="admin-dev",
        roles=["system_admin"],
    )
    assert client.get("/v1/admin/me").status_code == 200

    logout_resp = client.post("/v1/admin/auth/logout", headers={"X-CSRF-Token": csrf})
    assert logout_resp.status_code == 200
    assert client.get("/v1/admin/me").status_code == 401

    # Re-login and simulate expired session.
    _login_admin(
        client,
        subject="staff-admin-001",
        username="admin-dev",
        roles=["system_admin"],
    )
    for session in app.state.session_store._sessions.values():
        session.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
    assert client.get("/v1/admin/me").status_code == 401


def test_reauthentication_required_for_role_changes():
    client, _, _, _ = _build_test_env()
    csrf, _ = _login_admin(
        client,
        subject="staff-admin-001",
        username="admin-dev",
        roles=["system_admin"],
        mark_reauthenticated=False,
    )
    denied = client.put(
        "/v1/admin/staff/staff-editor-001/roles",
        json={"roles": ["catalog_editor", "catalog_reviewer"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert denied.status_code == 403

    fresh_token = _make_token(
        subject="staff-admin-001",
        username="admin-dev",
        roles=["system_admin"],
    )
    reauth_resp = client.post(
        "/v1/admin/auth/reauthenticate",
        json={"id_token": fresh_token},
        headers={"X-CSRF-Token": csrf},
    )
    assert reauth_resp.status_code == 200
    assert reauth_resp.json()["reauthenticated_at"] is not None

    allowed = client.put(
        "/v1/admin/staff/staff-editor-001/roles",
        json={"roles": ["catalog_editor", "catalog_reviewer"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert allowed.status_code == 200
    assert allowed.json()["roles"] == ["catalog_editor", "catalog_reviewer"]


def test_mobile_bearer_guard_and_account_lock_enforcement():
    client, _, account_status, _ = _build_test_env()
    mobile_token = _make_token(
        subject="10000000-0000-4000-8000-000000000001",
        username="family-dev-001",
        roles=["family_user"],
        audience="nutriguard-mobile",
    )
    ok_resp = client.get(
        "/v1/mobile/auth/me",
        headers={"Authorization": f"Bearer {mobile_token}"},
    )
    assert ok_resp.status_code == 200
    assert ok_resp.json()["username"] == "family-dev-001"

    # Wrong audience (admin token sent to mobile endpoint) must fail.
    admin_token = _make_token(
        subject="staff-admin-001",
        username="admin-dev",
        roles=["system_admin"],
        audience="nutriguard-admin",
    )
    wrong_aud = client.get(
        "/v1/mobile/auth/me",
        headers={"Authorization": f"Bearer {admin_token}"},
    )
    assert wrong_aud.status_code == 401

    # Locking account blocks pre-issued token immediately.
    account_status.set_disabled(ISSUER, "10000000-0000-4000-8000-000000000001", True)
    locked_resp = client.get(
        "/v1/mobile/auth/me",
        headers={"Authorization": f"Bearer {mobile_token}"},
    )
    assert locked_resp.status_code == 401


def test_pkce_login_url_generation():
    client, _, _, _ = _build_test_env()
    resp = client.get("/v1/admin/auth/login-url")
    assert resp.status_code == 200
    data = resp.json()
    assert "code_challenge=" in data["authorization_url"]
    assert "code_challenge_method=S256" in data["authorization_url"]
    assert "client_id=nutriguard-admin" in data["authorization_url"]


def test_get_callback_rejects_invalid_pkce_state():
    client, _, _, _ = _build_test_env()
    resp = client.get("/v1/admin/auth/callback?code=dummy-code&state=invalid-state")
    assert resp.status_code == 401
    assert resp.json()["code"] == "UNAUTHENTICATED"


def test_reauth_rejects_token_replay_and_stale_auth_time():
    client, audit, _, _ = _build_test_env()
    login_token = _make_token(
        subject="staff-admin-001",
        username="admin-dev",
        roles=["system_admin"],
    )
    login_resp = client.post(
        "/v1/admin/auth/callback",
        json={"id_token": login_token, "mark_reauthenticated": False},
    )
    assert login_resp.status_code == 200
    csrf = login_resp.json()["csrf_token"]

    # Replaying the initial login token must be rejected.
    replay_login = client.post(
        "/v1/admin/auth/reauthenticate",
        json={"id_token": login_token},
        headers={"X-CSRF-Token": csrf},
    )
    assert replay_login.status_code == 403
    assert audit.list_events(limit=1)[0].reason_code == "reauth_token_replayed"

    # Stale auth_time (> 180s) must be rejected.
    stale_token = _make_token(
        subject="staff-admin-001",
        username="admin-dev",
        roles=["system_admin"],
        auth_time_offset=timedelta(minutes=-10),
    )
    stale_resp = client.post(
        "/v1/admin/auth/reauthenticate",
        json={"id_token": stale_token},
        headers={"X-CSRF-Token": csrf},
    )
    assert stale_resp.status_code == 403
    assert audit.list_events(limit=1)[0].reason_code == "stale_reauth_token"

    # Fresh token works once, then cannot be replayed a second time.
    fresh_token = _make_token(
        subject="staff-admin-001",
        username="admin-dev",
        roles=["system_admin"],
    )
    ok_resp = client.post(
        "/v1/admin/auth/reauthenticate",
        json={"id_token": fresh_token},
        headers={"X-CSRF-Token": csrf},
    )
    assert ok_resp.status_code == 200

    replay_fresh = client.post(
        "/v1/admin/auth/reauthenticate",
        json={"id_token": fresh_token},
        headers={"X-CSRF-Token": csrf},
    )
    assert replay_fresh.status_code == 403
    assert audit.list_events(limit=1)[0].reason_code == "reauth_token_replayed"

    reauth_url = client.get("/v1/admin/auth/login-url?reauth=true")
    assert reauth_url.status_code == 200
    assert "prompt=login" in reauth_url.json()["authorization_url"]
    assert "max_age=0" in reauth_url.json()["authorization_url"]


def test_callback_rejects_raw_id_token_without_dev_secret():
    prod_settings = IdentitySettings(oidc_issuer=ISSUER, dev_hs256_secret=None, cookie_secure=False)
    prod_app = create_app(settings=prod_settings, audit_logger=InMemoryAuditLogger())
    prod_client = TestClient(prod_app)
    resp = prod_client.post("/v1/admin/auth/callback", json={"id_token": "raw.jwt.token"})
    assert resp.status_code == 401
    assert resp.json()["code"] == "UNAUTHENTICATED"


def test_keycloak_account_status_checker_fails_closed_without_secret():
    checker = KeycloakAccountStatusChecker(IdentitySettings(oidc_issuer=ISSUER, keycloak_service_client_secret=None))
    assert checker.is_active(ISSUER, "user-123") is False


def test_role_update_checks_role_before_reauth_and_lists_roles():
    client, audit, _, _ = _build_test_env()
    csrf, _ = _login_admin(
        client,
        subject="staff-editor-001",
        username="catalog-editor-001",
        roles=["catalog_editor"],
        mark_reauthenticated=False,
    )
    denied = client.put(
        "/v1/admin/staff/staff-other-002/roles",
        json={"roles": ["system_admin"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert denied.status_code == 403
    assert audit.list_events(limit=1)[0].reason_code == "insufficient_role"

    roles_resp = client.get("/v1/admin/roles")
    assert roles_resp.status_code == 200
    assert "system_admin" in roles_resp.json()["roles"]
    assert len(roles_resp.json()["roles"]) == 9
