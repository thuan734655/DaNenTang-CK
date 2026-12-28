"""KB-01 dataset administration, protected by the existing staff session and CSRF."""
from contextlib import contextmanager
from uuid import UUID
import psycopg2

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel

from backend.identity.guards import get_request_id, require_csrf, require_roles
from backend.identity.models import AdminRole, ApiError, ApiErrorCode, SessionRecord
from .bundle import ADAPTER_VERSION, DATASET_KEY, MAX_BYTES
from .openfoodfacts_live import lookup_openfoodfacts_live
from .profile_assist import ProfileAssistRequest, ProfileAssistResponse, run_profile_assist

router = APIRouter(prefix="/v1/admin", tags=["datasets"])
public_router = APIRouter(prefix="/v1/knowledge", tags=["knowledge-releases"])
READ_ROLES = (AdminRole.SYSTEM_ADMIN, AdminRole.DATASET_EDITOR, AdminRole.KNOWLEDGE_REVIEWER,
              AdminRole.CLINICAL_REVIEWER, AdminRole.RELEASE_PUBLISHER)
WRITE_ROLES = (AdminRole.SYSTEM_ADMIN, AdminRole.DATASET_EDITOR)


def _rag_settings():
    from .rag import RagSettings

    return RagSettings(_env_file=".env")


def _rag_worker(request: Request):
    from .worker import RagWorker

    dsn = request.app.state.identity_settings.database_dsn
    if not dsn:
        raise ApiError(503, ApiErrorCode.SERVICE_UNAVAILABLE, "Cần cấu hình PostgreSQL.", "postgres_required")
    return RagWorker(dsn, _rag_settings())


@contextmanager
def _rag_conn(request: Request):
    from .worker import RagWorker
    from .rag import RagSettings
    dsn = request.app.state.identity_settings.database_dsn
    if not dsn:
        raise ApiError(503, ApiErrorCode.SERVICE_UNAVAILABLE, 'Cần cấu hình PostgreSQL.', 'postgres_required')
    try:
        with RagWorker(dsn, RagSettings()).connection() as conn:
            yield conn
    except psycopg2.OperationalError as exc:
        raise ApiError(503, ApiErrorCode.SERVICE_UNAVAILABLE, 'Không kết nối được PostgreSQL.', 'postgres_unavailable') from exc


class CreateRagJobPayload(BaseModel):
    rule_id: int
    query: str = ""
    run_now: bool = True


def _fetch_job_summary(cur, job_id: int) -> dict:
    cur.execute(
        """SELECT job_id, rule_id, host_alias, model, prompt_version, state, attempts, error_code, queued_at
           FROM kb.job WHERE job_id=%s""",
        (job_id,),
    )
    row = cur.fetchone()
    if row is None:
        raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy job.", "job_not_found")
    result = dict(zip([c[0] for c in cur.description], row))
    cur.execute("SELECT content, content_hash, created_at FROM kb.explanation WHERE job_id=%s", (job_id,))
    exp = cur.fetchone()
    result["explanation"] = None if not exp else {"content": exp[0], "content_hash": exp[1], "created_at": exp[2]}
    return result


@router.get('/rag/jobs')
def rag_jobs(request: Request, limit: int = Query(25, ge=1, le=100),
             session: SessionRecord = Depends(require_roles(*READ_ROLES, action='rag.list_jobs', resource_type='rag_job'))):
    with _rag_conn(request) as conn, conn.cursor() as cur:
        cur.execute('''SELECT job_id,rule_id,host_alias,model,prompt_version,state,attempts,error_code,queued_at
                       FROM kb.job ORDER BY job_id DESC LIMIT %s''', (limit,))
        keys = [c[0] for c in cur.description]
        return {'items': [dict(zip(keys, row)) for row in cur.fetchall()]}


