"""ID-03 Part 2 verification suite: sync.submit idempotency, nonce prefix, pull pagination, and tombstone."""

import base64
from datetime import datetime, timedelta, timezone
import hashlib
import json
import uuid

from fastapi.testclient import TestClient
import jwt

from backend.app import create_app
from backend.identity.audit import InMemoryAuditLogger
from backend.identity.config import IdentitySettings
from backend.identity.oidc import InMemoryAccountStatusChecker
from backend.sync.crypto import (
    build_device_auth_message,
    build_envelope_signature_message,
    ed25519_public_from_seed,
    ed25519_sign,
    sha256_hex,
    x25519_public_from_private,
)
from backend.identity.models import ApiError
from backend.sync.store import PostgresSyncStore, derive_sync_account_id

TEST_SECRET = "dev-test-hs256-secret-32-bytes-minimum!!"
ISSUER = "http://localhost:8080/realms/nutriguard-dev"


def _make_mobile_token(subject: str) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "iss": ISSUER,
        "sub": subject,
        "aud": "nutriguard-mobile",
        "jti": str(uuid.uuid4()),
        "preferred_username": "family-user",
        "actor_id": subject,
        "realm_access": {"roles": ["family_member"]},
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=15)).timestamp()),
    }
    return jwt.encode(payload, TEST_SECRET, algorithm="HS256")


def _make_device(seed_byte: int):
    sign_seed = bytes([seed_byte]) * 32
    box_priv = bytes([seed_byte + 10]) * 32
    return {
        "device_id": str(uuid.uuid4()),
        "sign_seed": sign_seed,
        "sign_pub": ed25519_public_from_seed(sign_seed),
        "box_priv": box_priv,
        "box_pub": x25519_public_from_private(box_priv),
    }


def _signed_headers(
    *,
    token: str,
    method: str,
    path: str,
    account_id: str,
    device: dict,
    body_bytes: bytes,
) -> dict[str, str]:
    ts = str(int(datetime.now(timezone.utc).timestamp()))
    nonce = str(uuid.uuid4())
    msg = build_device_auth_message(
        method=method,
        path=path,
        account_id=account_id,
        device_id=device["device_id"],
        timestamp=ts,
        nonce=nonce,
        body_sha256=sha256_hex(body_bytes),
    )
    sig = ed25519_sign(device["sign_seed"], msg)
    return {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "X-Device-Id": device["device_id"],
        "X-Device-Timestamp": ts,
        "X-Device-Nonce": nonce,
        "X-Device-Signature": base64.b64encode(sig).decode("ascii"),
    }


def _nonce_for(prefix: int, counter: int) -> str:
    raw = prefix.to_bytes(4, "big", signed=True) + counter.to_bytes(8, "big")
    return base64.b64encode(raw).decode("ascii")


