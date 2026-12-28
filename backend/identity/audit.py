"""Technical audit logging matching admin.audit_event in 005_web_admin.sql."""

from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timezone
import re
from typing import Protocol
import uuid

from .models import AuditOutcome, ResourceType

_ACTION_RE = re.compile(r"^[a-z][a-z0-9_]+[.][a-z][a-z0-9_]+$")
_REASON_RE = re.compile(r"^[a-z][a-z0-9_]*$")


@dataclass(frozen=True, slots=True)
class AuditEventRecord:
    """Immutable audit record matching columns of admin.audit_event."""

    request_id: str
    actor_issuer: str
    actor_subject: str
    action: str
    resource_type: ResourceType
    resource_id: str
    outcome: AuditOutcome
    reason_code: str
    occurred_at: datetime


class AuditLogger(Protocol):
    """Protocol for persisting technical audit events."""

    def record(
        self,
        *,
        request_id: str,
        actor_issuer: str,
        actor_subject: str,
        action: str,
        resource_type: ResourceType,
        resource_id: str,
        outcome: AuditOutcome,
        reason_code: str,
    ) -> AuditEventRecord: ...

    def list_events(self, limit: int = 100, *, offset=0, actor=None, action=None,
                    resource=None, outcome=None, start=None, end=None) -> list[AuditEventRecord]: ...


def _validate_event_fields(action: str, reason_code: str, request_id: str) -> str:
    if not _ACTION_RE.match(action):
        raise ValueError(f"Invalid audit action format: {action}")
    if not _REASON_RE.match(reason_code):
        raise ValueError(f"Invalid audit reason_code format: {reason_code}")
    return str(uuid.UUID(request_id))


class InMemoryAuditLogger:
    """In-memory append-only audit logger for unit and integration tests."""

    def __init__(self) -> None:
        self._events: list[AuditEventRecord] = []

    def record(
        self,
        *,
        request_id: str,
        actor_issuer: str,
        actor_subject: str,
        action: str,
        resource_type: ResourceType,
        resource_id: str,
        outcome: AuditOutcome,
        reason_code: str,
    ) -> AuditEventRecord:
        normalized_req_id = _validate_event_fields(action, reason_code, request_id)
        event = AuditEventRecord(
            request_id=normalized_req_id,
            actor_issuer=actor_issuer[:512] or "anonymous",
            actor_subject=actor_subject[:255] or "anonymous",
            action=action,
            resource_type=resource_type,
            resource_id=(resource_id or "none")[:255],
            outcome=outcome,
            reason_code=reason_code,
            occurred_at=datetime.now(timezone.utc),
        )
        self._events.append(event)
        return event

    def list_events(self, limit: int = 100, *, offset=0, actor=None, action=None,
                    resource=None, outcome=None, start=None, end=None) -> list[AuditEventRecord]:
        matches = [e for e in reversed(self._events)
                   if (not actor or actor.lower() in e.actor_subject.lower())
                   and (not action or action.lower() in e.action.lower())
                   and (not resource or resource.lower() in (e.resource_type+"/"+e.resource_id).lower())
                   and (not outcome or outcome == e.outcome)
                   and (not start or e.occurred_at >= start)
                   and (not end or e.occurred_at < end)]
        # Stable sort preserves reverse insertion order for simultaneous events.
        matches.sort(key=lambda event: event.occurred_at, reverse=True)
        return matches[offset:offset+limit]


class PostgresAuditLogger:
    """PostgreSQL audit logger writing directly to admin.audit_event."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def record(
        self,
        *,
        request_id: str,
        actor_issuer: str,
        actor_subject: str,
        action: str,
        resource_type: ResourceType,
        resource_id: str,
        outcome: AuditOutcome,
        reason_code: str,
    ) -> AuditEventRecord:
        import psycopg2

        normalized_req_id = _validate_event_fields(action, reason_code, request_id)
        now = datetime.now(timezone.utc)
        with closing(psycopg2.connect(self._dsn, connect_timeout=5)) as conn, conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO admin.audit_event (
                        request_id, actor_issuer, actor_subject, action,
                        resource_type, resource_id, outcome, reason_code, occurred_at
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        normalized_req_id,
                        actor_issuer[:512] or "anonymous",
                        actor_subject[:255] or "anonymous",
                        action,
                        resource_type,
                        (resource_id or "none")[:255],
                        outcome,
                        reason_code,
                        now,
                    ),
                )
        return AuditEventRecord(
            request_id=normalized_req_id,
            actor_issuer=actor_issuer[:512] or "anonymous",
            actor_subject=actor_subject[:255] or "anonymous",
            action=action,
            resource_type=resource_type,
            resource_id=(resource_id or "none")[:255],
            outcome=outcome,
            reason_code=reason_code,
            occurred_at=now,
        )

    def list_events(self, limit: int = 100, *, offset=0, actor=None, action=None,
                    resource=None, outcome=None, start=None, end=None) -> list[AuditEventRecord]:
        import psycopg2

        with closing(psycopg2.connect(self._dsn, connect_timeout=5)) as conn, conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT request_id::text, actor_issuer, actor_subject, action,
                           resource_type, resource_id, outcome, reason_code, occurred_at
                    FROM admin.audit_event
                    WHERE strpos(lower(actor_subject), lower(%s)) > 0
                      AND strpos(lower(action), lower(%s)) > 0
                      AND strpos(lower(resource_type || '/' || resource_id), lower(%s)) > 0
                      AND outcome = coalesce(%s, outcome)
                      AND occurred_at >= coalesce(%s, '-infinity'::timestamptz)
                      AND occurred_at < coalesce(%s, 'infinity'::timestamptz)
                    ORDER BY occurred_at DESC, event_id DESC LIMIT %s OFFSET %s
                    """,
                    (actor or "", action or "", resource or "", outcome, start, end, limit, offset),
                )
                rows = cur.fetchall()
        return [
            AuditEventRecord(
                request_id=row[0],
                actor_issuer=row[1],
                actor_subject=row[2],
                action=row[3],
                resource_type=row[4],
                resource_id=row[5],
                outcome=row[6],
                reason_code=row[7],
                occurred_at=row[8],
            )
            for row in rows
        ]
