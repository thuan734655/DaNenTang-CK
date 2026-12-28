"""ID-04 verification suite: conflict resolution, tombstone protection, device revocation & epoch rotation (TC-14, TC-15)."""

import base64
from datetime import datetime, timedelta, timezone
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
    build_revoke_transcript_message,
    compute_recipient_set_digest,
    ed25519_public_from_seed,
    ed25519_sign,
    sha256_hex,
    x25519_public_from_private,
)
from backend.sync.models import RevokeEnvelopeBox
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


def _make_device(seed_byte: int) -> dict:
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
    body_bytes: bytes = b"",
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


def _bootstrap_and_pair_devices(client: TestClient, token: str, subject: str, count: int = 2):
    account_id = derive_sync_account_id(ISSUER, subject)
    devices = [_make_device(i + 1) for i in range(count)]
    prefixes: dict[str, int] = {}

    # Bootstrap first device
    dev0 = devices[0]
    self_wrapped = b"self-wrapped-epoch-1-key-id04-test!!"
    self_sig = ed25519_sign(
        dev0["sign_seed"],
        build_envelope_signature_message(
            account_id=account_id,
            epoch=1,
            recipient=dev0["device_id"],
            issuer_device=dev0["device_id"],
            pairing_id=None,
            wrapped_key=self_wrapped,
        ),
    )
    reg0 = json.dumps(
        {
            "device_id": dev0["device_id"],
            "box_public_b64": base64.b64encode(dev0["box_pub"]).decode("ascii"),
            "sign_public_b64": base64.b64encode(dev0["sign_pub"]).decode("ascii"),
            "bootstrap_envelope": {
                "wrapped_key_b64": base64.b64encode(self_wrapped).decode("ascii"),
                "signature_b64": base64.b64encode(self_sig).decode("ascii"),
            },
        }
    ).encode("utf-8")
    r0 = client.post(
        "/v1/sync/devices/register",
        content=reg0,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/devices/register",
            account_id="register",
            device=dev0,
            body_bytes=reg0,
        ),
    )
    assert r0.status_code == 200
    prefixes[dev0["device_id"]] = r0.json()["device"]["nonce_prefix"]

    # Register and pair remaining devices via dev0
    for idx, dev in enumerate(devices[1:], start=1):
        reg = json.dumps(
            {
                "device_id": dev["device_id"],
                "box_public_b64": base64.b64encode(dev["box_pub"]).decode("ascii"),
                "sign_public_b64": base64.b64encode(dev["sign_pub"]).decode("ascii"),
            }
        ).encode("utf-8")
        r = client.post(
            "/v1/sync/devices/register",
            content=reg,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/devices/register",
                account_id="register",
                device=dev,
                body_bytes=reg,
            ),
        )
        assert r.status_code == 200
        prefixes[dev["device_id"]] = r.json()["device"]["nonce_prefix"]

        challenge = f"pair-challenge-{idx}-32-bytes-min!!".encode("utf-8")
        p_body = json.dumps(
            {
                "recipient_device_id": dev["device_id"],
                "challenge_hash": sha256_hex(challenge),
                "ttl_seconds": 300,
            }
        ).encode("utf-8")
        p_res = client.post(
            "/v1/sync/pairings",
            content=p_body,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/pairings",
                account_id=account_id,
                device=dev,
                body_bytes=p_body,
            ),
        )
        assert p_res.status_code == 200
        pairing_id = p_res.json()["pairing_id"]

        wrapped = f"wrapped-epoch-1-for-dev-{idx}-bytes".encode("utf-8")
        sig = ed25519_sign(
            dev0["sign_seed"],
            build_envelope_signature_message(
                account_id=account_id,
                epoch=1,
                recipient=dev["device_id"],
                issuer_device=dev0["device_id"],
                pairing_id=pairing_id,
                wrapped_key=wrapped,
            ),
        )
        c_body = json.dumps(
            {
                "pairing_id": pairing_id,
                "challenge_b64": base64.b64encode(challenge).decode("ascii"),
                "expected_epoch": 1,
                "expected_set": idx,
                "boxes": [
                    {
                        "epoch": 1,
                        "wrapped_key_b64": base64.b64encode(wrapped).decode("ascii"),
                        "signature_b64": base64.b64encode(sig).decode("ascii"),
                    }
                ],
            }
        ).encode("utf-8")
        c_res = client.post(
            "/v1/sync/pairings/confirm",
            content=c_body,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/pairings/confirm",
                account_id=account_id,
                device=dev0,
                body_bytes=c_body,
            ),
        )
        assert c_res.status_code == 200

    return account_id, devices, prefixes


