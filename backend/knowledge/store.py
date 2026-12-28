"""Dataset persistence using existing admin/meta/kb tables; no publication writes."""
from __future__ import annotations

from copy import deepcopy
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
import threading
import uuid

from backend.identity.models import ApiError, ApiErrorCode
from .bundle import ADAPTER_VERSION, DATASET_KEY, BundleError, ParsedBundle, canonical, parse_bundle, sha


def conflict(reason="dataset_version_conflict"):
    return ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Phiên bản dữ liệu đã tồn tại với nội dung khác.", reason)


def missing():
    return ApiError(404, ApiErrorCode.NOT_FOUND, "Không tìm thấy lô tải lên.", "upload_not_found")


def read_staged_object(objects, digest: str) -> bytes:
    try:
        return objects.get(digest)
    except (BundleError, OSError) as exc:
        reason = exc.issue["code"] if isinstance(exc, BundleError) else "staging_object_missing"
        raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Tệp staging bị thiếu hoặc không khớp checksum; vui lòng tải lên lại.", reason) from exc


class LocalObjects:
    """Content-addressed staging object adapter; only server-generated keys touch disk."""
    def __init__(self, root: Path):
        self.root = root

    def put(self, data: bytes) -> str:
        digest = sha(data)
        self.root.mkdir(parents=True, exist_ok=True)
        target = self.root / digest
        # Atomic publication; interrupted writes never replace a complete object.
        temporary = self.root / (str(uuid.uuid4()) + ".tmp")
        try:
            temporary.write_bytes(data)
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
        return digest

    def get(self, key: str) -> bytes:
        if len(key) != 64 or any(c not in "0123456789abcdef" for c in key):
            raise BundleError("invalid_object_key")
        data = (self.root / key).read_bytes()
        if sha(data) != key:
            raise BundleError("object_checksum_mismatch")
        return data


def metadata(identifier, digest, size, issuer, subject):
    return {"upload_id": identifier, "dataset_key": DATASET_KEY, "adapter_version": ADAPTER_VERSION,
            "sha256": digest, "object_bytes": size, "actor_issuer": issuer, "actor_subject": subject,
            "state": "uploaded", "report": {}, "batch_id": None,
            "created_at": datetime.now(timezone.utc).isoformat()}


def validation(data: bytes) -> tuple[dict, ParsedBundle | None]:
    try:
        bundle = parse_bundle(data)
        return bundle.report(), bundle
    except BundleError as exc:
        return {"valid": False, "errors": [exc.issue], "release_eligible": False}, None
    except (KeyError, TypeError, ValueError, AttributeError, RecursionError):
        # Uploaded JSON is untrusted. Schema errors must not expose payloads or cause a 500.
        return {"valid": False, "errors": [{"code": "invalid_schema", "path": "manifest.json",
                "pointer": "", "line": None}], "release_eligible": False}, None


def ensure_importable(upload, bundle):
    if upload["state"] not in {"validated", "imported"}:
        raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Cần kiểm tra dữ liệu hợp lệ trước khi nhập.", "validation_required")
    if bundle.errors or upload["report"].get("manifest_hash") != bundle.manifest_hash:
        raise conflict("validated_content_changed")


