"""Domain models and error contracts for NutriGuard AI identity."""

from datetime import datetime
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, Field


class AdminRole(StrEnum):
    """Staff roles defined in docs/WEB-ADMIN.md."""

    SYSTEM_ADMIN = "system_admin"
    CATALOG_EDITOR = "catalog_editor"
    CATALOG_REVIEWER = "catalog_reviewer"
    DATASET_EDITOR = "dataset_editor"
    KNOWLEDGE_REVIEWER = "knowledge_reviewer"
    CLINICAL_REVIEWER = "clinical_reviewer"
    RELEASE_PUBLISHER = "release_publisher"
    ACCOUNT_OPERATOR = "account_operator"
    AUDITOR = "auditor"


ADMIN_ROLES: frozenset[str] = frozenset(role.value for role in AdminRole)


class ApiErrorCode(StrEnum):
    """Standardized error codes aligned with docs/contracts/admin-me.sample.json."""

    UNAUTHENTICATED = "UNAUTHENTICATED"
    FORBIDDEN = "FORBIDDEN"
    VERSION_CONFLICT = "VERSION_CONFLICT"
    GONE = "GONE"
    VALIDATION_ERROR = "VALIDATION_ERROR"
    NOT_FOUND = "NOT_FOUND"
    EXTERNAL_TIMEOUT = "EXTERNAL_TIMEOUT"
    EXTERNAL_UNAVAILABLE = "EXTERNAL_UNAVAILABLE"
    SERVICE_UNAVAILABLE = "SERVICE_UNAVAILABLE"


class ApiError(Exception):
    """HTTP-mapped domain error carrying contract code and Vietnamese message."""

    def __init__(
        self,
        status_code: int,
        code: ApiErrorCode,
        message: str,
        reason_code: str = "access_denied",
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.reason_code = reason_code


class AuthenticatedActor(BaseModel):
    """Verified caller identity derived exclusively from server session or OIDC token."""

    actor_id: str
    username: str
    issuer: str
    subject: str
    roles: list[str] = Field(default_factory=list)
    audience: str
    auth_time: datetime | None = None
    issued_at: datetime | None = None


class SessionRecord(BaseModel):
    """Server-side Web Admin session record."""

    session_id: str
    csrf_token: str
    actor: AuthenticatedActor
    created_at: datetime
    expires_at: datetime
    reauthenticated_at: datetime | None = None
    consumed_reauth_digests: set[str] = Field(default_factory=set)
    revoked: bool = False


class AdminMeResponse(BaseModel):
    """Response schema matching docs/contracts/admin-me.sample.json."""

    actor_id: str
    username: str
    roles: list[str]
    reauthenticated_at: datetime | None
    session_expires_at: datetime


ResourceType = Literal[
    "product",
    "label",
    "dataset",
    "source",
    "knowledge_item",
    "release",
    "rag_job",
    "user",
    "device",
    "role",
    "audit",
]

AuditOutcome = Literal["accepted", "succeeded", "denied", "failed"]