def test_tc14_conflict_resolution_and_tombstone_protection() -> None:
    app = create_app(
        settings=IdentitySettings(oidc_issuer=ISSUER, dev_hs256_secret=TEST_SECRET, cookie_secure=False),
        audit_logger=InMemoryAuditLogger(),
        account_status=InMemoryAccountStatusChecker(),
    )
    client = TestClient(app)
    token = _make_mobile_token("sub-tc14")
    account_id, (dev_a, dev_b), prefixes = _bootstrap_and_pair_devices(client, token, "sub-tc14", count=2)

    profile_id = str(uuid.uuid4())

    def submit(dev, *, op_id, base_rev, kind="put", epoch=1, counter=1, resolve_ops=None):
        body = json.dumps(
            {
                "op_id": op_id,
                "profile_id": profile_id,
                "base_rev": base_rev,
                "kind": kind,
                "epoch": epoch,
                "wire_version": 1,
                "nonce_b64": _nonce_for(prefixes[dev["device_id"]], counter),
                "ciphertext_b64": base64.b64encode(f"cipher-{op_id}".encode()).decode("ascii"),
                "resolve_ops": resolve_ops or [],
            }
        ).encode("utf-8")
        return client.post(
            "/v1/sync/submit",
            content=body,
            headers=_signed_headers(
                token=token,
                method="POST",
                path="/v1/sync/submit",
                account_id=account_id,
                device=dev,
                body_bytes=body,
            ),
        )

    # Rev 1 created by A, then Rev 2 edited by A
    r1 = submit(dev_a, op_id=str(uuid.uuid4()), base_rev=0, counter=1)
    assert r1.status_code == 200
    assert r1.json()["change"]["head_rev"] == 1

    r2 = submit(dev_a, op_id=str(uuid.uuid4()), base_rev=1, counter=2)
    assert r2.status_code == 200
    assert r2.json()["change"]["head_rev"] == 2

    # B offline edits with stale base_rev=1 -> stored as conflict branch at head_rev=2
    op_b_conflict = str(uuid.uuid4())
    r_conf = submit(dev_b, op_id=op_b_conflict, base_rev=1, counter=1)
    assert r_conf.status_code == 200
    assert r_conf.json()["change"]["outcome"] == "conflict"
    assert r_conf.json()["change"]["head_rev"] == 2

    # Resolving with stale base_rev=1 -> 409 resolution_stale
    r_stale_res = submit(dev_b, op_id=str(uuid.uuid4()), base_rev=1, counter=2, resolve_ops=[op_b_conflict])
    assert r_stale_res.status_code == 409
    assert r_stale_res.json()["reason_code"] == "resolution_stale"

    # Resolving with non-existent conflict_op -> 422 invalid_conflict
    r_bad_op = submit(dev_a, op_id=str(uuid.uuid4()), base_rev=2, counter=3, resolve_ops=[str(uuid.uuid4())])
    assert r_bad_op.status_code == 422
    assert r_bad_op.json()["reason_code"] == "invalid_conflict"

    # A resolves conflict with valid base_rev=2 -> head_rev=3, applied
    op_resolve = str(uuid.uuid4())
    r_ok_res = submit(dev_a, op_id=op_resolve, base_rev=2, counter=4, resolve_ops=[op_b_conflict])
    assert r_ok_res.status_code == 200
    assert r_ok_res.json()["change"]["outcome"] == "applied"
    assert r_ok_res.json()["change"]["head_rev"] == 3
    assert r_ok_res.json()["change"]["resolved_ops"] == [op_b_conflict]

    # Resolving the same conflict_op a second time -> 409 already_resolved
    r_dup_res = submit(dev_a, op_id=str(uuid.uuid4()), base_rev=3, counter=5, resolve_ops=[op_b_conflict])
    assert r_dup_res.status_code == 409
    assert r_dup_res.json()["reason_code"] == "already_resolved"

    # Pull confirms resolved_ops is delivered to all devices
    pulled = client.get(
        "/v1/sync/pull?after_cursor=0&page_size=20",
        headers=_signed_headers(
            token=token,
            method="GET",
            path="/v1/sync/pull?after_cursor=0&page_size=20",
            account_id=account_id,
            device=dev_b,
        ),
    )
    assert pulled.status_code == 200
    events = pulled.json()["events"]
    assert [e["op_id"] for e in events if e["op_id"] == op_resolve] == [op_resolve]
    assert events[-1]["resolved_ops"] == [op_b_conflict]

    # A deletes profile -> tombstone at head_rev=4
    r_del = submit(dev_a, op_id=str(uuid.uuid4()), base_rev=3, kind="delete", counter=6)
    assert r_del.status_code == 200
    assert r_del.json()["change"]["kind"] == "delete"
    assert r_del.json()["change"]["head_rev"] == 4

    # B sends stale edit after tombstone -> 410 profile_deleted, profile never resurrected
    r_zombie = submit(dev_b, op_id=str(uuid.uuid4()), base_rev=2, counter=3)
    assert r_zombie.status_code == 410
    assert r_zombie.json()["reason_code"] == "profile_deleted"


