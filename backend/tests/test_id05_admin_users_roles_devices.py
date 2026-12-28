"""ID-05 / AD-TC-04 / AD-TC-01 verification suite for Web Admin users, roles, and devices."""

import base64
from datetime import datetime, timedelta, timezone
import json
import secrets
import uuid

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, x25519
from fastapi.testclient import TestClient
import httpx
import jwt

from backend.app import create_app
from backend.identity.audit import InMemoryAuditLogger
from backend.identity.config import IdentitySettings
from backend.identity.keycloak_admin import (
    InMemoryKeycloakAdminClient,
    KeycloakAdminRestClient,
    KeycloakTimeoutError,
)
from backend.identity.oidc import InMemoryAccountStatusChecker
from backend.sync.crypto import build_device_auth_message, build_envelope_signature_message, sha256_hex
from backend.sync.store import InMemorySyncStore, PostgresSyncStore, derive_sync_account_id

TEST_HS256_KEY = secrets.token_hex(24)
ISSUER = "http://localhost:8080/realms/nutriguard-dev"


def _make_token(
    *,
    subject: str,
    username: str,
    roles: list[str],
    audience: str = "nutriguard-admin",
) -> str:
    now = datetime.now(timezone.utc)
    iat = int(now.timestamp())
    return jwt.encode(
        {
            "iss": ISSUER,
            "sub": subject,
            "aud": audience,
            "jti": str(uuid.uuid4()),
            "preferred_username": username,
            "actor_id": subject,
            "realm_access": {"roles": roles},
            "iat": iat,
            "auth_time": iat,
            "exp": int((now + timedelta(minutes=15)).timestamp()),
        },
        TEST_HS256_KEY,
        algorithm="HS256",
    )


def _build_env():
    settings = IdentitySettings(
        oidc_issuer=ISSUER,
        dev_hs256_secret=TEST_HS256_KEY,
        cookie_secure=False,
        reauth_max_age_seconds=900,
    )
    audit = InMemoryAuditLogger()
    account_status = InMemoryAccountStatusChecker()
    kc_admin = InMemoryKeycloakAdminClient(issuer=ISSUER, account_status=account_status)
    sync_store = InMemorySyncStore()
    app = create_app(
        settings=settings,
        audit_logger=audit,
        account_status=account_status,
        sync_store=sync_store,
        keycloak_admin=kc_admin,
    )
    return TestClient(app), audit, account_status, kc_admin, sync_store, app


def _login_admin(
    client: TestClient,
    *,
    subject: str,
    username: str,
    roles: list[str],
    mark_reauthenticated: bool = True,
) -> str:
    token = _make_token(subject=subject, username=username, roles=roles)
    resp = client.post(
        "/v1/admin/auth/callback",
        json={"id_token": token, "mark_reauthenticated": mark_reauthenticated},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["csrf_token"]


def _register_mobile_device(client: TestClient, *, subject: str, username: str) -> tuple[str, str]:
    mobile_token = _make_token(
        subject=subject,
        username=username,
        roles=["family_user"],
        audience="nutriguard-mobile",
    )
    device_id = str(uuid.uuid4())
    account_id = derive_sync_account_id(ISSUER, subject)
    sign_priv = ed25519.Ed25519PrivateKey.generate()
    sign_pub_b64 = base64.b64encode(
        sign_priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    ).decode("ascii")
    box_priv = x25519.X25519PrivateKey.generate()
    box_pub_b64 = base64.b64encode(
        box_priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    ).decode("ascii")

    wrapped_key = b"wrapped-epoch-1-bytes"
    env_msg = build_envelope_signature_message(
        account_id=account_id,
        epoch=1,
        recipient=device_id,
        issuer_device=device_id,
        pairing_id=None,
        wrapped_key=wrapped_key,
    )
    env_sig = base64.b64encode(sign_priv.sign(env_msg)).decode("ascii")
    body_dict = {
        "device_id": device_id,
        "box_public_b64": box_pub_b64,
        "sign_public_b64": sign_pub_b64,
        "bootstrap_envelope": {
            "wrapped_key_b64": base64.b64encode(wrapped_key).decode("ascii"),
            "signature_b64": env_sig,
        },
    }
    raw_body = json.dumps(body_dict).encode("utf-8")
    ts = str(int(datetime.now(timezone.utc).timestamp()))
    nonce = uuid.uuid4().hex
    auth_msg = build_device_auth_message(
        method="POST",
        path="/v1/sync/devices/register",
        account_id="register",
        device_id=device_id,
        timestamp=ts,
        nonce=nonce,
        body_sha256=sha256_hex(raw_body),
    )
    sig_b64 = base64.b64encode(sign_priv.sign(auth_msg)).decode("ascii")
    resp = client.post(
        "/v1/sync/devices/register",
        content=raw_body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {mobile_token}",
            "X-Device-Id": device_id,
            "X-Device-Timestamp": ts,
            "X-Device-Nonce": nonce,
            "X-Device-Signature": sig_b64,
        },
    )
    assert resp.status_code == 200, resp.text
    return mobile_token, device_id


