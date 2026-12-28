"""FastAPI routes and Ed25519 device-signature guards for ID-03 device pairing."""

import base64
from datetime import datetime, timezone
import uuid

from fastapi import APIRouter, Depends, Query, Request

from backend.identity.guards import get_request_id, require_mobile_bearer
from backend.identity.models import ApiError, ApiErrorCode, AuthenticatedActor

from .crypto import build_device_auth_message, ed25519_verify, sha256_hex
from .models import (
    BootstrapAccountResponse,
    ConfirmPairingRequest,
    ConfirmPairingResponse,
    CreatePairingRequest,
    CreatePairingResponse,
    DeviceListResponse,
    DeviceRecord,
    EnvelopeListResponse,
    OpReceiptResponse,
    PullChangesResponse,
    RegisterDeviceRequest,
    RegisterDeviceResponse,
    RevokeDeviceRequest,
    RevokeDeviceResponse,
    SubmitChangeRequest,
    SubmitChangeResponse,
)
from .store import SyncStore

sync_router = APIRouter(prefix="/v1/sync", tags=["sync"])

_DEVICE_AUTH_MAX_SKEW_SECONDS = 300
_MAX_DEVICE_NONCE_CACHE = 10_000


def _get_sync_store(request: Request) -> SyncStore:
    return request.app.state.sync_store


def _signed_request_path(request: Request) -> str:
    return f"{request.url.path}?{request.url.query}" if request.url.query else request.url.path


def _validate_device_timestamp_and_nonce(
    request: Request,
    *,
    device_id: str,
    timestamp_raw: str,
    nonce: str,
) -> int:
    try:
        ts_int = int(timestamp_raw)
    except ValueError as exc:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "X-Device-Timestamp không hợp lệ.",
            reason_code="invalid_device_timestamp",
        ) from exc

    now_ts = int(datetime.now(timezone.utc).timestamp())
    if abs(now_ts - ts_int) > _DEVICE_AUTH_MAX_SKEW_SECONDS:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Chữ ký thiết bị đã hết hạn thời gian hợp lệ.",
            reason_code="stale_device_timestamp",
        )

    if not nonce or len(nonce) < 8 or len(nonce) > 128:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "X-Device-Nonce không hợp lệ.",
            reason_code="invalid_device_nonce",
        )

    cache: dict[tuple[str, str], int] = request.app.state.device_auth_nonces
    if cache.get((device_id, nonce), 0) >= now_ts:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Nonce xác thực thiết bị đã được sử dụng.",
            reason_code="device_nonce_replayed",
        )
    return now_ts


def _record_device_nonce(
    request: Request,
    *,
    device_id: str,
    nonce: str,
    now_ts: int,
) -> None:
    cache: dict[tuple[str, str], int] = request.app.state.device_auth_nonces
    expired = [k for k, exp in cache.items() if exp < now_ts]
    for k in expired:
        cache.pop(k, None)
    if len(cache) >= _MAX_DEVICE_NONCE_CACHE:
        # Evict oldest inserted entries when cache hits its upper bound.
        overflow = len(cache) - _MAX_DEVICE_NONCE_CACHE + 1
        for k in list(cache.keys())[:overflow]:
            cache.pop(k, None)
    cache[(device_id, nonce)] = now_ts + _DEVICE_AUTH_MAX_SKEW_SECONDS


def _extract_device_headers(request: Request) -> tuple[str, str, str, bytes]:
    raw_did = request.headers.get("X-Device-Id", "").strip()
    ts_raw = request.headers.get("X-Device-Timestamp", "").strip()
    nonce = request.headers.get("X-Device-Nonce", "").strip()
    sig_b64 = request.headers.get("X-Device-Signature", "").strip()

    if not raw_did or not ts_raw or not nonce or not sig_b64:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Thiếu header xác thực chữ ký thiết bị.",
            reason_code="missing_device_auth",
        )
    try:
        did = str(uuid.UUID(raw_did))
    except ValueError as exc:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "X-Device-Id phải là UUID hợp lệ.",
            reason_code="invalid_device_id",
        ) from exc

    try:
        sig = base64.b64decode(sig_b64, validate=True)
    except Exception as exc:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "X-Device-Signature không đúng định dạng base64.",
            reason_code="invalid_device_signature",
        ) from exc

    if len(sig) != 64:
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "X-Device-Signature phải có độ dài 64 byte.",
            reason_code="invalid_device_signature",
        )
    return did, ts_raw, nonce, sig


