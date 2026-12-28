"""KB-06 integrated acceptance tests: corpus locks, cross-module PG flow, two-host privacy, and handoff verification."""
from __future__ import annotations

import base64
from copy import deepcopy
import io
import json
import logging
import os
from pathlib import Path
import uuid

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
import httpx
import pytest

from backend.identity.log_sanitizer import SecretRedactingFilter
from backend.knowledge.acceptance import (
    DEFAULT_OUTPUT_PATH,
    collect_corpus_versions,
    collect_package_and_rule_channels,
    collect_unapproved_and_missing_branches,
    summarize_retrieval,
    verify_kb06_handoff,
)
from backend.knowledge.benchmark import run as run_retrieval_benchmark
from backend.knowledge.bundle import build_bundle, canonical, sha
from backend.knowledge.rag import ChatAdapter, RagSettings
from backend.knowledge.release import KnowledgeReleaseSigner
from backend.knowledge.store import LocalObjects, PostgresDatasetStore
from backend.knowledge.worker import RagWorker
from backend.tests.test_id01_auth import _build_test_env, _login_admin

ROOT = Path(__file__).resolve().parents[2]


def _pg_dsn() -> str | None:
    for var in ("KB06_TEST_DSN", "KB05_TEST_DSN", "KB04_TEST_DSN", "KB03_TEST_DSN", "KB01_TEST_DSN"):
        val = os.environ.get(var)
        if val:
            return val
    return None


def test_kb06_corpus_versions_cat06_lock_and_branches():
    corpus = collect_corpus_versions()
    assert corpus["cat06_overlap_verified"] is True

    med_counts = corpus["batches"]["medical-reference"]["counts"]
    assert med_counts["sources"] == 58
    assert med_counts["facts"] == 102
    assert med_counts["rag_chunks"] == 102
    assert med_counts["purine_rows"] == 516
    assert med_counts["gi_compendium_rows"] == 940
    assert med_counts["gi_reviewed_rows"] == 940
    assert med_counts["condition_groups"] == 5
    assert med_counts["assessment_steps"] == 16
    assert med_counts["condition_cases"] == 37
    assert med_counts["retrieval_cases"] == 69

    demo_counts = corpus["batches"]["demo-fixture"]["counts"]
    assert demo_counts["products"] == 10
    assert demo_counts["evaluation_cases"] == 15
    assert demo_counts["rag_chunks_approved_fixture"] == 9
    assert demo_counts["rag_chunks_draft_fixture"] == 1
    assert demo_counts["rag_retrieval_cases"] == 6

    channels = collect_package_and_rule_channels()
    assert channels["production_release_channel"]["approved_clinical_rules_count"] == 0
    assert channels["production_release_channel"]["published_real_release_no"] is None
    assert (
        channels["production_release_channel"]["clinical_rule_approval_status"]
        == "source_checked_integration_data_pending_clinical_rule_approval"
    )
    assert channels["demo_fixture_channel"]["verified_vectors"]["release_2_withdrawn"]["withdrawn"] is True

    branches = collect_unapproved_and_missing_branches()
    assert branches["assessment_paths_count"] == 16
    assert branches["empty_profile_state"] == "NOT_EVALUATED"
    assert branches["unlisted_condition_state"] == "INSUFFICIENT_DATA"


@pytest.mark.parametrize(
    "tamper",
    ["cat06_lock", "batch_digest", "vectors_digest", "approved_rules_nonzero", "medical_total", "missing_tc"],
)
def test_kb06_handoff_verifier_rejects_tampering(tamper: str):
    if not DEFAULT_OUTPUT_PATH.exists():
        pytest.skip("docs/evidence/KB-06.json not generated yet")
    baseline = json.loads(DEFAULT_OUTPUT_PATH.read_text(encoding="utf-8"))
    verify_kb06_handoff(baseline)

    mutated = deepcopy(baseline)
    if tamper == "cat06_lock":
        mutated["corpus"]["cat06_lock_sha256"] = "0" * 64
    elif tamper == "batch_digest":
        mutated["corpus"]["batches"]["medical-reference"]["batch_digest"] = "0" * 64
    elif tamper == "vectors_digest":
        mutated["channels"]["vectors_contract_sha256"] = "0" * 64
    elif tamper == "approved_rules_nonzero":
        mutated["channels"]["production_release_channel"]["approved_clinical_rules_count"] = 1
    elif tamper == "medical_total":
        mutated["retrieval"]["medical"]["total"] = 68
    elif tamper == "missing_tc":
        mutated["acceptance_cases"]["TC-11"]["status"] = "FAIL"

    with pytest.raises(ValueError):
        verify_kb06_handoff(mutated)


