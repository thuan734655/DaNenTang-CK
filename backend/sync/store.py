"""SyncStore protocol with InMemorySyncStore and PostgresSyncStore implementations."""

import base64
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import json
from typing import Protocol
import uuid

from backend.identity.models import ApiError, ApiErrorCode

from .crypto import (
    build_envelope_signature_message,
    build_revoke_transcript_message,
    compute_key_fingerprint,
    compute_recipient_set_digest,
    ed25519_verify,
    sha256_hex,
)
from .models import (
    AdminDeviceMetadata,
    AdminDeviceSummaryResult,
    BootstrapAccountResponse,
    BootstrapSelfEnvelope,
    ConfirmPairingBox,
    ConfirmPairingResponse,
    CreatePairingResponse,
    DeviceListResponse,
    DeviceRecord,
    EnvelopeListResponse,
    EnvelopeRecord,
    OpReceiptResponse,
    PairingRecord,
    PullChangesResponse,
    RegisterDeviceResponse,
    RevokeDeviceResponse,
    RevokeEnvelopeBox,
    SubmitChangeResponse,
    SyncChangeKind,
    SyncChangeRecord,
)


def derive_sync_account_id(issuer: str, subject: str) -> str:
    """Deterministically derive the tenant UUID used in sync.account and RLS."""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"nutriguard:{issuer}:{subject}"))


def _decode_b64(raw: str, *, field_name: str, expected_len: int | None = None) -> bytes:
    try:
        data = base64.b64decode(raw, validate=True)
    except Exception as exc:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            f"Trường {field_name} không đúng định dạng base64.",
            reason_code="invalid_base64",
        ) from exc
    if expected_len is not None and len(data) != expected_len:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            f"Trường {field_name} phải có độ dài {expected_len} byte.",
            reason_code="invalid_length",
        )
    if len(data) == 0:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            f"Trường {field_name} không được rỗng.",
            reason_code="empty_bytes",
        )
    return data


def _normalize_uuid(raw: str, *, field_name: str) -> str:
    try:
        return str(uuid.UUID(raw))
    except ValueError as exc:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            f"Trường {field_name} phải là UUID hợp lệ.",
            reason_code="invalid_uuid",
        ) from exc


def _normalize_digest256(raw: str) -> str:
    clean = raw.strip().lower()
    if len(clean) != 64 or any(c not in "0123456789abcdef" for c in clean):
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "challenge_hash phải là chuỗi SHA-256 hex 64 ký tự.",
            reason_code="invalid_challenge_hash",
        )
    return clean


def _verify_revoke_transcript(
    *,
    account_id: str,
    issuer_device_id: str,
    issuer_sign_pub: bytes,
    target_device_id: str,
    expected_epoch: int,
    expected_set: int,
    remaining_recipients: list[str],
    recipient_set_digest: str | None,
    transcript_signature_b64: str | None,
) -> None:
    if recipient_set_digest is None and transcript_signature_b64 is None:
        return
    if recipient_set_digest is None or transcript_signature_b64 is None:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "Thiếu recipient_set_digest hoặc transcript_signature_b64.",
            reason_code="invalid_revoke_transcript",
        )
    expected_digest = compute_recipient_set_digest(remaining_recipients)
    if recipient_set_digest.strip().lower() != expected_digest:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "Digest tập thiết bị nhận không khớp danh sách thiết bị còn quyền.",
            reason_code="recipient_set_mismatch",
        )
    sig = _decode_b64(
        transcript_signature_b64,
        field_name="transcript_signature_b64",
        expected_len=64,
    )
    msg = build_revoke_transcript_message(
        account_id=account_id,
        issuer_device=issuer_device_id,
        target_device=target_device_id,
        expected_epoch=expected_epoch,
        expected_set=expected_set,
        recipient_set_digest=expected_digest,
    )
    if not ed25519_verify(issuer_sign_pub, msg, sig):
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Chữ ký transcript thu hồi thiết bị không hợp lệ.",
            reason_code="invalid_revoke_transcript",
        )


def _verify_bootstrap_self_envelope(
    *,
    account_id: str,
    device_id: str,
    sign_pub: bytes,
    bootstrap_envelope: BootstrapSelfEnvelope | None,
) -> tuple[bytes, bytes]:
    if bootstrap_envelope is None:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "Thiết bị đầu tiên (bootstrap) phải gửi kèm self-envelope cho epoch 1.",
            reason_code="bootstrap_envelope_required",
        )
    wrapped = _decode_b64(bootstrap_envelope.wrapped_key_b64, field_name="bootstrap_envelope.wrapped_key_b64")
    sig = _decode_b64(
        bootstrap_envelope.signature_b64,
        field_name="bootstrap_envelope.signature_b64",
        expected_len=64,
    )
    msg = build_envelope_signature_message(
        account_id=account_id,
        epoch=1,
        recipient=device_id,
        issuer_device=device_id,
        pairing_id=None,
        wrapped_key=wrapped,
    )
    if not ed25519_verify(sign_pub, msg, sig):
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Chữ ký self-envelope bootstrap không hợp lệ.",
            reason_code="invalid_envelope_signature",
        )
    return wrapped, sig


def _map_pg_unique_violation(exc: Exception) -> ApiError | None:
    if getattr(exc, "pgcode", None) != "23505":
        return None
    diag = getattr(exc, "diag", None)
    constraint = (getattr(diag, "constraint_name", None) or "").lower()
    msg = f"{constraint} {exc}".lower()
    if "challenge_hash" in msg or "pairing_challenge" in msg:
        return ApiError(
            409,
            ApiErrorCode.VERSION_CONFLICT,
            "Challenge hash đã được sử dụng.",
            reason_code="duplicate_challenge_hash",
        )
    if "box_public" in msg or "sign_public" in msg:
        return ApiError(
            409,
            ApiErrorCode.VERSION_CONFLICT,
            "Khóa công khai thiết bị đã được đăng ký.",
            reason_code="duplicate_device_key",
        )
    if "device_pkey" in msg:
        return ApiError(
            409,
            ApiErrorCode.VERSION_CONFLICT,
            "Thiết bị đã tồn tại với khóa công khai khác.",
            reason_code="device_already_exists",
        )
    if "resolution_pkey" in msg:
        return ApiError(
            409,
            ApiErrorCode.VERSION_CONFLICT,
            "Nhánh xung đột đã được giải quyết trước đó.",
            reason_code="already_resolved",
        )
    return ApiError(
        409,
        ApiErrorCode.VERSION_CONFLICT,
        "Xung đột dữ liệu duy nhất trong sync.",
        reason_code="unique_violation",
    )


class SyncStore(Protocol):
    """Storage abstraction for sync accounts, devices, pairings, and envelopes."""

    def get_bootstrap_info(self, issuer: str, subject: str) -> BootstrapAccountResponse: ...

    def get_account_id(self, issuer: str, subject: str) -> str | None: ...

    def get_device(self, account_id: str, device_id: str) -> DeviceRecord | None: ...

    def register_device(
        self,
        *,
        issuer: str,
        subject: str,
        device_id: str,
        box_public_b64: str,
        sign_public_b64: str,
        bootstrap_envelope: BootstrapSelfEnvelope | None = None,
    ) -> RegisterDeviceResponse: ...

    def list_devices(self, *, account_id: str) -> DeviceListResponse: ...

    def create_pairing(
        self,
        *,
        account_id: str,
        recipient_device_id: str,
        challenge_hash: str,
        ttl_seconds: int,
    ) -> CreatePairingResponse: ...

    def confirm_pairing(
        self,
        *,
        account_id: str,
        issuer_device_id: str,
        pairing_id: str,
        challenge_b64: str,
        expected_epoch: int,
        expected_set: int,
        boxes: list[ConfirmPairingBox],
    ) -> ConfirmPairingResponse: ...

    def list_envelopes(self, *, account_id: str, device_id: str) -> EnvelopeListResponse: ...

    def submit_change(
        self,
        *,
        account_id: str,
        device_id: str,
        op_id: str,
        profile_id: str,
        base_rev: int,
        kind: SyncChangeKind,
        epoch: int,
        wire_version: int,
        nonce_b64: str,
        ciphertext_b64: str,
        resolve_ops: list[str],
    ) -> SubmitChangeResponse: ...

    def pull_changes(
        self,
        *,
        account_id: str,
        device_id: str,
        after_cursor: int,
        page_size: int,
    ) -> PullChangesResponse: ...

    def revoke_and_rotate(
        self,
        *,
        account_id: str,
        issuer_device_id: str,
        target_device_id: str,
        expected_epoch: int,
        expected_set: int,
        boxes: list[RevokeEnvelopeBox],
        recipient_set_digest: str | None = None,
        transcript_signature_b64: str | None = None,
    ) -> RevokeDeviceResponse: ...

    def get_op_receipt(
        self,
        *,
        account_id: str,
        op_id: str,
    ) -> OpReceiptResponse: ...

    def get_admin_device_summary(
        self,
        *,
        issuer: str,
        subject: str,
    ) -> AdminDeviceSummaryResult: ...


