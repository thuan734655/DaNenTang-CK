"""ID-06 security, log sanitization, cross-platform E2EE, and two-device acceptance tests (TC-12..TC-15, AD-TC-04)."""

import base64
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
from pathlib import Path
from secrets import token_bytes
import uuid

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi.testclient import TestClient
import jwt
import pytest

from backend.app import create_app
from backend.identity.audit import InMemoryAuditLogger
from backend.identity.config import IdentitySettings
from backend.identity.log_sanitizer import (
    REDACTED,
    redact_secret_text,
    redact_sensitive_mapping,
)
from backend.identity.oidc import InMemoryAccountStatusChecker
from backend.sync.crypto import (
    build_device_auth_message,
    build_envelope_signature_message,
    build_revoke_transcript_message,
    compute_key_fingerprint,
    compute_recipient_set_digest,
    ed25519_public_from_seed,
    ed25519_sign,
    sha256_hex,
    x25519_public_from_private,
    x25519_shared_secret,
)
from backend.sync.store import derive_sync_account_id

TEST_SECRET = "dev-test-hs256-secret-32-bytes-minimum!!"
ISSUER = "http://localhost:8080/realms/nutriguard-dev"


def _make_mobile_token(subject: str) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "iss": ISSUER,
        "sub": subject,
        "aud": "nutriguard-mobile",
        "jti": str(uuid.uuid4()),
        "preferred_username": f"user-{subject}",
        "actor_id": subject,
        "realm_access": {"roles": ["family_member"]},
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=15)).timestamp()),
    }
    return jwt.encode(payload, TEST_SECRET, algorithm="HS256")


def _make_device(seed_byte: int) -> dict:
    sign_seed = bytes([seed_byte]) * 32
    box_priv = bytes([seed_byte + 10]) * 32
    sign_pub = ed25519_public_from_seed(sign_seed)
    box_pub = x25519_public_from_private(box_priv)
    return {
        "device_id": str(uuid.uuid4()),
        "sign_seed": sign_seed,
        "sign_pub": sign_pub,
        "box_priv": box_priv,
        "box_pub": box_pub,
        "fingerprint": compute_key_fingerprint(box_pub, sign_pub),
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


def _canonical_sync_aad(
    *,
    account_id: str,
    device_id: str,
    profile_id: str,
    op_id: str,
    base_rev: int,
    kind: str,
    epoch: int,
    wire_version: int = 1,
    resolve_ops: list[str] | None = None,
) -> bytes:
    """Match mobile/src/sync/deviceCrypto.ts buildSyncAad canonical UTF-8 JSON."""
    payload = {
        "account_id": account_id.lower(),
        "base_rev": base_rev,
        "device_id": device_id.lower(),
        "epoch": epoch,
        "kind": kind,
        "op_id": op_id.lower(),
        "profile_id": profile_id.lower(),
        "resolve_ops": sorted(op.lower() for op in resolve_ops or []),
        "wire_version": wire_version,
    }
    return json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")


@dataclass(frozen=True)
class _EnvelopeContext:
    account_id: str
    epoch: int
    recipient: str
    issuer_device: str
    pairing_id: str | None = None

    def wrap_key_and_aad(self, shared: bytes) -> tuple[bytes, bytes]:
        salt = f"{self.account_id.lower()}|{self.epoch}|{self.recipient.lower()}"
        wrap_key = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=salt.encode("utf-8"),
            info=b"nutriguard-sync-wrap-v1",
        ).derive(shared)
        aad = f"{salt}|{self.issuer_device.lower()}|{(self.pairing_id or '').lower()}"
        return wrap_key, aad.encode("utf-8")


def _wrap_epoch_key(
    *,
    context: _EnvelopeContext,
    recipient_box_pub: bytes,
    epoch_key: bytes,
    ephemeral_private_key: bytes | None = None,
    nonce12: bytes | None = None,
) -> bytes:
    """Match deviceCrypto.ts. Only the fixed test vector supplies the ephemeral key and nonce."""
    if ephemeral_private_key is None:
        ephemeral_private_key = token_bytes(32)
    if nonce12 is None:
        nonce12 = token_bytes(12)
    if len(epoch_key) != 32 or len(nonce12) != 12:
        raise ValueError("Invalid epoch key or wrap nonce length")
    ephemeral_pub = x25519_public_from_private(ephemeral_private_key)
    shared = x25519_shared_secret(ephemeral_private_key, recipient_box_pub)
    wrap_key, aad = context.wrap_key_and_aad(shared)
    return ephemeral_pub + nonce12 + AESGCM(wrap_key).encrypt(nonce12, epoch_key, aad)


