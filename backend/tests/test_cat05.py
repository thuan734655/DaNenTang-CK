"""Reviewer decisions using real ng_app grants and rolled-back test data."""
from contextlib import closing, contextmanager
import os
from uuid import uuid4

import psycopg2
import pytest

from backend.admin import products
from backend.tests.test_cat04 import BASE, DRAFT, login
from backend.tests.test_id01_auth import _build_test_env


@pytest.mark.parametrize("invalid", [True, False, "1", 1.0, 0, -1, 2**63])
def test_strict_decision_ids(invalid):
    client, *_ = _build_test_env()
    headers = login(client, "catalog_reviewer")
    body = dict(expected_revision=1, reason="Checked", fingerprint="a"*64)
    review = dict(body, verdict="needs_verification", expected_publication_id=invalid)
    assert client.post("/v1/admin/labels/1/reviews", json=review, headers=headers).status_code == 422
    for label, publication in [(invalid, 1), (1, invalid)]:
        withdrawal = dict(body, label_id=label, expected_publication_id=publication)
        assert client.post(BASE+"/test/withdraw", json=withdrawal, headers=headers).status_code == 422


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
def test_review_scope(app_dsn):
    dsn = app_dsn("ng_test")
    with closing(psycopg2.connect(dsn)) as conn, conn.cursor() as cur:
        insert = """(actor,capacity,verdict,subject,subject_sha256,reason)
                    VALUES ('test',%s,'approve',%s,%s,'test')"""
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            cur.execute("INSERT INTO meta.review "+insert, ("catalog", "label/1", "a"*64))
        conn.rollback()
        for capacity, subject in [("clinical", "label/1"), ("catalog", "item/1")]:
            with pytest.raises(psycopg2.errors.WithCheckOptionViolation):
                cur.execute("INSERT INTO admin.catalog_review "+insert, (capacity, subject, "a"*64))
            conn.rollback()


@pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")
@pytest.mark.parametrize("missing", [False, True])
def test_review(monkeypatch, missing, app_dsn):
    dsn = app_dsn("ng_test")
    with closing(psycopg2.connect(dsn)) as conn, conn.cursor() as cur:
        @contextmanager
        def tx(request):
            with conn.cursor() as c:
                yield c

        monkeypatch.setattr(products, "transaction", tx)
        client, *_ = _build_test_env()
        editor = login(client, "catalog_editor")
        sku = "test-"+uuid4().hex
        url = BASE+"/"+sku
        new = dict(DRAFT, product_id=sku, market="VN", expected_revision=0, sha256="a"*64)
        label = client.post(BASE, json=new, headers=editor).json()["label_id"]
        endpoint = f"/v1/admin/labels/{label}/reviews"
        if missing:
            cur.execute("""INSERT INTO catalog.field(section_id,field_key,kind,status,raw_text)
                           SELECT section_id,'extra','other','label_verified','test'
                           FROM catalog.section WHERE label_id=%s LIMIT 1""", (label,))
        v = client.get(url).json()["versions"][0]
        body = dict(expected_revision=1, expected_publication_id=None, reason="Checked source",
                    fingerprint=v["fingerprint"], verdict="approved", verify_until="2099-01-01T00:00:00Z")
        assert client.post(endpoint, json=body, headers=editor).status_code == 403
        reviewer = login(client, "catalog_reviewer")
        headers = {**reviewer, "X-Request-Id": str(uuid4())}

        def post(**overrides):
            return client.post(endpoint, json={**body, **overrides}, headers=headers)

        assert post(fingerprint="0"*64).status_code == 409
        assert post(verify_until=None).status_code == 422
        assert post(reason=" ").status_code == 422
        assert post(verify_until="2020-01-01T00:00:00Z").status_code == 422
        before = client.get(url).json()
        for field, value in [
            ("verify_until", "9999-12-31T23:59:59-07:00"),
            ("verify_until", "0001-01-01T00:00:00+07:00"),
            ("reason", "abc\x00def"),
        ]:
            invalid = post(**{field: value})
            assert invalid.status_code == 422, invalid.text
            assert invalid.json()["detail"][0]["loc"] == ["body", field]
            assert client.get(url).json() == before
        result = post()
        if missing:
            assert result.status_code == 422, result.text
            cur.execute("SELECT count(*) FROM meta.review WHERE subject=%s", (f"label/{label}",))
            assert cur.fetchone()[0] == 0
            return
        assert result.status_code == 200, result.text
        assert post().json() == result.json()
        assert post(reason="changed").status_code == 409
        assert client.post(endpoint, json=body, headers=reviewer).status_code == 409
        h = client.get(url).json()
        assert h["publication_id"] == result.json()["publication_id"]
        withdrawal = dict(label_id=label, expected_revision=1, fingerprint=v["fingerprint"],
                          expected_publication_id=h["publication_id"], reason="abc\x00def")
        invalid = client.post(url+"/withdraw", json=withdrawal, headers=reviewer)
        assert invalid.status_code == 422, invalid.text
        assert invalid.json()["detail"][0]["loc"] == ["body", "reason"]
        assert client.get(url).json() == h
        decision, = h["versions"][0]["decisions"]
        assert decision["request_id"] == headers["X-Request-Id"]
        assert decision["reason"] == body["reason"]
        assert decision["fingerprint"] == body["fingerprint"]
        cur.execute("SELECT action,outcome FROM admin.audit_event WHERE request_id=%s", (decision["request_id"],))
        assert cur.fetchall() == [("catalog.publish_label", "succeeded")]