class InMemoryDatasetStore:
    """Explicit test/dev adapter matching transactional staging semantics."""
    def __init__(self, audit):
        self.audit = audit
        self.uploads = {}
        self.objects = {}
        self.batches = {}
        self.rows = {}
        self.sources = {}
        self.items = {}
        self.versions = {}
        self.lock = threading.RLock()

    def event(self, actor, request_id, action, identifier):
        self.audit.record(request_id=request_id, actor_issuer=actor.issuer, actor_subject=actor.subject,
                          action="dataset." + action, resource_type="dataset", resource_id=identifier,
                          outcome="succeeded", reason_code=action + "_ok")

    def upload(self, data, actor, request_id):
        with self.lock:
            identifier, digest = str(uuid.uuid4()), sha(data)
            item = metadata(identifier, digest, len(data), actor.issuer, actor.subject)
            self.event(actor, request_id, "upload", identifier)
            self.objects[digest] = data
            self.uploads[identifier] = item
            return deepcopy(item)

    def get(self, identifier):
        with self.lock:
            if identifier not in self.uploads:
                raise missing()
            return deepcopy(self.uploads[identifier])

    def history(self, offset=0, limit=25):
        with self.lock:
            return deepcopy(sorted(self.uploads.values(), key=lambda r: (r["created_at"], r["upload_id"]), reverse=True)[offset:offset+limit])

    def validate(self, identifier, actor, request_id):
        with self.lock:
            item = self.get(identifier)
            if item["state"] != "uploaded":
                return item
            report, _ = validation(self.objects[item["sha256"]])
            item.update(state="validated" if report["valid"] else "invalid", report=report)
            self.event(actor, request_id, "validate", identifier)
            self.uploads[identifier] = item
            return deepcopy(item)

    def import_upload(self, identifier, actor, request_id):
        with self.lock:
            item = self.get(identifier)
            if item["state"] == "imported":
                return item
            if item["state"] != "validated":
                raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Cần validate trước khi nhập.", "validation_required")
            bundle = parse_bundle(self.objects[item["sha256"]])
            ensure_importable(item, bundle)
            version = bundle.manifest["version"]
            if version in self.versions and self.versions[version] != bundle.manifest_hash:
                raise conflict()
            pending_sources, pending_items = {}, {}
            for row in bundle.rows:
                if not row.kind:
                    continue
                key = (row.kind, row.external_id, row.version)
                target = self.sources if row.kind == "source" else self.items
                if key in target and target[key] != row.body:
                    raise conflict()
                (pending_sources if row.kind == "source" else pending_items)[key] = row.body
            batch_id = self.batches.get(bundle.manifest_hash, len(self.batches) + 1)
            item.update(state="imported", batch_id=batch_id)
            self.event(actor, request_id, "import", identifier)
            self.batches[bundle.manifest_hash] = batch_id
            self.rows[batch_id] = deepcopy(bundle.rows)
            self.sources.update(deepcopy(pending_sources))
            self.items.update(deepcopy(pending_items))
            self.versions[version] = bundle.manifest_hash
            self.uploads[identifier] = item
            return deepcopy(item)


