"""Versioned product authoring. Each write, audit entry and retry receipt commits together."""
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from decimal import Decimal
from hashlib import sha256
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request
import psycopg2
from psycopg2.extras import Json

from backend.catalog.adapters import normalize_text, write_label
from backend.identity.guards import get_request_id, require_csrf, require_roles
from backend.identity.models import SessionRecord
from .product_models import Draft, History, NewProduct, Page, Reason, Saved, Status, UNITS

from .product_validation import ProductRoute
from .product_models import Publication, Review, Withdrawal

router = APIRouter(tags=["admin-products"], route_class=ProductRoute)
Reader = Annotated[SessionRecord, Depends(require_roles(
    "catalog_editor", "catalog_reviewer", "system_admin", action="catalog.read_products", resource_type="product"))]
Editor = Annotated[SessionRecord, Depends(require_roles(
    "catalog_editor", "system_admin", action="catalog.write_products", resource_type="product"))]
writes = [Depends(require_csrf)]
Reviewer = Annotated[SessionRecord, Depends(require_roles(
    "catalog_reviewer", action="catalog.review_label", resource_type="label"))]


@contextmanager
def transaction(request):
    dsn = request.app.state.identity_settings.database_dsn
    if not dsn:
        raise HTTPException(503, "Chưa kết nối kho sản phẩm.")
    try:
        with closing(psycopg2.connect(dsn, connect_timeout=5)) as conn, conn, conn.cursor() as cur:
            yield cur
    except psycopg2.errors.UniqueViolation as exc:
        raise HTTPException(409, "Mã SKU hoặc phiên bản đã tồn tại.") from exc
    except psycopg2.OperationalError as exc:
        raise HTTPException(503, "Không kết nối được kho sản phẩm.") from exc


@router.get("/products")
def products(request: Request, session: Reader, q: str = Query("", max_length=160),
             market: str | None = Query(None, pattern="^[A-Z]{2}$"), status: Status | None = None,
             cursor: str = Query("", max_length=128), limit: int = Query(15, ge=1, le=100)) -> Page:
    term = normalize_text(q)
    with transaction(request) as cur:
        cur.execute("""
            WITH latest AS (
                SELECT DISTINCT ON(product_id) * FROM admin.label_history
                WHERE product_id > %s ORDER BY product_id, (status='discarded'), revision DESC)
            SELECT product_id,market,label_id,revision,status,name,brand,variant,pack,gtin,gtin14
            FROM latest WHERE market=coalesce(%s,market) AND status=coalesce(%s,status)
            AND (strpos(search_text,%s)>0 OR strpos(lower(product_id),%s)>0 OR strpos(gtin14,%s)>0)
            ORDER BY product_id LIMIT %s""", (cursor, market, status, term, term, term, limit+1))
        rows = [dict(zip([d.name for d in cur.description], row)) for row in cur.fetchall()]
    return Page(items=rows[:limit], next_cursor=rows[limit-1]["product_id"] if len(rows)>limit else None)


@router.get("/product-options")
def options(session: Reader) -> dict[str, str]:
    return UNITS


@router.get("/products/{product_id}")
def history(product_id: str, request: Request, session: Reader) -> History:
    with transaction(request) as cur:
        cur.execute("""SELECT h.*, catalog.label_digest(h.label_id) AS fingerprint,
            (SELECT max(publication_id) FROM catalog.publication WHERE product_id=h.product_id) AS publication_id,
            coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.publication_id DESC)
                      FROM admin.decision_history d WHERE d.label_id=h.label_id),'[]') AS decisions,
            (SELECT reason FROM catalog.discarded_label d
            WHERE d.label_id=h.label_id) AS discard_reason, coalesce((
            SELECT jsonb_agg(jsonb_build_object('kind',f.kind,'key',f.field_key,
                'amount',f.amount::text,'unit',f.unit,'status',f.status,'text',f.raw_text,
                'observation',f.observation,'basis_amount',f.basis_amount::text,'basis_unit',f.basis_unit,
                'evidence',(SELECT jsonb_agg(jsonb_build_object('source',m.external_id,'url',m.uri,
                      'locator',e.locator,'details',e.details) ORDER BY e.source_id,e.locator)
                      FROM catalog.field_evidence e JOIN meta.source m USING(source_id)
                      WHERE e.field_id=f.field_id)) ORDER BY f.field_id)
            FROM catalog.field f JOIN catalog.section s USING(section_id)
            WHERE s.label_id=h.label_id),'[]') AS fields
            FROM admin.label_history h WHERE product_id=%s ORDER BY revision DESC""", (product_id,))
        rows = [dict(zip([d.name for d in cur.description], row)) for row in cur.fetchall()]
        if not rows:
            raise HTTPException(404, "Không tìm thấy SKU.")
        return History(versions=rows, publication_id=rows[0]["publication_id"])