def test_submit_idempotency_conflict_and_pull_pagination() -> None:
    settings = IdentitySettings(oidc_issuer=ISSUER, dev_hs256_secret=TEST_SECRET, cookie_secure=False)
    app = create_app(
        settings=settings,
        audit_logger=InMemoryAuditLogger(),
        account_status=InMemoryAccountStatusChecker(),
    )
    client = TestClient(app)
    token = _make_mobile_token("sub-sync-part2")
    dev_a = _make_device(1)
    dev_b = _make_device(2)

    # Register bootstrap device A (trusted, prefix 1) and pending device B
    bootstrap_aid = derive_sync_account_id(ISSUER, "sub-sync-part2")
    self_wrapped = b"self-wrapped-epoch-1-key-part2-test"
    self_sig = ed25519_sign(
        dev_a["sign_seed"],
        build_envelope_signature_message(
            account_id=bootstrap_aid,
            epoch=1,
            recipient=dev_a["device_id"],
            issuer_device=dev_a["device_id"],
            pairing_id=None,
            wrapped_key=self_wrapped,
        ),
    )
    reg_a = json.dumps(
        {
            "device_id": dev_a["device_id"],
            "box_public_b64": base64.b64encode(dev_a["box_pub"]).decode("ascii"),
            "sign_public_b64": base64.b64encode(dev_a["sign_pub"]).decode("ascii"),
            "bootstrap_envelope": {
                "wrapped_key_b64": base64.b64encode(self_wrapped).decode("ascii"),
                "signature_b64": base64.b64encode(self_sig).decode("ascii"),
            },
        }
    ).encode("utf-8")
    r_a = client.post(
        "/v1/sync/devices/register",
        content=reg_a,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/devices/register",
            account_id="register",
            device=dev_a,
            body_bytes=reg_a,
        ),
    )
    assert r_a.status_code == 200
    account_id = r_a.json()["account_id"]
    prefix_a = r_a.json()["device"]["nonce_prefix"]

    reg_b = json.dumps(
        {
            "device_id": dev_b["device_id"],
            "box_public_b64": base64.b64encode(dev_b["box_pub"]).decode("ascii"),
            "sign_public_b64": base64.b64encode(dev_b["sign_pub"]).decode("ascii"),
        }
    ).encode("utf-8")
    client.post(
        "/v1/sync/devices/register",
        content=reg_b,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/devices/register",
            account_id="register",
            device=dev_b,
            body_bytes=reg_b,
        ),
    )

    profile_1 = str(uuid.uuid4())
    op_1 = str(uuid.uuid4())
    cipher_1 = base64.b64encode(b"sealed-profile-1-rev-1-ciphertext").decode("ascii")

    # Pending device B cannot submit
    submit_body_1 = json.dumps(
        {
            "op_id": op_1,
            "profile_id": profile_1,
            "base_rev": 0,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": _nonce_for(prefix_a, 1),
            "ciphertext_b64": cipher_1,
        }
    ).encode("utf-8")
    denied_b = client.post(
        "/v1/sync/submit",
        content=submit_body_1,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_b,
            body_bytes=submit_body_1,
        ),
    )
    assert denied_b.status_code == 403

    # Wrong nonce prefix rejected
    bad_nonce_body = json.dumps(
        {
            "op_id": op_1,
            "profile_id": profile_1,
            "base_rev": 0,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": _nonce_for(999, 1),
            "ciphertext_b64": cipher_1,
        }
    ).encode("utf-8")
    bad_nonce = client.post(
        "/v1/sync/submit",
        content=bad_nonce_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_a,
            body_bytes=bad_nonce_body,
        ),
    )
    assert bad_nonce.status_code == 422

    # First submit succeeds (cursor 1, head_rev 1)
    ok_1 = client.post(
        "/v1/sync/submit",
        content=submit_body_1,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_a,
            body_bytes=submit_body_1,
        ),
    )
    assert ok_1.status_code == 200
    assert ok_1.json()["idempotent_replay"] is False
    assert ok_1.json()["change"]["cursor_no"] == 1
    assert ok_1.json()["change"]["head_rev"] == 1

    # Resend exact same op_id + bytes -> idempotent replay, same receipt
    replay_1 = client.post(
        "/v1/sync/submit",
        content=submit_body_1,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_a,
            body_bytes=submit_body_1,
        ),
    )
    assert replay_1.status_code == 200
    assert replay_1.json()["idempotent_replay"] is True
    assert replay_1.json()["change"]["cursor_no"] == 1
    assert replay_1.json()["change"]["head_rev"] == 1

    # Reuse op_id with different bytes -> 409 operation_id_reused
    mutated_body = json.dumps(
        {
            "op_id": op_1,
            "profile_id": profile_1,
            "base_rev": 0,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": _nonce_for(prefix_a, 1),
            "ciphertext_b64": base64.b64encode(b"different-ciphertext-bytes-12345").decode("ascii"),
        }
    ).encode("utf-8")
    reused = client.post(
        "/v1/sync/submit",
        content=mutated_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_a,
            body_bytes=mutated_body,
        ),
    )
    assert reused.status_code == 409

    # Submit two more changes so we have 3 events for pagination
    for idx, kind, base_rev in [(2, "put", 1), (3, "delete", 2)]:
        body = json.dumps(
            {
                "op_id": str(uuid.uuid4()),
                "profile_id": profile_1,
                "base_rev": base_rev,
                "kind": kind,
                "epoch": 1,
                "wire_version": 1,
                "nonce_b64": _nonce_for(prefix_a, idx),
                "ciphertext_b64": base64.b64encode(f"sealed-change-{idx}-123456".encode()).decode("ascii"),
            }
        ).encode("utf-8")
        res = client.post(
            "/v1/sync/submit",
            content=body,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/submit",
                account_id=account_id,
                device=dev_a,
                body_bytes=body,
            ),
        )
        assert res.status_code == 200

    # Stale edit after tombstone is rejected
    stale_after_delete = json.dumps(
        {
            "op_id": str(uuid.uuid4()),
            "profile_id": profile_1,
            "base_rev": 2,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": _nonce_for(prefix_a, 4),
            "ciphertext_b64": base64.b64encode(b"stale-edit-after-delete-12345").decode("ascii"),
        }
    ).encode("utf-8")
    tombstone_res = client.post(
        "/v1/sync/submit",
        content=stale_after_delete,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_a,
            body_bytes=stale_after_delete,
        ),
    )
    assert tombstone_res.status_code == 410

    # Pull page 1 (page_size=2)
    p1 = client.get(
        "/v1/sync/pull?after_cursor=0&page_size=2",
        headers=_signed_headers(
            token=token,
            method="GET",
            path="/v1/sync/pull?after_cursor=0&page_size=2",
            account_id=account_id,
            device=dev_a,
            body_bytes=b"",
        ),
    )
    assert p1.status_code == 200
    d1 = p1.json()
    assert d1["has_more"] is True
    assert [e["cursor_no"] for e in d1["events"]] == [1, 2]

    # Pull page 2 (after_cursor=2)
    p2 = client.get(
        "/v1/sync/pull?after_cursor=2&page_size=2",
        headers=_signed_headers(
            token=token,
            method="GET",
            path="/v1/sync/pull?after_cursor=2&page_size=2",
            account_id=account_id,
            device=dev_a,
            body_bytes=b"",
        ),
    )
    assert p2.status_code == 200
    d2 = p2.json()
    assert d2["has_more"] is False
    assert [e["cursor_no"] for e in d2["events"]] == [3]
    assert d2["events"][0]["kind"] == "delete"