class PostgresDatasetStore:
    def __init__(self, dsn: str, objects: LocalObjects):
        self.dsn, self.objects = dsn, objects

    @contextmanager
    def connect(self):
        import psycopg2
        conn = psycopg2.connect(self.dsn)
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    @staticmethod
    def event(cur, actor, request_id, action, identifier):
        cur.execute("""INSERT INTO admin.audit_event(request_id,actor_issuer,actor_subject,action,
            resource_type,resource_id,outcome,reason_code) VALUES(%s,%s,%s,%s,'dataset',%s,'succeeded',%s)""",
            (request_id, actor.issuer, actor.subject, "dataset." + action, identifier, action + "_ok"))

    @staticmethod
    def fetch(cur, identifier, lock=False):
        cur.execute("SELECT * FROM admin.dataset_upload WHERE upload_id=%s AND dataset_key=%s" + (" FOR UPDATE" if lock else ""), (identifier, DATASET_KEY))
        row = cur.fetchone()
        if row is None:
            raise missing()
        result = dict(zip([c[0] for c in cur.description], row))
        result["upload_id"] = str(result["upload_id"])
        result["created_at"] = result["created_at"].isoformat()
        result.pop("object_key", None)
        return result

    def upload(self, data, actor, request_id):
        digest = self.objects.put(data)
        identifier = str(uuid.uuid4())
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute("""INSERT INTO admin.dataset_upload(upload_id,dataset_key,adapter_version,sha256,
                object_key,object_bytes,actor_issuer,actor_subject) VALUES(%s,%s,%s,%s,%s,%s,%s,%s)""",
                (identifier, DATASET_KEY, ADAPTER_VERSION, digest, digest, len(data), actor.issuer, actor.subject))
            self.event(cur, actor, request_id, "upload", identifier)
            return self.fetch(cur, identifier)

    def get(self, identifier):
        with self.connect() as conn, conn.cursor() as cur:
            return self.fetch(cur, identifier)

    def history(self, offset=0, limit=25):
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT upload_id::text FROM admin.dataset_upload WHERE dataset_key=%s ORDER BY created_at DESC,upload_id DESC OFFSET %s LIMIT %s",
                        (DATASET_KEY, offset, limit))
            identifiers = [r[0] for r in cur.fetchall()]
            return [self.fetch(cur, identifier) for identifier in identifiers]

    def validate(self, identifier, actor, request_id):
        from psycopg2.extras import Json
        with self.connect() as conn, conn.cursor() as cur:
            item = self.fetch(cur, identifier, True)
            if item["state"] != "uploaded":
                return item
            cur.execute("UPDATE admin.dataset_upload SET state='validating' WHERE upload_id=%s", (identifier,))
            report, _ = validation(read_staged_object(self.objects, item["sha256"]))
            cur.execute("UPDATE admin.dataset_upload SET state=%s,report=%s WHERE upload_id=%s",
                        ("validated" if report["valid"] else "invalid", Json(report), identifier))
            self.event(cur, actor, request_id, "validate", identifier)
            return self.fetch(cur, identifier)

    def import_upload(self, identifier, actor, request_id):
        from psycopg2.extras import Json, execute_values
        with self.connect() as conn, conn.cursor() as cur:
            item = self.fetch(cur, identifier, True)
            if item["state"] == "imported":
                return item
            if item["state"] != "validated":
                raise ApiError(409, ApiErrorCode.VERSION_CONFLICT, "Cần validate trước khi nhập.", "validation_required")
            bundle = parse_bundle(read_staged_object(self.objects, item["sha256"]))
            ensure_importable(item, bundle)
            # Serialize imports for this dataset, including conflicting versions in different uploads.
            cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (DATASET_KEY,))
            cur.execute("""SELECT b.manifest_hash FROM meta.import_batch b JOIN admin.dataset_manifest r USING(batch_id)
                WHERE b.dataset=%s AND r.version=%s""",
                (DATASET_KEY, bundle.manifest["version"]))
            if any(r[0] != bundle.manifest_hash for r in cur.fetchall()):
                raise conflict()
            cur.execute("INSERT INTO meta.import_batch(dataset,manifest_hash) VALUES(%s,%s) ON CONFLICT DO NOTHING",
                        (DATASET_KEY, bundle.manifest_hash))
            cur.execute("SELECT batch_id FROM meta.import_batch WHERE dataset=%s AND manifest_hash=%s", (DATASET_KEY, bundle.manifest_hash))
            batch_id = cur.fetchone()[0]
            cur.execute("SELECT 1 FROM meta.source_row WHERE batch_id=%s AND path='manifest.json' AND source_key='/'", (batch_id,))
            if cur.fetchone():
                cur.execute("UPDATE admin.dataset_upload SET state='imported',batch_id=%s WHERE upload_id=%s", (batch_id, identifier))
                self.event(cur, actor, request_id, "import", identifier)
                return self.fetch(cur, identifier)
            raw_rows = [(batch_id, r.path, r.key, Json(r.body)) for r in bundle.rows]
            raw_rows.append((batch_id, "manifest.json", "/", Json(bundle.manifest)))
            execute_values(cur, "INSERT INTO meta.source_row(batch_id,path,source_key,body) VALUES %s ON CONFLICT DO NOTHING", raw_rows)
            cur.execute("SELECT path,source_key,row_id FROM meta.source_row WHERE batch_id=%s", (batch_id,))
            row_ids = {(r[0], r[1]): r[2] for r in cur.fetchall()}
            source_ids, item_ids, new_items = {}, {}, set()
            for row in bundle.rows:
                body_digest = sha(canonical(row.body))
                if row.kind == "source":
                    s = row.body
                    raw_path = {"USDA-PURINE-DATA-2026": "composition/PURINEDATABASEANDDATASOURCES2026.xlsx",
                                "GI-COMPENDIUM-2021": "glycemic/PMC7791047.xml"}.get(row.external_id)
                    source_sha = next((f["sha256"] for f in bundle.manifest["files"] if f["path"] == raw_path), None)
                    cur.execute("""INSERT INTO meta.source(namespace,external_id,version,row_id,title,issuer,uri,sha256,checked_on,rights_note,attributes)
                        VALUES('medical',%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
                        (row.external_id, row.version, row_ids[row.path, row.key], s["title"], s["issuer"], s["url"],
                         source_sha, s["source_checked_on"], s.get("license", s.get("rights_note", "See source scope and original rights; review before publication")),
                         Json(s)))
                    cur.execute("SELECT source_id,attributes FROM meta.source WHERE namespace='medical' AND external_id=%s AND version=%s",
                                (row.external_id, row.version))
                    source_id, old_body = cur.fetchone()
                    if old_body != s:
                        raise conflict()
                    source_ids[row.external_id] = source_id
                elif row.kind:
                    text = row.body.get("text", row.body.get("statement_vi", ""))
                    cur.execute("""INSERT INTO kb.item(kind,external_id,version,topic,language,body,origin_row,sha256,normalized_text)
                        VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING item_id""",
                        (row.kind, row.external_id, row.version, row.body.get("topic", "medical_reference"), row.body.get("language", "vi"),
                         Json(row.body), row_ids[row.path, row.key], body_digest, text))
                    inserted = cur.fetchone()
                    if inserted:
                        new_items.add(inserted[0])
                    cur.execute("SELECT item_id,sha256 FROM kb.item WHERE kind=%s AND external_id=%s AND version=%s",
                                (row.kind, row.external_id, row.version))
                    item_id, old_digest = cur.fetchone()
                    if old_digest != body_digest:
                        raise conflict()
                    item_ids[row.kind, row.external_id] = item_id
            for row in bundle.rows:
                if not row.kind or row.kind == "source":
                    continue
                item_id = item_ids[row.kind, row.external_id]
                expected_citations = {(source_ids[c["source_id"]], c["locator"]) for c in row.citations}
                expected_links = {item_ids["fact", fact_id] for fact_id in row.body.get("evidence_ids", [])}
                if item_id not in new_items:
                    cur.execute("SELECT source_id,locator FROM kb.citation WHERE item_id=%s", (item_id,))
                    if set(cur.fetchall()) != expected_citations:
                        raise conflict("citation_version_conflict")
                    cur.execute("SELECT target_id FROM kb.link WHERE item_id=%s AND relation='references'", (item_id,))
                    if {r[0] for r in cur.fetchall()} != expected_links:
                        raise conflict("link_version_conflict")
                    continue
                for citation in row.citations:
                    cur.execute("INSERT INTO kb.citation(item_id,source_id,locator) VALUES(%s,%s,%s) ON CONFLICT DO NOTHING",
                                (item_id, source_ids[citation["source_id"]], citation["locator"]))
                for fact_id in row.body.get("evidence_ids", []):
                    cur.execute("INSERT INTO kb.link(item_id,relation,target_id) VALUES(%s,'references',%s) ON CONFLICT DO NOTHING",
                                (item_id, item_ids["fact", fact_id]))
            cur.execute("UPDATE admin.dataset_upload SET state='imported',batch_id=%s WHERE upload_id=%s", (batch_id, identifier))
            self.event(cur, actor, request_id, "import", identifier)
            return self.fetch(cur, identifier)
