"""KB-01 adapter and AD-TC-03 staging/RBAC verification, with optional real PostgreSQL."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import uuid
import zipfile

import pytest
from backend.identity.audit import InMemoryAuditLogger
from backend.identity.models import ApiError, AuthenticatedActor
from backend.knowledge.bundle import DATASET_KEY, build_bundle, canonical, parse_bundle, sha
from backend.knowledge.store import InMemoryDatasetStore, LocalObjects, PostgresDatasetStore, read_staged_object, validation
from backend.tests.test_id01_auth import _build_test_env, _login_admin

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def bundle():
    return build_bundle(ROOT / "datasets/medical", "2026-12-07")


def changed_bundle(bundle, path, mutate):
    with zipfile.ZipFile(io.BytesIO(bundle)) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    is_lines = path.endswith("jsonl")
    value = [json.loads(line) for line in files[path].splitlines()] if is_lines else json.loads(files[path])
    mutate(value)
    files[path] = b"\n".join(canonical(row) for row in value) if is_lines else canonical(value)
    manifest = json.loads(files["manifest.json"])
    for entry in manifest["files"]:
        if entry["path"] == path:
            entry.update(sha256=sha(files[path]), bytes=len(files[path]))
    files["manifest.json"] = canonical(manifest)
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return output.getvalue()


def actor():
    return AuthenticatedActor(actor_id="kb-editor", username="kb-editor", issuer="urn:test", subject="editor",
                              roles=["dataset_editor"], audience="nutriguard-admin")


def upload_valid(store, bundle):
    upload = store.upload(bundle, actor(), str(uuid.uuid4()))
    result = store.validate(upload["upload_id"], actor(), str(uuid.uuid4()))
    assert result["state"] == "validated", result
    return result["upload_id"]


def test_full_corpus_counts_provenance_and_raw_preservation(bundle):
    parsed = parse_bundle(bundle)
    assert not parsed.errors
    counts = parsed.report()["counts"]
    assert {k: counts[k] for k in ("source", "fact", "chunk", "purine", "gi_raw", "gi_reviewed", "assessment_path")} == {
        "source": 58, "fact": 102, "chunk": 102, "purine": 516, "gi_raw": 940, "gi_reviewed": 940, "assessment_path": 16}
    fact = next(r for r in parsed.rows if r.kind == "fact")
    assert fact.citations[0]["source_id"] in parsed.sources and fact.citations[0]["locator"]
    purine = [r.body for r in parsed.rows if r.kind == "purine"]
    assert sum(r["measurements"]["total_four_purine_bases"]["status"] == "not_detected" for r in purine) == 2
    assert all(r["measurements"]["total_four_purine_bases"]["value"] is None for r in purine
               if r["measurements"]["total_four_purine_bases"]["status"] == "not_detected")
    assert parsed.report()["release_eligible"] is False
    assert build_bundle(ROOT / "datasets/medical", "2026-12-07") == bundle


@pytest.mark.parametrize("path,mutate,code", [
    ("facts.json", lambda d: d["facts"][0]["citations"][0].update(source_id="missing"), "invalid_citation"),
    ("facts.json", lambda d: next(r for r in d["facts"] if "measurement" in r)["measurement"].update(basis="per_serving"), "invalid_unit_basis"),
    ("facts.json", lambda d: d["facts"][0].update(automated_personal_limit=True), "personal_limit_not_allowed"),
    ("glycemic/gi_reviewed_2021.jsonl", lambda d: d[0].update(automatic_sku_match=True), "unapproved_sku_inference"),
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].update(basis_unit="mg/day"), "invalid_basis"),
    ("sources.json", lambda d: d["sources"].append(deepcopy(d["sources"][0])), "invalid_or_duplicate_id"),
    ("facts.json", lambda d: d.update(schema_version=2), "unsupported_schema"),
    ("retrieval_cases.json", lambda d: d["cases"][0].update(must_find=["missing-chunk"]), "unknown_chunk"),
])
def test_reports_invalid_rows_without_import(bundle, path, mutate, code):
    report, _ = validation(changed_bundle(bundle, path, mutate))
    assert not report["valid"]
    assert any(e["code"] == code and e["path"] == path and e["pointer"] for e in report["errors"])


@pytest.mark.parametrize("path,mutate,code", [
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].pop("source_id"), "missing_source_id"),
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].update(source_id=None), "missing_source_id"),
    ("glycemic/gi_compendium_2021.jsonl", lambda d: d[0].pop("source_id"), "missing_source_id"),
    ("glycemic/gi_reviewed_2021.jsonl", lambda d: d[0].pop("source_id"), "missing_source_id"),
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].update(source_id=""), "invalid_source_id"),
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].update(source_id="   "), "invalid_source_id"),
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].update(source_id=123), "invalid_source_id"),
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].update(source_id=["USDA-PURINE-DATA-2026"]), "invalid_source_id"),
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].update(source_id={"id": "x"}), "invalid_source_id"),
    ("composition/usda_purine_2026.jsonl", lambda d: d[0].update(source_id="MISSING-SOURCE"), "unknown_source"),
    ("rag_chunks.jsonl", lambda d: d[0].update(evidence_ids=["missing-fact"]), "unknown_reference"),
    ("glycemic/gi_reviewed_2021.jsonl", lambda d: d[0].update(evidence_ids=["missing-fact"]), "unknown_reference"),
])
def test_source_id_validation_errors_with_location(bundle, path, mutate, code):
    report, _ = validation(changed_bundle(bundle, path, mutate))
    assert not report["valid"]
    assert any(
        e["code"] == code and e["path"] == path and e["line"] == 1
        and e["pointer"] in {"/0/source_id", "/0/evidence_ids"}
        for e in report["errors"]
    ), report["errors"]


def test_invalid_source_id_bundle_cannot_be_imported(bundle):
    bad = changed_bundle(bundle, "composition/usda_purine_2026.jsonl", lambda d: d[0].pop("source_id"))
    store = InMemoryDatasetStore(InMemoryAuditLogger())
    upload = store.upload(bad, actor(), str(uuid.uuid4()))
    checked = store.validate(upload["upload_id"], actor(), str(uuid.uuid4()))
    assert checked["state"] == "invalid"
    assert checked["report"]["valid"] is False
    assert any(e["code"] == "missing_source_id" and e["line"] == 1 for e in checked["report"]["errors"])
    with pytest.raises(ApiError) as error:
        store.import_upload(upload["upload_id"], actor(), str(uuid.uuid4()))
    assert error.value.status_code == 409
    assert not store.batches and not store.items and not store.sources and not store.rows
    client, _, _, _ = _build_test_env()
    csrf, _ = _login_admin(client, subject="editor", username="editor", roles=["dataset_editor"])
    headers = {"Content-Type": "application/zip", "X-CSRF-Token": csrf}
    created = client.post("/v1/admin/dataset-uploads?dataset_key=" + DATASET_KEY, content=bad, headers=headers)
    assert created.status_code == 201
    base = "/v1/admin/dataset-uploads/" + created.json()["upload_id"]
    validated = client.post(base + "/validate", headers=headers)
    assert validated.status_code == 200 and validated.json()["state"] == "invalid"
    assert client.post(base + "/import", headers=headers).status_code == 409


def test_archive_checksum_and_paths(bundle):
    with zipfile.ZipFile(io.BytesIO(bundle)) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data + b" " if name == "facts.json" else data)
    report, _ = validation(output.getvalue())
    assert report["errors"][0]["code"] == "checksum_mismatch"
    with zipfile.ZipFile(output, "a") as archive:
        archive.writestr("../escape.json", b"{}")
    assert validation(output.getvalue())[0]["errors"][0]["code"] == "unexpected_or_missing_files"
    assert validation(b"not a zip")[0]["valid"] is False


def test_zip_bomb_stream_limit_rejects_oversized_entry(bundle, monkeypatch):
    monkeypatch.setattr("backend.knowledge.bundle.MAX_EXPANDED_BYTES", 1024)
    report, _ = validation(bundle)
    assert not report["valid"]
    assert report["errors"][0]["code"] == "archive_size_or_encryption"


def test_missing_or_corrupt_staged_object_maps_to_api_error(tmp_path):
    objects = LocalObjects(tmp_path)
    digest = objects.put(b"hello")
    (tmp_path / digest).unlink()
    with pytest.raises(ApiError) as missing_err:
        read_staged_object(objects, digest)
    assert missing_err.value.status_code == 409
    assert missing_err.value.reason_code == "staging_object_missing"
    (tmp_path / digest).write_bytes(b"tampered")
    with pytest.raises(ApiError) as corrupt_err:
        read_staged_object(objects, digest)
    assert corrupt_err.value.status_code == 409
    assert corrupt_err.value.reason_code == "object_checksum_mismatch"


def test_api_staging_flow_rbac_csrf_history_and_report(bundle):
    client, audit, _, app = _build_test_env()
    assert client.get("/v1/admin/datasets").status_code == 401
    csrf, me = _login_admin(client, subject="editor", username="editor", roles=["dataset_editor"])
    url = "/v1/admin/dataset-uploads?dataset_key=" + DATASET_KEY
    headers = {"Content-Type": "application/zip", "X-CSRF-Token": csrf}
    assert client.post(url, content=bundle, headers={"Content-Type": "application/zip"}).status_code == 403
    assert client.post(url, content=bundle, headers={**headers, "Content-Type": "text/plain"}).status_code == 415
    created = client.post(url, content=bundle, headers=headers)
    assert created.status_code == 201, created.text
    identifier = created.json()["upload_id"]
    base = "/v1/admin/dataset-uploads/" + identifier
    assert client.post(base + "/import", headers=headers).status_code == 409
    checked = client.post(base + "/validate", headers=headers)
    assert checked.status_code == 200 and checked.json()["state"] == "validated"
    imported = client.post(base + "/import", headers=headers)
    assert imported.status_code == 200 and imported.json()["state"] == "imported"
    assert client.post(base + "/import", headers=headers).json()["batch_id"] == imported.json()["batch_id"]
    assert client.get(base + "/report").json()["counts"]["fact"] == 102
    assert client.get("/v1/admin/dataset-uploads").json()["items"][0]["upload_id"] == identifier
    assert any(e.action == "dataset.import" and e.actor_subject == "editor" for e in audit.list_events())
    client.cookies.clear()
    _login_admin(client, subject="catalog-editor", username="catalog", roles=["catalog_editor"])
    assert client.get(base).status_code == 403
    client.cookies.clear()
    reviewer_csrf, _ = _login_admin(client, subject="reviewer", username="reviewer", roles=["knowledge_reviewer"])
    assert client.get(base).status_code == 200
    assert client.post(base + "/validate", headers={"X-CSRF-Token": reviewer_csrf}).status_code == 403


def check_idempotent_conflict_and_atomicity(store, bundle):
    first = upload_valid(store, bundle)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: store.import_upload(first, actor(), str(uuid.uuid4())), range(2)))
    assert results[0]["batch_id"] == results[1]["batch_id"]
    second = upload_valid(store, bundle)
    assert store.import_upload(second, actor(), str(uuid.uuid4()))["batch_id"] == results[0]["batch_id"]
    changed = changed_bundle(bundle, "sources.json", lambda d: d["sources"][0].update(title="Changed title"))
    third = upload_valid(store, changed)
    with pytest.raises(ApiError) as error:
        store.import_upload(third, actor(), str(uuid.uuid4()))
    assert error.value.status_code == 409
    assert store.get(third)["state"] == "validated"
    # A new snapshot version cannot silently overwrite an existing source version either.
    with zipfile.ZipFile(io.BytesIO(changed)) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    manifest = json.loads(files["manifest.json"])
    manifest["version"] = "2026-12-08"
    files["manifest.json"] = canonical(manifest)
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    fourth = upload_valid(store, output.getvalue())
    with pytest.raises(ApiError):
        store.import_upload(fourth, actor(), str(uuid.uuid4()))
    assert store.get(fourth)["state"] == "validated"


def test_in_memory_repeated_import_and_version_conflict(bundle):
    store = InMemoryDatasetStore(InMemoryAuditLogger())
    check_idempotent_conflict_and_atomicity(store, bundle)
    assert len(store.batches) == 1 and len(store.sources) == 58
    assert len([k for k in store.items if k[0] == "fact"]) == 102


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
def test_dataset_runtime_permissions(app_dsn, bundle, tmp_path):
    store = PostgresDatasetStore(app_dsn("ng_catalog"), LocalObjects(tmp_path))
    identifier = upload_valid(store, bundle)
    result = store.import_upload(identifier, actor(), str(uuid.uuid4()))
    assert result["state"] == "imported"
    assert store.history()[0]["upload_id"] == identifier
    assert store.get(identifier)["batch_id"] == result["batch_id"]


def test_postgres_staging(bundle, tmp_path):
    """Set KB01_TEST_DSN to a disposable database; schema reset is explicit in the variable contract."""
    dsn = os.environ.get("KB01_TEST_DSN")
    if not dsn:
        pytest.skip("KB01_TEST_DSN not set (requires disposable PostgreSQL)")
    import psycopg2
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("DROP SCHEMA IF EXISTS admin,kb,catalog,sync,meta CASCADE")
        for migration in sorted((ROOT / "database/postgresql").glob("*.sql")):
            cur.execute(migration.read_text(encoding="utf-8"))
    store = PostgresDatasetStore(dsn, LocalObjects(tmp_path))
    check_idempotent_conflict_and_atomicity(store, bundle)
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("SELECT kind,count(*) FROM kb.item GROUP BY kind")
        counts = dict(cur.fetchall())
        assert counts["fact"] == 102 and counts["gi_raw"] == counts["gi_reviewed"] == 940
        cur.execute("SELECT count(*) FROM meta.import_batch")
        assert cur.fetchone()[0] == 1
        cur.execute("SELECT count(*) FROM kb.approval")
        assert cur.fetchone()[0] == 0
        cur.execute("SELECT count(*) FROM kb.current_release")
        assert cur.fetchone()[0] == 0
        cur.execute("SELECT count(*) FROM kb.citation c JOIN meta.source s USING(source_id) WHERE length(c.locator)>0")
        assert cur.fetchone()[0] >= 204
    # Exercise the real store through HTTP with the existing ID-01 session implementation.
    client, _, _, app = _build_test_env()
    app.state.dataset_store = store
    csrf, _ = _login_admin(client, subject="editor", username="editor", roles=["dataset_editor"])
    headers = {"X-CSRF-Token": csrf, "Content-Type": "application/zip"}
    result = client.post("/v1/admin/dataset-uploads?dataset_key=" + DATASET_KEY, content=bundle, headers=headers)
    assert result.status_code == 201
    base = "/v1/admin/dataset-uploads/" + result.json()["upload_id"]
    assert client.post(base + "/validate", headers=headers).json()["state"] == "validated"
    assert client.post(base + "/import", headers=headers).json()["batch_id"] == 1