async def _verify_registered_device(
    request: Request,
    actor: AuthenticatedActor,
    *,
    require_trusted: bool,
) -> tuple[str, DeviceRecord]:
    store = _get_sync_store(request)
    audit = request.app.state.audit_logger
    req_id = get_request_id(request)

    account_id = store.get_account_id(actor.issuer, actor.subject)
    if account_id is None:
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Tài khoản chưa đăng ký thiết bị sync nào.",
            reason_code="account_not_registered",
        )

    did, ts_raw, nonce, sig = _extract_device_headers(request)
    device = store.get_device(account_id, did)
    if device is None:
        audit.record(
            request_id=req_id,
            actor_issuer=actor.issuer,
            actor_subject=actor.subject,
            action="sync.device_auth",
            resource_type="user",
            resource_id=did,
            outcome="denied",
            reason_code="unknown_device",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Thiết bị chưa được đăng ký cho tài khoản này.",
            reason_code="unknown_device",
        )

    if device.state == "revoked" or (require_trusted and device.state != "trusted"):
        audit.record(
            request_id=req_id,
            actor_issuer=actor.issuer,
            actor_subject=actor.subject,
            action="sync.device_auth",
            resource_type="user",
            resource_id=did,
            outcome="denied",
            reason_code="device_forbidden",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Thiết bị chưa được ghép hoặc đã bị thu hồi.",
            reason_code="device_forbidden",
        )

    body = await request.body()
    now_ts = _validate_device_timestamp_and_nonce(
        request, device_id=did, timestamp_raw=ts_raw, nonce=nonce
    )

    sign_pub = base64.b64decode(device.sign_public_b64)
    msg = build_device_auth_message(
        method=request.method,
        path=_signed_request_path(request),
        account_id=account_id,
        device_id=did,
        timestamp=ts_raw,
        nonce=nonce,
        body_sha256=sha256_hex(body),
    )
    if not ed25519_verify(sign_pub, msg, sig):
        audit.record(
            request_id=req_id,
            actor_issuer=actor.issuer,
            actor_subject=actor.subject,
            action="sync.device_auth",
            resource_type="user",
            resource_id=did,
            outcome="denied",
            reason_code="invalid_device_signature",
        )
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Chữ ký thiết bị không hợp lệ.",
            reason_code="invalid_device_signature",
        )

    _record_device_nonce(request, device_id=did, nonce=nonce, now_ts=now_ts)
    return account_id, device


@sync_router.get("/account/bootstrap", response_model=BootstrapAccountResponse)
async def get_bootstrap_account(
    request: Request,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> BootstrapAccountResponse:
    """Return the caller's sync account_id and bootstrap registration status."""
    return _get_sync_store(request).get_bootstrap_info(actor.issuer, actor.subject)


@sync_router.post("/devices/register", response_model=RegisterDeviceResponse)
async def register_device(
    request: Request,
    payload: RegisterDeviceRequest,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> RegisterDeviceResponse:
    """Register a device's X25519/Ed25519 public keys after verifying proof of possession."""
    did, ts_raw, nonce, sig = _extract_device_headers(request)
    try:
        payload_did = str(uuid.UUID(payload.device_id))
    except ValueError as exc:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "device_id trong payload phải là UUID hợp lệ.",
            reason_code="invalid_device_id",
        ) from exc

    if did != payload_did:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "X-Device-Id không khớp device_id trong payload.",
            reason_code="device_id_mismatch",
        )
    try:
        sign_pub = base64.b64decode(payload.sign_public_b64, validate=True)
    except Exception as exc:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "sign_public_b64 không hợp lệ.",
            reason_code="invalid_base64",
        ) from exc
    if len(sign_pub) != 32:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "sign_public_b64 phải dài 32 byte.",
            reason_code="invalid_length",
        )

    body = await request.body()
    now_ts = _validate_device_timestamp_and_nonce(
        request, device_id=did, timestamp_raw=ts_raw, nonce=nonce
    )

    msg = build_device_auth_message(
        method=request.method,
        path=_signed_request_path(request),
        account_id="register",
        device_id=did,
        timestamp=ts_raw,
        nonce=nonce,
        body_sha256=sha256_hex(body),
    )
    if not ed25519_verify(sign_pub, msg, sig):
        raise ApiError(
            401,
            ApiErrorCode.UNAUTHENTICATED,
            "Chữ ký chứng minh sở hữu khóa thiết bị không hợp lệ.",
            reason_code="invalid_device_signature",
        )

    _record_device_nonce(request, device_id=did, nonce=nonce, now_ts=now_ts)

    store = _get_sync_store(request)
    res = store.register_device(
        issuer=actor.issuer,
        subject=actor.subject,
        device_id=did,
        box_public_b64=payload.box_public_b64,
        sign_public_b64=payload.sign_public_b64,
        bootstrap_envelope=payload.bootstrap_envelope,
    )
    request.app.state.audit_logger.record(
        request_id=get_request_id(request),
        actor_issuer=actor.issuer,
        actor_subject=actor.subject,
        action="sync.device_register",
        resource_type="user",
        resource_id=res.device.device_id,
        outcome="allowed",
        reason_code=res.device.state,
    )
    return res