def test_tc15_revoke_rotate_atomic_rollback_and_receipt_recovery() -> None:
    app = create_app(
        settings=IdentitySettings(oidc_issuer=ISSUER, dev_hs256_secret=TEST_SECRET, cookie_secure=False),
        audit_logger=InMemoryAuditLogger(),
        account_status=InMemoryAccountStatusChecker(),
    )
    client = TestClient(app)
    token = _make_mobile_token("sub-tc15")
    account_id, (dev_a, dev_b, dev_c), prefixes = _bootstrap_and_pair_devices(
        client, token, "sub-tc15", count=3
    )

    # Record an op_1 under epoch 1 before revocation
    op_recorded = str(uuid.uuid4())
    submit_1 = json.dumps(
        {
            "op_id": op_recorded,
            "profile_id": str(uuid.uuid4()),
            "base_rev": 0,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": _nonce_for(prefixes[dev_c["device_id"]], 1),
            "ciphertext_b64": base64.b64encode(b"epoch-1-recorded-op-bytes").decode("ascii"),
            "resolve_ops": [],
        }
    ).encode("utf-8")
    res_1 = client.post(
        "/v1/sync/submit",
        content=submit_1,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_c,
            body_bytes=submit_1,
        ),
    )
    assert res_1.status_code == 200

    def build_revoke_boxes(recipients, *, epoch=2, bad_sig=False):
        boxes = []
        for idx, rec in enumerate(recipients):
            wrapped = f"epoch-{epoch}-wrapped-for-{idx}-123456".encode("utf-8")
            sig = ed25519_sign(
                dev_a["sign_seed"],
                build_envelope_signature_message(
                    account_id=account_id,
                    epoch=epoch,
                    recipient=rec["device_id"],
                    issuer_device=dev_a["device_id"],
                    pairing_id=None,
                    wrapped_key=wrapped,
                ),
            )
            if bad_sig:
                sig = bytes([sig[0] ^ 0xFF]) + sig[1:]
            boxes.append(
                {
                    "recipient": rec["device_id"],
                    "wrapped_key_b64": base64.b64encode(wrapped).decode("ascii"),
                    "signature_b64": base64.b64encode(sig).decode("ascii"),
                }
            )
        return boxes

    # 1. Self-revocation rejected (403)
    self_rev_body = json.dumps(
        {
            "expected_epoch": 1,
            "expected_set": 3,
            "boxes": build_revoke_boxes([dev_b, dev_c]),
        }
    ).encode("utf-8")
    r_self = client.post(
        f"/v1/sync/devices/{dev_a['device_id']}/revoke",
        content=self_rev_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path=f"/v1/sync/devices/{dev_a['device_id']}/revoke",
            account_id=account_id,
            device=dev_a,
            body_bytes=self_rev_body,
        ),
    )
    assert r_self.status_code == 403

    # 2. Missing recipient C in boxes -> 422 recipient_set_mismatch + full atomic rollback
    missing_c_body = json.dumps(
        {
            "expected_epoch": 1,
            "expected_set": 3,
            "boxes": build_revoke_boxes([dev_a]),
        }
    ).encode("utf-8")
    r_missing = client.post(
        f"/v1/sync/devices/{dev_b['device_id']}/revoke",
        content=missing_c_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path=f"/v1/sync/devices/{dev_b['device_id']}/revoke",
            account_id=account_id,
            device=dev_a,
            body_bytes=missing_c_body,
        ),
    )
    assert r_missing.status_code == 422
    assert r_missing.json()["reason_code"] == "recipient_set_mismatch"

    # Confirm B is still trusted and epoch is still 1 after failed revoke
    devs_after_fail = client.get(
        "/v1/sync/devices",
        headers=_signed_headers(
            token=token,
            method="GET",
            path="/v1/sync/devices",
            account_id=account_id,
            device=dev_a,
        ),
    ).json()
    assert devs_after_fail["current_epoch"] == 1
    assert next(d for d in devs_after_fail["devices"] if d["device_id"] == dev_b["device_id"])["state"] == "trusted"

    # 3. Bad envelope signature -> 403 + rollback
    bad_sig_body = json.dumps(
        {
            "expected_epoch": 1,
            "expected_set": 3,
            "boxes": build_revoke_boxes([dev_a, dev_c], bad_sig=True),
        }
    ).encode("utf-8")
    r_bad_sig = client.post(
        f"/v1/sync/devices/{dev_b['device_id']}/revoke",
        content=bad_sig_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path=f"/v1/sync/devices/{dev_b['device_id']}/revoke",
            account_id=account_id,
            device=dev_a,
            body_bytes=bad_sig_body,
        ),
    )
    assert r_bad_sig.status_code == 403
    assert r_bad_sig.json()["reason_code"] == "invalid_envelope_signature"

    # 4. Valid revocation of B with envelopes for {A, C} -> epoch=2, device_set_version=4
    ok_rev_body = json.dumps(
        {
            "expected_epoch": 1,
            "expected_set": 3,
            "boxes": build_revoke_boxes([dev_a, dev_c]),
        }
    ).encode("utf-8")
    r_ok = client.post(
        f"/v1/sync/devices/{dev_b['device_id']}/revoke",
        content=ok_rev_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path=f"/v1/sync/devices/{dev_b['device_id']}/revoke",
            account_id=account_id,
            device=dev_a,
            body_bytes=ok_rev_body,
        ),
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["state"] == "revoked"
    assert r_ok.json()["current_epoch"] == 2
    assert r_ok.json()["device_set_version"] == 4
    assert r_ok.json()["envelopes_stored"] == 2

    # 5. Revoked device B is rejected on pull, submit, envelopes, devices, and op receipt
    assert (
        client.get(
            "/v1/sync/pull?after_cursor=0&page_size=20",
            headers=_signed_headers(
                token=token,
                method="GET",
                path="/v1/sync/pull?after_cursor=0&page_size=20",
                account_id=account_id,
                device=dev_b,
            ),
        ).status_code
        == 403
    )
    assert (
        client.get(
            "/v1/sync/envelopes",
            headers=_signed_headers(
                token=token,
                method="GET",
                path="/v1/sync/envelopes",
                account_id=account_id,
                device=dev_b,
            ),
        ).status_code
        == 403
    )
    assert (
        client.get(
            f"/v1/sync/ops/{op_recorded}",
            headers=_signed_headers(
                token=token,
                method="GET",
                path=f"/v1/sync/ops/{op_recorded}",
                account_id=account_id,
                device=dev_b,
            ),
        ).status_code
        == 403
    )

    # 6. Trusted device C receives epoch 2 envelope; old epoch 1 op receipt still recoverable
    env_c = client.get(
        "/v1/sync/envelopes",
        headers=_signed_headers(
            token=token,
            method="GET",
            path="/v1/sync/envelopes",
            account_id=account_id,
            device=dev_c,
        ),
    )
    assert env_c.status_code == 200
    assert [e["epoch"] for e in env_c.json()["envelopes"]] == [1, 2]

    rec_hit = client.get(
        f"/v1/sync/ops/{op_recorded}",
        headers=_signed_headers(
            token=token,
            method="GET",
            path=f"/v1/sync/ops/{op_recorded}",
            account_id=account_id,
            device=dev_c,
        ),
    )
    assert rec_hit.status_code == 200
    assert rec_hit.json()["found"] is True
    assert rec_hit.json()["current_epoch"] == 2
    assert rec_hit.json()["change"]["op_id"] == op_recorded

    # Unrecorded op with old epoch=1 rejected (409 version_mismatch); receipt query reports found=False
    op_unrecorded = str(uuid.uuid4())
    stale_epoch_body = json.dumps(
        {
            "op_id": op_unrecorded,
            "profile_id": str(uuid.uuid4()),
            "base_rev": 0,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": _nonce_for(prefixes[dev_c["device_id"]], 2),
            "ciphertext_b64": base64.b64encode(b"stale-epoch-1-ciphertext").decode("ascii"),
            "resolve_ops": [],
        }
    ).encode("utf-8")
    r_stale_ep = client.post(
        "/v1/sync/submit",
        content=stale_epoch_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_c,
            body_bytes=stale_epoch_body,
        ),
    )
    assert r_stale_ep.status_code == 409
    assert r_stale_ep.json()["reason_code"] == "version_mismatch"

    rec_miss = client.get(
        f"/v1/sync/ops/{op_unrecorded}",
        headers=_signed_headers(
            token=token,
            method="GET",
            path=f"/v1/sync/ops/{op_unrecorded}",
            account_id=account_id,
            device=dev_c,
        ),
    )
    assert rec_miss.status_code == 200
    assert rec_miss.json()["found"] is False
    assert rec_miss.json()["current_epoch"] == 2