@router.post('/rag/jobs')
def create_rag_job(
    payload: CreateRagJobPayload,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(AdminRole.SYSTEM_ADMIN, AdminRole.KNOWLEDGE_REVIEWER, action='rag.create_job', resource_type='rag_job')
    ),
):
    from .rag import RagError, has_configured_api_key

    worker = _rag_worker(request)
    if payload.run_now and not has_configured_api_key(worker.settings):
        raise ApiError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "Chưa cấu hình LLM_API_KEY trong file .env. Hãy thay sk-your-api-key bằng khóa API thật của bạn.",
            "llm_api_key_missing",
        )
    try:
        effective_query = payload.query.strip()
        if not effective_query:
            with worker.connection() as conn, conn.cursor() as cur:
                cur.execute(
                    """SELECT COALESCE(NULLIF(normalized_text, ''), body->>'label_vi', topic)
                       FROM kb.current_item WHERE item_id=%s AND kind='rule'""",
                    (payload.rule_id,),
                )
                rule_row = cur.fetchone()
                if not rule_row:
                    raise ApiError(404, ApiErrorCode.NOT_FOUND, "Quy tắc chưa được duyệt hoặc không tồn tại.", "rule_not_approved")
                effective_query = rule_row[0] or ""
        try:
            job_id = worker.enqueue(payload.rule_id, effective_query)
        except RagError as exc:
            if exc.code == "rule_not_approved":
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Quy tắc chưa được duyệt hoặc không tồn tại.", exc.code) from exc
            raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, f"Không thể tạo tiến trình AI ({exc.code}).", exc.code) from exc

        if payload.run_now:
            worker.run_job(job_id)

        with worker.connection() as conn, conn.cursor() as cur:
            cur.execute(
                """INSERT INTO admin.audit_event(request_id,actor_issuer,actor_subject,action,
                    resource_type,resource_id,outcome,reason_code)
                    VALUES(%s,%s,%s,'rag.create_job','rag_job',%s,'succeeded',%s)""",
                (
                    get_request_id(request),
                    session.actor.issuer,
                    session.actor.subject,
                    str(job_id),
                    "job_executed" if payload.run_now else "job_queued",
                ),
            )
            return _fetch_job_summary(cur, job_id)
    except psycopg2.errors.InsufficientPrivilege as exc:
        raise ApiError(
            503,
            ApiErrorCode.SERVICE_UNAVAILABLE,
            "Thiếu quyền ghi bảng RAG cho role ng_app. Hãy chạy .\\.local\\backend.ps1 -Mode seed-rag.",
            "rag_db_privilege_missing",
        ) from exc
    except psycopg2.OperationalError as exc:
        raise ApiError(503, ApiErrorCode.SERVICE_UNAVAILABLE, "Không kết nối được PostgreSQL.", "postgres_unavailable") from exc


@router.post('/rag/jobs/{job_id}/run')
def run_rag_job(
    job_id: int,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(AdminRole.SYSTEM_ADMIN, AdminRole.KNOWLEDGE_REVIEWER, action='rag.run_job', resource_type='rag_job')
    ),
):
    from .rag import has_configured_api_key

    worker = _rag_worker(request)
    if not has_configured_api_key(worker.settings):
        raise ApiError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "Chưa cấu hình LLM_API_KEY trong file .env. Hãy thay sk-your-api-key bằng khóa API thật của bạn.",
            "llm_api_key_missing",
        )
    try:
        with worker.connection() as conn, conn.cursor() as cur:
            cur.execute("SELECT state FROM kb.job WHERE job_id=%s", (job_id,))
            row = cur.fetchone()
            if not row:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy job.", "job_not_found")
            if row[0] not in ("queued", "running"):
                raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Chỉ chạy được tiến trình đang chờ xử lý.", "job_not_queued")

        worker.run_job(job_id)

        with worker.connection() as conn, conn.cursor() as cur:
            cur.execute(
                """INSERT INTO admin.audit_event(request_id,actor_issuer,actor_subject,action,
                    resource_type,resource_id,outcome,reason_code)
                    VALUES(%s,%s,%s,'rag.run_job','rag_job',%s,'succeeded','job_executed')""",
                (get_request_id(request), session.actor.issuer, session.actor.subject, str(job_id)),
            )
            return _fetch_job_summary(cur, job_id)
    except psycopg2.errors.InsufficientPrivilege as exc:
        raise ApiError(
            503,
            ApiErrorCode.SERVICE_UNAVAILABLE,
            "Thiếu quyền ghi bảng RAG cho role ng_app. Hãy chạy .\\.local\\backend.ps1 -Mode seed-rag.",
            "rag_db_privilege_missing",
        ) from exc
    except psycopg2.OperationalError as exc:
        raise ApiError(503, ApiErrorCode.SERVICE_UNAVAILABLE, "Không kết nối được PostgreSQL.", "postgres_unavailable") from exc


