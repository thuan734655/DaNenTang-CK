"""ID-03 Part 1 verification suite: cryptography, RLS, pairing, negative cases, and cross-vectors."""

import base64
from datetime import datetime, timedelta, timezone
import hashlib
import json
import uuid

from fastapi.testclient import TestClient
import jwt
import pytest

from backend.app import create_app
from backend.identity.audit import InMemoryAuditLogger
from backend.identity.config import IdentitySettings
from backend.identity.models import ApiError
from backend.identity.oidc import InMemoryAccountStatusChecker
from backend.sync.crypto import (
    build_device_auth_message,
    build_envelope_signature_message,
    compute_key_fingerprint,
    ed25519_public_from_seed,
    ed25519_sign,
    ed25519_verify,
    sha256_hex,
    x25519_public_from_private,
    x25519_shared_secret,
)
from backend.sync.store import InMemorySyncStore, PostgresSyncStore, derive_sync_account_id

TEST_SECRET = "dev-test-hs256-secret-32-bytes-minimum!!"
ISSUER = "http://localhost:8080/realms/nutriguard-dev"


def _make_mobile_token(subject: str, username: str = "family-user") -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "iss": ISSUER,
        "sub": subject,
        "aud": "nutriguard-mobile",
        "jti": str(uuid.uuid4()),
        "preferred_username": username,
        "actor_id": subject,
        "realm_access": {"roles": ["family_member"]},
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=15)).timestamp()),
    }
    return jwt.encode(payload, TEST_SECRET, algorithm="HS256")


def _build_env():
    settings = IdentitySettings(
        oidc_issuer=ISSUER,
        dev_hs256_secret=TEST_SECRET,
        cookie_secure=False,
    )
    audit = InMemoryAuditLogger()
    status = InMemoryAccountStatusChecker()
    store = InMemorySyncStore()
    app = create_app(
        settings=settings,
        audit_logger=audit,
        account_status=status,
        sync_store=store,
    )
    return TestClient(app), audit, status, store


def _make_device_keys(seed_byte: int):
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
    nonce: str | None = None,
) -> dict[str, str]:
    ts = str(int(datetime.now(timezone.utc).timestamp()))
    n = nonce or str(uuid.uuid4())
    msg = build_device_auth_message(
        method=method,
        path=path,
        account_id=account_id,
        device_id=device["device_id"],
        timestamp=ts,
        nonce=n,
        body_sha256=sha256_hex(body_bytes),
    )
    sig = ed25519_sign(device["sign_seed"], msg)
    return {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "X-Device-Id": device["device_id"],
        "X-Device-Timestamp": ts,
        "X-Device-Nonce": n,
        "X-Device-Signature": base64.b64encode(sig).decode("ascii"),
    }


def _bootstrap_envelope_payload(account_id: str, device: dict) -> dict[str, str]:
    wrapped = b"self-wrapped-epoch-1-key-for-" + device["device_id"].encode("ascii")
    msg = build_envelope_signature_message(
        account_id=account_id,
        epoch=1,
        recipient=device["device_id"],
        issuer_device=device["device_id"],
        pairing_id=None,
        wrapped_key=wrapped,
    )
    sig = ed25519_sign(device["sign_seed"], msg)
    return {
        "wrapped_key_b64": base64.b64encode(wrapped).decode("ascii"),
        "signature_b64": base64.b64encode(sig).decode("ascii"),
    }


def _register_device(
    client: TestClient,
    *,
    token: str,
    device: dict,
    bootstrap_account_id: str | None = None,
):
    payload: dict[str, object] = {
        "device_id": device["device_id"],
        "box_public_b64": base64.b64encode(device["box_pub"]).decode("ascii"),
        "sign_public_b64": base64.b64encode(device["sign_pub"]).decode("ascii"),
    }
    if bootstrap_account_id is not None:
        payload["bootstrap_envelope"] = _bootstrap_envelope_payload(bootstrap_account_id, device)
    body = json.dumps(payload).encode("utf-8")
    return client.post(
        "/v1/sync/devices/register",
        content=body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/devices/register",
            account_id="register",
            device=device,
            body_bytes=body,
        ),
    )