@dataclass
class _AccountState:
    account_id: str
    issuer: str
    subject: str
    current_epoch: int = 1
    device_set_version: int = 1
    last_cursor: int = 0
    epochs: list[int] = field(default_factory=lambda: [1])


class InMemorySyncStore:
    """In-memory implementation enforcing the exact invariants of 002_sync.sql and 004_device_access.sql."""

    def __init__(self) -> None:
        self._identity_to_account: dict[tuple[str, str], str] = {}
        self._accounts: dict[str, _AccountState] = {}
        self._devices: dict[tuple[str, str], DeviceRecord] = {}
        self._used_box_keys: set[bytes] = set()
        self._used_sign_keys: set[bytes] = set()
        self._pairings: dict[tuple[str, str], PairingRecord] = {}
        self._used_challenge_hashes: set[str] = set()
        self._envelopes: dict[tuple[str, int, str], EnvelopeRecord] = {}
        self._changes: dict[tuple[str, int], SyncChangeRecord] = {}
        self._op_index: dict[tuple[str, str], int] = {}
        self._resolved_conflicts: set[tuple[str, str]] = set()
        self._used_nonces: set[tuple[str, int, bytes]] = set()
        self._next_nonce_prefix = 1

    def get_bootstrap_info(self, issuer: str, subject: str) -> BootstrapAccountResponse:
        account_id = self._identity_to_account.get((issuer, subject))
        if account_id is None:
            return BootstrapAccountResponse(
                account_id=derive_sync_account_id(issuer, subject),
                is_registered=False,
                current_epoch=1,
                device_set_version=1,
            )
        acct = self._accounts[account_id]
        return BootstrapAccountResponse(
            account_id=account_id,
            is_registered=True,
            current_epoch=acct.current_epoch,
            device_set_version=acct.device_set_version,
        )

    def get_account_id(self, issuer: str, subject: str) -> str | None:
        return self._identity_to_account.get((issuer, subject))

    def get_device(self, account_id: str, device_id: str) -> DeviceRecord | None:
        try:
            aid = str(uuid.UUID(account_id))
            did = str(uuid.UUID(device_id))
        except ValueError:
            return None
        return self._devices.get((aid, did))

    def revoke_device_for_test(self, account_id: str, device_id: str) -> None:
        """Helper for unit tests simulating an already-revoked device."""
        dev = self._devices.get((account_id, device_id))
        if dev is not None:
            dev.state = "revoked"
            dev.revoked_at = datetime.now(timezone.utc)

    def register_device(
        self,
        *,
        issuer: str,
        subject: str,
        device_id: str,
        box_public_b64: str,
        sign_public_b64: str,
        bootstrap_envelope: BootstrapSelfEnvelope | None = None,
    ) -> RegisterDeviceResponse:
        did = _normalize_uuid(device_id, field_name="device_id")
        box_pub = _decode_b64(box_public_b64, field_name="box_public_b64", expected_len=32)
        sign_pub = _decode_b64(sign_public_b64, field_name="sign_public_b64", expected_len=32)

        existing_aid = self._identity_to_account.get((issuer, subject))
        is_bootstrap = existing_aid is None
        account_id = existing_aid or derive_sync_account_id(issuer, subject)

        if not is_bootstrap:
            acct = self._accounts[account_id]
            existing = self._devices.get((account_id, did))
            if existing is not None:
                if existing.box_public_b64 == base64.b64encode(box_pub).decode("ascii") and (
                    existing.sign_public_b64 == base64.b64encode(sign_pub).decode("ascii")
                ):
                    return RegisterDeviceResponse(
                        account_id=account_id,
                        device=existing,
                        current_epoch=acct.current_epoch,
                        device_set_version=acct.device_set_version,
                        is_bootstrap=False,
                    )
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Thiết bị đã tồn tại với khóa công khai khác.",
                    reason_code="device_already_exists",
                )

        if box_pub in self._used_box_keys or sign_pub in self._used_sign_keys:
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Khóa công khai thiết bị đã được đăng ký.",
                reason_code="duplicate_device_key",
            )

        if is_bootstrap:
            wrapped, sig = _verify_bootstrap_self_envelope(
                account_id=account_id,
                device_id=did,
                sign_pub=sign_pub,
                bootstrap_envelope=bootstrap_envelope,
            )
            self._identity_to_account[(issuer, subject)] = account_id
            acct = _AccountState(account_id=account_id, issuer=issuer, subject=subject)
            self._accounts[account_id] = acct
            state = "trusted"
        else:
            acct = self._accounts[account_id]
            # Strictly only the bootstrap device starts trusted; new devices after revocations stay pending.
            state = "pending"
            wrapped = b""
            sig = b""

        nonce_prefix = self._next_nonce_prefix
        self._next_nonce_prefix += 1

        record = DeviceRecord(
            account_id=account_id,
            device_id=did,
            nonce_prefix=nonce_prefix,
            box_public_b64=base64.b64encode(box_pub).decode("ascii"),
            sign_public_b64=base64.b64encode(sign_pub).decode("ascii"),
            fingerprint=compute_key_fingerprint(box_pub, sign_pub),
            state=state,
            added_at=datetime.now(timezone.utc),
        )
        self._devices[(account_id, did)] = record
        self._used_box_keys.add(box_pub)
        self._used_sign_keys.add(sign_pub)

        if is_bootstrap:
            self._envelopes[(account_id, 1, did)] = EnvelopeRecord(
                account_id=account_id,
                epoch=1,
                recipient=did,
                issuer_device=did,
                pairing_id=None,
                wrapped_key_b64=base64.b64encode(wrapped).decode("ascii"),
                signature_b64=base64.b64encode(sig).decode("ascii"),
            )

        return RegisterDeviceResponse(
            account_id=account_id,
            device=record,
            current_epoch=acct.current_epoch,
            device_set_version=acct.device_set_version,
            is_bootstrap=is_bootstrap,
        )

    def list_devices(self, *, account_id: str) -> DeviceListResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        acct = self._accounts.get(aid)
        if acct is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
        devices = sorted(
            (d for d in self._devices.values() if d.account_id == aid),
            key=lambda d: d.added_at,
        )
        return DeviceListResponse(
            account_id=aid,
            current_epoch=acct.current_epoch,
            device_set_version=acct.device_set_version,
            devices=devices,
        )

    def create_pairing(
        self,
        *,
        account_id: str,
        recipient_device_id: str,
        challenge_hash: str,
        ttl_seconds: int,
    ) -> CreatePairingResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        rid = _normalize_uuid(recipient_device_id, field_name="recipient_device_id")
        digest = _normalize_digest256(challenge_hash)

        acct = self._accounts.get(aid)
        if acct is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
        recipient = self._devices.get((aid, rid))
        if recipient is None or recipient.state != "pending":
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Thiết bị nhận phải ở trạng thái pending trong cùng tài khoản.",
                reason_code="invalid_recipient_state",
            )
        if digest in self._used_challenge_hashes:
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Challenge hash đã được sử dụng.",
                reason_code="duplicate_challenge_hash",
            )

        pairing_id = str(uuid.uuid4())
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds)
        pairing = PairingRecord(
            account_id=aid,
            pairing_id=pairing_id,
            recipient=rid,
            challenge_hash=digest,
            expires_at=expires_at,
        )
        self._pairings[(aid, pairing_id)] = pairing
        self._used_challenge_hashes.add(digest)
        return CreatePairingResponse(
            pairing_id=pairing_id,
            account_id=aid,
            recipient=rid,
            challenge_hash=digest,
            expires_at=expires_at,
            current_epoch=acct.current_epoch,
            device_set_version=acct.device_set_version,
        )

    def confirm_pairing(
        self,
        *,
        account_id: str,
        issuer_device_id: str,
        pairing_id: str,
        challenge_b64: str,
        expected_epoch: int,
        expected_set: int,
        boxes: list[ConfirmPairingBox],
    ) -> ConfirmPairingResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        issuer_did = _normalize_uuid(issuer_device_id, field_name="issuer_device_id")
        pid = _normalize_uuid(pairing_id, field_name="pairing_id")
        challenge = _decode_b64(challenge_b64, field_name="challenge_b64")

        acct = self._accounts.get(aid)
        if acct is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")

        issuer_dev = self._devices.get((aid, issuer_did))
        if issuer_dev is None or issuer_dev.state != "trusted":
            raise ApiError(
                403,
                ApiErrorCode.FORBIDDEN,
                "Thiết bị cấp khóa không ở trạng thái trusted.",
                reason_code="device_forbidden",
            )

        pairing = self._pairings.get((aid, pid))
        if pairing is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy phiên ghép.", reason_code="pairing_not_found")

        now = datetime.now(timezone.utc)
        recipient_dev = self._devices.get((aid, pairing.recipient))
        if (
            pairing.consumed_at is not None
            or pairing.expires_at <= now
            or sha256_hex(challenge) != pairing.challenge_hash
            or recipient_dev is None
            or recipient_dev.state != "pending"
            or pairing.recipient == issuer_did
        ):
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Phiên ghép không hợp lệ, đã hết hạn hoặc đã được sử dụng.",
                reason_code="invalid_pairing",
            )

        if (expected_epoch, expected_set) != (acct.current_epoch, acct.device_set_version):
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Tập thiết bị hoặc epoch đã thay đổi, vui lòng tải lại trước khi xác nhận.",
                reason_code="device_set_changed",
            )

        box_epochs = sorted(b.epoch for b in boxes)
        if box_epochs != sorted(acct.epochs):
            raise ApiError(
                422,
                ApiErrorCode.VALIDATION_ERROR,
                "Danh sách envelope không khớp tập epoch của tài khoản.",
                reason_code="epoch_set_mismatch",
            )

        issuer_sign_pub = base64.b64decode(issuer_dev.sign_public_b64)
        new_envelopes: list[EnvelopeRecord] = []
        for box in boxes:
            wrapped = _decode_b64(box.wrapped_key_b64, field_name="wrapped_key_b64")
            sig = _decode_b64(box.signature_b64, field_name="signature_b64", expected_len=64)
            msg = build_envelope_signature_message(
                account_id=aid,
                epoch=box.epoch,
                recipient=pairing.recipient,
                issuer_device=issuer_did,
                pairing_id=pid,
                wrapped_key=wrapped,
            )
            if not ed25519_verify(issuer_sign_pub, msg, sig):
                raise ApiError(
                    403,
                    ApiErrorCode.FORBIDDEN,
                    "Chữ ký envelope của thiết bị cấp khóa không hợp lệ.",
                    reason_code="invalid_envelope_signature",
                )
            new_envelopes.append(
                EnvelopeRecord(
                    account_id=aid,
                    epoch=box.epoch,
                    recipient=pairing.recipient,
                    issuer_device=issuer_did,
                    pairing_id=pid,
                    wrapped_key_b64=base64.b64encode(wrapped).decode("ascii"),
                    signature_b64=base64.b64encode(sig).decode("ascii"),
                )
            )

        for env in new_envelopes:
            self._envelopes[(aid, env.epoch, env.recipient)] = env

        pairing.consumed_at = now
        pairing.issuer_device = issuer_did
        recipient_dev.state = "trusted"
        acct.device_set_version += 1

        return ConfirmPairingResponse(
            pairing_id=pid,
            recipient=pairing.recipient,
            state=recipient_dev.state,
            device_set_version=acct.device_set_version,
            envelopes_stored=len(new_envelopes),
        )

    def list_envelopes(self, *, account_id: str, device_id: str) -> EnvelopeListResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        did = _normalize_uuid(device_id, field_name="device_id")
        acct = self._accounts.get(aid)
        if acct is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
        dev = self._devices.get((aid, did))
        if dev is None or dev.state != "trusted":
            raise ApiError(
                403,
                ApiErrorCode.FORBIDDEN,
                "Chỉ thiết bị đã ghép (trusted) mới được nhận envelope.",
                reason_code="device_forbidden",
            )
        envs = sorted(
            (e for e in self._envelopes.values() if e.account_id == aid and e.recipient == did),
            key=lambda e: e.epoch,
        )
        return EnvelopeListResponse(
            account_id=aid,
            device_id=did,
            current_epoch=acct.current_epoch,
            envelopes=envs,
        )

    def submit_change(
        self,
        *,
        account_id: str,
        device_id: str,
        op_id: str,
        profile_id: str,
        base_rev: int,
        kind: SyncChangeKind,
        epoch: int,
        wire_version: int,
        nonce_b64: str,
        ciphertext_b64: str,
        resolve_ops: list[str],
    ) -> SubmitChangeResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        did = _normalize_uuid(device_id, field_name="device_id")
        oid = _normalize_uuid(op_id, field_name="op_id")
        pid = _normalize_uuid(profile_id, field_name="profile_id")
        nonce = _decode_b64(nonce_b64, field_name="nonce_b64", expected_len=12)
        ciphertext = _decode_b64(ciphertext_b64, field_name="ciphertext_b64")
        if len(ciphertext) < 16:
            raise ApiError(
                422,
                ApiErrorCode.VALIDATION_ERROR,
                "ciphertext_b64 phải có tối thiểu 16 byte.",
                reason_code="invalid_length",
            )
        norm_resolves = sorted(_normalize_uuid(r, field_name="resolve_ops") for r in resolve_ops)
        if len(norm_resolves) != len(set(norm_resolves)):
            raise ApiError(
                422,
                ApiErrorCode.VALIDATION_ERROR,
                "resolve_ops không được chứa phần tử trùng lặp.",
                reason_code="invalid_resolution_set",
            )

        acct = self._accounts.get(aid)
        if acct is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
        dev = self._devices.get((aid, did))
        if dev is None or dev.state != "trusted":
            raise ApiError(403, ApiErrorCode.FORBIDDEN, "Thiết bị không có quyền sync.", reason_code="device_forbidden")

        existing_cursor = self._op_index.get((aid, oid))
        if existing_cursor is not None:
            existing = self._changes[(aid, existing_cursor)]
            if (
                existing.profile_id != pid
                or existing.device_id != did
                or existing.base_rev != base_rev
                or existing.kind != kind
                or existing.epoch != epoch
                or existing.wire_version != wire_version
                or existing.nonce_b64 != base64.b64encode(nonce).decode("ascii")
                or existing.ciphertext_b64 != base64.b64encode(ciphertext).decode("ascii")
                or sorted(existing.resolved_ops) != norm_resolves
            ):
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "operation_id đã được dùng cho payload khác.",
                    reason_code="operation_id_reused",
                )
            return SubmitChangeResponse(change=existing, idempotent_replay=True)

        if wire_version != 1 or epoch != acct.current_epoch:
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Epoch hoặc wire_version không khớp phiên bản hiện tại.",
                reason_code="version_mismatch",
            )
        expected_prefix = dev.nonce_prefix.to_bytes(4, "big", signed=True)
        if nonce[:4] != expected_prefix:
            raise ApiError(
                422,
                ApiErrorCode.VALIDATION_ERROR,
                "4 byte đầu của nonce không khớp nonce_prefix của thiết bị.",
                reason_code="invalid_nonce_prefix",
            )
        if (aid, epoch, nonce) in self._used_nonces:
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Nonce đã được sử dụng trong epoch hiện tại.",
                reason_code="duplicate_nonce",
            )

        applied_for_profile = [
            c
            for c in self._changes.values()
            if c.account_id == aid and c.profile_id == pid and c.outcome == "applied"
        ]
        current_head = max(applied_for_profile, key=lambda c: c.head_rev, default=None)
        prev = current_head.head_rev if current_head is not None else 0
        if current_head is not None and current_head.kind == "delete":
            raise ApiError(
                410,
                ApiErrorCode.GONE,
                "Hồ sơ đã bị xóa (tombstone).",
                reason_code="profile_deleted",
            )
        if base_rev < 0 or base_rev > prev or (kind == "delete" and prev == 0):
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "base_rev không hợp lệ so với revision hiện tại.",
                reason_code="invalid_base",
            )

        outcome = "applied" if base_rev == prev else "conflict"
        if norm_resolves and outcome == "conflict":
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Không thể giải quyết xung đột khi base_rev đã cũ.",
                reason_code="resolution_stale",
            )
        for fixed in norm_resolves:
            if not any(
                c.account_id == aid and c.profile_id == pid and c.op_id == fixed and c.outcome == "conflict"
                for c in self._changes.values()
            ):
                raise ApiError(
                    422,
                    ApiErrorCode.VALIDATION_ERROR,
                    "conflict_op không tồn tại.",
                    reason_code="invalid_conflict",
                )
            if (aid, fixed) in self._resolved_conflicts:
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Nhánh xung đột đã được giải quyết trước đó.",
                    reason_code="already_resolved",
                )

        acct.last_cursor += 1
        head_rev = prev + 1 if outcome == "applied" else prev
        rec = SyncChangeRecord(
            account_id=aid,
            cursor_no=acct.last_cursor,
            op_id=oid,
            profile_id=pid,
            device_id=did,
            base_rev=base_rev,
            head_rev=head_rev,
            outcome=outcome,
            kind=kind,
            epoch=epoch,
            wire_version=wire_version,
            nonce_b64=base64.b64encode(nonce).decode("ascii"),
            ciphertext_b64=base64.b64encode(ciphertext).decode("ascii"),
            resolved_ops=norm_resolves,
            received_at=datetime.now(timezone.utc),
        )
        self._changes[(aid, rec.cursor_no)] = rec
        self._op_index[(aid, oid)] = rec.cursor_no
        self._used_nonces.add((aid, epoch, nonce))
        for fixed in norm_resolves:
            self._resolved_conflicts.add((aid, fixed))
        return SubmitChangeResponse(change=rec, idempotent_replay=False)

    def pull_changes(
        self,
        *,
        account_id: str,
        device_id: str,
        after_cursor: int,
        page_size: int,
    ) -> PullChangesResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        did = _normalize_uuid(device_id, field_name="device_id")
        if after_cursor < 0 or page_size < 1 or page_size > 250:
            raise ApiError(
                422,
                ApiErrorCode.VALIDATION_ERROR,
                "Tham số phân trang pull không hợp lệ.",
                reason_code="invalid_page",
            )
        acct = self._accounts.get(aid)
        if acct is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
        dev = self._devices.get((aid, did))
        if dev is None or dev.state != "trusted":
            raise ApiError(403, ApiErrorCode.FORBIDDEN, "Chỉ thiết bị trusted mới được pull.", reason_code="device_forbidden")

        matching = sorted(
            (c for c in self._changes.values() if c.account_id == aid and c.cursor_no > after_cursor),
            key=lambda c: c.cursor_no,
        )
        page = matching[:page_size]
        return PullChangesResponse(
            account_id=aid,
            current_epoch=acct.current_epoch,
            last_cursor=acct.last_cursor,
            after_cursor=after_cursor,
            events=page,
            has_more=len(matching) > page_size,
        )

    def revoke_and_rotate(
        self,
        *,
        account_id: str,
        issuer_device_id: str,
        target_device_id: str,
        expected_epoch: int,
        expected_set: int,
        boxes: list[RevokeEnvelopeBox],
        recipient_set_digest: str | None = None,
        transcript_signature_b64: str | None = None,
    ) -> RevokeDeviceResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        issuer_did = _normalize_uuid(issuer_device_id, field_name="issuer_device_id")
        target_did = _normalize_uuid(target_device_id, field_name="target_device_id")

        acct = self._accounts.get(aid)
        if acct is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")

        issuer_dev = self._devices.get((aid, issuer_did))
        if issuer_dev is None or issuer_dev.state != "trusted" or target_did == issuer_did:
            raise ApiError(
                403,
                ApiErrorCode.FORBIDDEN,
                "Không thể thu hồi từ thiết bị này hoặc đang tự thu hồi chính mình.",
                reason_code="device_forbidden",
            )

        if (expected_epoch, expected_set) != (acct.current_epoch, acct.device_set_version):
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Tập thiết bị hoặc epoch đã thay đổi, vui lòng tải lại trước khi thu hồi.",
                reason_code="device_set_changed",
            )

        target_dev = self._devices.get((aid, target_did))
        if target_dev is None or target_dev.state != "trusted":
            raise ApiError(
                409,
                ApiErrorCode.VERSION_CONFLICT,
                "Thiết bị mục tiêu không tồn tại hoặc không ở trạng thái trusted.",
                reason_code="invalid_target",
            )

        remaining_trusted = sorted(
            d.device_id
            for d in self._devices.values()
            if d.account_id == aid and d.state == "trusted" and d.device_id != target_did
        )
        normalized_recipients: list[str] = []
        seen_recipients: set[str] = set()
        for b in boxes:
            rec_id = _normalize_uuid(b.recipient, field_name="recipient")
            if rec_id in seen_recipients:
                raise ApiError(
                    422,
                    ApiErrorCode.VALIDATION_ERROR,
                    "Danh sách người nhận envelope epoch mới bị trùng lặp.",
                    reason_code="recipient_set_mismatch",
                )
            seen_recipients.add(rec_id)
            normalized_recipients.append(rec_id)

        if sorted(normalized_recipients) != remaining_trusted:
            raise ApiError(
                422,
                ApiErrorCode.VALIDATION_ERROR,
                "Tập người nhận envelope không khớp danh sách thiết bị còn quyền.",
                reason_code="recipient_set_mismatch",
            )

        next_epoch = acct.current_epoch + 1
        issuer_sign_pub = base64.b64decode(issuer_dev.sign_public_b64)
        _verify_revoke_transcript(
            account_id=aid,
            issuer_device_id=issuer_did,
            issuer_sign_pub=issuer_sign_pub,
            target_device_id=target_did,
            expected_epoch=expected_epoch,
            expected_set=expected_set,
            remaining_recipients=remaining_trusted,
            recipient_set_digest=recipient_set_digest,
            transcript_signature_b64=transcript_signature_b64,
        )
        new_envelopes: list[EnvelopeRecord] = []
        for b in boxes:
            rec_id = _normalize_uuid(b.recipient, field_name="recipient")
            wrapped = _decode_b64(b.wrapped_key_b64, field_name="wrapped_key_b64")
            sig = _decode_b64(b.signature_b64, field_name="signature_b64", expected_len=64)
            msg = build_envelope_signature_message(
                account_id=aid,
                epoch=next_epoch,
                recipient=rec_id,
                issuer_device=issuer_did,
                pairing_id=None,
                wrapped_key=wrapped,
            )
            if not ed25519_verify(issuer_sign_pub, msg, sig):
                raise ApiError(
                    403,
                    ApiErrorCode.FORBIDDEN,
                    "Chữ ký envelope epoch mới không hợp lệ.",
                    reason_code="invalid_envelope_signature",
                )
            new_envelopes.append(
                EnvelopeRecord(
                    account_id=aid,
                    epoch=next_epoch,
                    recipient=rec_id,
                    issuer_device=issuer_did,
                    pairing_id=None,
                    wrapped_key_b64=base64.b64encode(wrapped).decode("ascii"),
                    signature_b64=base64.b64encode(sig).decode("ascii"),
                )
            )

        now = datetime.now(timezone.utc)
        target_dev.state = "revoked"
        target_dev.revoked_at = now
        acct.epochs.append(next_epoch)
        acct.current_epoch = next_epoch
        acct.device_set_version += 1
        for env in new_envelopes:
            self._envelopes[(aid, env.epoch, env.recipient)] = env

        return RevokeDeviceResponse(
            account_id=aid,
            revoked_device_id=target_did,
            state="revoked",
            revoked_at=now,
            current_epoch=acct.current_epoch,
            device_set_version=acct.device_set_version,
            envelopes_stored=len(new_envelopes),
        )

    def get_op_receipt(self, *, account_id: str, op_id: str) -> OpReceiptResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        oid = _normalize_uuid(op_id, field_name="op_id")
        acct = self._accounts.get(aid)
        if acct is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
        cursor_no = self._op_index.get((aid, oid))
        if cursor_no is None:
            return OpReceiptResponse(found=False, change=None, current_epoch=acct.current_epoch)
        return OpReceiptResponse(
            found=True,
            change=self._changes[(aid, cursor_no)],
            current_epoch=acct.current_epoch,
        )

    def get_admin_device_summary(
        self,
        *,
        issuer: str,
        subject: str,
    ) -> AdminDeviceSummaryResult:
        aid = self._identity_to_account.get((issuer, subject))
        if aid is None:
            return AdminDeviceSummaryResult(account_id=None, items=[])
        devices = sorted(
            (d for d in self._devices.values() if d.account_id == aid),
            key=lambda d: (-d.added_at.timestamp(), d.device_id),
        )
        return AdminDeviceSummaryResult(
            account_id=aid,
            items=[
                AdminDeviceMetadata(
                    device_id=d.device_id,
                    state=d.state,
                    added_at=d.added_at,
                    revoked_at=d.revoked_at,
                )
                for d in devices
            ],
        )