@router.post('/rag/jobs/{job_id}/retry')
def retry_rag(job_id: int, request: Request, _csrf: SessionRecord = Depends(require_csrf),
              session: SessionRecord = Depends(require_roles(AdminRole.SYSTEM_ADMIN, AdminRole.KNOWLEDGE_REVIEWER,
                  action='rag.retry_job', resource_type='rag_job'))):
    with _rag_conn(request) as conn, conn.cursor() as cur:
        cur.execute('SELECT state FROM kb.job WHERE job_id=%s FOR UPDATE', (job_id,))
        if not cur.fetchone():
            raise ApiError(404, ApiErrorCode.NOT_FOUND, 'Không tìm thấy job.', 'job_not_found')
        cur.execute("""UPDATE kb.job SET state='queued',attempts=0,error_code=NULL
          WHERE job_id=%s AND state='failed' AND error_code IN
          ('host_timeout','host_network','host_unavailable','attempts_exhausted') RETURNING job_id""", (job_id,))
        if not cur.fetchone():
            raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, 'Job không thể thử lại.', 'job_not_retryable')
        cur.execute("""INSERT INTO admin.audit_event(request_id,actor_issuer,actor_subject,action,
            resource_type,resource_id,outcome,reason_code)
            VALUES(%s,%s,%s,'rag.retry_job','rag_job',%s,'succeeded','retry_queued')""",
            (get_request_id(request), session.actor.issuer, session.actor.subject, str(job_id)))
    return {'job_id': job_id, 'state': 'queued'}


@router.get('/rag/jobs/{job_id}')
def rag_job_detail(job_id: int, request: Request,
    session: SessionRecord = Depends(require_roles(*READ_ROLES, action='rag.read_job', resource_type='rag_job'))):
    with _rag_conn(request) as conn, conn.cursor() as cur:
        # One repeatable snapshot: status, context and draft cannot come from different commits.
        cur.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        cur.execute('''SELECT job_id,rule_id,host_alias,model,prompt_version,state,attempts,error_code,queued_at,
            lease_until FROM kb.job WHERE job_id=%s''', (job_id,))
        row = cur.fetchone()
        if row is None:
            raise ApiError(404, ApiErrorCode.NOT_FOUND, 'Không tìm thấy job.', 'job_not_found')
        result = dict(zip([c[0] for c in cur.description], row))
        cur.execute('''SELECT c.item_id,c.external_id,c.version,x.rank_no,c.body->>'text',c.sha256,
            EXISTS(SELECT FROM kb.current_item a WHERE a.item_id=c.item_id)
            FROM kb.context_chunk x JOIN kb.item c ON c.item_id=x.chunk_id
            WHERE x.job_id=%s ORDER BY x.rank_no''', (job_id,))
        result['context_chunks'] = [dict(zip(('chunk_id','external_id','version','rank_no','text','sha256','currently_eligible'), r)) for r in cur.fetchall()]
        cur.execute('SELECT content,content_hash,created_at FROM kb.explanation WHERE job_id=%s', (job_id,))
        explanation = cur.fetchone()
        cur.execute('''SELECT c.item_id,c.external_id,c.version FROM kb.explanation_citation e
            JOIN kb.item c ON c.item_id=e.chunk_id WHERE e.job_id=%s ORDER BY c.item_id''', (job_id,))
        result['citations'] = [dict(zip(('chunk_id','external_id','version'), r)) for r in cur.fetchall()]
        result['explanation'] = None if not explanation else {'explanation': explanation[0],
            'source_ids': [c['external_id'] for c in result['citations']], 'content_hash': explanation[1],
            'created_at': explanation[2]}
        result['retryable'] = result['state']=='failed' and result['error_code'] in {
            'host_timeout','host_network','host_unavailable','attempts_exhausted'}
        return result


def read_guard(action):
    return require_roles(*READ_ROLES, action="dataset." + action, resource_type="dataset")


def write_guard(action):
    return require_roles(*WRITE_ROLES, action="dataset." + action, resource_type="dataset")


@router.get("/datasets")
def datasets(request: Request, _session: SessionRecord = Depends(read_guard("list"))):
    return {"items": [{"dataset_key": DATASET_KEY, "adapter_version": ADAPTER_VERSION,
                       "label": "Tri thức bệnh lý — gói nguồn tham chiếu", "content_type": "application/zip",
                       "max_bytes": MAX_BYTES, "release_eligible": False}],
            "storage_mode": "postgres" if request.app.state.identity_settings.database_dsn else "memory_dev"}


@router.get("/dataset-uploads")
def history(request: Request, cursor: int = Query(0, ge=0), limit: int = Query(25, ge=1, le=100),
            _session: SessionRecord = Depends(read_guard("history"))):
    items = request.app.state.dataset_store.history(cursor, limit + 1)
    return {"items": items[:limit], "next_cursor": cursor + limit if len(items) > limit else None}