def test_kb06_integrated_postgres_pipeline(tmp_path: Path):
    dsn = _pg_dsn()
    if not dsn:
        pytest.skip("KB06_TEST_DSN / KB01_TEST_DSN not set (requires disposable PostgreSQL)")
    import psycopg2
    from psycopg2.extras import Json

    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("DROP SCHEMA IF EXISTS admin,kb,catalog,sync,meta CASCADE")
        for migration in sorted((ROOT / "database/postgresql").glob("[0-9]*_*.sql")):
            cur.execute(migration.read_text(encoding="utf-8"))

    client, _, _, app = _build_test_env()
    app.state.identity_settings.database_dsn = dsn
    objects = LocalObjects(tmp_path / "objects")
    app.state.dataset_store = PostgresDatasetStore(dsn, objects)
    app.state.knowledge_objects = objects
    signer = KnowledgeReleaseSigner.from_env()
    app.state.knowledge_signer = signer

    # AD-TC-03: stage real medical bundle via Web Admin API -> validate -> import -> verify idempotency and zero auto-release.
    med_zip = build_bundle(ROOT / "datasets/medical", "2026-12-07")
    editor_csrf, _ = _login_admin(client, subject="kb06-editor", username="editor", roles=["dataset_editor"])
    up_res = client.post(
        "/v1/admin/dataset-uploads?dataset_key=medical-reference",
        headers={"X-CSRF-Token": editor_csrf, "Content-Type": "application/zip"},
        content=med_zip,
    )
    assert up_res.status_code == 201, up_res.text
    upload_id = up_res.json()["upload_id"]
    val_res = client.post(f"/v1/admin/dataset-uploads/{upload_id}/validate", headers={"X-CSRF-Token": editor_csrf})
    assert val_res.status_code == 200 and val_res.json()["state"] == "validated", val_res.text

    imp_res = client.post(f"/v1/admin/dataset-uploads/{upload_id}/import", headers={"X-CSRF-Token": editor_csrf})
    assert imp_res.status_code == 200 and imp_res.json()["state"] == "imported", imp_res.text
    # Idempotent re-import must not duplicate rows or approvals/releases.
    imp2_res = client.post(f"/v1/admin/dataset-uploads/{upload_id}/import", headers={"X-CSRF-Token": editor_csrf})
    assert imp2_res.status_code == 200

    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM meta.source")
        assert cur.fetchone()[0] == 58
        cur.execute("SELECT kind, count(*) FROM kb.item GROUP BY kind")
        kind_counts = dict(cur.fetchall())
        assert kind_counts["fact"] == 102
        assert kind_counts["chunk"] == 102
        assert kind_counts["purine"] == 516
        assert kind_counts["gi_raw"] == 940
        assert kind_counts["gi_reviewed"] == 940
        assert kind_counts["assessment_path"] == 16
        cur.execute("SELECT count(*) FROM kb.approval")
        assert cur.fetchone()[0] == 0
        cur.execute("SELECT count(*) FROM kb.release")
        assert cur.fetchone()[0] == 0

        # Seed a test rule linked to a real staged source + select a staged sodium chunk for KB-04/03/05 flow.
        cur.execute("SELECT source_id, external_id FROM meta.source ORDER BY source_id LIMIT 1")
        src_pk, src_ext = cur.fetchone()
        cur.execute(
            """SELECT i.item_id, i.external_id, i.body
               FROM kb.item i
               WHERE i.kind='chunk' AND i.topic='sodium'
               ORDER BY i.item_id LIMIT 1"""
        )
        chunk_id, chunk_ext, chunk_body = cur.fetchone()
        chunk_pop = chunk_body.get("population", "adults")
        chunk_scope = chunk_body.get("source_scope", "WHO")

        rule_body = {
            "rule_type": "nutrient_limit",
            "metric": "sodium_mg",
            "population": chunk_pop,
            "allowed_populations": [chunk_pop],
            "source_scopes": [chunk_scope],
            "required_inputs": ["sodium_mg"],
            "effect_level": "RED",
            "operator": ">",
            "unit": "mg",
            "source_ids": [src_ext],
        }
        cur.execute("SELECT batch_id FROM meta.import_batch ORDER BY batch_id LIMIT 1")
        batch_id = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO meta.source_row(batch_id,path,source_key,body) VALUES(%s,'kb06-rule.json','kb06.sodium.rule',%s) RETURNING row_id",
            (batch_id, Json(rule_body)),
        )
        rule_row = cur.fetchone()[0]
        cur.execute(
            """INSERT INTO kb.item(kind,external_id,version,topic,language,body,origin_row,sha256,normalized_text)
               VALUES('rule','kb06.sodium.rule','1','sodium','vi',%s,%s,%s,'natri khau phan') RETURNING item_id""",
            (Json(rule_body), rule_row, sha(canonical(rule_body))),
        )
        rule_id = cur.fetchone()[0]
        cur.execute("INSERT INTO kb.citation(item_id,source_id,locator) VALUES(%s,%s,'Table 1')", (rule_id, src_pk))

    # RBAC check (KB-04): system_admin without clinical_reviewer cannot approve rule -> 403.
    client.cookies.clear()
    sys_csrf, _ = _login_admin(client, subject="sys-1", username="sysadmin", roles=["system_admin"])
    rule_detail = client.get(f"/v1/admin/knowledge/items/{rule_id}").json()
    denied_rule = client.post(
        f"/v1/admin/knowledge/items/{rule_id}/review",
        headers={"X-CSRF-Token": sys_csrf},
        json={"verdict": "approve", "expected_digest": rule_detail["digest"], "reason": "Unauthorized rule signoff"},
    )
    assert denied_rule.status_code == 403
    assert denied_rule.json()["reason_code"] == "clinical_review_required"

    # clinical_reviewer approves rule; knowledge_reviewer approves chunk & checks stale digest conflict (409).
    client.cookies.clear()
    clin_csrf, _ = _login_admin(client, subject="clin-1", username="clinical", roles=["clinical_reviewer"])
    assert (
        client.post(
            f"/v1/admin/knowledge/items/{rule_id}/review",
            headers={"X-CSRF-Token": clin_csrf},
            json={"verdict": "approve", "expected_digest": rule_detail["digest"], "reason": "KB-06 test rule"},
        ).status_code
        == 200
    )

    client.cookies.clear()
    rev_csrf, _ = _login_admin(client, subject="rev-1", username="reviewer", roles=["knowledge_reviewer"])
    chunk_detail = client.get(f"/v1/admin/knowledge/items/{chunk_id}").json()
    assert (
        client.post(
            f"/v1/admin/knowledge/items/{chunk_id}/review",
            headers={"X-CSRF-Token": rev_csrf},
            json={"verdict": "approve", "expected_digest": chunk_detail["digest"], "reason": "Approve staged chunk"},
        ).status_code
        == 200
    )
    stale = client.post(
        f"/v1/admin/knowledge/items/{chunk_id}/review",
        headers={"X-CSRF-Token": rev_csrf},
        json={"verdict": "withdraw", "expected_digest": "0" * 64, "reason": "Stale digest check"},
    )
    assert stale.status_code == 409

    # TC-10, TC-13, TC-23: Two host/model configs + failure modes + NFR-08 log sanitization.
    log_stream = io.StringIO()
    handler = logging.StreamHandler(log_stream)
    redacted_llm_token = f"fixture-token-{uuid.uuid4().hex}"
    redacted_signing_seed = f"fixture-seed-{uuid.uuid4().hex}"
    handler.addFilter(SecretRedactingFilter(secrets=(dsn, redacted_llm_token, redacted_signing_seed)))
    kb_logger = logging.getLogger("kb06.acceptance.test")
    kb_logger.setLevel(logging.INFO)
    kb_logger.handlers = [handler]
    kb_logger.propagate = False

    captured_requests: list[tuple[str, str, dict]] = []

    def make_host_transport(host_tag: str, response_fn):
        def _handler(request: httpx.Request) -> httpx.Response:
            payload = json.loads(request.content.decode("utf-8"))
            captured_requests.append((host_tag, request.url.path, payload))
            kb_logger.info(
                "host=%s path=%s token=%s dsn=%s seed=%s",
                host_tag,
                request.url.path,
                redacted_llm_token,
                dsn,
                redacted_signing_seed,
            )
            return response_fn(request, payload)

        return httpx.MockTransport(_handler)

    # Host A (with prefix /proxy/v1, model-a)
    cfg_a = RagSettings(
        host_alias="host-a",
        base_url="https://llm-a.example.test/proxy/v1",
        model="model-a",
        api_key=redacted_llm_token,
        max_attempts=1,
    )
    adapter_a = ChatAdapter(
        cfg_a,
        make_host_transport(
            "host-a",
            lambda _req, _p: httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "message": {
                                "content": json.dumps(
                                    {
                                        "explanation": "Thông tin tham khảo natri từ nguồn đã kiểm duyệt.",
                                        "source_ids": [chunk_ext],
                                    }
                                )
                            }
                        }
                    ]
                },
            ),
        ),
    )
    worker_a = RagWorker(dsn, cfg_a, adapter_a)
    job_a = worker_a.enqueue(rule_id, "natri")
    assert worker_a.run_once() is True

    # Host B (no prefix, model-b) -> approved explanation candidate for KB-05 release.
    cfg_b = RagSettings(
        host_alias="host-b",
        base_url="https://llm-b.example.test/v1",
        model="model-b",
        api_key=redacted_llm_token,
        max_attempts=1,
    )
    adapter_b = ChatAdapter(
        cfg_b,
        make_host_transport(
            "host-b",
            lambda _req, _p: httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "message": {
                                "content": json.dumps(
                                    {
                                        "explanation": "Giá trị natri cần đọc theo đúng đơn vị và khẩu phần trên nhãn.",
                                        "source_ids": [chunk_ext],
                                    }
                                )
                            }
                        }
                    ]
                },
            ),
        ),
    )
    worker_b = RagWorker(dsn, cfg_b, adapter_b)
    job_b = worker_b.enqueue(rule_id, "natri")
    assert worker_b.run_once() is True

    # Failure cases: timeout, 401 host_auth, invalid_citation, invalid_output -> must never enter review or release.
    fail_cases = [
        ("host-fail-timeout", lambda _r, _p: (_ for _ in ()).throw(httpx.ReadTimeout("timeout")), "host_timeout"),
        ("host-fail-auth", lambda _r, _p: httpx.Response(401), "host_auth"),
        (
            "host-fail-cit",
            lambda _r, _p: httpx.Response(
                200, json={"choices": [{"message": {"content": json.dumps({"explanation": "ok", "source_ids": ["invented"]})}}]}
            ),
            "invalid_citation",
        ),
        (
            "host-fail-shape",
            lambda _r, _p: httpx.Response(200, json={"choices": [{"message": {"content": json.dumps({"answer": "bad"})}}]}),
            "invalid_output",
        ),
    ]
    failed_job_ids: list[int] = []
    for alias, fn, expected_err in fail_cases:
        f_cfg = RagSettings(host_alias=alias, base_url=f"https://{alias}.example.test/v1", model="model-fail", max_attempts=1)
        f_worker = RagWorker(dsn, f_cfg, ChatAdapter(f_cfg, make_host_transport(alias, fn)))
        f_job = f_worker.enqueue(rule_id, "natri")
        failed_job_ids.append(f_job)
        assert f_worker.run_once() is True
        detail = client.get(f"/v1/admin/rag/jobs/{f_job}").json()
        assert detail["state"] == "failed"
        assert detail["error_code"] == expected_err
        assert detail["explanation"] is None

    # Verify paths, models, and strict privacy boundary on outbound payloads & logs.
    host_a_req = next(r for r in captured_requests if r[0] == "host-a")
    host_b_req = next(r for r in captured_requests if r[0] == "host-b")
    assert host_a_req[1] == "/proxy/v1/chat/completions"
    assert host_a_req[2]["model"] == "model-a"
    assert host_b_req[1] == "/v1/chat/completions"
    assert host_b_req[2]["model"] == "model-b"
    for _, _, payload in captured_requests:
        user_msg = json.loads(payload["messages"][1]["content"])
        assert set(user_msg.keys()) == {"topic", "sources"}
        for c in user_msg["sources"]:
            assert set(c.keys()) == {"source_id", "version", "text"}
    logged = log_stream.getvalue()
    assert redacted_llm_token not in logged and redacted_signing_seed not in logged and dsn not in logged

    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM kb.release")
        assert cur.fetchone()[0] == 0

    # KB-04 explanation approval + KB-05 signed publish + withdrawal + impact tracking.
    exps = client.get("/v1/admin/knowledge/explanations").json()["items"]
    exp_b = next(e for e in exps if e["job_id"] == job_b)
    assert (
        client.post(
            f"/v1/admin/knowledge/explanations/{job_b}/review",
            headers={"X-CSRF-Token": rev_csrf},
            json={"verdict": "approve", "expected_digest": exp_b["digest"], "reason": "Grounded explanation OK"},
        ).status_code
        == 200
    )

    client.cookies.clear()
    pub_csrf, _ = _login_admin(client, subject="pub-1", username="publisher", roles=["release_publisher"])
    rel_res = client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": pub_csrf},
        json={"item_ids": [chunk_id, rule_id], "explanation_job_ids": [job_b], "reason": "KB-06 integration release"},
    )
    assert rel_res.status_code == 201, rel_res.text
    cur_rel = client.get("/v1/knowledge/releases/current").json()
    assert cur_rel["release_no"] == 1 and cur_rel["withdrawn"] is False
    pkg_bin = client.get(cur_rel["package_uri"]).content
    assert sha(pkg_bin) == cur_rel["digest"]
    Ed25519PublicKey.from_public_bytes(signer.public_key_bytes()).verify(
        base64.b64decode(cur_rel["signature_base64"]),
        bytes.fromhex(cur_rel["digest"]),
    )

    # Withdraw chunk -> release #1 appears in affected_releases and package.bin returns 410.
    client.cookies.clear()
    rev_csrf2, _ = _login_admin(client, subject="rev-2", username="reviewer2", roles=["knowledge_reviewer"])
    chunk_after_app = client.get(f"/v1/admin/knowledge/items/{chunk_id}").json()
    assert (
        client.post(
            f"/v1/admin/knowledge/items/{chunk_id}/review",
            headers={"X-CSRF-Token": rev_csrf2},
            json={"verdict": "withdraw", "expected_digest": chunk_after_app["digest"], "reason": "Recall test AD-TC-03"},
        ).status_code
        == 200
    )
    withdrawn_detail = client.get(f"/v1/admin/knowledge/items/{chunk_id}").json()
    assert any(r["release_no"] == 1 for r in withdrawn_detail["affected_releases"])
    assert client.get("/v1/knowledge/releases/1").json()["withdrawn"] is True
    assert client.get("/v1/knowledge/releases/1/package.bin").status_code == 410

    # TC-10: Run live 6+69 retrieval benchmark on disposable PostgreSQL.
    bench_out = tmp_path / "kb06-retrieval.json"
    run_retrieval_benchmark(dsn, bench_out)
    bench_doc = json.loads(bench_out.read_text(encoding="utf-8"))
    ret_summary = summarize_retrieval(bench_doc)
    assert ret_summary["demo"]["total"] == 6
    assert ret_summary["demo"]["passed"] == 6
    assert ret_summary["demo"]["forbidden_cases"] == []
    assert ret_summary["medical"]["total"] == 69
    assert ret_summary["medical"]["forbidden_cases"] == []
    assert ret_summary["medical"]["content_review_evaluated"] is False