def _unwrap_epoch_key(
    *,
    context: _EnvelopeContext,
    recipient_box_priv: bytes,
    wrapped: bytes,
) -> bytes:
    if len(wrapped) != 92:
        raise ValueError("Expected a 92-byte wrapped epoch key")
    ephemeral_pub, nonce, sealed = wrapped[:32], wrapped[32:44], wrapped[44:]
    shared = x25519_shared_secret(recipient_box_priv, ephemeral_pub)
    wrap_key, aad = context.wrap_key_and_aad(shared)
    return AESGCM(wrap_key).decrypt(nonce, sealed, aad)


def _seal_profile(
    *,
    epoch_key: bytes,
    nonce_prefix: bytes,
    counter: int,
    aad: bytes,
    snapshot: dict,
) -> tuple[bytes, bytes]:
    nonce = nonce_prefix + counter.to_bytes(8, "big")
    plaintext = json.dumps(snapshot, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ct = AESGCM(epoch_key).encrypt(nonce, plaintext, aad)
    return nonce, ct


def _open_profile(*, epoch_key: bytes, nonce: bytes, ciphertext: bytes, aad: bytes) -> dict:
    plaintext = AESGCM(epoch_key).decrypt(nonce, ciphertext, aad)
    return json.loads(plaintext.decode("utf-8"))


def test_nfr08_log_and_payload_secret_redaction(caplog: pytest.LogCaptureFixture) -> None:
    """NFR-08 / ID-06: logs filter secrets and never emit bearer tokens, keys, or PII."""
    settings = IdentitySettings(
        dev_hs256_secret=TEST_SECRET,
        admin_client_secret="super-secret-admin-client-value",
        keycloak_service_client_secret="super-secret-kc-service-value",
    )
    app = create_app(
        settings=settings,
        account_status=InMemoryAccountStatusChecker(),
    )
    client = TestClient(app)

    token = _make_mobile_token("sub-log-audit")
    with caplog.at_level(logging.INFO, logger="nutriguard.api"):
        ok_resp = client.get("/v1/mobile/auth/me", headers={"Authorization": f"Bearer {token}"})
        err_resp = client.get("/v1/mobile/auth/me", headers={"Authorization": "Bearer invalid-token-xyz"})

    assert ok_resp.status_code == 200
    assert err_resp.status_code == 401

    joined_logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "api_request" in joined_logs
    assert "request_id" in joined_logs
    assert "latency_ms" in joined_logs
    assert token not in joined_logs
    assert "invalid-token-xyz" not in joined_logs
    assert TEST_SECRET not in joined_logs
    assert "super-secret-admin-client-value" not in joined_logs

    # Direct sanitizer checks for Bearer, API keys, and sensitive mappings
    raw_msg = f"Authorization: Bearer {token} llm_key=sk-proj-secret12345678 secret={TEST_SECRET}"
    filtered = redact_secret_text(raw_msg, extra_secrets=[TEST_SECRET])
    assert token not in filtered
    assert "sk-proj-secret12345678" not in filtered
    assert TEST_SECRET not in filtered
    assert filtered.count(REDACTED) == 3

    redacted_map = redact_sensitive_mapping(
        {
            "request_id": "req-1",
            "Authorization": f"Bearer {token}",
            "profile": {"display_name": "Bé An", "allergen_ids": ["peanuts"]},
            "ciphertext": "base64-cipher",
            "status_code": 200,
        }
    )
    assert redacted_map["request_id"] == "req-1"
    assert redacted_map["status_code"] == 200
    assert redacted_map["Authorization"] == REDACTED
    assert redacted_map["profile"] == REDACTED
    assert redacted_map["ciphertext"] == REDACTED


def test_cross_platform_deterministic_aes_gcm_and_envelope_vector() -> None:
    """Python and Jest independently encrypt and decrypt the same fixed wire bytes."""
    path = Path(__file__).resolve().parents[2] / "mobile/src/sync/__tests__/fixtures/id06CryptoVector.json"
    vector = json.loads(path.read_text(encoding="utf-8"))
    context = _EnvelopeContext(
        account_id=vector["account_id"],
        epoch=vector["epoch"],
        recipient=vector["recipient"],
        issuer_device=vector["issuer_device"],
        pairing_id=vector["pairing_id"],
    )
    recipient_box_priv = bytes.fromhex(vector["recipient_private_hex"])
    epoch_key = bytes.fromhex(vector["epoch_key_hex"])
    wrapped = _wrap_epoch_key(
        context=context,
        recipient_box_pub=x25519_public_from_private(recipient_box_priv),
        epoch_key=epoch_key,
        ephemeral_private_key=bytes.fromhex(vector["ephemeral_private_hex"]),
        nonce12=bytes.fromhex(vector["wrap_nonce_hex"]),
    )
    assert len(wrapped) == 92
    assert wrapped.hex() == vector["wrapped_key_hex"]
    unwrapped = _unwrap_epoch_key(
        context=context,
        recipient_box_priv=recipient_box_priv,
        wrapped=bytes.fromhex(vector["wrapped_key_hex"]),
    )
    assert unwrapped == epoch_key

    aad = _canonical_sync_aad(
        account_id=context.account_id,
        device_id=context.issuer_device,
        profile_id=vector["profile_id"],
        op_id=vector["op_id"],
        base_rev=0,
        kind="put",
        epoch=context.epoch,
    )
    assert hashlib.sha256(aad).hexdigest() == vector["aad_sha256"]
    nonce, ct = _seal_profile(
        epoch_key=epoch_key,
        nonce_prefix=vector["nonce_prefix"].to_bytes(4, "big"),
        counter=vector["counter"],
        aad=aad,
        snapshot=vector["snapshot"],
    )
    assert ct.hex() == vector["ciphertext_hex"]
    opened = _open_profile(
        epoch_key=unwrapped, nonce=nonce, ciphertext=bytes.fromhex(vector["ciphertext_hex"]), aad=aad
    )
    assert opened == vector["snapshot"]


def test_id06_two_device_tc12_tc13_tc14_tc15_and_ad_tc04(caplog: pytest.LogCaptureFixture) -> None:
    """End-to-end two-device E2EE regression for TC-12, TC-13, TC-14, TC-15, and AD-TC-04."""
    caplog.set_level(logging.INFO, logger="nutriguard.api")
    status_checker = InMemoryAccountStatusChecker()
    audit_logger = InMemoryAuditLogger()
    app = create_app(
        settings=IdentitySettings(dev_hs256_secret=TEST_SECRET),
        audit_logger=audit_logger,
        account_status=status_checker,
    )
    client = TestClient(app)

    sub_a = "family-id06-user"
    sub_other = "other-family-user"
    token_a = _make_mobile_token(sub_a)
    token_other = _make_mobile_token(sub_other)
    account_id = derive_sync_account_id(ISSUER, sub_a)

    dev_a = _make_device(1)
    dev_b = _make_device(2)
    epoch_1_key = bytes([0x55]) * 32

    # --- Bootstrap Device A ---
    boot_a = client.get("/v1/sync/account/bootstrap", headers={"Authorization": f"Bearer {token_a}"})
    assert boot_a.status_code == 200
    assert boot_a.json()["is_registered"] is False

    self_context = _EnvelopeContext(
        account_id=account_id,
        epoch=1,
        recipient=dev_a["device_id"],
        issuer_device=dev_a["device_id"],
    )
    self_wrapped = _wrap_epoch_key(
        context=self_context,
        recipient_box_pub=dev_a["box_pub"],
        epoch_key=epoch_1_key,
    )
    self_sig = ed25519_sign(
        dev_a["sign_seed"],
        build_envelope_signature_message(**asdict(self_context), wrapped_key=self_wrapped),
    )
    reg_a_body = {
        "device_id": dev_a["device_id"],
        "box_public_b64": base64.b64encode(dev_a["box_pub"]).decode("ascii"),
        "sign_public_b64": base64.b64encode(dev_a["sign_pub"]).decode("ascii"),
        "bootstrap_envelope": {
            "wrapped_key_b64": base64.b64encode(self_wrapped).decode("ascii"),
            "signature_b64": base64.b64encode(self_sig).decode("ascii"),
        },
    }
    reg_a_bytes = json.dumps(reg_a_body).encode("utf-8")
    r = client.post(
        "/v1/sync/devices/register",
        content=reg_a_bytes,
        headers=_signed_headers(
            token=token_a,
            method="POST",
            path="/v1/sync/devices/register",
            account_id="register",
            device=dev_a,
            body_bytes=reg_a_bytes,
        ),
    )
    assert r.status_code == 200
    prefix_a = int(r.json()["device"]["nonce_prefix"]).to_bytes(4, "big")

    # --- Register Device B (pending) and pair via Device A (TC-13) ---
    reg_b_body = {
        "device_id": dev_b["device_id"],
        "box_public_b64": base64.b64encode(dev_b["box_pub"]).decode("ascii"),
        "sign_public_b64": base64.b64encode(dev_b["sign_pub"]).decode("ascii"),
    }
    reg_b_bytes = json.dumps(reg_b_body).encode("utf-8")
    r_b = client.post(
        "/v1/sync/devices/register",
        content=reg_b_bytes,
        headers=_signed_headers(
            token=token_a,
            method="POST",
            path="/v1/sync/devices/register",
            account_id="register",
            device=dev_b,
            body_bytes=reg_b_bytes,
        ),
    )
    assert r_b.status_code == 200
    assert r_b.json()["device"]["state"] == "pending"
    prefix_b = int(r_b.json()["device"]["nonce_prefix"]).to_bytes(4, "big")

    # Unpaired/pending device cannot pull yet (TC-13)
    unpaired_pull = client.get(
        "/v1/sync/pull?after_cursor=0&page_size=50",
        headers=_signed_headers(
            token=token_a,
            method="GET",
            path="/v1/sync/pull?after_cursor=0&page_size=50",
            account_id=account_id,
            device=dev_b,
        ),
    )
    assert unpaired_pull.status_code == 403

    # Wrong account cannot access account_id's devices (TC-13)
    wrong_acct = client.get(
        "/v1/sync/devices",
        headers=_signed_headers(
            token=token_other,
            method="GET",
            path="/v1/sync/devices",
            account_id=account_id,
            device=dev_a,
        ),
    )
    assert wrong_acct.status_code == 403

    # Pair Device B via Device A
    challenge_bytes = b"id06-pairing-challenge-32-bytes!"
    challenge_hash = hashlib.sha256(challenge_bytes).hexdigest()
    pair_body = {"recipient_device_id": dev_b["device_id"], "challenge_hash": challenge_hash}
    pair_bytes = json.dumps(pair_body).encode("utf-8")
    p_resp = client.post(
        "/v1/sync/pairings",
        content=pair_bytes,
        headers=_signed_headers(
            token=token_a,
            method="POST",
            path="/v1/sync/pairings",
            account_id=account_id,
            device=dev_a,
            body_bytes=pair_bytes,
        ),
    )
    assert p_resp.status_code == 200
    pairing_id = p_resp.json()["pairing_id"]
    expected_set = p_resp.json()["device_set_version"]

    pair_context = _EnvelopeContext(
        account_id=account_id,
        epoch=1,
        recipient=dev_b["device_id"],
        issuer_device=dev_a["device_id"],
        pairing_id=pairing_id,
    )
    wrapped_for_b = _wrap_epoch_key(
        context=pair_context,
        recipient_box_pub=dev_b["box_pub"],
        epoch_key=epoch_1_key,
    )
    sig_for_b = ed25519_sign(
        dev_a["sign_seed"],
        build_envelope_signature_message(**asdict(pair_context), wrapped_key=wrapped_for_b),
    )
    confirm_body = {
        "pairing_id": pairing_id,
        "challenge_b64": base64.b64encode(challenge_bytes).decode("ascii"),
        "expected_epoch": 1,
        "expected_set": expected_set,
        "boxes": [
            {
                "epoch": 1,
                "wrapped_key_b64": base64.b64encode(wrapped_for_b).decode("ascii"),
                "signature_b64": base64.b64encode(sig_for_b).decode("ascii"),
            }
        ],
    }
    confirm_bytes = json.dumps(confirm_body).encode("utf-8")
    c_resp = client.post(
        "/v1/sync/pairings/confirm",
        content=confirm_bytes,
        headers=_signed_headers(
            token=token_a,
            method="POST",
            path="/v1/sync/pairings/confirm",
            account_id=account_id,
            device=dev_a,
            body_bytes=confirm_bytes,
        ),
    )
    assert c_resp.status_code == 200

    # Device B unwraps epoch 1 key
    env_resp = client.get(
        "/v1/sync/envelopes",
        headers=_signed_headers(
            token=token_a,
            method="GET",
            path="/v1/sync/envelopes",
            account_id=account_id,
            device=dev_b,
        ),
    )
    assert env_resp.status_code == 200
    envelope = env_resp.json()["envelopes"][0]
    for key, value in asdict(pair_context).items():
        assert envelope[key] == value
    b_epoch_1_key = _unwrap_epoch_key(
        context=pair_context,
        recipient_box_priv=dev_b["box_priv"],
        wrapped=base64.b64decode(envelope["wrapped_key_b64"]),
    )
    assert b_epoch_1_key == epoch_1_key

    # --- TC-12: Device A creates profile offline, retries exact op_id after crash, Device B decrypts ---
    profile_id = str(uuid.uuid4())
    op1_id = str(uuid.uuid4())
    aad1 = _canonical_sync_aad(
        account_id=account_id,
        device_id=dev_a["device_id"],
        profile_id=profile_id,
        op_id=op1_id,
        base_rev=0,
        kind="put",
        epoch=1,
    )
    nonce1, ct1 = _seal_profile(
        epoch_key=epoch_1_key,
        nonce_prefix=prefix_a,
        counter=1,
        aad=aad1,
        snapshot={"display_name": "Bé An", "allergen_ids": ["peanuts"]},
    )
    submit1_body = {
        "op_id": op1_id,
        "profile_id": profile_id,
        "base_rev": 0,
        "kind": "put",
        "epoch": 1,
        "wire_version": 1,
        "nonce_b64": base64.b64encode(nonce1).decode("ascii"),
        "ciphertext_b64": base64.b64encode(ct1).decode("ascii"),
        "resolve_ops": [],
    }
    submit1_bytes = json.dumps(submit1_body).encode("utf-8")

    def submit_from_a(body: bytes):
        return client.post(
            "/v1/sync/submit",
            content=body,
            headers=_signed_headers(
                token=token_a,
                method="POST",
                path="/v1/sync/submit",
                account_id=account_id,
                device=dev_a,
                body_bytes=body,
            ),
        )

    s1_first = submit_from_a(submit1_bytes)
    # Simulated crash & reconnect retry with exact same op_id + bytes
    s1_retry = submit_from_a(submit1_bytes)
    assert s1_first.status_code == 200
    assert s1_retry.status_code == 200
    assert s1_first.json()["idempotent_replay"] is False
    assert s1_retry.json()["idempotent_replay"] is True
    assert s1_first.json()["change"] == s1_retry.json()["change"]

    # Device B pulls and decrypts; tampered tag is rejected (TC-13)
    pull_b = client.get(
        "/v1/sync/pull?after_cursor=0&page_size=50",
        headers=_signed_headers(
            token=token_a,
            method="GET",
            path="/v1/sync/pull?after_cursor=0&page_size=50",
            account_id=account_id,
            device=dev_b,
        ),
    )
    assert pull_b.status_code == 200
    changes = pull_b.json()["events"]
    assert len(changes) == 1
    ch = changes[0]
    opened_b = _open_profile(
        epoch_key=b_epoch_1_key,
        nonce=base64.b64decode(ch["nonce_b64"]),
        ciphertext=base64.b64decode(ch["ciphertext_b64"]),
        aad=_canonical_sync_aad(
            account_id=account_id,
            device_id=ch["device_id"],
            profile_id=ch["profile_id"],
            op_id=ch["op_id"],
            base_rev=ch["base_rev"],
            kind=ch["kind"],
            epoch=ch["epoch"],
            wire_version=ch["wire_version"],
            resolve_ops=ch.get("resolved_ops", []),
        ),
    )
    assert opened_b["display_name"] == "Bé An"

    tampered_ct = bytearray(base64.b64decode(ch["ciphertext_b64"]))
    tampered_ct[-1] ^= 0x01
    with pytest.raises(InvalidTag):
        _open_profile(
            epoch_key=b_epoch_1_key,
            nonce=base64.b64decode(ch["nonce_b64"]),
            ciphertext=bytes(tampered_ct),
            aad=aad1,
        )

    # Same operation ID with different bytes must also be rejected by the API.
    altered_body = {**submit1_body, "ciphertext_b64": base64.b64encode(tampered_ct).decode("ascii")}
    reused_op = submit_from_a(json.dumps(altered_body).encode("utf-8"))
    assert reused_op.status_code == 409
    assert reused_op.json()["reason_code"] == "operation_id_reused"

    # --- TC-14: Concurrent offline edit -> conflict -> resolve -> delete -> stale edit 410 ---
    op2_a = str(uuid.uuid4())
    aad2_a = _canonical_sync_aad(
        account_id=account_id,
        device_id=dev_a["device_id"],
        profile_id=profile_id,
        op_id=op2_a,
        base_rev=1,
        kind="put",
        epoch=1,
    )
    n2_a, ct2_a = _seal_profile(
        epoch_key=epoch_1_key,
        nonce_prefix=prefix_a,
        counter=2,
        aad=aad2_a,
        snapshot={"display_name": "Bé An", "allergen_ids": ["peanuts", "milk"]},
    )
    b2_a = json.dumps(
        {
            "op_id": op2_a,
            "profile_id": profile_id,
            "base_rev": 1,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": base64.b64encode(n2_a).decode("ascii"),
            "ciphertext_b64": base64.b64encode(ct2_a).decode("ascii"),
            "resolve_ops": [],
        }
    ).encode("utf-8")
    r2_a = submit_from_a(b2_a)
    assert r2_a.status_code == 200
    assert r2_a.json()["change"]["outcome"] == "applied"

    op2_b = str(uuid.uuid4())
    aad2_b = _canonical_sync_aad(
        account_id=account_id,
        device_id=dev_b["device_id"],
        profile_id=profile_id,
        op_id=op2_b,
        base_rev=1,
        kind="put",
        epoch=1,
    )
    n2_b, ct2_b = _seal_profile(
        epoch_key=b_epoch_1_key,
        nonce_prefix=prefix_b,
        counter=1,
        aad=aad2_b,
        snapshot={"display_name": "Bé An", "allergen_ids": ["peanuts", "egg"]},
    )
    b2_b = json.dumps(
        {
            "op_id": op2_b,
            "profile_id": profile_id,
            "base_rev": 1,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": base64.b64encode(n2_b).decode("ascii"),
            "ciphertext_b64": base64.b64encode(ct2_b).decode("ascii"),
            "resolve_ops": [],
        }
    ).encode("utf-8")
    r2_b = client.post(
        "/v1/sync/submit",
        content=b2_b,
        headers=_signed_headers(
            token=token_a,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_b,
            body_bytes=b2_b,
        ),
    )
    assert r2_b.status_code == 200
    assert r2_b.json()["change"]["outcome"] == "conflict"

    # Device A deletes profile (tombstone)
    op3_del = str(uuid.uuid4())
    aad3_del = _canonical_sync_aad(
        account_id=account_id,
        device_id=dev_a["device_id"],
        profile_id=profile_id,
        op_id=op3_del,
        base_rev=2,
        kind="delete",
        epoch=1,
        resolve_ops=[op2_b],
    )
    n3_del, ct3_del = _seal_profile(
        epoch_key=epoch_1_key,
        nonce_prefix=prefix_a,
        counter=3,
        aad=aad3_del,
        snapshot={"deleted": True},
    )
    b3_del = json.dumps(
        {
            "op_id": op3_del,
            "profile_id": profile_id,
            "base_rev": 2,
            "kind": "delete",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": base64.b64encode(n3_del).decode("ascii"),
            "ciphertext_b64": base64.b64encode(ct3_del).decode("ascii"),
            "resolve_ops": [op2_b],
        }
    ).encode("utf-8")
    r3_del = submit_from_a(b3_del)
    assert r3_del.status_code == 200
    assert r3_del.json()["change"]["resolved_ops"] == [op2_b]

    # Stale edit from Device B after tombstone returns 410 profile_deleted
    op_stale = str(uuid.uuid4())
    n_stale, ct_stale = _seal_profile(
        epoch_key=b_epoch_1_key,
        nonce_prefix=prefix_b,
        counter=2,
        aad=_canonical_sync_aad(
            account_id=account_id,
            device_id=dev_b["device_id"],
            profile_id=profile_id,
            op_id=op_stale,
            base_rev=1,
            kind="put",
            epoch=1,
        ),
        snapshot={"display_name": "Bé An", "allergen_ids": ["peanuts", "egg"]},
    )
    b_stale = json.dumps(
        {
            "op_id": op_stale,
            "profile_id": profile_id,
            "base_rev": 1,
            "kind": "put",
            "epoch": 1,
            "wire_version": 1,
            "nonce_b64": base64.b64encode(n_stale).decode("ascii"),
            "ciphertext_b64": base64.b64encode(ct_stale).decode("ascii"),
            "resolve_ops": [],
        }
    ).encode("utf-8")
    r_stale = client.post(
        "/v1/sync/submit",
        content=b_stale,
        headers=_signed_headers(
            token=token_a,
            method="POST",
            path="/v1/sync/submit",
            account_id=account_id,
            device=dev_b,
            body_bytes=b_stale,
        ),
    )
    assert r_stale.status_code == 410
    assert r_stale.json()["reason_code"] == "profile_deleted"

    # --- TC-15: Revoke Device B and rotate epoch 1 -> 2 ---
    epoch_2_key = bytes([0x77]) * 32
    rotate_context = _EnvelopeContext(
        account_id=account_id,
        epoch=2,
        recipient=dev_a["device_id"],
        issuer_device=dev_a["device_id"],
    )
    wrapped_a_ep2 = _wrap_epoch_key(
        context=rotate_context,
        recipient_box_pub=dev_a["box_pub"],
        epoch_key=epoch_2_key,
    )
    sig_a_ep2 = ed25519_sign(
        dev_a["sign_seed"],
        build_envelope_signature_message(**asdict(rotate_context), wrapped_key=wrapped_a_ep2),
    )
    digest = compute_recipient_set_digest([dev_a["device_id"]])
    set_ver_before_revoke = c_resp.json()["device_set_version"]
    transcript_sig = ed25519_sign(
        dev_a["sign_seed"],
        build_revoke_transcript_message(
            account_id=account_id,
            issuer_device=dev_a["device_id"],
            target_device=dev_b["device_id"],
            expected_epoch=1,
            expected_set=set_ver_before_revoke,
            recipient_set_digest=digest,
        ),
    )
    rev_body = json.dumps(
        {
            "expected_epoch": 1,
            "expected_set": set_ver_before_revoke,
            "recipient_set_digest": digest,
            "transcript_signature_b64": base64.b64encode(transcript_sig).decode("ascii"),
            "boxes": [
                {
                    "recipient": dev_a["device_id"],
                    "wrapped_key_b64": base64.b64encode(wrapped_a_ep2).decode("ascii"),
                    "signature_b64": base64.b64encode(sig_a_ep2).decode("ascii"),
                }
            ],
        }
    ).encode("utf-8")
    rev_resp = client.post(
        f"/v1/sync/devices/{dev_b['device_id']}/revoke",
        content=rev_body,
        headers=_signed_headers(
            token=token_a,
            method="POST",
            path=f"/v1/sync/devices/{dev_b['device_id']}/revoke",
            account_id=account_id,
            device=dev_a,
            body_bytes=rev_body,
        ),
    )
    assert rev_resp.status_code == 200
    assert rev_resp.json()["current_epoch"] == 2
    a_epoch_2_key = _unwrap_epoch_key(
        context=rotate_context, recipient_box_priv=dev_a["box_priv"], wrapped=wrapped_a_ep2
    )
    assert a_epoch_2_key == epoch_2_key

    # Revoked Device B is rejected with 403 device_forbidden
    revoked_pull = client.get(
        "/v1/sync/pull?after_cursor=0&page_size=50",
        headers=_signed_headers(
            token=token_a,
            method="GET",
            path="/v1/sync/pull?after_cursor=0&page_size=50",
            account_id=account_id,
            device=dev_b,
        ),
    )
    assert revoked_pull.status_code == 403
    assert revoked_pull.json()["reason_code"] == "device_forbidden"

    # Device A writes new profile under epoch 2; Device B cannot decrypt with epoch 1 key
    profile2_id = str(uuid.uuid4())
    op4_ep2 = str(uuid.uuid4())
    aad4 = _canonical_sync_aad(
        account_id=account_id,
        device_id=dev_a["device_id"],
        profile_id=profile2_id,
        op_id=op4_ep2,
        base_rev=0,
        kind="put",
        epoch=2,
    )
    n4, ct4 = _seal_profile(
        epoch_key=a_epoch_2_key,
        nonce_prefix=prefix_a,
        counter=4,
        aad=aad4,
        snapshot={"display_name": "Bà Nội", "allergen_ids": []},
    )
    epoch_2_body = {
        **submit1_body,
        "op_id": op4_ep2,
        "profile_id": profile2_id,
        "epoch": 2,
        "nonce_b64": base64.b64encode(n4).decode("ascii"),
        "ciphertext_b64": base64.b64encode(ct4).decode("ascii"),
    }
    after_revoke = submit_from_a(json.dumps(epoch_2_body).encode("utf-8"))
    assert after_revoke.status_code == 200
    assert after_revoke.json()["change"]["epoch"] == 2
    assert _open_profile(epoch_key=a_epoch_2_key, nonce=n4, ciphertext=ct4, aad=aad4)["display_name"] == "Bà Nội"
    with pytest.raises(InvalidTag):
        _open_profile(epoch_key=b_epoch_1_key, nonce=n4, ciphertext=ct4, aad=aad4)

    # --- AD-TC-04: Account lock immediately rejects existing sync token ---
    status_checker.set_disabled(ISSUER, sub_a, True)
    locked_pull = client.get(
        "/v1/sync/pull?after_cursor=0&page_size=50",
        headers=_signed_headers(
            token=token_a,
            method="GET",
            path="/v1/sync/pull?after_cursor=0&page_size=50",
            account_id=account_id,
            device=dev_a,
        ),
    )
    assert locked_pull.status_code == 401
    assert locked_pull.json()["reason_code"] == "account_disabled"

    status_checker.set_disabled(ISSUER, sub_a, False)
    fresh_token = _make_mobile_token(sub_a)
    unlocked_me = client.get("/v1/mobile/auth/me", headers={"Authorization": f"Bearer {fresh_token}"})
    assert unlocked_me.status_code == 200

    events = audit_logger.list_events()
    assert any(
        event.request_id == locked_pull.headers["X-Request-Id"]
        and event.action == "mobile.bearer_check"
        and event.outcome == "denied"
        and event.reason_code == "account_disabled"
        for event in events
    )

    # Check both successful requests and denials, including the locked sync request.
    log_text = "\n".join(rec.getMessage() for rec in caplog.records if rec.name == "nutriguard.api")
    for response in (s1_first, unpaired_pull, reused_op, r_stale, locked_pull):
        assert response.headers["X-Request-Id"] in log_text
    audit_text = json.dumps([asdict(event) for event in events], ensure_ascii=False, default=str)
    for encrypted_value in (submit1_body["ciphertext_b64"], confirm_body["boxes"][0]["wrapped_key_b64"]):
        assert encrypted_value not in log_text
        assert encrypted_value not in audit_text
    traffic = s1_first.request.content + pull_b.content + after_revoke.request.content
    for private_value in (
        token_a, token_other, fresh_token, "display_name", "allergen_ids", "Bé An", "Bà Nội", "peanuts"
    ):
        assert private_value not in audit_text
        assert private_value not in log_text
        assert private_value.encode("utf-8") not in traffic