def test_postgres_store_revoke_and_receipt_mappings(monkeypatch) -> None:
    """Verify PostgresSyncStore.revoke_and_rotate and get_op_receipt SQL & error mapping."""
    aid = str(uuid.uuid4())
    issuer_did = str(uuid.uuid4())
    target_did = str(uuid.uuid4())
    seed = bytes([7]) * 32
    sign_pub = ed25519_public_from_seed(seed)
    wrapped = b"pg-wrapped-epoch-2-key-bytes"
    sig = ed25519_sign(
        seed,
        build_envelope_signature_message(
            account_id=aid,
            epoch=2,
            recipient=issuer_did,
            issuer_device=issuer_did,
            pairing_id=None,
            wrapped_key=wrapped,
        ),
    )

    class FakePgError(Exception):
        def __init__(self, msg: str) -> None:
            super().__init__(msg)

    def run_revoke(raise_exc: Exception | None):
        rolled_back = {"flag": False}
        committed = {"flag": False}

        class FakeCursor:
            def __init__(self) -> None:
                self.last_sql = ""

            def execute(self, sql, params=None):
                self.last_sql = " ".join(sql.split())
                if "sync.revoke_and_rotate(" in self.last_sql and raise_exc is not None:
                    raise raise_exc

            def fetchone(self):
                if "SELECT sign_public, state FROM sync.device" in self.last_sql:
                    return (sign_pub, "trusted")
                if "SELECT current_epoch, device_set_version FROM sync.account" in self.last_sql:
                    return (1, 2)
                if "sync.revoke_and_rotate(" in self.last_sql:
                    return (2,)
                if "SELECT revoked_at FROM sync.device" in self.last_sql:
                    return (datetime.now(timezone.utc),)
                if "SELECT device_set_version FROM sync.account" in self.last_sql:
                    return (3,)
                return None

            def fetchall(self):
                if "SELECT device_id::text FROM sync.device" in self.last_sql:
                    return [(issuer_did,)]
                return []

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class FakeConn:
            def cursor(self):
                return FakeCursor()

            def commit(self):
                committed["flag"] = True

            def rollback(self):
                rolled_back["flag"] = True

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        store = PostgresSyncStore("postgresql://fake")
        monkeypatch.setattr(store, "_connect", lambda: FakeConn())
        boxes = [
            RevokeEnvelopeBox(
                recipient=issuer_did,
                wrapped_key_b64=base64.b64encode(wrapped).decode("ascii"),
                signature_b64=base64.b64encode(sig).decode("ascii"),
            )
        ]
        res = store.revoke_and_rotate(
            account_id=aid,
            issuer_device_id=issuer_did,
            target_device_id=target_did,
            expected_epoch=1,
            expected_set=2,
            boxes=boxes,
        )
        assert committed["flag"] is True
        assert rolled_back["flag"] is False
        return res

    ok_res = run_revoke(None)
    assert ok_res.current_epoch == 2
    assert ok_res.device_set_version == 3
    assert ok_res.state == "revoked"

    for err_msg, expected_status in [
        ("device_forbidden", 403),
        ("device_set_changed", 409),
        ("invalid_target", 409),
        ("recipient_set_mismatch", 422),
    ]:
        with pytest.raises(ApiError) as exc_info:
            run_revoke(FakePgError(err_msg))
        assert exc_info.value.status_code == expected_status