def lock_product(cur, sku):
    cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 4))", (sku,))


def validate_inherited_status(cur, payload, label_id, same_evidence):
    """Catalog and reconciled statuses may be inherited, never assigned by an editor."""
    protected = [n for n in payload.nutrients if n.status in ("catalog_verified", "reconciled")]
    if not protected:
        return
    if label_id is not None and same_evidence:
        cur.execute("""SELECT field_key,amount,unit,basis_amount,basis_unit,status
                       FROM catalog.field JOIN catalog.section USING(section_id)
                       WHERE label_id=%s AND catalog.field.kind='nutrient'""", (label_id,))
        original = set(cur.fetchall())
        if all((n.key, Decimal(n.amount), n.unit, Decimal(payload.basis_amount),
                payload.basis_unit, n.status) in original for n in protected):
            return
    raise HTTPException(422, "Chỉ được giữ trạng thái kho hoặc đã đối soát khi giá trị, cơ sở và nguồn không đổi.")


def create_snapshot(cur, sku, payload, new):
    lock_product(cur, sku)
    previous = {}
    net = {}
    revision = 1
    base_id = None
    same_evidence = False
    if not new:
        # A discarded snapshot still occupies its revision number, but is never a base.
        cur.execute("""SELECT label_id,revision,status,details,net_amount,net_unit,pack,
                              max(revision) OVER (),source_url,sha256,issuer,gtin
                   FROM admin.label_history WHERE product_id=%s
                   ORDER BY (status='discarded'),revision DESC LIMIT 1""", (sku,))
        row = cur.fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy SKU.")
        if row[1] != payload.expected_revision:
            raise HTTPException(409, "Nhãn đã thay đổi. Hãy tải lại lịch sử.")
        if row[2] == "discarded":
            raise HTTPException(409, "Không thể thêm bằng chứng vào nháp đã hủy.")
        previous = row[3]
        base_id = row[0]
        revision = row[7] + 1
        if (payload.source_url != row[8] and payload.sha256 and payload.sha256 == row[9]
                and not payload.confirm_same_document):
            raise HTTPException(422, "Đường dẫn PDF đã đổi. Hãy xác nhận cùng tài liệu hoặc cập nhật SHA-256.")
        evidence = previous.get("label_evidence") or {}
        same_evidence = (
            (payload.source_url == row[8] or (payload.confirm_same_document and bool(payload.sha256)))
            and payload.sha256 == row[9] and payload.issuer == row[10] and payload.gtin == row[11]
            and evidence.get("pdf_page") == payload.page and evidence.get("areas") == payload.area
            and previous.get("basis", {}).get("kind") == payload.basis_kind
        )
        if row[6] == payload.pack:
            net = {"value": row[4], "unit": row[5]}
    validate_inherited_status(cur, payload, base_id, same_evidence)
    source_key = str(uuid4())
    cur.execute("""INSERT INTO meta.source(namespace,external_id,version,title,issuer,uri,
                   sha256,checked_on,rights_note,attributes)
                   VALUES ('admin',%s,%s,%s,%s,%s,%s,current_date,'Label reference only',%s)
                   RETURNING source_id""",
                (source_key,str(revision),payload.name,payload.issuer,payload.source_url,
                 payload.sha256,Json({"page":payload.page,"area":payload.area})))
    source = cur.fetchone()[0]
    p = payload.model_dump()
    p.update(category=previous.get("category"), portion=previous.get("portion"),
             label_evidence={"source_id":source_key, "pdf_page":payload.page, "areas":payload.area})
    item = dict(sku=sku, code=payload.gtin, revision=revision, state="draft",
                manufacturer=payload.manufacturer_revision, pack=payload.pack,
                net=net,
                basis={"kind":payload.basis_kind,"unit":payload.basis_unit,
                       "value":payload.basis_amount,"display":payload.display},
                extra={"reason":payload.reason, "base_revision":payload.expected_revision or None},
                location={"area":payload.area},
                locator=f"pdf_page={payload.page}",
                nutrients=[(n.key,n.unit,n.amount) for n in payload.nutrients],
                statuses={n.key:n.status for n in payload.nutrients},
                ingredients=payload.ingredients,
                allergens=[(a.key,a.observation,a.text,a.model_dump()) for a in payload.allergens])
    return write_label(cur, None, source, p, item, new_product=new), revision


