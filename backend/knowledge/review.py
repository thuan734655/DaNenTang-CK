"""KB-04 knowledge review, diff, withdrawal impact, and explanation approval service."""
from __future__ import annotations

from contextlib import contextmanager
from decimal import Decimal
import re
from typing import Any

import psycopg2

from backend.identity.models import AdminRole, ApiError, ApiErrorCode, SessionRecord

REQUIRED_RULE_FIELDS = (
    "rule_type",
    "metric",
    "population",
    "required_inputs",
    "effect_level",
    "operator",
    "unit",
    "source_ids",
)
UNIT_CLAIM_RE = re.compile(r"\b(\d+(?:[.,]\d+)?)\s*(mg|g|ml|l|kcal|%|mmol/l)\b", re.IGNORECASE)


def is_demo_item(topic: str, body: dict[str, Any]) -> bool:
    scope = str(body.get("scope") or "").lower()
    purpose = str(body.get("purpose") or "").lower()
    return topic.startswith("fixture") or scope in {"demo", "synthetic-demo-only"} or "demo" in purpose


def compute_dict_diff(old_body: dict[str, Any] | None, new_body: dict[str, Any]) -> list[dict[str, Any]]:
    if old_body is None:
        return []
    keys = sorted(set(old_body) | set(new_body))
    changes = []
    for key in keys:
        if old_body.get(key) != new_body.get(key):
            changes.append({"field": key, "before": old_body.get(key), "after": new_body.get(key)})
    return changes


def check_explanation_grounding(content: str, chunk_texts: list[str]) -> None:
    def extract_claims(text: str) -> set[tuple[Decimal, str]]:
        return {(Decimal(num.replace(",", ".")).normalize(), unit.lower()) for num, unit in UNIT_CLAIM_RE.findall(text)}

    corpus_claims = extract_claims(" ".join(chunk_texts))
    for num, unit in UNIT_CLAIM_RE.findall(content):
        claim = (Decimal(num.replace(",", ".")).normalize(), unit.lower())
        if claim not in corpus_claims:
            raise ApiError(
                422,
                ApiErrorCode.VALIDATION_ERROR,
                f"Bản nháp chứa ngưỡng/đơn vị chưa có trong nguồn đã trích dẫn ({num} {unit}).",
                "ungrounded_numeric_claim",
            )


def _require_review_capacity(session: SessionRecord, target_kind: str) -> str:
    roles = set(session.actor.roles)
    if target_kind == "rule":
        if AdminRole.CLINICAL_REVIEWER.value in roles:
            return "clinical"
        raise ApiError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Rule cảnh báo sức khỏe cần vai trò clinical_reviewer.",
            "clinical_review_required",
        )
    if AdminRole.KNOWLEDGE_REVIEWER.value in roles or AdminRole.SYSTEM_ADMIN.value in roles:
        return "editor"
    raise ApiError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Thao tác duyệt/rút tri thức cần vai trò knowledge_reviewer.",
        "reviewer_role_required",
    )