def test_ad_tc_04_user_lifecycle_lock_sync_block_and_device_metadata_boundary():
    client, audit, _, kc_admin, _, _ = _build_env()
    csrf = _login_admin(
        client,
        subject="20000000-0000-4000-8000-000000000004",
        username="account-operator-001",
        roles=["account_operator"],
        mark_reauthenticated=False,
    )

    # 1. Create / invite family user (temporary_password must never appear in response or audit).
    ephemeral_pass = f"pw-{uuid.uuid4().hex[:12]}"
    create_resp = client.post(
        "/v1/admin/users",
        json={
            "username": "family-fixture-099",
            "email": "fixture099@nutriguard.local",
            "first_name": "Minh",
            "last_name": "Nguyen",
            "invite": True,
            "temporary_password": ephemeral_pass,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert create_resp.status_code == 200, create_resp.text
    assert ephemeral_pass not in create_resp.text
    created = create_resp.json()["user"]
    user_id = created["user_id"]
    assert created["account_type"] == "family"
    assert "UPDATE_PASSWORD" in created["required_actions"]

    # 2. Search & cursor pagination across multiple pages.
    search_resp = client.get("/v1/admin/users?q=fixture099&limit=1")
    assert search_resp.status_code == 200
    assert len(search_resp.json()["items"]) == 1
    assert search_resp.json()["items"][0]["user_id"] == user_id

    create_resp_2 = client.post(
        "/v1/admin/users",
        json={"username": "family-fixture-100", "email": "fixture100@nutriguard.local"},
        headers={"X-CSRF-Token": csrf},
    )
    assert create_resp_2.status_code == 200
    page1 = client.get("/v1/admin/users?limit=1")
    assert page1.status_code == 200
    assert len(page1.json()["items"]) == 1
    assert page1.json()["next_cursor"] == "1"
    page2 = client.get(f"/v1/admin/users?limit=1&cursor={page1.json()['next_cursor']}")
    assert page2.status_code == 200
    assert len(page2.json()["items"]) == 1
    assert page2.json()["items"][0]["user_id"] != page1.json()["items"][0]["user_id"]

    # 3. Update user with expected_version and check stale version 409.
    patch_resp = client.patch(
        f"/v1/admin/users/{user_id}",
        json={
            "first_name": "An",
            "expected_version": created["state_version"],
            "reason": "Cap nhat ten",
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert patch_resp.status_code == 200
    updated_user = patch_resp.json()["user"]
    assert updated_user["first_name"] == "An"

    stale_patch = client.patch(
        f"/v1/admin/users/{user_id}",
        json={"first_name": "Stale", "expected_version": created["state_version"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert stale_patch.status_code == 409
    assert stale_patch.json()["code"] == "VERSION_CONFLICT"

    # 4. Register a sync device and check device metadata boundary on Web Admin.
    mobile_token, device_id = _register_mobile_device(
        client, subject=user_id, username="family-fixture-099"
    )
    dev_resp = client.get(f"/v1/admin/users/{user_id}/devices")
    assert dev_resp.status_code == 200
    dev_payload = dev_resp.json()
    assert len(dev_payload["items"]) == 1
    dev_item = dev_payload["items"][0]
    assert set(dev_item.keys()) == {"device_id", "state", "added_at", "revoked_at"}
    assert dev_item["device_id"] == device_id
    assert dev_item["state"] == "trusted"
    for forbidden in ("box_public", "sign_public", "fingerprint", "wrapped_key", "ciphertext", "profile"):
        assert forbidden not in dev_resp.text

    # 5. Disable requires fresh re-authentication.
    no_reauth = client.post(
        f"/v1/admin/users/{user_id}/disable",
        json={"expected_version": updated_user["state_version"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert no_reauth.status_code == 403
    assert no_reauth.json()["reason_code"] == "reauth_required"

    # Re-authenticate operator and lock the family account.
    reauth_token = _make_token(
        subject="20000000-0000-4000-8000-000000000004",
        username="account-operator-001",
        roles=["account_operator"],
    )
    reauth_resp = client.post(
        "/v1/admin/auth/reauthenticate",
        json={"id_token": reauth_token},
        headers={"X-CSRF-Token": csrf},
    )
    assert reauth_resp.status_code == 200

    kc_admin.add_fixture_session(user_id)
    disable_resp = client.post(
        f"/v1/admin/users/{user_id}/disable",
        json={"expected_version": updated_user["state_version"], "reason": "Yeu cau khoa"},
        headers={"X-CSRF-Token": csrf},
    )
    assert disable_resp.status_code == 200
    assert disable_resp.json()["user"]["enabled"] is False
    assert kc_admin.list_user_sessions(user_id) == []

    # Old pre-issued mobile token is rejected immediately on sync & mobile auth.
    blocked_sync = client.get(
        "/v1/sync/account/bootstrap",
        headers={"Authorization": f"Bearer {mobile_token}"},
    )
    assert blocked_sync.status_code == 401
    assert blocked_sync.json()["reason_code"] == "account_disabled"

    # 6. Unlock account and verify token works again.
    enable_resp = client.post(
        f"/v1/admin/users/{user_id}/enable",
        json={"expected_version": disable_resp.json()["user"]["state_version"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert enable_resp.status_code == 200
    assert enable_resp.json()["user"]["enabled"] is True

    restored_sync = client.get(
        "/v1/sync/account/bootstrap",
        headers={"Authorization": f"Bearer {mobile_token}"},
    )
    assert restored_sync.status_code == 200

    # 7. Reset password and logout sessions via Keycloak + audit verification.
    kc_admin.add_fixture_session(user_id)
    reset_resp = client.post(
        f"/v1/admin/users/{user_id}/reset-password",
        json={"actions": ["UPDATE_PASSWORD"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert reset_resp.status_code == 200
    assert reset_resp.json()["sent"] is True

    logout_resp = client.post(
        f"/v1/admin/users/{user_id}/logout-sessions",
        json={},
        headers={"X-CSRF-Token": csrf},
    )
    assert logout_resp.status_code == 200
    assert logout_resp.json()["sessions_revoked"] is True
    assert kc_admin.list_user_sessions(user_id) == []

    # Audit log must contain accepted -> succeeded pairs and never leak temporary password.
    actions = [(ev.action, ev.outcome) for ev in audit.list_events(limit=100)]
    assert ("user.disable_user", "accepted") in actions
    assert ("user.disable_user", "succeeded") in actions
    assert ("user.reset_password", "accepted") in actions
    assert ("user.reset_password", "succeeded") in actions
    assert ("user.logout_sessions", "succeeded") in actions
    for ev in audit.list_events(limit=100):
        assert ephemeral_pass not in ev.resource_id
        assert ephemeral_pass not in ev.reason_code


def test_timeout_reconciliation_with_request_id():
    client, audit, account_status, kc_admin, _, _ = _build_env()
    csrf = _login_admin(
        client,
        subject="20000000-0000-4000-8000-000000000004",
        username="account-operator-001",
        roles=["account_operator"],
    )
    target_id = "10000000-0000-4000-8000-000000000001"
    req_id = str(uuid.uuid4())

    # Simulate Keycloak applying the lock right before the HTTP response times out.
    orig_set_enabled = kc_admin.set_user_enabled
    calls = {"count": 0}

    def flaky_set_enabled(user_id: str, *, enabled: bool):
        calls["count"] += 1
        if calls["count"] == 1:
            orig_set_enabled(user_id, enabled=enabled)
            raise KeycloakTimeoutError()
        return orig_set_enabled(user_id, enabled=enabled)

    kc_admin.set_user_enabled = flaky_set_enabled  # type: ignore[method-assign]

    first = client.post(
        f"/v1/admin/users/{target_id}/disable",
        json={},
        headers={"X-CSRF-Token": csrf, "X-Request-Id": req_id},
    )
    assert first.status_code == 504
    assert first.json()["code"] == "EXTERNAL_TIMEOUT"

    # Retry with same X-Request-Id reconciles via GET without repeating set_user_enabled.
    retry = client.post(
        f"/v1/admin/users/{target_id}/disable",
        json={},
        headers={"X-CSRF-Token": csrf, "X-Request-Id": req_id},
    )
    assert retry.status_code == 200
    assert retry.json()["reconciled"] is True
    assert retry.json()["user"]["enabled"] is False
    assert calls["count"] == 1
    assert account_status.is_active(ISSUER, target_id) is False

    # Reusing the same X-Request-Id for a different operation must be rejected (409).
    reused = client.post(
        f"/v1/admin/users/{target_id}/enable",
        json={},
        headers={"X-CSRF-Token": csrf, "X-Request-Id": req_id},
    )
    assert reused.status_code == 409
    assert reused.json()["reason_code"] == "request_id_reused"

    # Audit recorded accepted -> failed(keycloak_timeout) -> succeeded(reconciled_after_timeout).
    req_events = [ev for ev in reversed(audit.list_events(limit=50)) if ev.request_id == req_id]
    assert [(ev.outcome, ev.reason_code) for ev in req_events] == [
        ("accepted", "pending_external_call"),
        ("failed", "keycloak_timeout"),
        ("succeeded", "reconciled_after_timeout"),
    ]

    # Timeout reconciliation on logout-sessions via Idempotency-Key.
    kc_admin.add_fixture_session(target_id)
    orig_logout = kc_admin.logout_user_sessions
    logout_calls = {"count": 0}

    def flaky_logout(user_id: str):
        logout_calls["count"] += 1
        if logout_calls["count"] == 1:
            orig_logout(user_id)
            raise KeycloakTimeoutError()
        orig_logout(user_id)

    kc_admin.logout_user_sessions = flaky_logout  # type: ignore[method-assign]
    idem_key = str(uuid.uuid4())
    first_logout = client.post(
        f"/v1/admin/users/{target_id}/logout-sessions",
        json={},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": idem_key},
    )
    assert first_logout.status_code == 504
    retry_logout = client.post(
        f"/v1/admin/users/{target_id}/logout-sessions",
        json={},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": idem_key},
    )
    assert retry_logout.status_code == 200
    assert retry_logout.json()["reconciled"] is True
    assert logout_calls["count"] == 1

    # Timeout reconciliation on create_user and update_staff_roles.
    orig_create = kc_admin.create_user
    create_calls = {"count": 0}

    def flaky_create(**kwargs):
        create_calls["count"] += 1
        if create_calls["count"] == 1:
            # Simulate Keycloak creating the user before timing out while assigning
            # the requested realm role.
            orig_create(**{**kwargs, "roles": []})
            raise KeycloakTimeoutError()
        return orig_create(**kwargs)

    kc_admin.create_user = flaky_create  # type: ignore[method-assign]
    create_req_id = str(uuid.uuid4())
    first_create = client.post(
        "/v1/admin/users",
        json={"username": "reconcile-family-001", "email": "rec001@nutriguard.local"},
        headers={"X-CSRF-Token": csrf, "X-Request-Id": create_req_id},
    )
    assert first_create.status_code == 504
    retry_create = client.post(
        "/v1/admin/users",
        json={"username": "reconcile-family-001", "email": "rec001@nutriguard.local"},
        headers={"X-CSRF-Token": csrf, "X-Request-Id": create_req_id},
    )
    assert retry_create.status_code == 200
    assert retry_create.json()["reconciled"] is True
    assert create_calls["count"] == 1
    reconciled_family = kc_admin.get_user(retry_create.json()["user"]["user_id"])
    assert reconciled_family is not None
    assert reconciled_family.roles == ["family_user"]

    # Role update timeout reconciliation.
    admin_client = TestClient(client.app)
    admin_csrf = _login_admin(
        admin_client,
        subject="20000000-0000-4000-8000-000000000001",
        username="admin-dev",
        roles=["system_admin"],
    )
    staff_client = TestClient(client.app)
    _login_admin(
        staff_client,
        subject="20000000-0000-4000-8000-000000000002",
        username="catalog-editor-001",
        roles=["catalog_editor"],
    )
    assert staff_client.get("/v1/admin/me").status_code == 200
    orig_set_roles = kc_admin.set_user_realm_roles
    role_calls = {"count": 0}

    def flaky_set_roles(user_id: str, *, roles: list[str]):
        role_calls["count"] += 1
        if role_calls["count"] == 1:
            orig_set_roles(user_id, roles=roles)
            raise KeycloakTimeoutError()
        return orig_set_roles(user_id, roles=roles)

    kc_admin.set_user_realm_roles = flaky_set_roles  # type: ignore[method-assign]
    role_req_id = str(uuid.uuid4())
    first_role = admin_client.put(
        "/v1/admin/staff/20000000-0000-4000-8000-000000000002/roles",
        json={"roles": ["auditor"]},
        headers={"X-CSRF-Token": admin_csrf, "X-Request-Id": role_req_id},
    )
    assert first_role.status_code == 504
    retry_role = admin_client.put(
        "/v1/admin/staff/20000000-0000-4000-8000-000000000002/roles",
        json={"roles": ["auditor"]},
        headers={"X-CSRF-Token": admin_csrf, "X-Request-Id": role_req_id},
    )
    assert retry_role.status_code == 200
    assert retry_role.json()["reconciled"] is True
    assert retry_role.json()["revoked_admin_sessions"] >= 1
    assert role_calls["count"] == 1
    assert staff_client.get("/v1/admin/me").status_code == 401


def test_staff_role_change_revokes_existing_admin_session():
    client, _, _, _, _, _ = _build_env()
    admin_csrf = _login_admin(
        client,
        subject="20000000-0000-4000-8000-000000000001",
        username="admin-dev",
        roles=["system_admin"],
    )
    staff_client = TestClient(client.app)
    _login_admin(
        staff_client,
        subject="20000000-0000-4000-8000-000000000002",
        username="catalog-editor-001",
        roles=["catalog_editor"],
    )
    assert staff_client.get("/v1/admin/me").status_code == 200

    changed = client.put(
        "/v1/admin/staff/20000000-0000-4000-8000-000000000002/roles",
        json={"roles": ["auditor"]},
        headers={"X-CSRF-Token": admin_csrf},
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["revoked_admin_sessions"] >= 1
    assert staff_client.get("/v1/admin/me").status_code == 401


def test_role_scope_self_protection_and_last_system_admin_guard():
    client, audit, _, _, _, _ = _build_env()

    # Account operator cannot view or modify staff accounts or change staff roles.
    op_csrf = _login_admin(
        client,
        subject="20000000-0000-4000-8000-000000000004",
        username="account-operator-001",
        roles=["account_operator"],
    )
    list_family = client.get("/v1/admin/users")
    assert list_family.status_code == 200
    assert all(u["account_type"] == "family" for u in list_family.json()["items"])

    denied_staff_filter = client.get("/v1/admin/users?account_type=staff")
    assert denied_staff_filter.status_code == 403
    assert denied_staff_filter.json()["reason_code"] == "staff_account_out_of_scope"

    denied_staff_detail = client.get("/v1/admin/users/20000000-0000-4000-8000-000000000002")
    assert denied_staff_detail.status_code == 403

    denied_create_staff = client.post(
        "/v1/admin/users",
        json={"username": "rogue-staff", "roles": ["catalog_editor"]},
        headers={"X-CSRF-Token": op_csrf},
    )
    assert denied_create_staff.status_code == 403

    # System admin: cannot self-grant roles, cannot self-disable, cannot remove last system_admin.
    admin_csrf = _login_admin(
        client,
        subject="20000000-0000-4000-8000-000000000001",
        username="admin-dev",
        roles=["system_admin"],
    )
    self_role = client.put(
        "/v1/admin/staff/20000000-0000-4000-8000-000000000001/roles",
        json={"roles": ["system_admin", "clinical_reviewer"]},
        headers={"X-CSRF-Token": admin_csrf},
    )
    assert self_role.status_code == 403
    assert self_role.json()["reason_code"] == "self_role_grant_blocked"

    self_disable = client.post(
        "/v1/admin/users/20000000-0000-4000-8000-000000000001/disable",
        json={},
        headers={"X-CSRF-Token": admin_csrf},
    )
    assert self_disable.status_code == 403
    assert self_disable.json()["reason_code"] == "self_disable_blocked"

    # Another system_admin actor (e.g. emergency peer) cannot strip or disable the sole remaining system_admin.
    peer_csrf = _login_admin(
        client,
        subject="staff-peer-admin",
        username="peer-admin",
        roles=["system_admin"],
    )
    empty_roles = client.put(
        "/v1/admin/staff/20000000-0000-4000-8000-000000000002/roles",
        json={"roles": []},
        headers={"X-CSRF-Token": peer_csrf},
    )
    assert empty_roles.status_code == 422
    assert empty_roles.json()["reason_code"] == "empty_roles_use_disable"
    strip_last = client.put(
        "/v1/admin/staff/20000000-0000-4000-8000-000000000001/roles",
        json={"roles": ["auditor"]},
        headers={"X-CSRF-Token": peer_csrf},
    )
    assert strip_last.status_code == 409
    assert strip_last.json()["reason_code"] == "last_system_admin_protected"

    disable_last = client.post(
        "/v1/admin/users/20000000-0000-4000-8000-000000000001/disable",
        json={},
        headers={"X-CSRF-Token": peer_csrf},
    )
    assert disable_last.status_code == 409
    assert disable_last.json()["reason_code"] == "last_system_admin_protected"

    # Family account cannot be assigned admin roles.
    mix_family_staff = client.put(
        "/v1/admin/staff/10000000-0000-4000-8000-000000000001/roles",
        json={"roles": ["catalog_editor"]},
        headers={"X-CSRF-Token": peer_csrf},
    )
    assert mix_family_staff.status_code == 422
    assert mix_family_staff.json()["reason_code"] == "family_staff_separation"

    # Non-operator/non-admin roles (e.g. auditor, catalog_editor) are blocked from users and devices.
    auditor_client = TestClient(client.app)
    auditor_csrf = _login_admin(
        auditor_client,
        subject="20000000-0000-4000-8000-000000000006",
        username="auditor-001",
        roles=["auditor"],
    )
    assert auditor_client.get("/v1/admin/users").status_code == 403
    assert auditor_client.get("/v1/admin/users/10000000-0000-4000-8000-000000000001/devices").status_code == 403
    assert (
        auditor_client.post(
            "/v1/admin/users/10000000-0000-4000-8000-000000000001/reset-password",
            json={},
            headers={"X-CSRF-Token": auditor_csrf},
        ).status_code
        == 403
    )

    # Assigning a second system_admin then allows updating the first.
    promote_resp = client.put(
        "/v1/admin/staff/20000000-0000-4000-8000-000000000002/roles",
        json={"roles": ["catalog_editor", "system_admin"]},
        headers={"X-CSRF-Token": peer_csrf},
    )
    assert promote_resp.status_code == 200
    assert promote_resp.json()["roles"] == ["catalog_editor", "system_admin"]
    assert any(
        ev.action == "role.update_staff_roles" and ev.outcome == "denied"
        for ev in audit.list_events(limit=50)
    )


def test_keycloak_rest_client_and_postgres_device_summary(monkeypatch):
    calls: list[tuple[str, str]] = []

    class FakeResponse:
        def __init__(self, status_code: int, payload=None, headers=None):
            self.status_code = status_code
            self._payload = payload
            self.headers = headers or {}

        def json(self):
            return self._payload

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def post(self, url, data=None):
            calls.append(("POST", url))
            return FakeResponse(200, {"access_token": f"tok-{uuid.uuid4().hex[:8]}", "expires_in": 300})

        def request(self, method, url, params=None, json_body=None, headers=None, **kwargs):
            calls.append((method, url))
            if method == "GET" and url.endswith("/roles/system_admin/users"):
                return FakeResponse(
                    200,
                    [
                        {
                            "id": "svc-1",
                            "username": "service-account-nutriguard-admin-service",
                            "serviceAccountClientId": "nutriguard-admin-service",
                            "enabled": True,
                        },
                        {
                            "id": "admin-1",
                            "username": "human-admin",
                            "enabled": True,
                        },
                    ],
                )
            if method == "GET" and url.endswith("/users"):
                return FakeResponse(
                    200,
                    [
                        {
                            "id": "svc-1",
                            "username": "service-account-nutriguard-admin-service",
                            "serviceAccountClientId": "nutriguard-admin-service",
                            "enabled": True,
                        },
                        {
                            "id": "20000000-0000-4000-8000-000000000002",
                            "username": "catalog-editor-001",
                            "enabled": True,
                        },
                        {
                            "id": "10000000-0000-4000-8000-000000000001",
                            "username": "alice",
                            "email": "alice@example.com",
                            "enabled": True,
                            "emailVerified": True,
                        },
                    ],
                )
            if method == "GET" and url.endswith("/users/10000000-0000-4000-8000-000000000001"):
                return FakeResponse(
                    200,
                    {
                        "id": "10000000-0000-4000-8000-000000000001",
                        "username": "alice",
                        "email": "alice@example.com",
                        "enabled": True,
                        "emailVerified": True,
                    },
                )
            if method == "GET" and url.endswith("/users/10000000-0000-4000-8000-000000000001/role-mappings/realm"):
                return FakeResponse(200, [{"id": "r1", "name": "family_user"}])
            if method == "GET" and url.endswith("/users/20000000-0000-4000-8000-000000000002/role-mappings/realm"):
                return FakeResponse(200, [{"id": "r2", "name": "catalog_editor"}])
            if method == "PUT" and url.endswith("/users/10000000-0000-4000-8000-000000000001/execute-actions-email"):
                return FakeResponse(204)
            return FakeResponse(404)

    monkeypatch.setattr(httpx, "Client", FakeClient)
    settings = IdentitySettings(
        oidc_issuer=ISSUER,
        keycloak_service_client_secret=f"stub-{uuid.uuid4().hex[:8]}",
    )
    rest = KeycloakAdminRestClient(settings)
    user = rest.get_user("10000000-0000-4000-8000-000000000001")
    assert user is not None
    assert user.username == "alice"
    assert user.roles == ["family_user"]
    family_list = rest.list_users(account_type="family")
    assert [u.username for u in family_list] == ["alice"]
    by_uuid = rest.list_users(q="10000000-0000-4000-8000-000000000001", account_type="family")
    assert [u.username for u in by_uuid] == ["alice"]
    assert rest.count_enabled_users_with_role("system_admin") == 1
    rest.send_reset_password("10000000-0000-4000-8000-000000000001")
    assert any(m == "PUT" and u.endswith("/execute-actions-email") for m, u in calls)

    # Verify PostgresSyncStore.get_admin_device_summary calls admin.device_summary(issuer, subject).
    executed_sql: list[str] = []
    now = datetime.now(timezone.utc)
    aid = str(uuid.uuid4())
    did = str(uuid.uuid4())

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def execute(self, sql, params=None):
            executed_sql.append(" ".join(sql.split()))

        def fetchall(self):
            return [(aid, did, "trusted", now, None)]

    class FakeConn:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def cursor(self):
            return FakeCursor()

    pg_store = PostgresSyncStore("postgresql://unused")
    monkeypatch.setattr(pg_store, "_connect", lambda: FakeConn())
    summary = pg_store.get_admin_device_summary(issuer=ISSUER, subject="u-1")
    assert summary.account_id == aid
    assert len(summary.items) == 1
    assert summary.items[0].device_id == did
    assert summary.items[0].state == "trusted"
    assert any("admin.device_summary" in s for s in executed_sql)
