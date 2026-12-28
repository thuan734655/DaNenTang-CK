"""FastAPI application entrypoint wiring identity, admin routes, and mobile auth guard."""

import logging
import os
import time
import uuid
from pathlib import Path

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse

from backend.admin import admin_router
from backend.admin.users import AdminOperationTracker
from backend.catalog.router import router as catalog_router
from backend.knowledge.release import KnowledgeReleaseSigner
from backend.knowledge.router import public_router as knowledge_public_router, router as dataset_router
from backend.knowledge.store import InMemoryDatasetStore, LocalObjects, PostgresDatasetStore
from backend.identity.audit import AuditLogger, InMemoryAuditLogger, PostgresAuditLogger
from backend.identity.config import IdentitySettings
from backend.identity.guards import require_mobile_bearer
from backend.identity.keycloak_admin import (
    InMemoryKeycloakAdminClient,
    KeycloakAdminClient,
    KeycloakAdminRestClient,
)
from backend.identity.log_sanitizer import SecretRedactingFilter, build_safe_request_log
from backend.identity.models import ApiError, AuthenticatedActor
from backend.identity.oidc import (
    AccountStatusChecker,
    InMemoryAccountStatusChecker,
    KeycloakAccountStatusChecker,
    OidcTokenVerifier,
)
from backend.identity.session import SessionStore
from backend.sync import InMemorySyncStore, PostgresSyncStore, SyncStore, sync_router


def _database_secrets(dsn: str | None) -> tuple[str, ...]:
    """Protect the whole DSN and the decoded password for both URI and libpq formats."""
    if not dsn:
        return ()

    from psycopg2 import ProgrammingError
    from psycopg2.extensions import parse_dsn

    try:
        return dsn, parse_dsn(dsn).get("password", "")
    except ProgrammingError:
        # Keep a misconfigured DSN out of logs even if libpq cannot parse it.
        return (dsn,)


def create_app(
    settings: IdentitySettings | None = None,
    audit_logger: AuditLogger | None = None,
    account_status: AccountStatusChecker | None = None,
    sync_store: SyncStore | None = None,
    keycloak_admin: KeycloakAdminClient | None = None,
    dataset_store=None,
) -> FastAPI:
    """Create and configure the NutriGuard AI FastAPI application."""
    cfg = settings or IdentitySettings()
    resolved_status = account_status or (
        KeycloakAccountStatusChecker(cfg)
        if cfg.keycloak_service_client_secret
        else InMemoryAccountStatusChecker()
    )
    resolved_audit = audit_logger or (
        PostgresAuditLogger(cfg.database_dsn) if cfg.database_dsn else InMemoryAuditLogger()
    )
    resolved_sync_store = sync_store or (
        PostgresSyncStore(cfg.database_dsn) if cfg.database_dsn else InMemorySyncStore()
    )
    resolved_kc_admin = keycloak_admin or (
        KeycloakAdminRestClient(cfg)
        if cfg.keycloak_service_client_secret
        else InMemoryKeycloakAdminClient(
            issuer=cfg.oidc_issuer,
            account_status=(
                resolved_status if isinstance(resolved_status, InMemoryAccountStatusChecker) else None
            ),
        )
    )

    app = FastAPI(title="NutriGuard AI API", version="0.1.0")
    app.state.identity_settings = cfg
    app.state.session_store = SessionStore(ttl_seconds=cfg.session_ttl_seconds)
    app.state.account_status = resolved_status
    app.state.audit_logger = resolved_audit
    app.state.token_verifier = OidcTokenVerifier(cfg, account_status=resolved_status)
    app.state.sync_store = resolved_sync_store
    app.state.keycloak_admin = resolved_kc_admin
    app.state.admin_op_tracker = AdminOperationTracker()
    app.state.device_auth_nonces = {}
    app.state.dataset_store = dataset_store or (
        PostgresDatasetStore(cfg.database_dsn, LocalObjects(Path(cfg.dataset_object_root)))
        if cfg.database_dsn else InMemoryDatasetStore(resolved_audit)
    )
    app.state.knowledge_objects = LocalObjects(Path(cfg.dataset_object_root))
    app.state.knowledge_signer = KnowledgeReleaseSigner.from_env()

    api_logger = logging.getLogger("nutriguard.api")
    for existing_filter in list(api_logger.filters):
        if isinstance(existing_filter, SecretRedactingFilter):
            api_logger.removeFilter(existing_filter)
    api_logger.addFilter(
        SecretRedactingFilter(
            secrets=(
                *_database_secrets(cfg.database_dsn),
                cfg.admin_client_secret,
                cfg.keycloak_service_client_secret or "",
                cfg.dev_hs256_secret or "",
                os.environ.get("LLM_API_KEY", ""),
                os.environ.get("KB_SIGNING_PRIVATE_KEY_B64", ""),
            )
        )
    )

    @app.middleware("http")
    async def attach_request_id(request: Request, call_next):
        started = time.perf_counter()
        raw_req_id = request.headers.get("X-Request-Id")
        raw_idem_key = (request.headers.get("Idempotency-Key") or "").strip()
        explicit_req_id = False
        req_id = ""
        if raw_req_id:
            try:
                req_id = str(uuid.UUID(raw_req_id))
                explicit_req_id = True
            except ValueError:
                req_id = ""
        if not req_id and raw_idem_key:
            try:
                req_id = str(uuid.UUID(raw_idem_key))
            except ValueError:
                req_id = str(uuid.uuid4())
        if not req_id:
            req_id = str(uuid.uuid4())

        request.state.request_id = req_id
        request.state.error_reason_code = None
        if raw_idem_key:
            request.state.idempotency_key = f"idem:{raw_idem_key}"
        elif explicit_req_id:
            request.state.idempotency_key = f"req:{req_id}"
        else:
            request.state.idempotency_key = None

        status_code = 500
        try:
            response = await call_next(request)
            response.headers["X-Request-Id"] = req_id
            if request.url.path.startswith("/v1/admin/"):
                response.headers["Cache-Control"] = "no-store"
            status_code = response.status_code
            return response
        finally:
            safe_log = build_safe_request_log(
                request_id=req_id,
                method=request.method,
                path=request.url.path,
                status_code=status_code,
                latency_ms=(time.perf_counter() - started) * 1000.0,
                app_version=app.version,
                reason_code=request.state.error_reason_code,
            )
            api_logger.info("api_request %s", safe_log)

    @app.exception_handler(ApiError)
    async def handle_api_error(request: Request, exc: ApiError) -> JSONResponse:
        request.state.error_reason_code = exc.reason_code or exc.code.value
        content: dict[str, object] = {"code": exc.code.value, "message": exc.message}
        if exc.reason_code:
            content["reason_code"] = exc.reason_code
        return JSONResponse(
            status_code=exc.status_code,
            content=content,
            headers={"X-Request-Id": str(getattr(request.state, "request_id", ""))},
        )

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/v1/mobile/auth/me")
    def mobile_me(actor: AuthenticatedActor = Depends(require_mobile_bearer)) -> dict[str, object]:
        return {
            "actor_id": actor.actor_id,
            "username": actor.username,
            "issuer": actor.issuer,
            "subject": actor.subject,
            "roles": actor.roles,
        }

    app.include_router(admin_router)
    app.include_router(catalog_router)
    app.include_router(dataset_router)
    app.include_router(knowledge_public_router)
    app.include_router(sync_router)
    return app


app = create_app()