@sync_router.get("/devices", response_model=DeviceListResponse)
async def list_devices(
    request: Request,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> DeviceListResponse:
    """List devices and their key fingerprints for the authenticated account."""
    account_id, _ = await _verify_registered_device(request, actor, require_trusted=False)
    return _get_sync_store(request).list_devices(account_id=account_id)


@sync_router.post("/pairings", response_model=CreatePairingResponse)
async def create_pairing(
    request: Request,
    payload: CreatePairingRequest,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> CreatePairingResponse:
    """Create a short-lived pairing challenge session for a pending device."""
    account_id, caller_device = await _verify_registered_device(
        request, actor, require_trusted=False
    )
    try:
        recipient_did = str(uuid.UUID(payload.recipient_device_id))
    except ValueError as exc:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "recipient_device_id phải là UUID hợp lệ.",
            reason_code="invalid_uuid",
        ) from exc

    if caller_device.state != "trusted" and caller_device.device_id != recipient_did:
        request.app.state.audit_logger.record(
            request_id=get_request_id(request),
            actor_issuer=actor.issuer,
            actor_subject=actor.subject,
            action="sync.pairing_create",
            resource_type="user",
            resource_id=recipient_did,
            outcome="denied",
            reason_code="device_forbidden",
        )
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Thiết bị đang chờ ghép chỉ được tạo phiên ghép cho chính mình.",
            reason_code="device_forbidden",
        )

    res = _get_sync_store(request).create_pairing(
        account_id=account_id,
        recipient_device_id=recipient_did,
        challenge_hash=payload.challenge_hash,
        ttl_seconds=payload.ttl_seconds,
    )
    request.app.state.audit_logger.record(
        request_id=get_request_id(request),
        actor_issuer=actor.issuer,
        actor_subject=actor.subject,
        action="sync.pairing_create",
        resource_type="user",
        resource_id=res.recipient,
        outcome="allowed",
        reason_code="ok",
    )
    return res


