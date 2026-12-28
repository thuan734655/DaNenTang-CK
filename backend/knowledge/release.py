"""KB-05 signed knowledge release builder, Ed25519 signer, and public/admin store."""
from __future__ import annotations

import base64
from contextlib import contextmanager
from datetime import datetime, timezone
import os
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
import psycopg2
from psycopg2.extras import Json

from backend.identity.models import AdminRole, ApiError, ApiErrorCode, SessionRecord
from .bundle import canonical, sha
from .review import is_demo_item
from .store import LocalObjects, read_staged_object


class KnowledgeReleaseSigner:
    """Ed25519 signer for knowledge package digests (64-byte raw signature)."""

    def __init__(self, private_key: Ed25519PrivateKey, key_id: str = "ng-kb-dev-ed25519-01"):
        self.private_key = private_key
        self.key_id = key_id

    @classmethod
    def from_env(cls) -> "KnowledgeReleaseSigner":
        key_id = os.environ.get("KB_SIGNING_KEY_ID", "ng-kb-dev-ed25519-01")
        seed_b64 = os.environ.get("KB_SIGNING_PRIVATE_KEY_B64")
        if seed_b64:
            seed = base64.b64decode(seed_b64)
            return cls(Ed25519PrivateKey.from_private_bytes(seed), key_id=key_id)
        return cls(Ed25519PrivateKey.generate(), key_id=key_id)

    def public_key_bytes(self) -> bytes:
        return self.private_key.public_key().public_bytes(
            encoding=serialization.Encoding.Raw,
            format=serialization.PublicFormat.Raw,
        )

    def public_key_base64(self) -> str:
        return base64.b64encode(self.public_key_bytes()).decode("ascii")

    def sign_digest(self, digest_hex: str) -> bytes:
        return self.private_key.sign(bytes.fromhex(digest_hex))


def _require_publisher(session: SessionRecord) -> None:
    roles = set(session.actor.roles)
    if AdminRole.RELEASE_PUBLISHER.value in roles or AdminRole.SYSTEM_ADMIN.value in roles:
        return
    raise ApiError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Thao tác phát hành/thu hồi gói cần vai trò release_publisher.",
        "publisher_role_required",
    )


