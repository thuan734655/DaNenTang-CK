"""Dashboard and technical event history. All scopes come from the verified session."""
from contextlib import closing, contextmanager
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request
from pydantic import AwareDatetime, BaseModel
import psycopg2
from psycopg2.extras import RealDictCursor

from backend.identity.audit import AuditEventRecord
from backend.identity.guards import require_roles
from backend.identity.models import AdminRole, ApiError, ApiErrorCode, AuditOutcome, SessionRecord

router = APIRouter()
SCOPES = {
    "catalog": {"catalog_editor", "catalog_reviewer"},
    "dataset": {"dataset_editor", "knowledge_reviewer", "clinical_reviewer"},
    "rag": {"knowledge_reviewer", "clinical_reviewer"},
    "release": {"release_publisher"},
    "recent": {"auditor"},
}


class Dashboard(BaseModel):
    catalog: dict[str, int] | None = None
    dataset: dict[str, int] | None = None
    release: dict[str, int | None] | None = None
    rag: dict[str, int] | None = None
    recent: list[AuditEventRecord] | None = None


@contextmanager
def handle_database_errors():
    try:
        yield
    except psycopg2.OperationalError as exc:
        raise ApiError(
            503, ApiErrorCode.EXTERNAL_UNAVAILABLE,
            "Không thể tải dữ liệu quản trị. Vui lòng thử lại.",
            reason_code="database_unavailable",
        ) from exc


def metrics(dsn, scopes):
    if not dsn:
        return {}
    data = {}
    with closing(psycopg2.connect(dsn, connect_timeout=5)) as conn:
        conn.set_session(readonly=True, isolation_level="REPEATABLE READ")
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            for group in ("catalog", "dataset", "rag", "release"):
                if group in scopes:
                    cur.execute(f"SELECT * FROM admin.{group}_counts")
                    data[group] = dict(cur.fetchone())
    return data


@router.get("/dashboard", response_model=Dashboard, response_model_exclude_unset=True)
def dashboard(request: Request, session: SessionRecord = Depends(
        require_roles(action="admin.read_dashboard", resource_type="audit"))):
    roles = set(session.actor.roles)
    scopes = {key for key, allowed in SCOPES.items() if "system_admin" in roles or allowed & roles}
    with handle_database_errors():
        data = metrics(request.app.state.identity_settings.database_dsn, scopes) if scopes - {"recent"} else {}
        if "recent" in scopes:
            data["recent"] = request.app.state.audit_logger.list_events(5)
    return data


class AuditPage(BaseModel):
    items: list[AuditEventRecord]
    has_more: bool


Text = Annotated[str | None, Query(max_length=255)]


@router.get("/audit")
def audit(request: Request, actor: Text = None, action: Text = None, resource: Text = None,
          outcome: AuditOutcome | None = None, start: AwareDatetime | None = None,
          end: AwareDatetime | None = None, page: int = Query(1, ge=1, le=100000),
          limit: int = Query(50, ge=1, le=200),
          session: SessionRecord = Depends(require_roles(
              AdminRole.AUDITOR, AdminRole.SYSTEM_ADMIN,
              action="audit.read_events", resource_type="audit"))) -> AuditPage:
    if start and end and start >= end:
        raise ApiError(
            422, ApiErrorCode.VALIDATION_ERROR, "Khoảng thời gian không hợp lệ.",
            reason_code="invalid_audit_range",
        )
    with handle_database_errors():
        events = request.app.state.audit_logger.list_events(
            limit+1, offset=(page-1)*limit, actor=actor, action=action, resource=resource,
            outcome=outcome, start=start, end=end)
    return AuditPage(items=events[:limit], has_more=len(events) > limit)