@sync_router.post("/pairings/confirm", response_model=ConfirmPairingResponse)
async def confirm_pairing(
    request: Request,
    payload: ConfirmPairingRequest,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> ConfirmPairingResponse:
    """Confirm pairing from a trusted device and store wrapped key envelopes."""
    account_id, issuer_device = await _verify_registered_device(
        request, actor, require_trusted=True
    )
    res = _get_sync_store(request).confirm_pairing(
        account_id=account_id,
        issuer_device_id=issuer_device.device_id,
        pairing_id=payload.pairing_id,
        challenge_b64=payload.challenge_b64,
        expected_epoch=payload.expected_epoch,
        expected_set=payload.expected_set,
        boxes=payload.boxes,
    )
    request.app.state.audit_logger.record(
        request_id=get_request_id(request),
        actor_issuer=actor.issuer,
        actor_subject=actor.subject,
        action="sync.pairing_confirm",
        resource_type="user",
        resource_id=res.recipient,
        outcome="allowed",
        reason_code="ok",
    )
    return res


@sync_router.get("/envelopes", response_model=EnvelopeListResponse)
async def list_envelopes(
    request: Request,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> EnvelopeListResponse:
    """Fetch wrapped epoch key envelopes for the calling trusted device."""
    account_id, device = await _verify_registered_device(request, actor, require_trusted=True)
    return _get_sync_store(request).list_envelopes(
        account_id=account_id, device_id=device.device_id
    )


@sync_router.post("/submit", response_model=SubmitChangeResponse)
async def submit_change(
    request: Request,
    payload: SubmitChangeRequest,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> SubmitChangeResponse:
    """Submit an encrypted profile change or tombstone from a trusted device."""
    account_id, device = await _verify_registered_device(request, actor, require_trusted=True)
    res = _get_sync_store(request).submit_change(
        account_id=account_id,
        device_id=device.device_id,
        op_id=payload.op_id,
        profile_id=payload.profile_id,
        base_rev=payload.base_rev,
        kind=payload.kind,
        epoch=payload.epoch,
        wire_version=payload.wire_version,
        nonce_b64=payload.nonce_b64,
        ciphertext_b64=payload.ciphertext_b64,
        resolve_ops=payload.resolve_ops,
    )
    request.app.state.audit_logger.record(
        request_id=get_request_id(request),
        actor_issuer=actor.issuer,
        actor_subject=actor.subject,
        action="sync.submit",
        resource_type="user",
        resource_id=res.change.profile_id,
        outcome="allowed",
        reason_code=res.change.outcome,
    )
    return res


@sync_router.get("/pull", response_model=PullChangesResponse)
async def pull_changes(
    request: Request,
    after_cursor: int = Query(default=0, ge=0),
    page_size: int = Query(default=50, ge=1, le=250),
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> PullChangesResponse:
    """Pull paginated encrypted sync events after after_cursor for a trusted device."""
    account_id, device = await _verify_registered_device(request, actor, require_trusted=True)
    return _get_sync_store(request).pull_changes(
        account_id=account_id,
        device_id=device.device_id,
        after_cursor=after_cursor,
        page_size=page_size,
    )


@sync_router.post("/devices/{device_id}/revoke", response_model=RevokeDeviceResponse)
async def revoke_device(
    device_id: str,
    request: Request,
    payload: RevokeDeviceRequest,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> RevokeDeviceResponse:
    """Revoke a trusted device and atomically rotate to a new epoch with envelopes for remaining devices."""
    account_id, issuer_device = await _verify_registered_device(
        request, actor, require_trusted=True
    )
    try:
        target_did = str(uuid.UUID(device_id))
    except ValueError as exc:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "device_id phải là UUID hợp lệ.",
            reason_code="invalid_device_id",
        ) from exc

    res = _get_sync_store(request).revoke_and_rotate(
        account_id=account_id,
        issuer_device_id=issuer_device.device_id,
        target_device_id=target_did,
        expected_epoch=payload.expected_epoch,
        expected_set=payload.expected_set,
        boxes=payload.boxes,
        recipient_set_digest=payload.recipient_set_digest,
        transcript_signature_b64=payload.transcript_signature_b64,
    )
    request.app.state.audit_logger.record(
        request_id=get_request_id(request),
        actor_issuer=actor.issuer,
        actor_subject=actor.subject,
        action="sync.device_revoke",
        resource_type="user",
        resource_id=res.revoked_device_id,
        outcome="allowed",
        reason_code=f"epoch_{res.current_epoch}",
    )
    return res


@sync_router.get("/ops/{op_id}", response_model=OpReceiptResponse)
async def get_op_receipt(
    op_id: str,
    request: Request,
    actor: AuthenticatedActor = Depends(require_mobile_bearer),
) -> OpReceiptResponse:
    """Check whether an operation_id has already been recorded on the server (for safe retry after epoch rotation)."""
    account_id, _ = await _verify_registered_device(request, actor, require_trusted=True)
    try:
        oid = str(uuid.UUID(op_id))
    except ValueError as exc:
        raise ApiError(
            422,
            ApiErrorCode.VALIDATION_ERROR,
            "op_id phải là UUID hợp lệ.",
            reason_code="invalid_uuid",
        ) from exc
    return _get_sync_store(request).get_op_receipt(account_id=account_id, op_id=oid)