def test_rfc8032_rfc7748_and_low_order_x25519_rejected() -> None:
    seed = bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
    expected_pub = bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
    expected_sig = bytes.fromhex(
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
    )
    pub = ed25519_public_from_seed(seed)
    assert pub == expected_pub
    sig = ed25519_sign(seed, b"")
    assert sig == expected_sig
    assert ed25519_verify(pub, b"", sig) is True
    assert ed25519_verify(pub, b"tampered", sig) is False

    alice_priv = bytes.fromhex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")
    bob_pub = bytes.fromhex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f")
    expected_shared = bytes.fromhex("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742")
    assert x25519_shared_secret(alice_priv, bob_pub) == expected_shared

    # Low-order all-zero public key must be rejected.
    with pytest.raises(ValueError):
        x25519_shared_secret(alice_priv, bytes(32))


def test_cross_platform_mobile_to_backend_signature_vector() -> None:
    """Verify deterministic transcript signed by @noble/curves matches Python cryptography."""
    seed = bytes.fromhex("01" * 32)
    pub = ed25519_public_from_seed(seed)
    assert pub == bytes.fromhex("8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c")
    msg = build_device_auth_message(
        method="GET",
        path="/v1/sync/pull?after_cursor=5&page_size=25",
        account_id="8f63f39b-6aab-581f-971c-8f3c38dea776",
        device_id="11111111-1111-4111-8111-111111111111",
        timestamp="1765700000",
        nonce="cross-platform-nonce-01",
        body_sha256=sha256_hex(b""),
    )
    noble_sig = bytes.fromhex(
        "dbf225c183132ff97c0dc65f53e07484717d3401c8853584353d5652d73f090c"
        "b003171e270e4be917f4a88d4b268a6625d8c9b5a459310df23f4e35e3fd3502"
    )
    assert ed25519_sign(seed, msg) == noble_sig
    assert ed25519_verify(pub, msg, noble_sig) is True