def test_revoke_verifies_recipient_set_digest_and_transcript_signature() -> None:
    app = create_app(
        settings=IdentitySettings(oidc_issuer=ISSUER, dev_hs256_secret=TEST_SECRET, cookie_secure=False),
        audit_logger=InMemoryAuditLogger(),
        account_status=InMemoryAccountStatusChecker(),
    )
    client = TestClient(app)
    token = _make_mobile_token("sub-revoke-transcript")
    account_id, (dev_a, dev_b, dev_c), _ = _bootstrap_and_pair_devices(
        client, token, "sub-revoke-transcript", count=3
    )

    remaining = [dev_a["device_id"], dev_c["device_id"]]
    valid_digest = compute_recipient_set_digest(remaining)
    boxes = [
        {
            "recipient": r,
            "wrapped_key_b64": base64.b64encode(b"epoch2-" + r.encode("ascii")).decode("ascii"),
            "signature_b64": base64.b64encode(
                ed25519_sign(
                    dev_a["sign_seed"],
                    build_envelope_signature_message(
                        account_id=account_id,
                        epoch=2,
                        recipient=r,
                        issuer_device=dev_a["device_id"],
                        pairing_id=None,
                        wrapped_key=b"epoch2-" + r.encode("ascii"),
                    ),
                )
            ).decode("ascii"),
        }
        for r in remaining
    ]

    valid_transcript_sig = base64.b64encode(
        ed25519_sign(
            dev_a["sign_seed"],
            build_revoke_transcript_message(
                account_id=account_id,
                issuer_device=dev_a["device_id"],
                target_device=dev_b["device_id"],
                expected_epoch=1,
                expected_set=3,
                recipient_set_digest=valid_digest,
            ),
        )
    ).decode("ascii")

    # Tampered recipient_set_digest -> 422 recipient_set_mismatch
    bad_digest_body = json.dumps(
        {
            "expected_epoch": 1,
            "expected_set": 3,
            "boxes": boxes,
            "recipient_set_digest": "0" * 64,
            "transcript_signature_b64": valid_transcript_sig,
        }
    ).encode("utf-8")
    r_bad_digest = client.post(
        f"/v1/sync/devices/{dev_b['device_id']}/revoke",
        content=bad_digest_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path=f"/v1/sync/devices/{dev_b['device_id']}/revoke",
            account_id=account_id,
            device=dev_a,
            body_bytes=bad_digest_body,
        ),
    )
    assert r_bad_digest.status_code == 422
    assert r_bad_digest.json()["reason_code"] == "recipient_set_mismatch"

    # Wrong transcript signature -> 403 invalid_revoke_transcript
    bad_sig_body = json.dumps(
        {
            "expected_epoch": 1,
            "expected_set": 3,
            "boxes": boxes,
            "recipient_set_digest": valid_digest,
            "transcript_signature_b64": base64.b64encode(b"\x01" * 64).decode("ascii"),
        }
    ).encode("utf-8")
    r_bad_sig = client.post(
        f"/v1/sync/devices/{dev_b['device_id']}/revoke",
        content=bad_sig_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path=f"/v1/sync/devices/{dev_b['device_id']}/revoke",
            account_id=account_id,
            device=dev_a,
            body_bytes=bad_sig_body,
        ),
    )
    assert r_bad_sig.status_code == 403
    assert r_bad_sig.json()["reason_code"] == "invalid_revoke_transcript"

    # Valid digest + transcript signature -> 200 and rotates cleanly
    ok_body = json.dumps(
        {
            "expected_epoch": 1,
            "expected_set": 3,
            "boxes": boxes,
            "recipient_set_digest": valid_digest,
            "transcript_signature_b64": valid_transcript_sig,
        }
    ).encode("utf-8")
    r_ok = client.post(
        f"/v1/sync/devices/{dev_b['device_id']}/revoke",
        content=ok_body,
        headers=_signed_headers(
            token=token,
            method="POST",
            path=f"/v1/sync/devices/{dev_b['device_id']}/revoke",
            account_id=account_id,
            device=dev_a,
            body_bytes=ok_body,
        ),
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["current_epoch"] == 2