class PostgresKnowledgeReleaseStore:
    def __init__(self, dsn: str, objects: LocalObjects, signer: KnowledgeReleaseSigner):
        self.dsn = dsn
        self.objects = objects
        self.signer = signer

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
        resource_id: str,
        reason_code: str,
        outcome: str = "succeeded",
    ) -> None:
        cur.execute(
            """INSERT INTO admin.audit_event(request_id,actor_issuer,actor_subject,action,resource_type,resource_id,outcome,reason_code)
               VALUES(%s,%s,%s,%s,'release',%s,%s,%s)""",
            (request_id, session.actor.issuer, session.actor.subject, action, resource_id, outcome, reason_code),
        )

    def _audit_denied(self, request_id: str, session: SessionRecord, action: str, resource_id: str, reason_code: str) -> None:
        with self.connect() as conn, conn.cursor() as cur:
            self._audit(cur, request_id, session, action, resource_id, reason_code, outcome="denied")

    def list_releases(self) -> dict[str, Any]:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT r.release_no, r.schema_version, r.sha256, r.key_id, r.effective_at,
                          EXISTS(SELECT 1 FROM kb.release_withdrawal rw WHERE rw.release_no=r.release_no) AS release_withdrawn,
                          EXISTS(SELECT 1 FROM kb.release_item ri JOIN kb.item_withdrawal iw USING(item_id) WHERE ri.release_no=r.release_no) AS item_withdrawn,
                          (SELECT count(*) FROM kb.release_item ri WHERE ri.release_no=r.release_no) AS items_count,
                          (SELECT count(*) FROM kb.release_explanation re WHERE re.release_no=r.release_no) AS explanations_count
                   FROM kb.release r
                   ORDER BY r.release_no DESC"""
            )
            items = [
                {
                    "release_no": r[0],
                    "schema_version": r[1],
                    "digest": r[2],
                    "key_id": r[3],
                    "effective_at": r[4].isoformat(),
                    "withdrawn": bool(r[5] or r[6]),
                    "items_count": r[7],
                    "explanations_count": r[8],
                }
                for r in cur.fetchall()
            ]
            return {"items": items}

    def release_detail(self, release_no: int) -> dict[str, Any]:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute("""
                SELECT r.release_no, r.schema_version, r.effective_at, r.sha256, r.key_id,
                       r.signature, p.actor, p.reason, w.withdrawn_at, a.actor, a.reason,
                       EXISTS (SELECT 1 FROM kb.current_release c WHERE c.release_no=r.release_no)
                FROM kb.release r
                LEFT JOIN admin.release_review p ON p.review_id=r.review_id
                LEFT JOIN kb.release_withdrawal w USING(release_no)
                LEFT JOIN admin.release_review a ON a.review_id=w.review_id
                WHERE r.release_no=%s""", (release_no,))
            row = cur.fetchone()
            if not row:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy gói phát hành.", "release_not_found")
            cur.execute("""
                SELECT i.item_id, i.kind, i.external_id, i.version, i.body, w.withdrawn_at
                FROM kb.release_item m JOIN kb.item i USING(item_id)
                LEFT JOIN kb.item_withdrawal w USING(item_id)
                WHERE m.release_no=%s ORDER BY i.item_id""", (release_no,))
            items = [dict(zip(("item_id", "kind", "external_id", "version", "body", "withdrawn_at"), r))
                     for r in cur.fetchall()]
            cur.execute("""
                SELECT e.job_id, e.content FROM kb.release_explanation m
                JOIN kb.explanation e USING(job_id) WHERE m.release_no=%s ORDER BY e.job_id""", (release_no,))
            explanations = [{"job_id": j, "content": text} for j, text in cur.fetchall()]
            return dict(release_no=row[0], schema_version=row[1], effective_at=row[2], digest=row[3],
                        key_id=row[4], signature=base64.b64encode(row[5]).decode("ascii"),
                        publisher=row[6], reason=row[7], withdrawn_at=row[8], withdrawn_by=row[9],
                        withdrawal_reason=row[10], current=row[11], items=items, explanations=explanations,
                        withdrawn=bool(row[8] or any(i["withdrawn_at"] for i in items)))

    def publish_release(
        self,
        item_ids: list[int],
        explanation_job_ids: list[int],
        reason: str,
        session: SessionRecord,
        request_id: str,
        effective_at: str | None = None,
    ) -> dict[str, Any]:
        try:
            _require_publisher(session)
        except ApiError as exc:
            self._audit_denied(request_id, session, "knowledge.release_publish", "release/new", exc.reason_code)
            raise
        if not reason.strip():
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Cần nhập lý do phát hành gói.", "reason_required")
        if not item_ids:
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Gói phát hành phải có ít nhất 1 mục tri thức.", "empty_release")

        if effective_at is not None:
            if not isinstance(effective_at, str) or not effective_at.strip():
                raise ApiError(
                    422,
                    ApiErrorCode.VALIDATION_ERROR,
                    "effective_at không hợp lệ (cần ISO-8601 có múi giờ).",
                    "invalid_effective_at",
                )
            try:
                eff_dt = datetime.fromisoformat(effective_at.strip().replace("Z", "+00:00"))
            except ValueError as exc:
                raise ApiError(
                    422,
                    ApiErrorCode.VALIDATION_ERROR,
                    "effective_at không đúng định dạng ISO-8601.",
                    "invalid_effective_at",
                ) from exc
            if eff_dt.tzinfo is None:
                raise ApiError(
                    422,
                    ApiErrorCode.VALIDATION_ERROR,
                    "effective_at phải kèm múi giờ (ví dụ Z hoặc +07:00).",
                    "invalid_effective_at",
                )
        else:
            eff_dt = datetime.now(timezone.utc)
        eff_iso = eff_dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        unique_items = sorted(set(item_ids))
        unique_exps = sorted(set(explanation_job_ids))

        try:
            with self.connect() as conn, conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_xact_lock(hashtext('kb.release'))")
                cur.execute("SELECT COALESCE(MAX(release_no), 0) + 1 FROM kb.release")
                release_no = cur.fetchone()[0]

                cur.execute(
                    """SELECT i.item_id, i.kind, i.external_id, i.version, i.topic, i.language, i.body, i.sha256,
                              EXISTS(SELECT 1 FROM kb.current_item ci WHERE ci.item_id=i.item_id) AS is_current,
                              (SELECT a.review_id FROM kb.approval a WHERE a.item_id=i.item_id ORDER BY a.review_id DESC LIMIT 1) AS review_id
                       FROM kb.item i
                       WHERE i.item_id = ANY(%s)
                       ORDER BY i.item_id""",
                    (unique_items,),
                )
                fetched_items = cur.fetchall()
                if len(fetched_items) != len(unique_items):
                    raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Gói chứa mục tri thức không tồn tại.", "unknown_release_item")

                seen_logical: set[tuple[str, str]] = set()
                package_items = []
                entries = []
                item_approvals: list[tuple[int, int]] = []
                item_lookup: dict[int, tuple[str, str, str]] = {}
                for r in fetched_items:
                    iid, kind, ext_id, ver, topic, lang, body, item_sha, is_current, rev_id = r
                    if not is_current or rev_id is None:
                        raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, f"Mục #{iid} chưa được duyệt hoặc đã bị rút.", "unapproved_release_item")
                    if is_demo_item(topic, body):
                        raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, f"Không được đưa mục demo #{iid} vào gói phát hành thật.", "demo_item_not_allowed")
                    if (kind, ext_id) in seen_logical:
                        raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, f"Trùng phiên bản cho ({kind}, {ext_id}).", "release_ambiguous_version")
                    seen_logical.add((kind, ext_id))
                    cur.execute(
                        """SELECT s.external_id, s.version, c.locator
                           FROM kb.citation c JOIN meta.source s USING(source_id)
                           WHERE c.item_id=%s ORDER BY s.external_id, c.locator""",
                        (iid,),
                    )
                    citations = [{"source_id": c[0], "version": c[1], "locator": c[2]} for c in cur.fetchall()]
                    package_items.append({
                        "item_id": iid,
                        "kind": kind,
                        "external_id": ext_id,
                        "version": ver,
                        "topic": topic,
                        "language": lang,
                        "body": body,
                        "sha256": item_sha,
                        "citations": citations,
                    })
                    entries.append({"kind": kind, "id": ext_id, "version": ver, "hash": item_sha})
                    item_approvals.append((iid, rev_id))
                    item_lookup[iid] = (kind, ext_id, ver)

                package_explanations = []
                exp_reviews: list[tuple[int, int]] = []
                if unique_exps:
                    cur.execute(
                        """SELECT e.job_id, j.rule_id, e.content, e.content_hash,
                                  (SELECT er.review_id FROM kb.explanation_review er WHERE er.job_id=e.job_id ORDER BY er.review_id DESC LIMIT 1) AS review_id
                           FROM kb.explanation e
                           JOIN kb.job j USING(job_id)
                           WHERE e.job_id = ANY(%s) AND j.state='approved'
                           ORDER BY e.job_id""",
                        (unique_exps,),
                    )
                    fetched_exps = cur.fetchall()
                    if len(fetched_exps) != len(unique_exps):
                        raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Gói chứa giải thích chưa được duyệt.", "unapproved_release_explanation")
                    for erow in fetched_exps:
                        jid, rule_id, content, content_hash, er_rev = erow
                        if er_rev is None or rule_id not in item_lookup:
                            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, f"Giải thích #{jid} thiếu rule trong gói.", "release_missing_dependency")
                        cur.execute(
                            """SELECT c.item_id, c.external_id, c.version
                               FROM kb.explanation_citation ec JOIN kb.item c ON c.item_id=ec.chunk_id
                               WHERE ec.job_id=%s ORDER BY c.item_id""",
                            (jid,),
                        )
                        cited_chunks = cur.fetchall()
                        if not cited_chunks or any(c[0] not in item_lookup for c in cited_chunks):
                            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, f"Giải thích #{jid} thiếu chunk trích dẫn trong gói.", "release_missing_dependency")
                        _, rule_ext, rule_ver = item_lookup[rule_id]
                        package_explanations.append({
                            "job_id": jid,
                            "rule_id": rule_ext,
                            "rule_version": rule_ver,
                            "content": content,
                            "content_hash": content_hash,
                            "source_ids": [c[1] for c in cited_chunks],
                        })
                        entries.append({"kind": "explanation", "id": str(jid), "version": "1", "hash": content_hash})
                        exp_reviews.append((jid, er_rev))

                cur.execute(
                    """SELECT lk.item_id, lk.target_id
                       FROM kb.link lk
                       WHERE lk.item_id = ANY(%s)
                         AND lk.relation = 'requires'
                         AND NOT (lk.target_id = ANY(%s))
                       LIMIT 1""",
                    (unique_items, unique_items),
                )
                missing_dep = cur.fetchone()
                if missing_dep:
                    raise ApiError(
                        422,
                        ApiErrorCode.VALIDATION_ERROR,
                        f"Mục #{missing_dep[0]} yêu cầu mục phụ thuộc #{missing_dep[1]} trong cùng gói.",
                        "release_missing_dependency",
                    )

                package_payload = canonical({
                    "schema_version": 1,
                    "release_no": release_no,
                    "effective_at": eff_iso,
                    "items": package_items,
                    "explanations": package_explanations,
                })
                payload_sha256 = sha(package_payload)
                signature = self.signer.sign_digest(payload_sha256)
                manifest = {
                    "release_no": release_no,
                    "schema_version": 1,
                    "payload_sha256": payload_sha256,
                    "key_id": self.signer.key_id,
                    "effective_at": eff_iso,
                    "item_ids": unique_items,
                    "explanation_ids": unique_exps,
                    "entries": entries,
                }

                # Ordering requirement: write immutable object BEFORE committing release rows.
                stored_digest = self.objects.put(package_payload)
                object_uri = f"obj://{stored_digest}"

                cur.execute(
                    """INSERT INTO admin.release_review(actor,capacity,verdict,subject,subject_sha256,reason)
                       VALUES(%s,'publisher','approve',%s,%s,%s) RETURNING review_id""",
                    (session.actor.subject, f"release/{release_no}", payload_sha256, reason.strip()),
                )
                pub_review_id = cur.fetchone()[0]
                cur.execute(
                    """INSERT INTO kb.release(release_no,schema_version,manifest,sha256,key_id,signature,object_uri,effective_at,review_id)
                       VALUES(%s,1,%s,%s,%s,%s,%s,%s,%s)""",
                    (release_no, Json(manifest), payload_sha256, self.signer.key_id, signature, object_uri, eff_iso, pub_review_id),
                )
                for iid, rev_id in item_approvals:
                    cur.execute("INSERT INTO kb.release_item(release_no,item_id,review_id) VALUES(%s,%s,%s)", (release_no, iid, rev_id))
                for jid, er_rev in exp_reviews:
                    cur.execute("INSERT INTO kb.release_explanation(release_no,job_id,review_id) VALUES(%s,%s,%s)", (release_no, jid, er_rev))
                self._audit(cur, request_id, session, "knowledge.release_publish", f"release/{release_no}", "release_published")

                return {
                    "release_no": release_no,
                    "schema_version": 1,
                    "effective_at": eff_iso,
                    "digest": payload_sha256,
                    "key_id": self.signer.key_id,
                    "signature_base64": base64.b64encode(signature).decode("ascii"),
                    "package_uri": f"/v1/knowledge/releases/{release_no}/package.bin",
                    "withdrawn": False,
                    "manifest": manifest,
                }
        except psycopg2.errors.RaiseException as exc:
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Gói phát hành không thỏa ràng buộc toàn vẹn.", str(exc).splitlines()[0]) from exc

    def withdraw_release(self, release_no: int, reason: str, session: SessionRecord, request_id: str) -> dict[str, Any]:
        try:
            _require_publisher(session)
        except ApiError as exc:
            self._audit_denied(request_id, session, "knowledge.release_withdraw", f"release/{release_no}", exc.reason_code)
            raise
        if not reason.strip():
            raise ApiError(422, ApiErrorCode.VALIDATION_ERROR, "Cần nhập lý do thu hồi gói.", "reason_required")
        with self.connect() as conn, conn.cursor() as cur:
            # Serialize with publication and concurrent recalls without UPDATE on immutable releases.
            cur.execute("SELECT pg_advisory_xact_lock(hashtext('kb.release'))")
            cur.execute("SELECT sha256 FROM kb.release WHERE release_no=%s", (release_no,))
            row = cur.fetchone()
            if not row:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy gói phát hành.", "release_not_found")
            cur.execute("SELECT 1 FROM kb.release_withdrawal WHERE release_no=%s", (release_no,))
            if cur.fetchone():
                raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Gói phát hành đã được thu hồi trước đó.", "already_withdrawn")
            rel_sha = row[0]
            cur.execute(
                """INSERT INTO admin.release_review(actor,capacity,verdict,subject,subject_sha256,reason)
                   VALUES(%s,'publisher','withdraw',%s,%s,%s) RETURNING review_id""",
                (session.actor.subject, f"release/{release_no}", rel_sha, reason.strip()),
            )
            rev_id = cur.fetchone()[0]
            cur.execute("INSERT INTO kb.release_withdrawal(release_no,review_id) VALUES(%s,%s)", (release_no, rev_id))
            self._audit(cur, request_id, session, "knowledge.release_withdraw", f"release/{release_no}", "release_withdrawn")
            return {"release_no": release_no, "withdrawn": True, "review_id": rev_id}

    def get_current_release(self) -> dict[str, Any]:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT release_no, schema_version, effective_at, sha256, key_id, signature, manifest
                   FROM kb.current_release"""
            )
            row = cur.fetchone()
            if row:
                release_no, schema_ver, eff_at, digest, key_id, sig, manifest = row
                return {
                    "release_no": release_no,
                    "schema_version": schema_ver,
                    "effective_at": eff_at.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "digest": digest,
                    "key_id": key_id,
                    "signature_base64": base64.b64encode(bytes(sig)).decode("ascii"),
                    "package_uri": f"/v1/knowledge/releases/{release_no}/package.bin",
                    "withdrawn": False,
                    "members": {
                        "items_count": len(manifest.get("item_ids", [])),
                        "explanations_count": len(manifest.get("explanation_ids", [])),
                    },
                }
            cur.execute(
                """SELECT r.release_no, r.schema_version, r.effective_at, r.sha256, r.key_id,
                          (EXISTS(SELECT 1 FROM kb.release_withdrawal rw WHERE rw.release_no=r.release_no)
                           OR EXISTS(SELECT 1 FROM kb.release_item ri JOIN kb.item_withdrawal iw USING(item_id) WHERE ri.release_no=r.release_no)) AS withdrawn
                   FROM kb.release r
                   ORDER BY r.release_no DESC LIMIT 1"""
            )
            latest = cur.fetchone()
            if not latest:
                return {"release_no": None, "withdrawn": False, "package_uri": None}
            return {
                "release_no": latest[0],
                "schema_version": latest[1],
                "effective_at": latest[2].astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
                "digest": latest[3],
                "key_id": latest[4],
                "withdrawn": bool(latest[5]),
                "package_uri": None,
            }

    def get_release_status(self, release_no: int) -> dict[str, Any]:
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute(
                """SELECT r.release_no, r.schema_version, r.effective_at, r.sha256, r.key_id, r.signature,
                          (EXISTS(SELECT 1 FROM kb.release_withdrawal rw WHERE rw.release_no=r.release_no)
                           OR EXISTS(SELECT 1 FROM kb.release_item ri JOIN kb.item_withdrawal iw USING(item_id) WHERE ri.release_no=r.release_no)) AS withdrawn
                   FROM kb.release r WHERE r.release_no=%s""",
                (release_no,),
            )
            row = cur.fetchone()
            if not row:
                raise ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy gói phát hành.", "release_not_found")
            return {
                "release_no": row[0],
                "schema_version": row[1],
                "effective_at": row[2].astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
                "digest": row[3],
                "key_id": row[4],
                "signature_base64": base64.b64encode(bytes(row[5])).decode("ascii"),
                "package_uri": None if row[6] else f"/v1/knowledge/releases/{row[0]}/package.bin",
                "withdrawn": bool(row[6]),
            }

    def get_release_package_bytes(self, release_no: int) -> bytes:
        status = self.get_release_status(release_no)
        if status["withdrawn"]:
            raise ApiError(410, ApiErrorCode.GONE, "Gói tri thức đã bị thu hồi.", "release_withdrawn")
        return read_staged_object(self.objects, status["digest"])