@router.post("/dataset-uploads", status_code=201)
async def upload(request: Request, dataset_key: str,
                 _csrf: SessionRecord = Depends(require_csrf),
                 session: SessionRecord = Depends(write_guard("upload"))):
    if dataset_key != DATASET_KEY:
        raise HTTPException(422, detail={"code": "adapter_not_allowed"})
    if request.headers.get("content-type", "").split(";")[0] != "application/zip":
        raise HTTPException(415, detail={"code": "unsupported_media_type"})
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > MAX_BYTES:
            raise HTTPException(413, detail={"code": "upload_size_limit"})
    if not body or body[:4] != b"PK\x03\x04":
        raise HTTPException(422, detail={"code": "invalid_zip"})
    return request.app.state.dataset_store.upload(bytes(body), session.actor, get_request_id(request))


@router.get("/dataset-uploads/{upload_id}")
def detail(upload_id: UUID, request: Request, _session: SessionRecord = Depends(read_guard("read"))):
    return request.app.state.dataset_store.get(str(upload_id))


@router.get("/dataset-uploads/{upload_id}/report")
def report(upload_id: UUID, request: Request, _session: SessionRecord = Depends(read_guard("report"))):
    from .bundle import canonical
    record = request.app.state.dataset_store.get(str(upload_id))
    return Response(canonical(record["report"]), media_type="application/json",
                    headers={"Content-Disposition": 'attachment; filename="dataset-report.json"'})


@router.post("/dataset-uploads/{upload_id}/validate")
def validate(upload_id: UUID, request: Request, _csrf: SessionRecord = Depends(require_csrf),
             session: SessionRecord = Depends(write_guard("validate"))):
    return request.app.state.dataset_store.validate(str(upload_id), session.actor, get_request_id(request))


@router.post("/dataset-uploads/{upload_id}/import")
def import_dataset(upload_id: UUID, request: Request, _csrf: SessionRecord = Depends(require_csrf),
                   session: SessionRecord = Depends(write_guard("import"))):
    return request.app.state.dataset_store.import_upload(str(upload_id), session.actor, get_request_id(request))


class ReviewDecisionPayload(BaseModel):
    verdict: str
    expected_digest: str
    reason: str


def _review_store(request: Request):
    from .review import PostgresKnowledgeReviewStore

    dsn = request.app.state.identity_settings.database_dsn
    if not dsn:
        raise ApiError(503, ApiErrorCode.EXTERNAL_UNAVAILABLE, "Cần cấu hình PostgreSQL cho KB-04.", "postgres_required")
    return PostgresKnowledgeReviewStore(dsn)


@router.get("/knowledge/items")
def list_knowledge_items(
    request: Request,
    kind: str | None = None,
    topic: str | None = None,
    status: str | None = None,
    channel: str | None = None,
    cursor: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    _session: SessionRecord = Depends(require_roles(*READ_ROLES, action="knowledge.list", resource_type="knowledge_item")),
):
    return _review_store(request).list_items(kind=kind, topic=topic, status=status, channel=channel, offset=cursor, limit=limit)


@router.get("/knowledge/items/{item_id}")
def get_knowledge_item(
    item_id: int,
    request: Request,
    _session: SessionRecord = Depends(require_roles(*READ_ROLES, action="knowledge.read", resource_type="knowledge_item")),
):
    return _review_store(request).get_item(item_id)


@router.post("/knowledge/items/{item_id}/review")
def review_knowledge_item(
    item_id: int,
    payload: ReviewDecisionPayload,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.SYSTEM_ADMIN,
            AdminRole.KNOWLEDGE_REVIEWER,
            AdminRole.CLINICAL_REVIEWER,
            action="knowledge.review",
            resource_type="knowledge_item",
        )
    ),
):
    return _review_store(request).review_item(
        item_id, payload.verdict, payload.expected_digest, payload.reason, session, get_request_id(request)
    )


@router.get("/knowledge/explanations")
def list_knowledge_explanations(
    request: Request,
    _session: SessionRecord = Depends(require_roles(*READ_ROLES, action="knowledge.list_explanations", resource_type="knowledge_item")),
):
    return _review_store(request).list_explanations()


@router.post("/knowledge/explanations/{job_id}/review")
def review_knowledge_explanation(
    job_id: int,
    payload: ReviewDecisionPayload,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.SYSTEM_ADMIN,
            AdminRole.KNOWLEDGE_REVIEWER,
            action="knowledge.review_explanation",
            resource_type="knowledge_item",
        )
    ),
):
    return _review_store(request).review_explanation(
        job_id, payload.verdict, payload.expected_digest, payload.reason, session, get_request_id(request)
    )