class PostgresKnowledgeReviewStore:
    def __init__(self, dsn: str):
        self.dsn = dsn

    @contextmanager
    def connect(self):
        try:
            conn = psycopg2.connect(self.dsn)
        except psycopg2.OperationalError as exc:
            raise ApiError(
                503,
                ApiErrorCode.EXTERNAL_UNAVAILABLE,
                "Không kết nối được PostgreSQL.",
                "postgres_unavailable",
            ) from exc
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _audit(
        self,
        cur,
        request_id: str,
        session: SessionRecord,
        action: str,
        resource_type: str,
        resource_id: str,
        reason_code: str,
        outcome: str = "succeeded",
    ) -> None:
        cur.execute(
            """INSERT INTO admin.audit_event(request_id,actor_issuer,actor_subject,action,resource_type,resource_id,outcome,reason_code)
               VALUES(%s,%s,%s,%s,%s,%s,%s,%s)""",
            (request_id, session.actor.issuer, session.actor.subject, action, resource_type, resource_id, outcome, reason_code),
        )

    def _audit_denied(
        self,
        request_id: str,
        session: SessionRecord,
        action: str,
        resource_type: str,
        resource_id: str,
        reason_code: str,
    ) -> None:
        with self.connect() as conn, conn.cursor() as cur:
            self._audit(cur, request_id, session, action, resource_type, resource_id, reason_code, outcome="denied")

    def _affected_releases(self, cur, item_id: int) -> list[dict[str, Any]]:
        cur.execute(
            """SELECT r.release_no, r.effective_at,
                      EXISTS(SELECT 1 FROM kb.release_withdrawal w WHERE w.release_no=r.release_no) AS withdrawn
               FROM kb.release r
               JOIN kb.release_item ri USING(release_no)
               WHERE ri.item_id=%s
               ORDER BY r.release_no DESC""",
            (item_id,),
        )
        return [
            {"release_no": row[0], "effective_at": row[1].isoformat(), "withdrawn": row[2]}
            for row in cur.fetchall()
        ]

    def list_items(
        self,
        kind: str | None = None,
        topic: str | None = None,
        status: str | None = None,
        channel: str | None = None,
        offset: int = 0,
        limit: int = 25,
    ) -> dict[str, Any]:
        # The team seed has standalone .label_check drafts. Hide their duplicate
        # revisions before pagination, keeping published originals in status filters.
        clauses = ["""NOT EXISTS (
            SELECT FROM kb.item draft
            WHERE i.kind='rule' AND draft.kind='rule'
              AND draft.external_id=i.external_id || '.label_check'
              AND draft.version='1'
              AND draft.topic=i.topic AND draft.language=i.language
              AND draft.body - 'label_vi' = i.body - 'label_vi'
              AND ARRAY(SELECT (source_id, locator) FROM kb.citation WHERE item_id=i.item_id ORDER BY 1)
                = ARRAY(SELECT (source_id, locator) FROM kb.citation WHERE item_id=draft.item_id ORDER BY 1)
              AND ARRAY(SELECT (relation, target_id) FROM kb.link WHERE item_id=i.item_id ORDER BY 1)
                = ARRAY(SELECT (relation, target_id) FROM kb.link WHERE item_id=draft.item_id ORDER BY 1)
              AND (
                  (%s AND i.version='1' AND NOT EXISTS (SELECT FROM kb.item_withdrawal w WHERE w.item_id=draft.item_id)
                   AND NOT EXISTS (SELECT FROM meta.review r WHERE r.subject='item/'||draft.item_id AND r.verdict='reject'))
                  OR (draft.body=i.body
                      AND NOT EXISTS (SELECT FROM meta.review r WHERE r.subject='item/'||i.item_id))
              )
        )"""]
        params: list[Any] = [not status]
        if kind:
            clauses.append("i.kind=%s")
            params.append(kind)
        if topic:
            clauses.append("i.topic=%s")
            params.append(topic)
        where = " AND ".join(clauses)
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                f"""SELECT i.item_id, i.kind, i.external_id, i.version, i.topic, i.language,
                           i.body, kb.review_digest(i.item_id) AS digest,
                           sr.batch_id,
                           EXISTS(SELECT 1 FROM kb.approval a WHERE a.item_id=i.item_id) AS is_approved,
                           EXISTS(SELECT 1 FROM kb.item_withdrawal w WHERE w.item_id=i.item_id) AS is_withdrawn,
                           EXISTS(SELECT 1 FROM meta.review r WHERE r.subject='item/'||i.item_id AND r.verdict='reject') AS is_rejected,
                           (SELECT count(*) FROM kb.citation c WHERE c.item_id=i.item_id) AS citation_count
                    FROM kb.item i
                    LEFT JOIN meta.source_row sr ON sr.row_id=i.origin_row
                    WHERE {where}
                    ORDER BY i.item_id DESC""",
                params,
            )
            rows = []
            for r in cur.fetchall():
                item_status = "withdrawn" if r[10] else ("approved" if r[9] else ("rejected" if r[11] else "pending"))
                item_channel = "demo" if is_demo_item(r[4], r[6]) else "real"
                if status and item_status != status:
                    continue
                if channel and item_channel != channel:
                    continue
                rows.append({
                    "item_id": r[0],
                    "kind": r[1],
                    "external_id": r[2],
                    "version": r[3],
                    "topic": r[4],
                    "language": r[5],
                    "channel": item_channel,
                    "digest": r[7],
                    "batch_id": r[8],
                    "status": item_status,
                    "citation_count": r[12],
                    "preview": next((
                        r[6][key].strip()[:240]
                        for key in ("label_vi", "description_en", "statement_vi", "text",
                                    "behavior_vi", "finding_vi", "use_vi", "boundary_vi",
                                    "citation", "per_profile")
                        if isinstance(r[6].get(key), str) and r[6][key].strip()
                    ), ", ".join(t for t in (r[6].get("terms") or []) if isinstance(t, str))[:240]),
                })
            page = rows[offset : offset + limit]
            next_cursor = offset + limit if offset + limit < len(rows) else None
            return {"items": page, "total": len(rows), "next_cursor": next_cursor}

    def _related_items(self, cur, item_id: int) -> list[dict[str, Any]]:
        # Study codes are local to one source version. Never join on a bare letter.
        cur.execute("""
            WITH related AS (
                SELECT target_id AS id, relation AS rel FROM kb.link WHERE item_id=%(id)s
                UNION SELECT item_id, 'reverse_' || relation FROM kb.link WHERE target_id=%(id)s
                UNION
                SELECT other.item_id, CASE WHEN base.kind='study' THEN 'cites_study' ELSE 'study' END
                FROM kb.item base
                JOIN kb.citation c ON c.item_id=base.item_id
                JOIN kb.citation oc ON oc.source_id=c.source_id
                JOIN kb.item other ON other.item_id=oc.item_id
                WHERE base.item_id=%(id)s AND (
                    (base.kind='study' AND other.kind IN ('purine','gi_raw','gi_reviewed')
                     AND (other.body -> CASE WHEN other.kind='purine' THEN 'source_codes'
                                             ELSE 'study_reference_ids' END) ? c.locator)
                    OR (other.kind='study' AND base.kind IN ('purine','gi_raw','gi_reviewed')
                     AND (base.body -> CASE WHEN base.kind='purine' THEN 'source_codes'
                                            ELSE 'study_reference_ids' END) ? oc.locator))
            )
            SELECT i.item_id, i.kind, i.external_id, i.version, r.rel,
                   coalesce(i.body->>'description_en', i.body->>'label_vi', i.body->>'statement_vi',
                            i.body->>'citation', i.body->>'text'), i.body->>'basis_unit',
                   i.body, i.topic,
                   CASE WHEN EXISTS(SELECT 1 FROM kb.item_withdrawal w WHERE w.item_id=i.item_id) THEN 'withdrawn'
                        WHEN EXISTS(SELECT 1 FROM kb.approval a WHERE a.item_id=i.item_id) THEN 'approved'
                        WHEN EXISTS(SELECT 1 FROM meta.review v WHERE v.subject='item/'||i.item_id AND v.verdict='reject') THEN 'rejected'
                        ELSE 'pending' END,
                   coalesce((SELECT jsonb_agg(jsonb_build_object(
                       'title', s.title, 'uri', s.uri, 'locator', c.locator,
                       'external_id', s.external_id, 'version', s.version))
                     FROM kb.citation c JOIN meta.source s USING(source_id)
                     WHERE c.item_id=i.item_id), '[]'::jsonb)
            FROM related r JOIN kb.item i ON i.item_id=r.id ORDER BY i.item_id, r.rel
        """, {"id": item_id})
        keys = ("item_id", "kind", "external_id", "version", "relation", "description", "unit",
                "body", "topic", "status", "citations")
        return [dict(zip(keys, record)) for record in cur.fetchall()]

    def get_item(self, item_id: int) -> dict[str, Any]:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT i.item_id, i.kind, i.external_id, i.version, i.topic, i.language,
                          i.body, i.sha256, kb.review_digest(i.item_id),
                          sr.batch_id, b.manifest_hash,
                          EXISTS(SELECT 1 FROM kb.approval a WHERE a.item_id=i.item_id),
                          EXISTS(SELECT 1 FROM kb.item_withdrawal w WHERE w.item_id=i.item_id),
                          EXISTS(SELECT 1 FROM meta.review r WHERE r.subject='item/'||i.item_id AND r.verdict='reject')
                   FROM kb.item i
                   LEFT JOIN meta.source_row sr ON sr.row_id=i.origin_row
                   LEFT JOIN meta.import_batch b ON b.batch_id=sr.batch_id
                   WHERE i.item_id=%s""",
                (item_id,),
            )
            row = cur.fetchone()
            if not row:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy mục tri thức.", "item_not_found")
            cur.execute(
                """SELECT s.source_id, s.external_id, s.title, s.version, c.locator, s.issuer, s.uri, s.checked_on
                   FROM kb.citation c JOIN meta.source s USING(source_id)
                   WHERE c.item_id=%s ORDER BY s.external_id, c.locator""",
                (item_id,),
            )
            citations = [
                {"source_id": c[0], "external_id": c[1], "title": c[2], "version": c[3], "locator": c[4],
                 "issuer": c[5], "uri": c[6], "checked_on": c[7].isoformat()}
                for c in cur.fetchall()
            ]
            cur.execute(
                """SELECT review_id, actor, capacity, verdict, subject_sha256, reviewed_at, reason
                   FROM admin.knowledge_item_reviews WHERE subject=%s ORDER BY review_id DESC""",
                (f"item/{item_id}",),
            )
            reviews = [
                {
                    "review_id": rv[0],
                    "actor": rv[1],
                    "capacity": rv[2],
                    "verdict": rv[3],
                    "subject_sha256": rv[4],
                    "reviewed_at": rv[5].isoformat(),
                    "reason": rv[6],
                }
                for rv in cur.fetchall()
            ]
            cur.execute(
                """SELECT item_id, version, body FROM kb.item
                   WHERE kind=%s AND external_id=%s AND item_id < %s
                   ORDER BY item_id DESC LIMIT 1""",
                (row[1], row[2], item_id),
            )
            prev = cur.fetchone()
            item_status = "withdrawn" if row[12] else ("approved" if row[11] else ("rejected" if row[13] else "pending"))
            return {
                "item_id": row[0],
                "kind": row[1],
                "external_id": row[2],
                "version": row[3],
                "topic": row[4],
                "language": row[5],
                "channel": "demo" if is_demo_item(row[4], row[6]) else "real",
                "body": row[6],
                "sha256": row[7],
                "digest": row[8],
                "batch_id": row[9],
                "batch_manifest_hash": row[10],
                "status": item_status,
                "citations": citations,
                "related_items": self._related_items(cur, item_id),
                "reviews": reviews,
                "previous_version": None if not prev else {"item_id": prev[0], "version": prev[1]},
                "diff": compute_dict_diff(prev[2] if prev else None, row[6]),
                "affected_releases": self._affected_releases(cur, item_id),
            }

    def review_item(
        self,
        item_id: int,
        verdict: str,
        expected_digest: str,
        reason: str,
        session: SessionRecord,
        request_id: str,
    ) -> dict[str, Any]:
        if verdict not in {"approve", "reject", "withdraw"}:
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Verdict không hợp lệ.", "invalid_verdict")
        if not reason.strip():
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Cần nhập lý do duyệt/từ chối/rút.", "reason_required")
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT kind, topic, body, sha256, kb.review_digest(item_id),
                          EXISTS(SELECT 1 FROM kb.approval WHERE item_id=%s),
                          EXISTS(SELECT 1 FROM kb.item_withdrawal WHERE item_id=%s)
                   FROM kb.item WHERE item_id=%s FOR UPDATE""",
                (item_id, item_id, item_id),
            )
            row = cur.fetchone()
            if not row:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy mục tri thức.", "item_not_found")
            kind, topic, body, item_sha, current_digest, is_approved, is_withdrawn = row
            try:
                capacity = _require_review_capacity(session, kind)
            except ApiError as exc:
                self._audit_denied(request_id, session, f"knowledge.{verdict}", "knowledge_item", str(item_id), exc.reason_code)
                raise
            if verdict in {"approve", "reject"} and (is_approved or is_withdrawn):
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Mục tri thức đã được duyệt hoặc đã rút.",
                    "invalid_state_transition",
                )
            if verdict == "withdraw" and (not is_approved or is_withdrawn):
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Chỉ có thể rút mục đang ở trạng thái đã duyệt.",
                    "invalid_state_transition",
                )
            if current_digest != expected_digest:
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Dữ liệu hoặc bằng chứng đã thay đổi kể từ lúc xem; vui lòng tải lại.",
                    "digest_mismatch",
                )
            if verdict == "approve":
                if is_demo_item(topic, body):
                    raise ApiError(
                        422,
                        ApiErrorCode.VALIDATION_ERROR,
                        "Dữ liệu fixture/demo tách biệt kênh thật, không duyệt vào gói thật.",
                        "demo_channel_blocked",
                    )
                cur.execute("SELECT count(*) FROM kb.citation WHERE item_id=%s", (item_id,))
                if cur.fetchone()[0] == 0:
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Thiếu dẫn nguồn citation.", "missing_item_citation")
                if kind == "rule":
                    missing = [
                        k for k in REQUIRED_RULE_FIELDS
                        if not body.get(k) or (isinstance(body.get(k), list) and len(body[k]) == 0)
                    ]
                    if missing:
                        raise ApiError(
                            422,
                            ApiErrorCode.VALIDATION_ERROR,
                            f"Rule thiếu trường bắt buộc: {', '.join(missing)}.",
                            "rule_contract_incomplete",
                        )
            cur.execute(
                """INSERT INTO admin.knowledge_review(actor,capacity,verdict,subject,subject_sha256,reason)
                   VALUES(%s,%s,%s,%s,%s,%s) RETURNING review_id""",
                (session.actor.subject, capacity, verdict, f"item/{item_id}", current_digest, reason.strip()),
            )
            review_id = cur.fetchone()[0]
            if verdict == "approve":
                cur.execute(
                    "INSERT INTO kb.approval(item_id,sha256,review_id) VALUES(%s,%s,%s)",
                    (item_id, item_sha, review_id),
                )
            elif verdict == "withdraw":
                cur.execute(
                    "INSERT INTO kb.item_withdrawal(item_id,review_id) VALUES(%s,%s) ON CONFLICT DO NOTHING",
                    (item_id, review_id),
                )
            self._audit(cur, request_id, session, f"knowledge.{verdict}", "knowledge_item", str(item_id), f"review_{verdict}")
            affected = self._affected_releases(cur, item_id) if verdict == "withdraw" else []
            return {
                "item_id": item_id,
                "verdict": verdict,
                "review_id": review_id,
                "digest": current_digest,
                "affected_releases": affected,
            }

    def list_explanations(self) -> dict[str, Any]:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT e.job_id, j.rule_id, j.state, e.content, e.content_hash,
                          kb.explanation_digest(e.job_id) AS digest,
                          EXISTS(SELECT 1 FROM kb.explanation_review er WHERE er.job_id=e.job_id) AS is_approved,
                          EXISTS(SELECT 1 FROM meta.review r WHERE r.subject='explanation/'||e.job_id AND r.verdict='reject') AS is_rejected
                   FROM kb.explanation e
                   JOIN kb.job j USING(job_id)
                   ORDER BY e.job_id DESC"""
            )
            items = []
            for r in cur.fetchall():
                cur.execute(
                    """SELECT c.item_id, c.external_id, c.version, c.body->>'text'
                       FROM kb.explanation_citation ec JOIN kb.item c ON c.item_id=ec.chunk_id
                       WHERE ec.job_id=%s ORDER BY c.item_id""",
                    (r[0],),
                )
                citations = [{"chunk_id": c[0], "external_id": c[1], "version": c[2], "text": c[3]} for c in cur.fetchall()]
                status = "approved" if r[6] else ("rejected" if r[7] else "pending")
                items.append({
                    "job_id": r[0],
                    "rule_id": r[1],
                    "job_state": r[2],
                    "content": r[3],
                    "content_hash": r[4],
                    "digest": r[5],
                    "status": status,
                    "citations": citations,
                })
            return {"items": items}

    def review_explanation(
        self,
        job_id: int,
        verdict: str,
        expected_digest: str,
        reason: str,
        session: SessionRecord,
        request_id: str,
    ) -> dict[str, Any]:
        if verdict not in {"approve", "reject"}:
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Verdict không hợp lệ cho bản nháp.", "invalid_verdict")
        if not reason.strip():
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Cần nhập lý do duyệt/từ chối.", "reason_required")
        try:
            capacity = _require_review_capacity(session, "explanation")
        except ApiError as exc:
            self._audit_denied(request_id, session, f"knowledge.explanation_{verdict}", "knowledge_item", f"explanation:{job_id}", exc.reason_code)
            raise
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT e.content, kb.explanation_digest(e.job_id), j.state,
                          EXISTS(SELECT 1 FROM kb.explanation_review er WHERE er.job_id=e.job_id)
                   FROM kb.explanation e
                   JOIN kb.job j USING(job_id)
                   WHERE e.job_id=%s FOR UPDATE OF e, j""",
                (job_id,),
            )
            row = cur.fetchone()
            if not row:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy bản nháp giải thích.", "explanation_not_found")
            content, current_digest, job_state, is_approved = row
            if job_state != "review" or is_approved:
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Bản nháp không ở trạng thái chờ duyệt.",
                    "invalid_state_transition",
                )
            if current_digest != expected_digest:
                raise ApiError(
                    409,
                    ApiErrorCode.VERSION_CONFLICT,
                    "Bản nháp hoặc trích dẫn đã thay đổi kể từ lúc xem.",
                    "digest_mismatch",
                )
            if verdict == "approve":
                cur.execute(
                    """SELECT c.body->>'text',
                              EXISTS(SELECT 1 FROM kb.context_chunk cc WHERE cc.job_id=%s AND cc.chunk_id=ec.chunk_id),
                              EXISTS(SELECT 1 FROM kb.current_item ci WHERE ci.item_id=ec.chunk_id)
                       FROM kb.explanation_citation ec
                       JOIN kb.item c ON c.item_id=ec.chunk_id
                       WHERE ec.job_id=%s""",
                    (job_id, job_id),
                )
                cited = cur.fetchall()
                if not cited:
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Bản nháp thiếu trích dẫn.", "missing_explanation_citation")
                if any(not in_context or not is_current for _, in_context, is_current in cited):
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Trích dẫn ngoài tập ngữ cảnh hoặc chưa duyệt.", "invalid_explanation_citation")
                check_explanation_grounding(content, [text or "" for text, _, _ in cited])
            cur.execute(
                """INSERT INTO admin.knowledge_review(actor,capacity,verdict,subject,subject_sha256,reason)
                   VALUES(%s,%s,%s,%s,%s,%s) RETURNING review_id""",
                (session.actor.subject, capacity, verdict, f"explanation/{job_id}", current_digest, reason.strip()),
            )
            review_id = cur.fetchone()[0]
            if verdict == "approve":
                cur.execute("INSERT INTO kb.explanation_review(job_id,review_id) VALUES(%s,%s)", (job_id, review_id))
                cur.execute("UPDATE kb.job SET state='approved' WHERE job_id=%s", (job_id,))
            else:
                cur.execute("UPDATE kb.job SET state='rejected' WHERE job_id=%s", (job_id,))
            self._audit(cur, request_id, session, f"knowledge.explanation_{verdict}", "knowledge_item", f"explanation:{job_id}", f"explanation_{verdict}")
            return {"job_id": job_id, "verdict": verdict, "review_id": review_id, "digest": current_digest}

    def list_sources(self, offset: int = 0, limit: int = 50) -> dict[str, Any]:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT s.source_id, s.namespace, s.external_id, s.version, s.title, s.issuer,
                          s.uri, s.checked_on, sr.batch_id
                   FROM meta.source s
                   LEFT JOIN meta.source_row sr ON sr.row_id=s.row_id
                   ORDER BY s.source_id DESC OFFSET %s LIMIT %s""",
                (offset, limit),
            )
            items = [
                {
                    "source_id": r[0],
                    "namespace": r[1],
                    "external_id": r[2],
                    "version": r[3],
                    "title": r[4],
                    "issuer": r[5],
                    "uri": r[6],
                    "checked_on": r[7].isoformat(),
                    "batch_id": r[8],
                }
                for r in cur.fetchall()
            ]
            return {"items": items}

    def list_eligible_for_release(self) -> dict[str, Any]:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT i.item_id, i.kind, i.external_id, i.version, i.topic, i.language, i.sha256,
                          i.body,
                          (SELECT a.review_id FROM kb.approval a WHERE a.item_id=i.item_id ORDER BY a.review_id DESC LIMIT 1) AS review_id
                   FROM kb.current_item i
                   ORDER BY i.kind, i.external_id"""
            )
            items = [
                {
                    "item_id": r[0],
                    "kind": r[1],
                    "external_id": r[2],
                    "version": r[3],
                    "topic": r[4],
                    "language": r[5],
                    "sha256": r[6],
                    "review_id": r[8],
                }
                for r in cur.fetchall()
                if not is_demo_item(r[4], r[7])
            ]
            cur.execute(
                """SELECT er.job_id, er.review_id, e.content_hash, e.content, j.rule_id
                   FROM kb.explanation_review er
                   JOIN kb.explanation e USING(job_id)
                   JOIN kb.job j USING(job_id)
                   WHERE j.state='approved'
                     AND EXISTS(SELECT 1 FROM kb.current_item r WHERE r.item_id=j.rule_id)
                     AND NOT EXISTS(
                         SELECT 1 FROM kb.explanation_citation ec
                         WHERE ec.job_id=er.job_id
                           AND NOT EXISTS(SELECT 1 FROM kb.current_item ci WHERE ci.item_id=ec.chunk_id)
                     )
                   ORDER BY er.job_id"""
            )
            explanations = [
                {"job_id": r[0], "review_id": r[1], "content_hash": r[2], "content": r[3], "rule_id": r[4]}
                for r in cur.fetchall()
            ]
            return {"items": items, "explanations": explanations}