def test_device_registration_bootstrap_envelope_pairing_and_negative_cases() -> None:
    client, audit, _, store = _build_env()
    token = _make_mobile_token("sub-family-1")
    dev_a = _make_device_keys(1)
    dev_b = _make_device_keys(2)
    dev_c = _make_device_keys(3)

    # Check bootstrap info before registering
    boot_before = client.get(
        "/v1/sync/account/bootstrap",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert boot_before.status_code == 200
    assert boot_before.json()["is_registered"] is False
    account_id = boot_before.json()["account_id"]

    # Bootstrap without self-envelope is rejected (prevents FK break on sync.change)
    missing_env = _register_device(client, token=token, device=dev_a, bootstrap_account_id=None)
    assert missing_env.status_code == 422

    # Register Device A with self-envelope -> trusted + self-envelope stored
    res_a = _register_device(client, token=token, device=dev_a, bootstrap_account_id=account_id)
    assert res_a.status_code == 200
    data_a = res_a.json()
    assert data_a["is_bootstrap"] is True
    assert data_a["device"]["state"] == "trusted"
    assert data_a["device"]["fingerprint"] == compute_key_fingerprint(dev_a["box_pub"], dev_a["sign_pub"])

    # Device A already has its epoch-1 self-envelope
    env_a = client.get(
        "/v1/sync/envelopes",
        headers=_signed_headers(
            token=token,
            method="GET",
            path="/v1/sync/envelopes",
            account_id=account_id,
            device=dev_a,
            body_bytes=b"",
        ),
    )
    assert env_a.status_code == 200
    assert len(env_a.json()["envelopes"]) == 1
    assert env_a.json()["envelopes"][0]["pairing_id"] is None

    # Register Device B and C -> pending
    assert _register_device(client, token=token, device=dev_b).json()["device"]["state"] == "pending"
    assert _register_device(client, token=token, device=dev_c).json()["device"]["state"] == "pending"

    # Pending Device B cannot create a pairing for Device C
    challenge = b"pairing-challenge-secret-32bytes"
    challenge_hash = hashlib.sha256(challenge).hexdigest()
    pair_for_c_body = json.dumps(
        {
            "recipient_device_id": dev_c["device_id"],
            "challenge_hash": challenge_hash,
            "ttl_seconds": 300,
        }
    ).encode("utf-8")
    denied_pair = client.post(
        "/v1/sync/pairings",
        content=pair_for_c_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/pairings",
            account_id=account_id,
            device=dev_b,
            body_bytes=pair_for_c_body,
        ),
    )
    assert denied_pair.status_code == 403

    # Pending Device B cannot fetch envelopes yet
    env_pending = client.get(
        "/v1/sync/envelopes",
        headers=_signed_headers(
            token=token,
            method="GET",
            path="/v1/sync/envelopes",
            account_id=account_id,
            device=dev_b,
            body_bytes=b"",
        ),
    )
    assert env_pending.status_code == 403

    # Device B creates pairing for itself
    pair_body = json.dumps(
        {
            "recipient_device_id": dev_b["device_id"],
            "challenge_hash": challenge_hash,
            "ttl_seconds": 300,
        }
    ).encode("utf-8")
    pair_res = client.post(
        "/v1/sync/pairings",
        content=pair_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/pairings",
            account_id=account_id,
            device=dev_b,
            body_bytes=pair_body,
        ),
    )
    assert pair_res.status_code == 200
    pairing_id = pair_res.json()["pairing_id"]

    wrapped_key = b"wrapped-epoch-1-key-material-for-device-b"
    env_msg = build_envelope_signature_message(
        account_id=account_id,
        epoch=1,
        recipient=dev_b["device_id"],
        issuer_device=dev_a["device_id"],
        pairing_id=pairing_id,
        wrapped_key=wrapped_key,
    )
    env_sig = ed25519_sign(dev_a["sign_seed"], env_msg)

    # Negative: wrong challenge
    bad_challenge = json.dumps(
        {
            "pairing_id": pairing_id,
            "challenge_b64": base64.b64encode(b"wrong-challenge").decode("ascii"),
            "expected_epoch": 1,
            "expected_set": 1,
            "boxes": [
                {
                    "epoch": 1,
                    "wrapped_key_b64": base64.b64encode(wrapped_key).decode("ascii"),
                    "signature_b64": base64.b64encode(env_sig).decode("ascii"),
                }
            ],
        }
    ).encode("utf-8")
    assert (
        client.post(
            "/v1/sync/pairings/confirm",
            content=bad_challenge,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/pairings/confirm",
                account_id=account_id,
                device=dev_a,
                body_bytes=bad_challenge,
            ),
        ).status_code
        == 409
    )

    # Negative: device_set_changed (wrong expected_set)
    stale_set = json.dumps(
        {
            "pairing_id": pairing_id,
            "challenge_b64": base64.b64encode(challenge).decode("ascii"),
            "expected_epoch": 1,
            "expected_set": 99,
            "boxes": [
                {
                    "epoch": 1,
                    "wrapped_key_b64": base64.b64encode(wrapped_key).decode("ascii"),
                    "signature_b64": base64.b64encode(env_sig).decode("ascii"),
                }
            ],
        }
    ).encode("utf-8")
    assert (
        client.post(
            "/v1/sync/pairings/confirm",
            content=stale_set,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/pairings/confirm",
                account_id=account_id,
                device=dev_a,
                body_bytes=stale_set,
            ),
        ).status_code
        == 409
    )

    # Negative: epoch_set_mismatch
    bad_epoch_set = json.dumps(
        {
            "pairing_id": pairing_id,
            "challenge_b64": base64.b64encode(challenge).decode("ascii"),
            "expected_epoch": 1,
            "expected_set": 1,
            "boxes": [
                {
                    "epoch": 2,
                    "wrapped_key_b64": base64.b64encode(wrapped_key).decode("ascii"),
                    "signature_b64": base64.b64encode(env_sig).decode("ascii"),
                }
            ],
        }
    ).encode("utf-8")
    assert (
        client.post(
            "/v1/sync/pairings/confirm",
            content=bad_epoch_set,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/pairings/confirm",
                account_id=account_id,
                device=dev_a,
                body_bytes=bad_epoch_set,
            ),
        ).status_code
        == 422
    )

    # Negative: invalid envelope signature
    bad_sig_body = json.dumps(
        {
            "pairing_id": pairing_id,
            "challenge_b64": base64.b64encode(challenge).decode("ascii"),
            "expected_epoch": 1,
            "expected_set": 1,
            "boxes": [
                {
                    "epoch": 1,
                    "wrapped_key_b64": base64.b64encode(wrapped_key).decode("ascii"),
                    "signature_b64": base64.b64encode(bytes([0]) * 64).decode("ascii"),
                }
            ],
        }
    ).encode("utf-8")
    assert (
        client.post(
            "/v1/sync/pairings/confirm",
            content=bad_sig_body,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/pairings/confirm",
                account_id=account_id,
                device=dev_a,
                body_bytes=bad_sig_body,
            ),
        ).status_code
        == 403
    )

    # Valid confirm
    confirm_body = json.dumps(
        {
            "pairing_id": pairing_id,
            "challenge_b64": base64.b64encode(challenge).decode("ascii"),
            "expected_epoch": 1,
            "expected_set": 1,
            "boxes": [
                {
                    "epoch": 1,
                    "wrapped_key_b64": base64.b64encode(wrapped_key).decode("ascii"),
                    "signature_b64": base64.b64encode(env_sig).decode("ascii"),
                }
            ],
        }
    ).encode("utf-8")
    confirm_res = client.post(
        "/v1/sync/pairings/confirm",
        content=confirm_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/pairings/confirm",
            account_id=account_id,
            device=dev_a,
            body_bytes=confirm_body,
        ),
    )
    assert confirm_res.status_code == 200
    assert confirm_res.json()["state"] == "trusted"
    assert confirm_res.json()["device_set_version"] == 2

    # Reusing consumed pairing fails
    assert (
        client.post(
            "/v1/sync/pairings/confirm",
            content=confirm_body,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/pairings/confirm",
                account_id=account_id,
                device=dev_a,
                body_bytes=confirm_body,
            ),
        ).status_code
        == 409
    )

    # Device B is now trusted and fetches its envelope
    env_res = client.get(
        "/v1/sync/envelopes",
        headers=_signed_headers(
            token=token,
            method="GET",
            path="/v1/sync/envelopes",
            account_id=account_id,
            device=dev_b,
            body_bytes=b"",
        ),
    )
    assert env_res.status_code == 200
    assert base64.b64decode(env_res.json()["envelopes"][0]["wrapped_key_b64"]) == wrapped_key

    # Expired pairing is rejected
    c2 = b"expired-pairing-challenge-secret"
    p2_body = json.dumps(
        {
            "recipient_device_id": dev_c["device_id"],
            "challenge_hash": hashlib.sha256(c2).hexdigest(),
            "ttl_seconds": 300,
        }
    ).encode("utf-8")
    p2 = client.post(
        "/v1/sync/pairings",
        content=p2_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/pairings",
            account_id=account_id,
            device=dev_c,
            body_bytes=p2_body,
        ),
    )
    p2_id = p2.json()["pairing_id"]
    store._pairings[(account_id, p2_id)].expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
    env_msg_c = build_envelope_signature_message(
        account_id=account_id,
        epoch=1,
        recipient=dev_c["device_id"],
        issuer_device=dev_a["device_id"],
        pairing_id=p2_id,
        wrapped_key=wrapped_key,
    )
    confirm_expired = json.dumps(
        {
            "pairing_id": p2_id,
            "challenge_b64": base64.b64encode(c2).decode("ascii"),
            "expected_epoch": 1,
            "expected_set": 2,
            "boxes": [
                {
                    "epoch": 1,
                    "wrapped_key_b64": base64.b64encode(wrapped_key).decode("ascii"),
                    "signature_b64": base64.b64encode(ed25519_sign(dev_a["sign_seed"], env_msg_c)).decode("ascii"),
                }
            ],
        }
    ).encode("utf-8")
    assert (
        client.post(
            "/v1/sync/pairings/confirm",
            content=confirm_expired,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/pairings/confirm",
                account_id=account_id,
                device=dev_a,
                body_bytes=confirm_expired,
            ),
        ).status_code
        == 409
    )

    # Revoked device is rejected on sync endpoints, and a new device after all trusted revoked stays pending
    store.revoke_device_for_test(account_id, dev_b["device_id"])
    assert (
        client.get(
            "/v1/sync/envelopes",
            headers=_signed_headers(
                token=token,
                method="GET",
                path="/v1/sync/envelopes",
                account_id=account_id,
                device=dev_b,
                body_bytes=b"",
            ),
        ).status_code
        == 403
    )

    store.revoke_device_for_test(account_id, dev_a["device_id"])
    dev_d = _make_device_keys(4)
    res_d = _register_device(client, token=token, device=dev_d)
    assert res_d.status_code == 200
    assert res_d.json()["device"]["state"] == "pending"
    assert any(e.action == "sync.pairing_confirm" and e.outcome == "allowed" for e in audit.list_events())