def receipt_for(cur, request, session, target, body, action):
    actor = session.actor
    key = (actor.issuer, actor.subject, get_request_id(request))
    digest = sha256(f"{action}/{target}/{body.model_dump_json()}".encode()).hexdigest()
    cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 5))", (key[2],))
    cur.execute("""SELECT digest,result FROM admin.catalog_command
                   WHERE actor_issuer=%s AND actor_subject=%s AND request_id=%s""", key)
    receipt = cur.fetchone()
    if receipt:
        if receipt[0] != digest:
            raise HTTPException(409, "Mã yêu cầu đã dùng cho nội dung khác.")
        return key, digest, receipt[1]
    return key, digest, None


def command(request, session, target, body, action):
    actor = session.actor
    discard = action == "catalog.discard_label"
    with transaction(request) as cur:
        key, digest, result = receipt_for(cur, request, session, target, body, action)
        if result:
            return Saved(**result)
        if discard:
            label = target
            cur.execute("SELECT product_id,revision FROM catalog.label WHERE label_id=%s", (label,))
            row = cur.fetchone()
            if not row:
                raise HTTPException(404, "Không tìm thấy nhãn.")
            sku, revision = row
            lock_product(cur, sku)
            cur.execute("SELECT label_id FROM catalog.label WHERE label_id=%s FOR UPDATE", (label,))
            cur.execute("SELECT status FROM admin.label_history WHERE label_id=%s", (label,))
            if revision != body.expected_revision or cur.fetchone()[0] != "draft":
                raise HTTPException(409, "Chỉ được hủy đúng phiên bản nháp còn hiệu lực.")
        else:
            sku = target
            label, revision = create_snapshot(cur, sku, body, isinstance(body,NewProduct))
        cur.execute("""INSERT INTO admin.audit_event(actor_issuer,actor_subject,request_id,
                       action,resource_type,resource_id,outcome,reason_code)
                       VALUES (%s,%s,%s,%s,'label',%s,'succeeded',%s) RETURNING event_id""",
                    (*key, action, str(label), "draft_discarded" if discard else "draft_created"))
        if discard:
            cur.execute("""INSERT INTO catalog.discarded_label(label_id,audit_event_id,reason)
                           VALUES (%s,%s,%s)""", (label,cur.fetchone()[0],body.reason))
        saved = Saved(product_id=sku,label_id=label,revision=revision,
                      status="discarded" if discard else "draft",created_by=actor.actor_id)
        cur.execute("""INSERT INTO admin.catalog_command(actor_issuer,actor_subject,request_id,digest,result)
                       VALUES (%s,%s,%s,%s,%s)""", (*key,digest,Json(saved.model_dump())))
        return saved


@router.post("/products", dependencies=writes, status_code=201)
def create(body: NewProduct, request: Request, session: Editor) -> Saved:
    return command(request,session,body.product_id,body,"catalog.create_product")


@router.post("/products/{product_id}/labels", dependencies=writes)
def revise(product_id: str, body: Draft, request: Request, session: Editor) -> Saved:
    if not body.expected_revision:
        raise HTTPException(422, "Thiếu phiên bản nhãn hiện tại.")
    return command(request,session,product_id,body,"catalog.create_label_draft")


@router.post("/labels/{label_id}/discard", dependencies=writes)
def discard(label_id: int, body: Reason, request: Request, session: Editor) -> Saved:
    return command(request,session,label_id,body,"catalog.discard_label")


def validate_publication(cur, label, deadline):
    if not deadline or deadline <= datetime.now(timezone.utc):
        raise HTTPException(422, "Hạn xác minh phải ở tương lai.")
    cur.execute("""SELECT count(*), bool_or(f.status IN ('unverified','conflict')),
                   bool_or(f.status IN ('catalog_verified','label_verified','reconciled')
                     AND NOT EXISTS (SELECT FROM catalog.field_evidence e
                         WHERE e.field_id=f.field_id AND btrim(e.locator)<>''))
                   FROM catalog.section s JOIN catalog.field f USING(section_id)
                   WHERE s.label_id=%s""", (label,))
    count, pending, incomplete = cur.fetchone()
    if not count or incomplete:
        raise HTTPException(422, "Thiếu trường dữ liệu hoặc bằng chứng xác minh trên nhãn.")
    if pending:
        raise HTTPException(422, "Còn trường chưa xác minh hoặc xung đột. Hãy tạo bản sửa.")


