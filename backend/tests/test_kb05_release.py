"""KB-05 release signing, object ordering, public/admin endpoints, and withdrawal tests."""
from __future__ import annotations

import base64
import json
import os
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
import pytest

from backend.knowledge.bundle import canonical, sha
from backend.knowledge.release import KnowledgeReleaseSigner
from backend.knowledge.store import LocalObjects
from backend.tests.test_id01_auth import _build_test_env, _login_admin

ROOT = Path(__file__).resolve().parents[2]


def test_ed25519_signer_deterministic_vector(tmp_path):
    seed = b"\x11" * 32
    signer = KnowledgeReleaseSigner.from_env()
    assert len(signer.public_key_bytes()) == 32
    os.environ["KB_SIGNING_PRIVATE_KEY_B64"] = base64.b64encode(seed).decode("ascii")
    try:
        fixed = KnowledgeReleaseSigner.from_env()
        payload = canonical({"release_no": 1, "items": ["sodium.who"]})
        digest = sha(payload)
        sig = fixed.sign_digest(digest)
        assert len(sig) == 64
        pub = Ed25519PublicKey.from_public_bytes(fixed.public_key_bytes())
        pub.verify(sig, bytes.fromhex(digest))
    finally:
        os.environ.pop("KB_SIGNING_PRIVATE_KEY_B64", None)


def test_cross_platform_vectors_python_parity():
    vectors = json.loads((ROOT / "docs/contracts/knowledge-package-vectors.sample.json").read_text(encoding="utf-8"))
    for key in ("release_1", "release_2"):
        entry = vectors[key]
        manifest = entry["manifest"]
        pkg_bytes = base64.b64decode(entry["package_base64"])
        digest = sha(pkg_bytes)
        assert digest == manifest["digest"]
        pub_bytes = base64.b64decode(vectors["trusted_keys"][manifest["key_id"]])
        sig_bytes = base64.b64decode(manifest["signature_base64"])
        Ed25519PublicKey.from_public_bytes(pub_bytes).verify(sig_bytes, bytes.fromhex(digest))
        doc = json.loads(pkg_bytes.decode("utf-8"))
        assert doc["release_no"] == manifest["release_no"]
        assert doc["schema_version"] == manifest["schema_version"]
        assert doc["effective_at"] == manifest["effective_at"]
        assert doc["explanations"][0]["content"] == "Mức tham khảo 150 mg natri cho khẩu phần."


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
def test_release_page_reads_as_reviewer_with_runtime_role(app_dsn):
    client, _, _, app = _build_test_env()
    app.state.identity_settings.database_dsn = app_dsn("ng_catalog")
    _login_admin(client, subject="rev-1", username="reviewer", roles=["knowledge_reviewer", "clinical_reviewer"])
    for path in ("eligible", "releases"):
        response = client.get("/v1/admin/knowledge/" + path)
        assert response.status_code == 200, (path, response.text)
        assert isinstance(response.json()["items"], list)


def test_kb05_postgres_publish_verify_and_withdraw(tmp_path):
    dsn = os.environ.get("KB05_TEST_DSN") or os.environ.get("KB01_TEST_DSN")
    if not dsn:
        pytest.skip("KB05_TEST_DSN / KB01_TEST_DSN not set (requires disposable PostgreSQL)")
    import psycopg2

    with psycopg2.connect(dsn) as conn, conn.cursor() as cur:
        cur.execute("DROP SCHEMA IF EXISTS admin,kb,catalog,sync,meta CASCADE")
        for migration in sorted((ROOT / "database/postgresql").glob("[0-9]*_*.sql")):
            cur.execute(migration.read_text(encoding="utf-8"))
    _exercise_release(tmp_path, dsn, dsn)


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
def test_publish_and_withdraw_as_runtime(tmp_path):
    import psycopg2
    from backend.scripts.catalog import migrate
    from backend.scripts.disposable import disposable_postgres

    with disposable_postgres() as (conn, port, env):
        migrate(conn)
        dsn = f"postgresql://ng_app:{env['APP_PASSWORD']}@127.0.0.1:{port}/ng_catalog"
        with psycopg2.connect(dsn) as runtime, runtime.cursor() as cur:
            cur.execute("""SELECT has_table_privilege('meta.review','INSERT'),
                                  has_any_column_privilege('kb.release','UPDATE'),
                                  has_table_privilege('kb.release','DELETE')""")
            assert cur.fetchone() == (False, False, False)
            with pytest.raises(psycopg2.errors.WithCheckOptionViolation):
                cur.execute("""INSERT INTO admin.release_review
                    (actor,capacity,verdict,subject,subject_sha256,reason)
                    VALUES ('publisher','editor','approve','item/1',%s,'wrong scope')""", (sha(b'x'),))
            runtime.rollback()
        seed_dsn = f"postgresql://ng_migrate:{env['MIGRATION_PASSWORD']}@127.0.0.1:{port}/ng_catalog"
        _exercise_release(tmp_path, seed_dsn, dsn)