def test_query_signing_invalid_uuid_nonce_cache_and_disabled_account() -> None:
    client, _, status, _ = _build_env()
    token_1 = _make_mobile_token("sub-user-1")
    token_2 = _make_mobile_token("sub-user-2")
    dev_1 = _make_device_keys(5)

    # Invalid payload device_id returns 422 (not 500)
    bad_uuid_body = json.dumps(
        {
            "device_id": "not-a-uuid",
            "box_public_b64": base64.b64encode(dev_1["box_pub"]).decode("ascii"),
            "sign_public_b64": base64.b64encode(dev_1["sign_pub"]).decode("ascii"),
        }
    ).encode("utf-8")
    assert (
        client.post(
            "/v1/sync/devices/register",
            content=bad_uuid_body,
            headers=_signed_headers(
                token=token_1,
                method="POST",
                path="/v1/sync/devices/register",
                account_id="register",
                device=dev_1,
                body_bytes=bad_uuid_body,
            ),
        ).status_code
        == 422
    )

    aid_1 = derive_sync_account_id(ISSUER, "sub-user-1")
    r1 = _register_device(client, token=token_1, device=dev_1, bootstrap_account_id=aid_1)
    assert r1.status_code == 200

    # Cross-account access rejected
    assert (
        client.get(
            "/v1/sync/devices",
            headers=_signed_headers(
                token=token_2,
                method="GET",
                path="/v1/sync/devices",
                account_id=aid_1,
                device=dev_1,
                body_bytes=b"",
            ),
        ).status_code
        == 403
    )

    # Forged signature with a chosen nonce does NOT burn that nonce; subsequent valid request succeeds.
    chosen_nonce = "chosen-nonce-123456"
    forged_headers = _signed_headers(
        token=token_1,
        method="GET",
        path="/v1/sync/devices",
        account_id=aid_1,
        device=dev_1,
        body_bytes=b"",
        nonce=chosen_nonce,
    )
    forged_headers["X-Device-Signature"] = base64.b64encode(bytes([7]) * 64).decode("ascii")
    assert client.get("/v1/sync/devices", headers=forged_headers).status_code == 401

    valid_after_forged = client.get(
        "/v1/sync/devices",
        headers=_signed_headers(
            token=token_1,
            method="GET",
            path="/v1/sync/devices",
            account_id=aid_1,
            device=dev_1,
            body_bytes=b"",
            nonce=chosen_nonce,
        ),
    )
    assert valid_after_forged.status_code == 200

    # Replaying the verified nonce fails
    assert (
        client.get(
            "/v1/sync/devices",
            headers=_signed_headers(
                token=token_1,
                method="GET",
                path="/v1/sync/devices",
                account_id=aid_1,
                device=dev_1,
                body_bytes=b"",
                nonce=chosen_nonce,
            ),
        ).status_code
        == 401
    )

    # Query string is part of signed path
    assert (
        client.get(
            "/v1/sync/devices?foo=bar",
            headers=_signed_headers(
                token=token_1,
                method="GET",
                path="/v1/sync/devices",
                account_id=aid_1,
                device=dev_1,
                body_bytes=b"",
            ),
        ).status_code
        == 401
    )
    assert (
        client.get(
            "/v1/sync/devices?foo=bar",
            headers=_signed_headers(
                token=token_1,
                method="GET",
                path="/v1/sync/devices?foo=bar",
                account_id=aid_1,
                device=dev_1,
                body_bytes=b"",
            ),
        ).status_code
        == 200
    )

    # Disabled account rejected
    status.set_disabled(ISSUER, "sub-user-1", True)
    assert (
        client.get(
            "/v1/sync/devices",
            headers=_signed_headers(
                token=token_1,
                method="GET",
                path="/v1/sync/devices",
                account_id=aid_1,
                device=dev_1,
                body_bytes=b"",
            ),
        ).status_code
        == 401
    )