@router.get("/knowledge/sources")
def list_knowledge_sources(
    request: Request,
    cursor: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=100),
    _session: SessionRecord = Depends(require_roles(*READ_ROLES, action="knowledge.list_sources", resource_type="knowledge_item")),
):
    return _review_store(request).list_sources(offset=cursor, limit=limit)


@router.get("/knowledge/eligible")
def list_eligible_knowledge(
    request: Request,
    _session: SessionRecord = Depends(require_roles(*READ_ROLES, action="knowledge.eligible", resource_type="knowledge_item")),
):
    return _review_store(request).list_eligible_for_release()


class PublishReleasePayload(BaseModel):
    item_ids: list[int]
    explanation_job_ids: list[int] = []
    reason: str
    effective_at: str | None = None


class WithdrawReleasePayload(BaseModel):
    reason: str


def _release_store(request: Request):
    from pathlib import Path
    from .release import KnowledgeReleaseSigner, PostgresKnowledgeReleaseStore
    from .store import LocalObjects

    cfg = request.app.state.identity_settings
    dsn = cfg.database_dsn
    if not dsn:
        raise ApiError(503, ApiErrorCode.SERVICE_UNAVAILABLE, "Cần cấu hình PostgreSQL cho KB-05.", "postgres_required")
    objects = getattr(request.app.state, "knowledge_objects", None) or LocalObjects(Path(cfg.dataset_object_root))
    signer = getattr(request.app.state, "knowledge_signer", None) or KnowledgeReleaseSigner.from_env()
    return PostgresKnowledgeReleaseStore(dsn, objects, signer)


@router.get("/knowledge/releases")
def list_knowledge_releases(
    request: Request,
    _session: SessionRecord = Depends(require_roles(*READ_ROLES, action="knowledge.list_releases", resource_type="release")),
):
    return _release_store(request).list_releases()


@router.get("/knowledge/releases/{release_no}")
def release_detail(
    release_no: int, request: Request,
    _session: SessionRecord = Depends(require_roles(*READ_ROLES, action="knowledge.release_detail", resource_type="release")),
):
    return _release_store(request).release_detail(release_no)


@router.post("/knowledge/releases", status_code=201)
def publish_knowledge_release(
    payload: PublishReleasePayload,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.SYSTEM_ADMIN,
            AdminRole.RELEASE_PUBLISHER,
            action="knowledge.release_publish",
            resource_type="release",
        )
    ),
):
    return _release_store(request).publish_release(
        payload.item_ids,
        payload.explanation_job_ids,
        payload.reason,
        session,
        get_request_id(request),
        payload.effective_at,
    )


@router.post("/knowledge/releases/{release_no}/withdraw")
def withdraw_knowledge_release(
    release_no: int,
    payload: WithdrawReleasePayload,
    request: Request,
    _csrf: SessionRecord = Depends(require_csrf),
    session: SessionRecord = Depends(
        require_roles(
            AdminRole.SYSTEM_ADMIN,
            AdminRole.RELEASE_PUBLISHER,
            action="knowledge.release_withdraw",
            resource_type="release",
        )
    ),
):
    return _release_store(request).withdraw_release(release_no, payload.reason, session, get_request_id(request))


@public_router.get("/releases/current")
def public_current_release(request: Request):
    return _release_store(request).get_current_release()


@public_router.get("/releases/{release_no}")
def public_release_status(release_no: int, request: Request):
    return _release_store(request).get_release_status(release_no)


@public_router.get("/releases/{release_no}/package.bin")
def public_release_package(release_no: int, request: Request):
    data = _release_store(request).get_release_package_bytes(release_no)
    return Response(data, media_type="application/octet-stream")


@public_router.post("/profile-assist", response_model=ProfileAssistResponse)
def public_profile_assist(payload: ProfileAssistRequest, request: Request):
    dsn = request.app.state.identity_settings.database_dsn
    return run_profile_assist(payload, dsn=dsn)


@public_router.get("/catalog-fallback/by-code/{gtin14}")
def public_catalog_fallback_by_code(gtin14: str, market: str = "VN"):
    from datetime import datetime, timezone
    from backend.catalog.models import Lookup

    off_result = lookup_openfoodfacts_live(gtin14, market)
    if off_result is not None:
        data = off_result.model_dump(mode="json")
        img_ev = next((ev for ev in off_result.evidence if ev.field_scope == "image_url" and ev.url), None)
        if img_ev and isinstance(data.get("product"), dict):
            data["product"]["image_url"] = img_ev.url
        return data
    return Lookup(
        status="not_found",
        market=market,
        gtin14=gtin14,
        verify_until=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    )
