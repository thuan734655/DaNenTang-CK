"""KB-04 knowledge review, diff, explanation approval, and withdrawal impact tests."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import uuid

import pytest

from backend.identity.models import ApiError
from backend.knowledge.bundle import canonical, sha
from backend.knowledge.review import check_explanation_grounding, compute_dict_diff, is_demo_item
from backend.tests.test_id01_auth import _build_test_env, _login_admin

ROOT = Path(__file__).resolve().parents[2]


def test_unit_grounding_diff_and_demo_separation():
    check_explanation_grounding("Giới hạn tham khảo 150mg mỗi khẩu phần.", ["Mức tham khảo 150 mg trên khẩu phần."])
    with pytest.raises(ApiError) as err:
        check_explanation_grounding("Ngưỡng an toàn 500 mg cho mọi người.", ["Mức tham khảo 1500 mg trên khẩu phần."])
    assert err.value.status_code == 422
    assert err.value.reason_code == "ungrounded_numeric_claim"

    diff = compute_dict_diff({"statement_vi": "Cũ", "population": "adults"}, {"statement_vi": "Mới", "population": "adults"})
    assert diff == [{"field": "statement_vi", "before": "Cũ", "after": "Mới"}]
    assert is_demo_item("fixture_sodium", {"scope": "adults"}) is True
    assert is_demo_item("sodium", {"scope": "demo"}) is True
    assert is_demo_item("sodium", {"population": "adults"}) is False


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
def test_knowledge_page_reads_as_runtime_role(app_dsn):
    client, _, _, app = _build_test_env()
    app.state.identity_settings.database_dsn = app_dsn("ng_catalog")
    _login_admin(client, subject="sysadmin-1", username="admin", roles=["system_admin"])
    for path in ("datasets", "dataset-uploads", "knowledge/items", "knowledge/sources", "knowledge/explanations",
                 "knowledge/eligible", "rag/jobs"):
        response = client.get("/v1/admin/" + path)
        assert response.status_code == 200, (path, response.text)


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
def test_runtime_cannot_bypass_review_scope(app_dsn):
    from contextlib import closing
    import psycopg2

    with closing(psycopg2.connect(app_dsn("ng_catalog"))) as conn, conn.cursor() as cur:
        cur.execute("""SELECT has_table_privilege('meta.review','INSERT'),
                              has_column_privilege('meta.source_row','body','SELECT'),
                              has_column_privilege('kb.item','body','UPDATE'),
                              has_table_privilege('admin.dataset_upload','DELETE')""")
        assert cur.fetchone() == (False, False, False, False)
        with pytest.raises(psycopg2.errors.WithCheckOptionViolation):
            cur.execute("""INSERT INTO admin.knowledge_review
                (actor,capacity,verdict,subject,subject_sha256,reason)
                VALUES ('test','editor','approve','label/1',%s,'wrong scope')""", ("a" * 64,))


def test_kb04_postgres_review_diff_withdraw_and_explanations():
    dsn = os.environ.get("KB04_TEST_DSN") or os.environ.get("KB01_TEST_DSN")
    if not dsn:
        pytest.skip("KB04_TEST_DSN / KB01_TEST_DSN not set (requires disposable PostgreSQL)")
    import psycopg2

    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("DROP SCHEMA IF EXISTS admin,kb,catalog,sync,meta CASCADE")
        for migration in sorted((ROOT / "database/postgresql").glob("[0-9]*_*.sql")):
            cur.execute(migration.read_text(encoding="utf-8"))
    check_review_flow(dsn, dsn)


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
def test_review_flow_as_runtime_role():
    from backend.scripts.catalog import migrate
    from backend.scripts.disposable import disposable_postgres

    with disposable_postgres() as (conn, port, env):
        migrate(conn)
        setup = f"postgresql://ng_migrate:{env['MIGRATION_PASSWORD']}@127.0.0.1:{port}/ng_catalog"
        runtime = f"postgresql://ng_app:{env['APP_PASSWORD']}@127.0.0.1:{port}/ng_catalog"
        check_review_flow(setup, runtime)


def check_review_flow(dsn, runtime_dsn):
    import psycopg2
    from psycopg2.extras import Json

    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        # Seed 1 import_batch, source, 2 versions of a fact, 1 chunk, 1 valid rule, 1 incomplete rule, 1 demo item.
        cur.execute("INSERT INTO meta.import_batch(dataset,manifest_hash) VALUES('medical-reference',%s) RETURNING batch_id", (sha(b"m1"),))
        batch_id = cur.fetchone()[0]
        cur.execute("INSERT INTO meta.source_row(batch_id,path,source_key,body) VALUES(%s,'sources.json','SRC-1','{}') RETURNING row_id", (batch_id,))
        src_row = cur.fetchone()[0]
        cur.execute(
            """INSERT INTO meta.source(namespace,external_id,version,row_id,title,issuer,uri,checked_on,rights_note,attributes)
               VALUES('medical','SRC-1','1',%s,'WHO Sodium','WHO','https://who.int','2026-12-01','public','{}') RETURNING source_id""",
            (src_row,),
        )
        source_id = cur.fetchone()[0]

        def insert_item(kind: str, ext_id: str, ver: str, topic: str, body: dict, norm: str = "text") -> int:
            cur.execute(
                "INSERT INTO meta.source_row(batch_id,path,source_key,body) VALUES(%s,%s,%s,%s) RETURNING row_id",
                (batch_id, f"{kind}.json", f"{ext_id}:{ver}", Json(body)),
            )
            row_id = cur.fetchone()[0]
            cur.execute(
                """INSERT INTO kb.item(kind,external_id,version,topic,language,body,origin_row,sha256,normalized_text)
                   VALUES(%s,%s,%s,%s,'vi',%s,%s,%s,%s) RETURNING item_id""",
                (kind, ext_id, ver, topic, Json(body), row_id, sha(canonical(body)), norm),
            )
            item_id = cur.fetchone()[0]
            cur.execute("INSERT INTO kb.citation(item_id,source_id,locator) VALUES(%s,%s,'p.1')", (item_id, source_id))
            return item_id

        fact_v1 = insert_item("fact", "sodium.who", "1", "sodium", {"automated_personal_limit": False, "statement_vi": "Bản 1: 150 mg"})
        fact_v2 = insert_item("fact", "sodium.who", "2", "sodium", {"automated_personal_limit": False, "statement_vi": "Bản 2: 150 mg"})
        chunk_id = insert_item("chunk", "sodium.chunk", "1", "sodium", {"text": "Mức tham khảo 150 mg natri.", "population": "adults"}, "Mức tham khảo 150 mg natri.")
        bad_rule_id = insert_item("rule", "rule.incomplete", "1", "sodium", {"rule_type": "nutrient_limit", "metric": "sodium_mg", "population": "adults", "required_inputs": ["sodium_mg"], "effect_level": "RED", "source_ids": ["SRC-1"]})
        good_rule_id = insert_item("rule", "rule.sodium", "1", "sodium", {"rule_type": "nutrient_limit", "metric": "sodium_mg", "population": "adults", "required_inputs": ["sodium_mg"], "effect_level": "RED", "operator": ">", "unit": "mg", "source_ids": ["SRC-1"]})
        demo_id = insert_item("fact", "fixture.fact", "1", "fixture_sodium", {"automated_personal_limit": False, "statement_vi": "Demo"})

        study = insert_item("study", "SRC-1:p.1", "1", "food", {"citation": "Study"})
        sample = insert_item("purine", "sample", "1", "food", {"source_codes": ["p.1"], "basis_unit": "mg/100g"})
        insert_item("purine", "different", "1", "food", {"source_codes": ["p.10"]})

    client, audit, _, app = _build_test_env()
    app.state.identity_settings.database_dsn = runtime_dsn

    # 1. dataset_editor can read/diff & trace batch_id, but gets 403 on review.
    editor_csrf, _ = _login_admin(client, subject="editor-1", username="editor", roles=["dataset_editor"])
    study_data = client.get(f"/v1/admin/knowledge/items/{study}").json()
    assert study_data["citations"][0]["uri"] == "https://who.int"
    assert [r["item_id"] for r in study_data["related_items"]] == [sample]
    assert client.get(f"/v1/admin/knowledge/items/{sample}").json()["related_items"][0]["item_id"] == study
    detail_v2 = client.get(f"/v1/admin/knowledge/items/{fact_v2}")
    assert detail_v2.status_code == 200
    body_v2 = detail_v2.json()
    assert body_v2["batch_id"] == batch_id
    assert body_v2["previous_version"]["item_id"] == fact_v1
    assert body_v2["diff"] == [{"field": "statement_vi", "before": "Bản 1: 150 mg", "after": "Bản 2: 150 mg"}]

    denied = client.post(
        f"/v1/admin/knowledge/items/{fact_v2}/review",
        headers={"X-CSRF-Token": editor_csrf},
        json={"verdict": "approve", "expected_digest": body_v2["digest"], "reason": "try"},
    )
    assert denied.status_code == 403

    # 2. knowledge_reviewer: stale digest -> 409; valid digest -> 200; rule -> 403 clinical_review_required.
    client.cookies.clear()
    rev_csrf, _ = _login_admin(client, subject="reviewer-1", username="reviewer", roles=["knowledge_reviewer"])
    stale = client.post(
        f"/v1/admin/knowledge/items/{fact_v2}/review",
        headers={"X-CSRF-Token": rev_csrf},
        json={"verdict": "approve", "expected_digest": "0" * 64, "reason": "stale"},
    )
    assert stale.status_code == 409 and stale.json()["reason_code"] == "digest_mismatch"

    # Mutate evidence (add citation) between view and approve -> digest changes -> 409!
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("INSERT INTO kb.citation(item_id,source_id,locator) VALUES(%s,%s,'p.2')", (fact_v2, source_id))
    after_citation = client.post(
        f"/v1/admin/knowledge/items/{fact_v2}/review",
        headers={"X-CSRF-Token": rev_csrf},
        json={"verdict": "approve", "expected_digest": body_v2["digest"], "reason": "approve"},
    )
    assert after_citation.status_code == 409

    fresh_digest = client.get(f"/v1/admin/knowledge/items/{fact_v2}").json()["digest"]
    ok_fact = client.post(
        f"/v1/admin/knowledge/items/{fact_v2}/review",
        headers={"X-CSRF-Token": rev_csrf},
        json={"verdict": "approve", "expected_digest": fresh_digest, "reason": "Verified citation"},
    )
    assert ok_fact.status_code == 200

    # Approve chunk too so RAG context is valid.
    chunk_digest = client.get(f"/v1/admin/knowledge/items/{chunk_id}").json()["digest"]
    assert client.post(
        f"/v1/admin/knowledge/items/{chunk_id}/review",
        headers={"X-CSRF-Token": rev_csrf},
        json={"verdict": "approve", "expected_digest": chunk_digest, "reason": "Chunk verified"},
    ).status_code == 200

    # Demo item blocked from real approval.
    demo_digest = client.get(f"/v1/admin/knowledge/items/{demo_id}").json()["digest"]
    assert client.post(
        f"/v1/admin/knowledge/items/{demo_id}/review",
        headers={"X-CSRF-Token": rev_csrf},
        json={"verdict": "approve", "expected_digest": demo_digest, "reason": "demo"},
    ).status_code == 422

    # knowledge_reviewer and system_admin (without clinical_reviewer) cannot approve a rule.
    good_rule_digest = client.get(f"/v1/admin/knowledge/items/{good_rule_id}").json()["digest"]
    assert client.post(
        f"/v1/admin/knowledge/items/{good_rule_id}/review",
        headers={"X-CSRF-Token": rev_csrf},
        json={"verdict": "approve", "expected_digest": good_rule_digest, "reason": "rule"},
    ).status_code == 403

    client.cookies.clear()
    sys_csrf, _ = _login_admin(client, subject="sysadmin-1", username="sysadmin", roles=["system_admin"])
    sys_rule = client.post(
        f"/v1/admin/knowledge/items/{good_rule_id}/review",
        headers={"X-CSRF-Token": sys_csrf},
        json={"verdict": "approve", "expected_digest": good_rule_digest, "reason": "sys rule"},
    )
    assert sys_rule.status_code == 403 and sys_rule.json()["reason_code"] == "clinical_review_required"

    # Re-approving an already approved item or withdrawing an unapproved item returns 409.
    assert client.post(
        f"/v1/admin/knowledge/items/{fact_v2}/review",
        headers={"X-CSRF-Token": sys_csrf},
        json={"verdict": "approve", "expected_digest": fresh_digest, "reason": "dup"},
    ).status_code == 409
    assert client.post(
        f"/v1/admin/knowledge/items/{demo_id}/review",
        headers={"X-CSRF-Token": sys_csrf},
        json={"verdict": "withdraw", "expected_digest": demo_digest, "reason": "not approved"},
    ).status_code == 409

    # 3. clinical_reviewer: incomplete rule -> 422; complete rule -> 200 & enters eligible.
    client.cookies.clear()
    clin_csrf, _ = _login_admin(client, subject="clinical-1", username="clinical", roles=["clinical_reviewer"])
    bad_rule_digest = client.get(f"/v1/admin/knowledge/items/{bad_rule_id}").json()["digest"]
    assert client.post(
        f"/v1/admin/knowledge/items/{bad_rule_id}/review",
        headers={"X-CSRF-Token": clin_csrf},
        json={"verdict": "approve", "expected_digest": bad_rule_digest, "reason": "incomplete"},
    ).status_code == 422

    assert client.post(
        f"/v1/admin/knowledge/items/{good_rule_id}/review",
        headers={"X-CSRF-Token": clin_csrf},
        json={"verdict": "approve", "expected_digest": good_rule_digest, "reason": "Clinical signoff"},
    ).status_code == 200

    eligible = client.get("/v1/admin/knowledge/eligible").json()
    assert {i["item_id"] for i in eligible["items"]} == {fact_v2, chunk_id, good_rule_id}
    assert all(isinstance(i["review_id"], int) for i in eligible["items"])

    # 4. Seed a kb.release containing fact_v2, then withdraw fact_v2 -> lists affected_releases!
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("SELECT a.review_id, i.sha256 FROM kb.approval a JOIN kb.item i USING(item_id) WHERE a.item_id=%s", (fact_v2,))
        fact_rev_id, fact_v2_sha = cur.fetchone()
        rel_sha = sha(b"release-1")
        manifest = {
            "release_no": 1,
            "schema_version": 1,
            "payload_sha256": rel_sha,
            "key_id": "k1",
            "effective_at": "2026-12-15T00:00:00+00:00",
            "item_ids": [fact_v2],
            "explanation_ids": [],
            "entries": [{"kind": "fact", "id": "sodium.who", "version": "2", "hash": fact_v2_sha}],
        }
        cur.execute(
            "INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason) VALUES('pub','publisher','approve','release/1',%s,'rel') RETURNING review_id",
            (rel_sha,),
        )
        pub_rev_id = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO kb.release(release_no,schema_version,manifest,sha256,key_id,signature,object_uri,effective_at,review_id) VALUES(1,1,%s,%s,'k1',%s,'obj://1','2026-12-15T00:00:00+00:00',%s)",
            (Json(manifest), rel_sha, b"\x01" * 64, pub_rev_id),
        )
        cur.execute("INSERT INTO kb.release_item(release_no,item_id,review_id) VALUES(1,%s,%s)", (fact_v2, fact_rev_id))

    client.cookies.clear()
    rev_csrf2, _ = _login_admin(client, subject="reviewer-1", username="reviewer", roles=["knowledge_reviewer"])
    withdrawn = client.post(
        f"/v1/admin/knowledge/items/{fact_v2}/review",
        headers={"X-CSRF-Token": rev_csrf2},
        json={"verdict": "withdraw", "expected_digest": fresh_digest, "reason": "Superseded"},
    )
    assert withdrawn.status_code == 200
    assert withdrawn.json()["affected_releases"][0]["release_no"] == 1

    # 5. Explanation drafts: ungrounded numeric claim rejected (422), grounded draft approved -> eligible.
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute(
            "INSERT INTO kb.job(input_hash,rule_id,host_alias,model,prompt_version,state) VALUES(%s,%s,'h','m','v1','review') RETURNING job_id",
            (sha(b"job-bad"), good_rule_id),
        )
        bad_job = cur.fetchone()[0]
        cur.execute("INSERT INTO kb.context_chunk(job_id,chunk_id,rank_no) VALUES(%s,%s,1)", (bad_job, chunk_id))
        cur.execute("INSERT INTO kb.explanation(job_id,content,content_hash) VALUES(%s,'Ngưỡng 9999 mg sai nguồn.',%s)", (bad_job, sha(b"bad")))
        cur.execute("INSERT INTO kb.explanation_citation(job_id,chunk_id) VALUES(%s,%s)", (bad_job, chunk_id))

        cur.execute(
            "INSERT INTO kb.job(input_hash,rule_id,host_alias,model,prompt_version,state) VALUES(%s,%s,'h','m','v1','review') RETURNING job_id",
            (sha(b"job-good"), good_rule_id),
        )
        good_job = cur.fetchone()[0]
        cur.execute("INSERT INTO kb.context_chunk(job_id,chunk_id,rank_no) VALUES(%s,%s,1)", (good_job, chunk_id))
        cur.execute("INSERT INTO kb.explanation(job_id,content,content_hash) VALUES(%s,'Mức tham khảo 150 mg natri.',%s)", (good_job, sha(b"good")))
        cur.execute("INSERT INTO kb.explanation_citation(job_id,chunk_id) VALUES(%s,%s)", (good_job, chunk_id))

    exps = {e["job_id"]: e for e in client.get("/v1/admin/knowledge/explanations").json()["items"]}
    assert client.post(
        f"/v1/admin/knowledge/explanations/{bad_job}/review",
        headers={"X-CSRF-Token": rev_csrf2},
        json={"verdict": "approve", "expected_digest": exps[bad_job]["digest"], "reason": "try"},
    ).status_code == 422

    assert client.post(
        f"/v1/admin/knowledge/explanations/{good_job}/review",
        headers={"X-CSRF-Token": rev_csrf2},
        json={"verdict": "approve", "expected_digest": exps[good_job]["digest"], "reason": "Grounded"},
    ).status_code == 200

    eligible_after = client.get("/v1/admin/knowledge/eligible").json()
    assert [e["job_id"] for e in eligible_after["explanations"]] == [good_job]

    # Re-reviewing an already approved explanation returns 409.
    assert client.post(
        f"/v1/admin/knowledge/explanations/{good_job}/review",
        headers={"X-CSRF-Token": rev_csrf2},
        json={"verdict": "reject", "expected_digest": exps[good_job]["digest"], "reason": "late"},
    ).status_code == 409

    # Withdrawing the parent rule removes its approved explanation from eligible.
    client.cookies.clear()
    clin_csrf2, _ = _login_admin(client, subject="clinical-1", username="clinical", roles=["clinical_reviewer"])
    assert client.post(
        f"/v1/admin/knowledge/items/{good_rule_id}/review",
        headers={"X-CSRF-Token": clin_csrf2},
        json={"verdict": "withdraw", "expected_digest": good_rule_digest, "reason": "Rule withdrawn"},
    ).status_code == 200
    assert client.get("/v1/admin/knowledge/eligible").json()["explanations"] == []

    # Verify clinical_reviewer can read /v1/admin/rag/jobs (needed by KnowledgePage) and sources.
    assert client.get("/v1/admin/rag/jobs").status_code == 200
    sources_res = client.get("/v1/admin/knowledge/sources")
    assert sources_res.status_code == 200 and sources_res.json()["items"][0]["external_id"] == "SRC-1"
    client.cookies.clear()
    _login_admin(client, subject="reviewer-1", username="reviewer", roles=["knowledge_reviewer"])
    jobs_res = client.get("/v1/admin/rag/jobs")
    assert jobs_res.status_code == 200 and len(jobs_res.json()["items"]) == 2
    app.state.identity_settings.database_dsn = "host=127.0.0.1 port=1 dbname=none user=none connect_timeout=1"
    assert client.get("/v1/admin/knowledge/items").status_code == 503

    # Verify audit recorded reviewer actor and denied attempts.
    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("SELECT action, actor_subject, outcome FROM admin.audit_event WHERE resource_type='knowledge_item' ORDER BY event_id")
        events = cur.fetchall()
        assert ("knowledge.approve", "reviewer-1", "succeeded") in events
        assert ("knowledge.approve", "clinical-1", "succeeded") in events
        assert ("knowledge.withdraw", "reviewer-1", "succeeded") in events
        assert any(
            e.action == "knowledge.review" and e.actor_subject == "editor-1" and e.outcome == "denied"
            for e in audit.list_events()
        )
        assert ("knowledge.approve", "sysadmin-1", "denied") in events