def decide(request, session, label, body, state, sku=None):
    action = {"published":"catalog.publish_label", "needs_verification":"catalog.request_verification",
              "withdrawn":"catalog.withdraw_product"}[state]
    with transaction(request) as cur:
        key, digest, result = receipt_for(cur, request, session, sku or label, body, action)
        if result:
            return Publication(**result)
        cur.execute("SELECT product_id FROM catalog.label WHERE label_id=%s", (label,))
        row = cur.fetchone()
        if not row or (sku is not None and sku != row[0]):
            raise HTTPException(404, "Không tìm thấy nhãn của SKU.")
        sku = row[0]
        lock_product(cur, sku)
        cur.execute("SELECT FROM catalog.product WHERE product_id=%s FOR UPDATE", (sku,))
        cur.execute("SELECT FROM catalog.label WHERE label_id=%s FOR UPDATE", (label,))
        cur.execute("""SELECT revision,status,catalog.label_digest(label_id),
                       (SELECT max(publication_id) FROM catalog.publication WHERE product_id=%s),
                       (SELECT max(revision) FROM admin.label_history WHERE product_id=%s AND status<>'discarded')
                       FROM admin.label_history WHERE label_id=%s""", (sku, sku, label))
        revision, status, fingerprint, previous, latest = cur.fetchone()
        if (revision, fingerprint, previous) != (
                body.expected_revision, body.fingerprint, body.expected_publication_id):
            raise HTTPException(409, "Nhãn hoặc lần công bố đã thay đổi.")
        allowed = {"published": ("draft", "needs_verification"),
                   "needs_verification": ("published",),
                   "withdrawn": ("published", "needs_verification")}
        if status not in allowed[state] or (status == "draft" and revision != latest):
            raise HTTPException(409, "Trạng thái nhãn không còn phù hợp.")
        deadline = None
        if state == "published":
            deadline = body.verify_until
            validate_publication(cur, label, deadline)
        elif isinstance(body, Review) and body.verify_until is not None:
            raise HTTPException(422, "Chỉ đặt hạn xác minh khi công bố.")
        cur.execute("""INSERT INTO admin.catalog_review(actor,capacity,verdict,subject,subject_sha256,reason)
                       VALUES (%s,'catalog',%s,%s,%s,%s) RETURNING review_id""",
                    (session.actor.actor_id, "withdraw" if state=="withdrawn" else "approve",
                     f"label/{label}", fingerprint, body.reason))
        cur.execute("""INSERT INTO catalog.publication(product_id,label_id,state,review_id,verify_until)
                       VALUES (%s,%s,%s,%s,coalesce(%s,now())) RETURNING publication_id""",
                    (sku, label, state, cur.fetchone()[0], deadline))
        saved = Publication(publication_id=cur.fetchone()[0], label_id=label, state=state,
                            fingerprint=fingerprint, request_id=str(key[2]))
        cur.execute("""INSERT INTO admin.audit_event(actor_issuer,actor_subject,request_id,
                       action,resource_type,resource_id,outcome,reason_code)
                       VALUES (%s,%s,%s,%s,'label',%s,'succeeded',%s) RETURNING event_id""",
                    (*key, action, str(label), state))
        cur.execute("INSERT INTO admin.publication_audit(publication_id,event_id) VALUES (%s,%s)",
                    (saved.publication_id, cur.fetchone()[0]))
        cur.execute("""INSERT INTO admin.catalog_command(actor_issuer,actor_subject,request_id,digest,result)
                       VALUES (%s,%s,%s,%s,%s)""", (*key, digest, Json(saved.model_dump())))
        return saved


@router.post("/labels/{label_id}/reviews", dependencies=writes)
def review_label(label_id: int, body: Review, request: Request, session: Reviewer) -> Publication:
    state = "published" if body.verdict == "approved" else "needs_verification"
    return decide(request, session, label_id, body, state)


@router.post("/products/{product_id}/withdraw", dependencies=writes)
def withdraw(product_id: str, body: Withdrawal, request: Request, session: Reviewer) -> Publication:
    return decide(request, session, body.label_id, body, "withdrawn", product_id)