def test_postgres_store_rls_config_and_unique_violation_mapping(monkeypatch) -> None:
    """Verify PostgresSyncStore sets nutri.account_id before SELECT sync.account and maps 23505."""
    executed: list[tuple[str, tuple]] = []

    class FakeUniqueViolation(Exception):
        pgcode = "23505"

        class diag:
            constraint_name = "device_box_public_key"

    class FakeCursor:
        def __init__(self, mode: str) -> None:
            self.mode = mode
            self.last_sql = ""

        def execute(self, sql, params=None):
            self.last_sql = " ".join(sql.split())
            executed.append((self.last_sql, tuple(params or ())))
            if self.mode == "unique_err" and "INSERT INTO sync.device" in self.last_sql:
                raise FakeUniqueViolation("duplicate key value violates unique constraint")

        def fetchone(self):
            if "FROM sync.account" in self.last_sql:
                return None
            return None

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    class FakeConn:
        def __init__(self, mode: str) -> None:
            self.mode = mode

        def cursor(self):
            return FakeCursor(self.mode)

        def commit(self):
            pass

        def rollback(self):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    store = PostgresSyncStore("postgresql://fake")
    monkeypatch.setattr(store, "_connect", lambda: FakeConn("lookup"))
    assert store.get_account_id(ISSUER, "sub-pg") is None
    assert "set_config('nutri.account_id'" in executed[0][0]
    assert "FROM sync.account" in executed[1][0]

    executed.clear()
    dev = _make_device_keys(9)
    aid = derive_sync_account_id(ISSUER, "sub-pg")
    monkeypatch.setattr(store, "_connect", lambda: FakeConn("unique_err"))
    from backend.sync.models import BootstrapSelfEnvelope

    env = _bootstrap_envelope_payload(aid, dev)
    with pytest.raises(ApiError) as exc_info:
        store.register_device(
            issuer=ISSUER,
            subject="sub-pg",
            device_id=dev["device_id"],
            box_public_b64=base64.b64encode(dev["box_pub"]).decode("ascii"),
            sign_public_b64=base64.b64encode(dev["sign_pub"]).decode("ascii"),
            bootstrap_envelope=BootstrapSelfEnvelope(**env),
        )
    assert exc_info.value.status_code == 409
    assert "set_config('nutri.account_id'" in executed[0][0]
    assert any("INSERT INTO sync.account" in sql for sql, _ in executed)
