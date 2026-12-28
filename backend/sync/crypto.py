"""Constant-time Ed25519 and X25519 primitives via Python `cryptography` (OpenSSL)."""

import hashlib

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


def ed25519_public_from_seed(seed: bytes) -> bytes:
    """Derive 32-byte Ed25519 public key from a 32-byte private seed (RFC 8032)."""
    if len(seed) != 32:
        raise ValueError("Ed25519 seed must be exactly 32 bytes")
    priv = Ed25519PrivateKey.from_private_bytes(seed)
    return priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def ed25519_sign(seed: bytes, message: bytes) -> bytes:
    """Sign message with a 32-byte Ed25519 private seed, returning 64-byte signature."""
    if len(seed) != 32:
        raise ValueError("Ed25519 seed must be exactly 32 bytes")
    priv = Ed25519PrivateKey.from_private_bytes(seed)
    return priv.sign(message)


def ed25519_verify(public_key: bytes, message: bytes, signature: bytes) -> bool:
    """Verify a 64-byte Ed25519 signature against a 32-byte public key (RFC 8032)."""
    if len(public_key) != 32 or len(signature) != 64:
        return False
    try:
        pub = Ed25519PublicKey.from_public_bytes(public_key)
        pub.verify(signature, message)
        return True
    except (InvalidSignature, ValueError):
        return False


def x25519_shared_secret(private_key: bytes, public_key: bytes) -> bytes:
    """Compute 32-byte X25519 shared secret per RFC 7748, rejecting all-zero output."""
    if len(private_key) != 32 or len(public_key) != 32:
        raise ValueError("X25519 keys must be exactly 32 bytes")
    priv = X25519PrivateKey.from_private_bytes(private_key)
    pub = X25519PublicKey.from_public_bytes(public_key)
    shared = priv.exchange(pub)
    if len(shared) != 32 or all(b == 0 for b in shared):
        raise ValueError("X25519 shared secret is all-zero (low-order public key)")
    return shared


def x25519_public_from_private(private_key: bytes) -> bytes:
    """Derive 32-byte X25519 public key from 32-byte private key."""
    if len(private_key) != 32:
        raise ValueError("X25519 private key must be exactly 32 bytes")
    priv = X25519PrivateKey.from_private_bytes(private_key)
    return priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def sha256_hex(data: bytes) -> str:
    """Return lowercase 64-char SHA-256 hex digest."""
    return hashlib.sha256(data).hexdigest()


def compute_key_fingerprint(box_public: bytes, sign_public: bytes) -> str:
    """Return canonical SHA-256 hex fingerprint of a device's public key pair."""
    if len(box_public) != 32 or len(sign_public) != 32:
        raise ValueError("box_public and sign_public must be 32 bytes each")
    return sha256_hex(b"nutriguard-device-v1|" + box_public + sign_public)


def build_device_auth_message(
    *,
    method: str,
    path: str,
    account_id: str,
    device_id: str,
    timestamp: str,
    nonce: str,
    body_sha256: str,
) -> bytes:
    """Build canonical byte payload signed by a device's Ed25519 key for API requests."""
    canonical = "\n".join(
        [
            "nutriguard-device-auth-v1",
            method.upper(),
            path,
            account_id.lower(),
            device_id.lower(),
            timestamp,
            nonce,
            body_sha256.lower(),
        ]
    )
    return canonical.encode("utf-8")


def build_envelope_signature_message(
    *,
    account_id: str,
    epoch: int,
    recipient: str,
    issuer_device: str,
    pairing_id: str | None,
    wrapped_key: bytes,
) -> bytes:
    """Build canonical byte payload signed by issuer_device for a sync.envelope row."""
    canonical = "\n".join(
        [
            "nutriguard-envelope-v1",
            account_id.lower(),
            str(epoch),
            recipient.lower(),
            issuer_device.lower(),
            pairing_id.lower() if pairing_id else "",
            sha256_hex(wrapped_key),
        ]
    )
    return canonical.encode("utf-8")


def compute_recipient_set_digest(recipient_ids: list[str]) -> str:
    """Compute canonical SHA-256 hex digest of sorted remaining trusted device UUIDs."""
    normalized = sorted(r.lower() for r in recipient_ids)
    return sha256_hex(("nutriguard-recipients-v1|" + ",".join(normalized)).encode("utf-8"))


def build_revoke_transcript_message(
    *,
    account_id: str,
    issuer_device: str,
    target_device: str,
    expected_epoch: int,
    expected_set: int,
    recipient_set_digest: str,
) -> bytes:
    """Build canonical transcript payload signed by issuer_device during revoke_and_rotate."""
    canonical = "\n".join(
        [
            "nutriguard-revoke-v1",
            account_id.lower(),
            issuer_device.lower(),
            target_device.lower(),
            str(expected_epoch),
            str(expected_set),
            recipient_set_digest.lower(),
        ]
    )
    return canonical.encode("utf-8")