def test_postgres_store_submit_error_mappings(monkeypatch) -> None:
    """Verify PostgresSyncStore.submit_change maps all sync.submit and PG errors cleanly."""
    import pytest

    class FakePgError(Exception):
        def __init__(self, msg: str, *, pgcode: str | None = None, constraint: str = "") -> None:
            super().__init__(msg)
            self.pgcode = pgcode
            self.diag = type("Diag", (), {"constraint_name": constraint})()

    def run_case(err: Exception) -> ApiError:
        rolled_back = {"flag": False}

        class FakeCursor:
            def __init__(self) -> None:
                self.last_sql = ""

            def execute(self, sql, params=None):
                self.last_sql = " ".join(sql.split())
                if "FROM sync.submit(" in self.last_sql:
                    raise err

            def fetchone(self):
                return None

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class FakeConn:
            def cursor(self):
                return FakeCursor()

            def commit(self):
                pass

            def rollback(self):
                rolled_back["flag"] = True

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        store = PostgresSyncStore("postgresql://fake")
        monkeypatch.setattr(store, "_connect", lambda: FakeConn())
        with pytest.raises(ApiError) as exc_info:
            store.submit_change(
                account_id=str(uuid.uuid4()),
                device_id=str(uuid.uuid4()),
                op_id=str(uuid.uuid4()),
                profile_id=str(uuid.uuid4()),
                base_rev=0,
                kind="put",
                epoch=1,
                wire_version=1,
                nonce_b64=_nonce_for(1, 1),
                ciphertext_b64=base64.b64encode(b"0123456789abcdef").decode("ascii"),
                resolve_ops=[],
            )
        assert rolled_back["flag"] is True
        return exc_info.value

    assert run_case(FakePgError("invalid_resolution_set")).status_code == 422
    assert run_case(FakePgError("resolution_stale")).status_code == 409
    assert run_case(FakePgError("invalid_conflict")).status_code == 422
    assert run_case(FakePgError("dup", pgcode="23505", constraint="change_account_id_epoch_nonce_key")).reason_code == "duplicate_nonce"
    assert run_case(FakePgError("fk", pgcode="23503")).status_code == 403