def _exercise_release(tmp_path, seed_dsn, dsn):
    import psycopg2
    from psycopg2.extras import Json

    with psycopg2.connect(seed_dsn) as conn, conn.cursor() as cur:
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

        def seed_item(kind: str, ext_id: str, body: dict, approve: bool = True) -> int:
            cur.execute("INSERT INTO meta.source_row(batch_id,path,source_key,body) VALUES(%s,%s,%s,%s) RETURNING row_id", (batch_id, f"{kind}.json", ext_id, Json(body)))
            row_id = cur.fetchone()[0]
            digest = sha(canonical(body))
            cur.execute(
                "INSERT INTO kb.item(kind,external_id,version,topic,language,body,origin_row,sha256,normalized_text) VALUES(%s,%s,'1','sodium','vi',%s,%s,%s,'natri 150 mg') RETURNING item_id",
                (kind, ext_id, Json(body), row_id, digest),
            )
            item_id = cur.fetchone()[0]
            cur.execute("INSERT INTO kb.citation(item_id,source_id,locator) VALUES(%s,%s,'p.1')", (item_id, source_id))
            if approve:
                cap = "clinical" if kind == "rule" else "editor"
                cur.execute(
                    "INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason) VALUES('rev',%s,'approve',%s,kb.review_digest(%s),'ok') RETURNING review_id",
                    (cap, f"item/{item_id}", item_id),
                )
                rev_id = cur.fetchone()[0]
                cur.execute("INSERT INTO kb.approval(item_id,sha256,review_id) VALUES(%s,%s,%s)", (item_id, digest, rev_id))
            return item_id

        chunk_id = seed_item("chunk", "sodium.chunk", {"text": "Mức tham khảo 150 mg natri.", "population": "adults"})
        rule_id = seed_item("rule", "sodium.rule", {"rule_type": "nutrient_limit", "metric": "sodium_mg", "population": "adults", "required_inputs": ["sodium_mg"], "effect_level": "RED", "operator": ">", "unit": "mg", "source_ids": ["SRC-1"]})
        draft_id = seed_item("fact", "sodium.draft", {"automated_personal_limit": False, "statement_vi": "Chưa duyệt"}, approve=False)
        req_chunk_id = seed_item("chunk", "sodium.req.chunk", {"text": "Đoạn phụ thuộc bắt buộc.", "population": "adults"})
        linked_rule_id = seed_item("rule", "sodium.linked.rule", {"rule_type": "nutrient_limit", "metric": "sodium_mg", "population": "adults", "required_inputs": ["sodium_mg"], "effect_level": "RED", "operator": ">", "unit": "mg", "source_ids": ["SRC-1"]}, approve=False)
        cur.execute("INSERT INTO kb.link(item_id,target_id,relation) VALUES(%s,%s,'requires')", (linked_rule_id, req_chunk_id))
        cur.execute("SELECT kb.review_digest(%s)", (linked_rule_id,))
        cur.execute(
            "INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason) VALUES('rev','clinical','approve',%s,kb.review_digest(%s),'ok') RETURNING review_id",
            (f"item/{linked_rule_id}", linked_rule_id),
        )
        linked_rev_id = cur.fetchone()[0]
        cur.execute("SELECT sha256 FROM kb.item WHERE item_id=%s", (linked_rule_id,))
        cur.execute("INSERT INTO kb.approval(item_id,sha256,review_id) VALUES(%s,%s,%s)", (linked_rule_id, cur.fetchone()[0], linked_rev_id))

        cur.execute("INSERT INTO kb.job(input_hash,rule_id,host_alias,model,prompt_version,state) VALUES(%s,%s,'h','m','v1','approved') RETURNING job_id", (sha(b"job1"), rule_id))
        job_id = cur.fetchone()[0]
        cur.execute("INSERT INTO kb.context_chunk(job_id,chunk_id,rank_no) VALUES(%s,%s,1)", (job_id, chunk_id))
        cur.execute("INSERT INTO kb.explanation(job_id,content,content_hash) VALUES(%s,'Mức tham khảo 150 mg natri.',%s)", (job_id, sha(b"exp1")))
        cur.execute("INSERT INTO kb.explanation_citation(job_id,chunk_id) VALUES(%s,%s)", (job_id, chunk_id))
        cur.execute("INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason) VALUES('rev','editor','approve',%s,kb.explanation_digest(%s),'ok') RETURNING review_id", (f"explanation/{job_id}", job_id))
        er_id = cur.fetchone()[0]
        cur.execute("INSERT INTO kb.explanation_review(job_id,review_id) VALUES(%s,%s)", (job_id, er_id))

    client, _, _, app = _build_test_env()
    app.state.identity_settings.database_dsn = dsn
    app.state.knowledge_objects = LocalObjects(tmp_path)
    signer = KnowledgeReleaseSigner.from_env()
    app.state.knowledge_signer = signer

    # 1. Non-publisher cannot publish (403).
    rev_csrf, _ = _login_admin(client, subject="rev-1", username="reviewer", roles=["knowledge_reviewer"])
    assert client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": rev_csrf},
        json={"item_ids": [chunk_id, rule_id], "explanation_job_ids": [job_id], "reason": "try"},
    ).status_code == 403

    # 2. Publisher: unapproved item or missing dependency blocked (422).
    client.cookies.clear()
    pub_csrf, _ = _login_admin(client, subject="pub-1", username="publisher", roles=["release_publisher"])
    assert client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": pub_csrf},
        json={"item_ids": [chunk_id, rule_id, draft_id], "explanation_job_ids": [job_id], "reason": "has draft"},
    ).status_code == 422
    assert client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": pub_csrf},
        json={"item_ids": [rule_id], "explanation_job_ids": [job_id], "reason": "missing chunk"},
    ).status_code == 422

    # 2b. Invalid effective_at -> 422 invalid_effective_at (not 500), and missing kb.link requires dependency -> 422 without leaving orphan objects.
    bad_dt_res = client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": pub_csrf},
        json={"item_ids": [chunk_id, rule_id], "explanation_job_ids": [job_id], "reason": "bad dt", "effective_at": "not-a-date"},
    )
    assert bad_dt_res.status_code == 422
    assert bad_dt_res.json()["reason_code"] == "invalid_effective_at"

    naive_dt_res = client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": pub_csrf},
        json={"item_ids": [chunk_id, rule_id], "explanation_job_ids": [job_id], "reason": "naive dt", "effective_at": "2026-12-20T00:00:00"},
    )
    assert naive_dt_res.status_code == 422
    assert naive_dt_res.json()["reason_code"] == "invalid_effective_at"

    stored_before = len(list(tmp_path.rglob("*")))
    missing_link_res = client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": pub_csrf},
        json={"item_ids": [linked_rule_id], "explanation_job_ids": [], "reason": "missing required link"},
    )
    assert missing_link_res.status_code == 422
    assert missing_link_res.json()["reason_code"] == "release_missing_dependency"
    assert len(list(tmp_path.rglob("*"))) == stored_before

    # 3. Valid publish: writes immutable object first, signs digest, public endpoints serve & verify.
    pub_res = client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": pub_csrf},
        json={"item_ids": [chunk_id, rule_id], "explanation_job_ids": [job_id], "reason": "Initial release"},
    )
    assert pub_res.status_code == 201, pub_res.text
    rel = pub_res.json()
    assert rel["release_no"] == 1
    detail = client.get("/v1/admin/knowledge/releases/1").json()
    assert detail["current"] and not detail["withdrawn"]
    assert detail["reason"] == "Initial release" and detail["publisher"] == "pub-1"
    assert [i["item_id"] for i in detail["items"]] == sorted([chunk_id, rule_id])
    assert detail["explanations"][0]["job_id"] == job_id
    assert client.get("/v1/admin/knowledge/releases/999").status_code == 404
    assert app.state.knowledge_objects.get(rel["digest"])

    cur_res = client.get("/v1/knowledge/releases/current")
    assert cur_res.status_code == 200
    cur_json = cur_res.json()
    assert cur_json["release_no"] == 1 and cur_json["withdrawn"] is False

    pkg_res = client.get(cur_json["package_uri"])
    assert pkg_res.status_code == 200
    assert sha(pkg_res.content) == cur_json["digest"]
    Ed25519PublicKey.from_public_bytes(signer.public_key_bytes()).verify(
        base64.b64decode(cur_json["signature_base64"]),
        bytes.fromhex(cur_json["digest"]),
    )
    pkg_doc = json.loads(pkg_res.content)
    assert pkg_doc["explanations"][0]["rule_id"] == "sodium.rule"

    # 4. Withdraw release -> status shows withdrawn=True, package.bin returns 410, current marks withdrawn.
    wd = client.post(
        "/v1/admin/knowledge/releases/1/withdraw",
        headers={"X-CSRF-Token": pub_csrf},
        json={"reason": "Security recall"},
    )
    assert wd.status_code == 200 and wd.json()["withdrawn"] is True
    history = client.get("/v1/admin/knowledge/releases/1").json()
    assert history["withdrawn"] and not history["current"]
    assert history["withdrawal_reason"] == "Security recall"
    assert history["items"] == detail["items"]
    assert client.get("/v1/knowledge/releases/1").json()["withdrawn"] is True
    assert client.get("/v1/knowledge/releases/1/package.bin").status_code == 410
    assert client.get("/v1/knowledge/releases/current").json()["withdrawn"] is True

    # 5. Scheduled future release (effective_at > now()) when no live release exists -> current shows withdrawn=False.
    future_res = client.post(
        "/v1/admin/knowledge/releases",
        headers={"X-CSRF-Token": pub_csrf},
        json={
            "item_ids": [chunk_id, rule_id, req_chunk_id, linked_rule_id],
            "explanation_job_ids": [job_id],
            "reason": "Scheduled future release",
            "effective_at": "2099-01-01T00:00:00Z",
        },
    )
    assert future_res.status_code == 201, future_res.text
    cur_future = client.get("/v1/knowledge/releases/current")
    assert cur_future.status_code == 200
    assert cur_future.json()["release_no"] == 2
    assert cur_future.json()["withdrawn"] is False