class PostgresSyncStore:
    """PostgreSQL-backed SyncStore calling 002_sync.sql and 004_device_access.sql functions."""

    def __init__(self, database_dsn: str) -> None:
        self._dsn = database_dsn

    def _connect(self):
        import psycopg2

        return psycopg2.connect(self._dsn)

    def get_bootstrap_info(self, issuer: str, subject: str) -> BootstrapAccountResponse:
        candidate_aid = derive_sync_account_id(issuer, subject)
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (candidate_aid,))
            cur.execute(
                """
                SELECT account_id::text, current_epoch, device_set_version
                FROM sync.account
                WHERE issuer = %s AND subject = %s
                """,
                (issuer, subject),
            )
            row = cur.fetchone()
            if row is None:
                return BootstrapAccountResponse(
                    account_id=candidate_aid,
                    is_registered=False,
                    current_epoch=1,
                    device_set_version=1,
                )
            return BootstrapAccountResponse(
                account_id=row[0],
                is_registered=True,
                current_epoch=int(row[1]),
                device_set_version=int(row[2]),
            )

    def get_account_id(self, issuer: str, subject: str) -> str | None:
        candidate_aid = derive_sync_account_id(issuer, subject)
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (candidate_aid,))
            cur.execute(
                "SELECT account_id::text FROM sync.account WHERE issuer = %s AND subject = %s",
                (issuer, subject),
            )
            row = cur.fetchone()
            return row[0] if row else None

    def get_device(self, account_id: str, device_id: str) -> DeviceRecord | None:
        try:
            aid = str(uuid.UUID(account_id))
            did = str(uuid.UUID(device_id))
        except ValueError:
            return None
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute(
                """
                SELECT account_id::text, device_id::text, nonce_prefix, box_public, sign_public,
                       state, added_at, revoked_at
                FROM sync.device
                WHERE account_id = %s::uuid AND device_id = %s::uuid
                """,
                (aid, did),
            )
            row = cur.fetchone()
            if not row:
                return None
            return self._row_to_device(row)

    @staticmethod
    def _row_to_device(row) -> DeviceRecord:
        box_pub = bytes(row[3])
        sign_pub = bytes(row[4])
        return DeviceRecord(
            account_id=row[0],
            device_id=row[1],
            nonce_prefix=int(row[2]),
            box_public_b64=base64.b64encode(box_pub).decode("ascii"),
            sign_public_b64=base64.b64encode(sign_pub).decode("ascii"),
            fingerprint=compute_key_fingerprint(box_pub, sign_pub),
            state=row[5],
            added_at=row[6],
            revoked_at=row[7],
        )

    def register_device(
        self,
        *,
        issuer: str,
        subject: str,
        device_id: str,
        box_public_b64: str,
        sign_public_b64: str,
        bootstrap_envelope: BootstrapSelfEnvelope | None = None,
    ) -> RegisterDeviceResponse:
        did = _normalize_uuid(device_id, field_name="device_id")
        box_pub = _decode_b64(box_public_b64, field_name="box_public_b64", expected_len=32)
        sign_pub = _decode_b64(sign_public_b64, field_name="sign_public_b64", expected_len=32)
        candidate_aid = derive_sync_account_id(issuer, subject)

        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (candidate_aid,))
            cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (f"sync_acct:{issuer}|{subject}",))
            cur.execute(
                """
                SELECT account_id::text, current_epoch, device_set_version
                FROM sync.account
                WHERE issuer = %s AND subject = %s
                FOR UPDATE
                """,
                (issuer, subject),
            )
            acct_row = cur.fetchone()
            is_bootstrap = acct_row is None

            try:
                if is_bootstrap:
                    account_id = candidate_aid
                    wrapped, sig = _verify_bootstrap_self_envelope(
                        account_id=account_id,
                        device_id=did,
                        sign_pub=sign_pub,
                        bootstrap_envelope=bootstrap_envelope,
                    )
                    cur.execute(
                        "INSERT INTO sync.account(account_id, issuer, subject, current_epoch) VALUES (%s::uuid, %s, %s, 1)",
                        (account_id, issuer, subject),
                    )
                    cur.execute(
                        "INSERT INTO sync.epoch(account_id, epoch) VALUES (%s::uuid, 1)",
                        (account_id,),
                    )
                    current_epoch, device_set_version = 1, 1
                    state = "trusted"
                else:
                    account_id, current_epoch, device_set_version = acct_row[0], int(acct_row[1]), int(acct_row[2])
                    cur.execute("SELECT set_config('nutri.account_id', %s, true)", (account_id,))
                    cur.execute(
                        """
                        SELECT account_id::text, device_id::text, nonce_prefix, box_public, sign_public,
                               state, added_at, revoked_at
                        FROM sync.device WHERE account_id = %s::uuid AND device_id = %s::uuid
                        """,
                        (account_id, did),
                    )
                    existing_row = cur.fetchone()
                    if existing_row is not None:
                        existing = self._row_to_device(existing_row)
                        if existing.box_public_b64 == base64.b64encode(box_pub).decode("ascii") and (
                            existing.sign_public_b64 == base64.b64encode(sign_pub).decode("ascii")
                        ):
                            return RegisterDeviceResponse(
                                account_id=account_id,
                                device=existing,
                                current_epoch=current_epoch,
                                device_set_version=device_set_version,
                                is_bootstrap=False,
                            )
                        raise ApiError(
                            409,
                            ApiErrorCode.VERSION_CONFLICT,
                            "Thiết bị đã tồn tại với khóa công khai khác.",
                            reason_code="device_already_exists",
                        )
                    # Strictly only the bootstrap device starts trusted.
                    state = "pending"
                    wrapped = b""
                    sig = b""

                cur.execute(
                    """
                    INSERT INTO sync.device(account_id, device_id, box_public, sign_public, state)
                    VALUES (%s::uuid, %s::uuid, %s, %s, %s)
                    RETURNING account_id::text, device_id::text, nonce_prefix, box_public, sign_public,
                              state, added_at, revoked_at
                    """,
                    (account_id, did, box_pub, sign_pub, state),
                )
                inserted = self._row_to_device(cur.fetchone())

                if is_bootstrap:
                    cur.execute(
                        """
                        INSERT INTO sync.envelope(account_id, epoch, recipient, issuer_device, pairing_id, wrapped_key, signature)
                        VALUES (%s::uuid, 1, %s::uuid, %s::uuid, NULL, %s, %s)
                        """,
                        (account_id, did, did, wrapped, sig),
                    )

                conn.commit()
            except ApiError:
                conn.rollback()
                raise
            except Exception as exc:
                conn.rollback()
                mapped = _map_pg_unique_violation(exc)
                if mapped is not None:
                    raise mapped from exc
                raise

            return RegisterDeviceResponse(
                account_id=account_id,
                device=inserted,
                current_epoch=current_epoch,
                device_set_version=device_set_version,
                is_bootstrap=is_bootstrap,
            )

    def list_devices(self, *, account_id: str) -> DeviceListResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute(
                "SELECT current_epoch, device_set_version FROM sync.account WHERE account_id = %s::uuid",
                (aid,),
            )
            acct_row = cur.fetchone()
            if acct_row is None:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
            cur.execute(
                """
                SELECT account_id::text, device_id::text, nonce_prefix, box_public, sign_public,
                       state, added_at, revoked_at
                FROM sync.device WHERE account_id = %s::uuid ORDER BY added_at ASC
                """,
                (aid,),
            )
            devices = [self._row_to_device(r) for r in cur.fetchall()]
            return DeviceListResponse(
                account_id=aid,
                current_epoch=int(acct_row[0]),
                device_set_version=int(acct_row[1]),
                devices=devices,
            )

    def create_pairing(
        self,
        *,
        account_id: str,
        recipient_device_id: str,
        challenge_hash: str,
        ttl_seconds: int,
    ) -> CreatePairingResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        rid = _normalize_uuid(recipient_device_id, field_name="recipient_device_id")
        digest = _normalize_digest256(challenge_hash)
        pairing_id = str(uuid.uuid4())
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds)

        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute(
                "SELECT current_epoch, device_set_version FROM sync.account WHERE account_id = %s::uuid",
                (aid,),
            )
            acct_row = cur.fetchone()
            if acct_row is None:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
            cur.execute(
                "SELECT state FROM sync.device WHERE account_id = %s::uuid AND device_id = %s::uuid",
                (aid, rid),
            )
            dev_row = cur.fetchone()
            if dev_row is None or dev_row[0] != "pending":
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Thiết bị nhận phải ở trạng thái pending trong cùng tài khoản.",
                    reason_code="invalid_recipient_state",
                )
            try:
                cur.execute(
                    """
                    INSERT INTO sync.pairing(account_id, pairing_id, recipient, challenge_hash, expires_at)
                    VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s)
                    """,
                    (aid, pairing_id, rid, digest, expires_at),
                )
                conn.commit()
            except Exception as exc:
                conn.rollback()
                mapped = _map_pg_unique_violation(exc)
                if mapped is not None:
                    raise mapped from exc
                raise

            return CreatePairingResponse(
                pairing_id=pairing_id,
                account_id=aid,
                recipient=rid,
                challenge_hash=digest,
                expires_at=expires_at,
                current_epoch=int(acct_row[0]),
                device_set_version=int(acct_row[1]),
            )

    def confirm_pairing(
        self,
        *,
        account_id: str,
        issuer_device_id: str,
        pairing_id: str,
        challenge_b64: str,
        expected_epoch: int,
        expected_set: int,
        boxes: list[ConfirmPairingBox],
    ) -> ConfirmPairingResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        issuer_did = _normalize_uuid(issuer_device_id, field_name="issuer_device_id")
        pid = _normalize_uuid(pairing_id, field_name="pairing_id")
        challenge = _decode_b64(challenge_b64, field_name="challenge_b64")

        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute("SELECT set_config('nutri.device_id', %s, true)", (issuer_did,))
            cur.execute(
                "SELECT sign_public, state FROM sync.device WHERE account_id = %s::uuid AND device_id = %s::uuid",
                (aid, issuer_did),
            )
            issuer_row = cur.fetchone()
            if issuer_row is None or issuer_row[1] != "trusted":
                raise ApiError(403, ApiErrorCode.FORBIDDEN, "Thiết bị cấp khóa không ở trạng thái trusted.", reason_code="device_forbidden")
            issuer_sign_pub = bytes(issuer_row[0])

            cur.execute(
                "SELECT recipient::text FROM sync.pairing WHERE account_id = %s::uuid AND pairing_id = %s::uuid",
                (aid, pid),
            )
            pair_row = cur.fetchone()
            if pair_row is None:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy phiên ghép.", reason_code="pairing_not_found")
            recipient_id = pair_row[0]

            for box in boxes:
                wrapped = _decode_b64(box.wrapped_key_b64, field_name="wrapped_key_b64")
                sig = _decode_b64(box.signature_b64, field_name="signature_b64", expected_len=64)
                msg = build_envelope_signature_message(
                    account_id=aid,
                    epoch=box.epoch,
                    recipient=recipient_id,
                    issuer_device=issuer_did,
                    pairing_id=pid,
                    wrapped_key=wrapped,
                )
                if not ed25519_verify(issuer_sign_pub, msg, sig):
                    raise ApiError(
                        403,
                        ApiErrorCode.FORBIDDEN,
                        "Chữ ký envelope của thiết bị cấp khóa không hợp lệ.",
                        reason_code="invalid_envelope_signature",
                    )

            boxes_json = json.dumps(
                [
                    {
                        "epoch": b.epoch,
                        "wrapped_key": b.wrapped_key_b64,
                        "signature": b.signature_b64,
                    }
                    for b in boxes
                ]
            )
            try:
                cur.execute(
                    "SELECT sync.confirm_pairing(%s::uuid, %s, %s, %s, %s::jsonb)",
                    (pid, challenge, expected_epoch, expected_set, boxes_json),
                )
                cur.execute(
                    "SELECT device_set_version FROM sync.account WHERE account_id = %s::uuid",
                    (aid,),
                )
                new_set_version = int(cur.fetchone()[0])
                conn.commit()
            except Exception as exc:
                conn.rollback()
                mapped = _map_pg_unique_violation(exc)
                if mapped is not None:
                    raise mapped from exc
                msg = str(exc)
                if "device_forbidden" in msg:
                    raise ApiError(403, ApiErrorCode.FORBIDDEN, "Thiết bị không có quyền.", reason_code="device_forbidden") from exc
                if "invalid_pairing" in msg:
                    raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Phiên ghép không hợp lệ hoặc đã dùng.", reason_code="invalid_pairing") from exc
                if "device_set_changed" in msg:
                    raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Tập thiết bị hoặc epoch đã thay đổi.", reason_code="device_set_changed") from exc
                if "epoch_set_mismatch" in msg:
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Danh sách epoch không khớp.", reason_code="epoch_set_mismatch") from exc
                raise

            return ConfirmPairingResponse(
                pairing_id=pid,
                recipient=recipient_id,
                state="trusted",
                device_set_version=new_set_version,
                envelopes_stored=len(boxes),
            )

    def list_envelopes(self, *, account_id: str, device_id: str) -> EnvelopeListResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        did = _normalize_uuid(device_id, field_name="device_id")
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute(
                "SELECT current_epoch FROM sync.account WHERE account_id = %s::uuid",
                (aid,),
            )
            acct_row = cur.fetchone()
            if acct_row is None:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
            cur.execute(
                "SELECT state FROM sync.device WHERE account_id = %s::uuid AND device_id = %s::uuid",
                (aid, did),
            )
            dev_row = cur.fetchone()
            if dev_row is None or dev_row[0] != "trusted":
                raise ApiError(403, ApiErrorCode.FORBIDDEN, "Chỉ thiết bị trusted mới được nhận envelope.", reason_code="device_forbidden")
            cur.execute(
                """
                SELECT account_id::text, epoch, recipient::text, issuer_device::text,
                       pairing_id::text, wrapped_key, signature
                FROM sync.envelope
                WHERE account_id = %s::uuid AND recipient = %s::uuid
                ORDER BY epoch ASC
                """,
                (aid, did),
            )
            envs = [
                EnvelopeRecord(
                    account_id=r[0],
                    epoch=int(r[1]),
                    recipient=r[2],
                    issuer_device=r[3],
                    pairing_id=r[4],
                    wrapped_key_b64=base64.b64encode(bytes(r[5])).decode("ascii"),
                    signature_b64=base64.b64encode(bytes(r[6])).decode("ascii"),
                )
                for r in cur.fetchall()
            ]
            return EnvelopeListResponse(
                account_id=aid,
                device_id=did,
                current_epoch=int(acct_row[0]),
                envelopes=envs,
            )

    def submit_change(
        self,
        *,
        account_id: str,
        device_id: str,
        op_id: str,
        profile_id: str,
        base_rev: int,
        kind: SyncChangeKind,
        epoch: int,
        wire_version: int,
        nonce_b64: str,
        ciphertext_b64: str,
        resolve_ops: list[str],
    ) -> SubmitChangeResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        did = _normalize_uuid(device_id, field_name="device_id")
        oid = _normalize_uuid(op_id, field_name="op_id")
        pid = _normalize_uuid(profile_id, field_name="profile_id")
        nonce = _decode_b64(nonce_b64, field_name="nonce_b64", expected_len=12)
        ciphertext = _decode_b64(ciphertext_b64, field_name="ciphertext_b64")
        if len(ciphertext) < 16:
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "ciphertext_b64 phải có tối thiểu 16 byte.", reason_code="invalid_length")
        norm_resolves = [_normalize_uuid(r, field_name="resolve_ops") for r in resolve_ops]

        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute("SELECT set_config('nutri.device_id', %s, true)", (did,))
            cur.execute("SELECT op_id::text FROM sync.change WHERE account_id = %s::uuid AND op_id = %s::uuid", (aid, oid))
            already_exists = cur.fetchone() is not None
            try:
                cur.execute(
                    """
                    SELECT account_id::text, cursor_no, op_id::text, profile_id::text, device_id::text,
                           base_rev, head_rev, outcome, kind, epoch, wire_version, nonce, ciphertext, received_at
                    FROM sync.submit(%s::uuid, %s::uuid, %s, %s, %s, %s, %s, %s, %s::uuid[])
                    """,
                    (oid, pid, base_rev, kind, epoch, wire_version, nonce, ciphertext, norm_resolves),
                )
            except Exception as exc:
                conn.rollback()
                mapped = _map_pg_unique_violation(exc)
                if mapped is not None:
                    if getattr(getattr(exc, "diag", None), "constraint_name", "") and (
                        "nonce" in (exc.diag.constraint_name or "").lower()
                    ):
                        raise ApiError(
                            409,
                            ApiErrorCode.VERSION_CONFLICT,
                            "Nonce đã được sử dụng trong epoch hiện tại.",
                            reason_code="duplicate_nonce",
                        ) from exc
                    raise mapped from exc
                if getattr(exc, "pgcode", None) == "23503":
                    raise ApiError(
                        403,
                        ApiErrorCode.FORBIDDEN,
                        "Thiết bị hoặc nhánh xung đột không hợp lệ theo ràng buộc khóa ngoại.",
                        reason_code="device_forbidden",
                    ) from exc
                msg = str(exc)
                if "device_forbidden" in msg:
                    raise ApiError(403, ApiErrorCode.FORBIDDEN, "Thiết bị không có quyền sync.", reason_code="device_forbidden") from exc
                if "invalid_resolution_set" in msg:
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Danh sách resolve_ops không hợp lệ hoặc trùng lặp.", reason_code="invalid_resolution_set") from exc
                if "operation_id_reused" in msg:
                    raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "operation_id đã được dùng cho payload khác.", reason_code="operation_id_reused") from exc
                if "version_mismatch" in msg:
                    raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Epoch hoặc wire_version không khớp.", reason_code="version_mismatch") from exc
                if "invalid_nonce_prefix" in msg:
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Nonce prefix không khớp thiết bị.", reason_code="invalid_nonce_prefix") from exc
                if "profile_deleted" in msg:
                    raise ApiError(410, ApiErrorCode.GONE, "Hồ sơ đã bị xóa (tombstone).", reason_code="profile_deleted") from exc
                if "invalid_base" in msg:
                    raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "base_rev không hợp lệ.", reason_code="invalid_base") from exc
                if "resolution_stale" in msg:
                    raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Không thể giải quyết xung đột khi base_rev đã cũ.", reason_code="resolution_stale") from exc
                if "invalid_conflict" in msg:
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "conflict_op không tồn tại.", reason_code="invalid_conflict") from exc
                raise

            row = cur.fetchone()
            conn.commit()
            rec = SyncChangeRecord(
                account_id=row[0],
                cursor_no=int(row[1]),
                op_id=row[2],
                profile_id=row[3],
                device_id=row[4],
                base_rev=int(row[5]),
                head_rev=int(row[6]),
                outcome=row[7],
                kind=row[8],
                epoch=int(row[9]),
                wire_version=int(row[10]),
                nonce_b64=base64.b64encode(bytes(row[11])).decode("ascii"),
                ciphertext_b64=base64.b64encode(bytes(row[12])).decode("ascii"),
                resolved_ops=sorted(norm_resolves),
                received_at=row[13],
            )
            return SubmitChangeResponse(change=rec, idempotent_replay=already_exists)

    def pull_changes(
        self,
        *,
        account_id: str,
        device_id: str,
        after_cursor: int,
        page_size: int,
    ) -> PullChangesResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        did = _normalize_uuid(device_id, field_name="device_id")
        if after_cursor < 0 or page_size < 1 or page_size > 250:
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Tham số phân trang pull không hợp lệ.", reason_code="invalid_page")

        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute("SELECT set_config('nutri.device_id', %s, true)", (did,))
            cur.execute(
                "SELECT current_epoch, last_cursor FROM sync.account WHERE account_id = %s::uuid",
                (aid,),
            )
            acct_row = cur.fetchone()
            if acct_row is None:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
            try:
                cur.execute(
                    """
                    SELECT (p.event).account_id::text, (p.event).cursor_no, (p.event).op_id::text,
                           (p.event).profile_id::text, (p.event).device_id::text,
                           (p.event).base_rev, (p.event).head_rev, (p.event).outcome,
                           (p.event).kind, (p.event).epoch, (p.event).wire_version,
                           (p.event).nonce, (p.event).ciphertext, (p.event).received_at,
                           p.resolved_ops::text[]
                    FROM sync.pull(%s, %s) AS p
                    """,
                    (after_cursor, min(page_size + 1, 250)),
                )
            except Exception as exc:
                if "device_forbidden" in str(exc):
                    raise ApiError(403, ApiErrorCode.FORBIDDEN, "Chỉ thiết bị trusted mới được pull.", reason_code="device_forbidden") from exc
                raise

            rows = cur.fetchall()
            page_rows = rows[:page_size]
            last_cursor = int(acct_row[1])
            has_more = len(rows) > page_size or (
                page_size == 250 and len(page_rows) == 250 and int(page_rows[-1][1]) < last_cursor
            )
            events = [
                SyncChangeRecord(
                    account_id=r[0],
                    cursor_no=int(r[1]),
                    op_id=r[2],
                    profile_id=r[3],
                    device_id=r[4],
                    base_rev=int(r[5]),
                    head_rev=int(r[6]),
                    outcome=r[7],
                    kind=r[8],
                    epoch=int(r[9]),
                    wire_version=int(r[10]),
                    nonce_b64=base64.b64encode(bytes(r[11])).decode("ascii"),
                    ciphertext_b64=base64.b64encode(bytes(r[12])).decode("ascii"),
                    received_at=r[13],
                    resolved_ops=list(r[14] or []),
                )
                for r in page_rows
            ]
            return PullChangesResponse(
                account_id=aid,
                current_epoch=int(acct_row[0]),
                last_cursor=int(acct_row[1]),
                after_cursor=after_cursor,
                events=events,
                has_more=has_more,
            )

    def revoke_and_rotate(
        self,
        *,
        account_id: str,
        issuer_device_id: str,
        target_device_id: str,
        expected_epoch: int,
        expected_set: int,
        boxes: list[RevokeEnvelopeBox],
        recipient_set_digest: str | None = None,
        transcript_signature_b64: str | None = None,
    ) -> RevokeDeviceResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        issuer_did = _normalize_uuid(issuer_device_id, field_name="issuer_device_id")
        target_did = _normalize_uuid(target_device_id, field_name="target_device_id")

        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute("SELECT set_config('nutri.device_id', %s, true)", (issuer_did,))
            cur.execute(
                "SELECT sign_public, state FROM sync.device WHERE account_id = %s::uuid AND device_id = %s::uuid",
                (aid, issuer_did),
            )
            issuer_row = cur.fetchone()
            if issuer_row is None or issuer_row[1] != "trusted" or target_did == issuer_did:
                raise ApiError(
                    403,
                    ApiErrorCode.FORBIDDEN,
                    "Không thể thu hồi từ thiết bị này hoặc đang tự thu hồi chính mình.",
                    reason_code="device_forbidden",
                )
            issuer_sign_pub = bytes(issuer_row[0])

            cur.execute(
                "SELECT current_epoch, device_set_version FROM sync.account WHERE account_id = %s::uuid FOR UPDATE",
                (aid,),
            )
            acct_row = cur.fetchone()
            if acct_row is None:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
            if (expected_epoch, expected_set) != (int(acct_row[0]), int(acct_row[1])):
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Tập thiết bị hoặc epoch đã thay đổi, vui lòng tải lại trước khi thu hồi.",
                    reason_code="device_set_changed",
                )

            cur.execute(
                "SELECT device_id::text FROM sync.device WHERE account_id = %s::uuid AND state = 'trusted' AND device_id <> %s::uuid ORDER BY device_id",
                (aid, target_did),
            )
            remaining_trusted = [str(r[0]).lower() for r in cur.fetchall()]
            _verify_revoke_transcript(
                account_id=aid,
                issuer_device_id=issuer_did,
                issuer_sign_pub=issuer_sign_pub,
                target_device_id=target_did,
                expected_epoch=expected_epoch,
                expected_set=expected_set,
                remaining_recipients=remaining_trusted,
                recipient_set_digest=recipient_set_digest,
                transcript_signature_b64=transcript_signature_b64,
            )

            next_epoch = int(acct_row[0]) + 1
            normalized_boxes: list[dict[str, str]] = []
            for b in boxes:
                rec_id = _normalize_uuid(b.recipient, field_name="recipient")
                wrapped = _decode_b64(b.wrapped_key_b64, field_name="wrapped_key_b64")
                sig = _decode_b64(b.signature_b64, field_name="signature_b64", expected_len=64)
                msg = build_envelope_signature_message(
                    account_id=aid,
                    epoch=next_epoch,
                    recipient=rec_id,
                    issuer_device=issuer_did,
                    pairing_id=None,
                    wrapped_key=wrapped,
                )
                if not ed25519_verify(issuer_sign_pub, msg, sig):
                    raise ApiError(
                        403,
                        ApiErrorCode.FORBIDDEN,
                        "Chữ ký envelope epoch mới không hợp lệ.",
                        reason_code="invalid_envelope_signature",
                    )
                normalized_boxes.append(
                    {
                        "recipient": rec_id,
                        "wrapped_key": b.wrapped_key_b64,
                        "signature": b.signature_b64,
                    }
                )

            try:
                cur.execute(
                    "SELECT sync.revoke_and_rotate(%s::uuid, %s, %s, %s::jsonb)",
                    (target_did, expected_epoch, expected_set, json.dumps(normalized_boxes)),
                )
                rotated_epoch = int(cur.fetchone()[0])
                cur.execute(
                    "SELECT revoked_at FROM sync.device WHERE account_id = %s::uuid AND device_id = %s::uuid",
                    (aid, target_did),
                )
                revoked_at = cur.fetchone()[0]
                cur.execute(
                    "SELECT device_set_version FROM sync.account WHERE account_id = %s::uuid",
                    (aid,),
                )
                new_set_version = int(cur.fetchone()[0])
                conn.commit()
            except Exception as exc:
                conn.rollback()
                mapped = _map_pg_unique_violation(exc)
                if mapped is not None:
                    raise mapped from exc
                msg = str(exc)
                if "device_forbidden" in msg:
                    raise ApiError(403, ApiErrorCode.FORBIDDEN, "Thiết bị không có quyền thu hồi.", reason_code="device_forbidden") from exc
                if "device_set_changed" in msg:
                    raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Tập thiết bị hoặc epoch đã thay đổi.", reason_code="device_set_changed") from exc
                if "invalid_target" in msg:
                    raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Thiết bị mục tiêu không hợp lệ để thu hồi.", reason_code="invalid_target") from exc
                if "recipient_set_mismatch" in msg:
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Tập người nhận envelope không khớp thiết bị còn quyền.", reason_code="recipient_set_mismatch") from exc
                raise

            return RevokeDeviceResponse(
                account_id=aid,
                revoked_device_id=target_did,
                state="revoked",
                revoked_at=revoked_at,
                current_epoch=rotated_epoch,
                device_set_version=new_set_version,
                envelopes_stored=len(normalized_boxes),
            )

    def get_op_receipt(self, *, account_id: str, op_id: str) -> OpReceiptResponse:
        aid = _normalize_uuid(account_id, field_name="account_id")
        oid = _normalize_uuid(op_id, field_name="op_id")
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT set_config('nutri.account_id', %s, true)", (aid,))
            cur.execute(
                "SELECT current_epoch FROM sync.account WHERE account_id = %s::uuid",
                (aid,),
            )
            acct_row = cur.fetchone()
            if acct_row is None:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Chưa có tài khoản sync.", reason_code="account_not_found")
            cur.execute(
                """
                SELECT c.account_id::text, c.cursor_no, c.op_id::text, c.profile_id::text,
                       c.device_id::text, c.base_rev, c.head_rev, c.outcome, c.kind,
                       c.epoch, c.wire_version, c.nonce, c.ciphertext, c.received_at,
                       ARRAY(SELECT r.conflict_op::text FROM sync.resolution r
                             WHERE r.account_id = c.account_id AND r.resolved_by = c.op_id
                             ORDER BY r.conflict_op)
                FROM sync.change c
                WHERE c.account_id = %s::uuid AND c.op_id = %s::uuid
                """,
                (aid, oid),
            )
            row = cur.fetchone()
            if row is None:
                return OpReceiptResponse(
                    found=False,
                    change=None,
                    current_epoch=int(acct_row[0]),
                )
            rec = SyncChangeRecord(
                account_id=row[0],
                cursor_no=int(row[1]),
                op_id=row[2],
                profile_id=row[3],
                device_id=row[4],
                base_rev=int(row[5]),
                head_rev=int(row[6]),
                outcome=row[7],
                kind=row[8],
                epoch=int(row[9]),
                wire_version=int(row[10]),
                nonce_b64=base64.b64encode(bytes(row[11])).decode("ascii"),
                ciphertext_b64=base64.b64encode(bytes(row[12])).decode("ascii"),
                received_at=row[13],
                resolved_ops=list(row[14] or []),
            )
            return OpReceiptResponse(
                found=True,
                change=rec,
                current_epoch=int(acct_row[0]),
            )

    def get_admin_device_summary(
        self,
        *,
        issuer: str,
        subject: str,
    ) -> AdminDeviceSummaryResult:
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                """
                SELECT account_id::text, device_id::text, state, added_at, revoked_at
                FROM admin.device_summary(%s, %s)
                """,
                (issuer, subject),
            )
            rows = cur.fetchall()
        if not rows:
            return AdminDeviceSummaryResult(account_id=None, items=[])
        account_id = rows[0][0]
        items = [
            AdminDeviceMetadata(
                device_id=row[1],
                state=row[2],
                added_at=row[3],
                revoked_at=row[4],
            )
            for row in rows
            if row[1] is not None
        ]
        return AdminDeviceSummaryResult(account_id=account_id, items=items)
