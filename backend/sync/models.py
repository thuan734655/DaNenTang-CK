"""Pydantic and domain models for ID-03 device registration and pairing."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

DeviceState = Literal["pending", "trusted", "revoked"]


class DeviceRecord(BaseModel):
    account_id: str
    device_id: str
    nonce_prefix: int
    box_public_b64: str
    sign_public_b64: str
    fingerprint: str
    state: DeviceState
    added_at: datetime
    revoked_at: datetime | None = None


class PairingRecord(BaseModel):
    account_id: str
    pairing_id: str
    recipient: str
    challenge_hash: str
    expires_at: datetime
    issuer_device: str | None = None
    consumed_at: datetime | None = None


class EnvelopeRecord(BaseModel):
    account_id: str
    epoch: int
    recipient: str
    issuer_device: str
    pairing_id: str | None = None
    wrapped_key_b64: str
    signature_b64: str


class BootstrapAccountResponse(BaseModel):
    account_id: str
    is_registered: bool
    current_epoch: int
    device_set_version: int


class BootstrapSelfEnvelope(BaseModel):
    wrapped_key_b64: str = Field(..., min_length=1)
    signature_b64: str = Field(..., min_length=1)


class RegisterDeviceRequest(BaseModel):
    device_id: str
    box_public_b64: str = Field(..., min_length=1)
    sign_public_b64: str = Field(..., min_length=1)
    bootstrap_envelope: BootstrapSelfEnvelope | None = None


class RegisterDeviceResponse(BaseModel):
    account_id: str
    device: DeviceRecord
    current_epoch: int
    device_set_version: int
    is_bootstrap: bool


class CreatePairingRequest(BaseModel):
    recipient_device_id: str
    challenge_hash: str = Field(..., min_length=64, max_length=64)
    ttl_seconds: int = Field(default=300, ge=30, le=600)


class CreatePairingResponse(BaseModel):
    pairing_id: str
    account_id: str
    recipient: str
    challenge_hash: str
    expires_at: datetime
    current_epoch: int
    device_set_version: int


class ConfirmPairingBox(BaseModel):
    epoch: int = Field(..., ge=1)
    wrapped_key_b64: str = Field(..., min_length=1)
    signature_b64: str = Field(..., min_length=1)


class ConfirmPairingRequest(BaseModel):
    pairing_id: str
    challenge_b64: str = Field(..., min_length=1)
    expected_epoch: int = Field(..., ge=1)
    expected_set: int = Field(..., ge=1)
    boxes: list[ConfirmPairingBox] = Field(..., min_length=1)


class ConfirmPairingResponse(BaseModel):
    pairing_id: str
    recipient: str
    state: DeviceState
    device_set_version: int
    envelopes_stored: int


class DeviceListResponse(BaseModel):
    account_id: str
    current_epoch: int
    device_set_version: int
    devices: list[DeviceRecord]


class EnvelopeListResponse(BaseModel):
    account_id: str
    device_id: str
    current_epoch: int
    envelopes: list[EnvelopeRecord]


SyncChangeOutcome = Literal["applied", "conflict"]
SyncChangeKind = Literal["put", "delete"]


class SubmitChangeRequest(BaseModel):
    op_id: str
    profile_id: str
    base_rev: int = Field(..., ge=0)
    kind: SyncChangeKind
    epoch: int = Field(..., ge=1)
    wire_version: int = Field(default=1, ge=1, le=1)
    nonce_b64: str = Field(..., min_length=1)
    ciphertext_b64: str = Field(..., min_length=1)
    resolve_ops: list[str] = Field(default_factory=list)


class SyncChangeRecord(BaseModel):
    account_id: str
    cursor_no: int
    op_id: str
    profile_id: str
    device_id: str
    base_rev: int
    head_rev: int
    outcome: SyncChangeOutcome
    kind: SyncChangeKind
    epoch: int
    wire_version: int
    nonce_b64: str
    ciphertext_b64: str
    resolved_ops: list[str] = Field(default_factory=list)
    received_at: datetime


class SubmitChangeResponse(BaseModel):
    change: SyncChangeRecord
    idempotent_replay: bool = False


class PullChangesResponse(BaseModel):
    account_id: str
    current_epoch: int
    last_cursor: int
    after_cursor: int
    events: list[SyncChangeRecord]
    has_more: bool


class RevokeEnvelopeBox(BaseModel):
    recipient: str
    wrapped_key_b64: str = Field(..., min_length=1)
    signature_b64: str = Field(..., min_length=1)


class RevokeDeviceRequest(BaseModel):
    expected_epoch: int = Field(..., ge=1)
    expected_set: int = Field(..., ge=1)
    boxes: list[RevokeEnvelopeBox] = Field(..., min_length=1)
    recipient_set_digest: str | None = None
    transcript_signature_b64: str | None = None


class RevokeDeviceResponse(BaseModel):
    account_id: str
    revoked_device_id: str
    state: DeviceState
    revoked_at: datetime
    current_epoch: int
    device_set_version: int
    envelopes_stored: int


class OpReceiptResponse(BaseModel):
    found: bool
    change: SyncChangeRecord | None = None
    current_epoch: int


class AdminDeviceMetadata(BaseModel):
    """Non-secret device metadata exposed via admin.device_summary."""

    device_id: str
    state: DeviceState
    added_at: datetime
    revoked_at: datetime | None = None


class AdminDeviceSummaryResult(BaseModel):
    """Result of querying admin.device_summary for an OIDC identity."""

    account_id: str | None = None
    items: list[AdminDeviceMetadata] = Field(default_factory=list)
