"""CAT-05: committed reviewer decisions against a disposable PostgreSQL database."""
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from threading import Barrier
from uuid import uuid4

import psycopg2
import pytest

from backend.admin import products
from backend.tests.test_cat04 import BASE, DRAFT
from backend.tests.test_id01_auth import _build_test_env, _login_admin

pytestmark = pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")


def staff(dsn, role="catalog_reviewer", subject=None):
    client, _, _, app = _build_test_env()
    app.state.identity_settings.database_dsn = dsn
    token, _ = _login_admin(client, subject=subject or role, username="staff", roles=[role])
    client.headers.update({"X-CSRF-Token": token})
    return client


@pytest.fixture
def dsn(app_dsn):
    return app_dsn("ng_test")


@pytest.fixture
def editor(dsn):
    return staff(dsn, "catalog_editor")


@pytest.fixture
def reviewer(dsn):
    return staff(dsn)


def draft(editor, **changes):
    sku = "review-" + uuid4().hex
    data = dict(DRAFT, product_id=sku, market="VN", expected_revision=0, **changes)
    created = editor.post(BASE, json=data)
    assert created.status_code == 201, created.text
    url = BASE + "/" + sku
    version, = editor.get(url).json()["versions"]
    endpoint = f"/v1/admin/labels/{version['label_id']}/reviews"
    body = dict(expected_revision=1, expected_publication_id=None, fingerprint=version["fingerprint"],
                verdict="approved", verify_until="2099-01-01T00:00:00Z", reason="Đã đối chiếu PDF")
    return url, endpoint, body


def counts(connect, endpoint, key):
    label = endpoint.split("/")[-2]
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("""SELECT
          (SELECT count(*) FROM meta.review WHERE subject=%s),
          (SELECT count(*) FROM catalog.publication WHERE label_id=%s),
          (SELECT count(*) FROM admin.publication_audit a JOIN catalog.publication p
             USING(publication_id) WHERE p.label_id=%s),
          (SELECT count(*) FROM admin.audit_event WHERE request_id=%s AND outcome='succeeded'),
          (SELECT count(*) FROM admin.catalog_command WHERE request_id=%s)""",
                    ("label/" + label, label, label, key, key))
        return cur.fetchone()


@pytest.mark.parametrize("retry", [True, False], ids=["same-request", "different-reviewers"])
def test_concurrent_publish(editor, reviewer, dsn, connect, retry):
    url, endpoint, body = draft(editor)
    second = staff(dsn, subject=None if retry else "reviewer-2")
    key = str(uuid4())
    commands = [(reviewer, key), (second, key if retry else str(uuid4()))]
    gate = Barrier(2, timeout=10)

    def publish(command):
        client, request_id = command
        gate.wait()
        return client.post(endpoint, json=body, headers={"X-Request-Id": request_id})

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(publish, commands))
    assert sorted(r.status_code for r in responses) == ([200, 200] if retry else [200, 409])
    if retry:
        assert responses[0].json() == responses[1].json()
    decision, = reviewer.get(url).json()["versions"][0]["decisions"]
    winner = next(r.json() for r in responses if r.status_code == 200)
    assert decision["request_id"] == winner["request_id"]
    assert counts(connect, endpoint, winner["request_id"]) == (1, 1, 1, 1, 1)


def test_rollback_before_commit_then_retry(editor, reviewer, connect, monkeypatch):
    url, endpoint, body = draft(editor)
    key = str(uuid4())
    headers = {"X-Request-Id": key}
    original = products.transaction

    @contextmanager
    def fail_after_receipt(request):
        with original(request) as cur:
            yield cur
            cur.execute("SELECT count(*) FROM admin.catalog_command WHERE request_id=%s", (key,))
            assert cur.fetchone() == (1,)
            raise psycopg2.OperationalError("simulated failure before commit")

    with monkeypatch.context() as patch:
        patch.setattr(products, "transaction", fail_after_receipt)
        assert reviewer.post(endpoint, json=body, headers=headers).status_code == 503
    assert counts(connect, endpoint, key) == (0, 0, 0, 0, 0)
    assert reviewer.get(url).json()["publication_id"] is None
    assert reviewer.post(endpoint, json=body, headers=headers).status_code == 200
    assert counts(connect, endpoint, key) == (1, 1, 1, 1, 1)


@pytest.mark.parametrize("status", ["unverified", "conflict"])
def test_unresolved_field_prevents_publication(editor, reviewer, connect, status):
    _, endpoint, body = draft(editor, nutrients=[dict(DRAFT["nutrients"][0], status=status)])
    key = str(uuid4())
    result = reviewer.post(endpoint, json=body, headers={"X-Request-Id": key})
    assert result.status_code == 422
    assert counts(connect, endpoint, key) == (0, 0, 0, 0, 0)


@pytest.mark.parametrize("change,code", [
    ({"verify_until": "2099-01-01T00:00:00"}, 422),
    ({"verdict": "needs_verification", "verify_until": None}, 409),
    ({"expected_revision": 2}, 409),
    ({"expected_publication_id": 1}, 409),
    ({"fingerprint": "0" * 64}, 409),
    ({"reason": " "}, 422),
])
def test_rejected_decision_does_not_consume_key(editor, reviewer, connect, change, code):
    _, endpoint, body = draft(editor)
    key = str(uuid4())
    headers = {"X-Request-Id": key}
    assert reviewer.post(endpoint, json={**body, **change}, headers=headers).status_code == code
    assert counts(connect, endpoint, key) == (0, 0, 0, 0, 0)
    assert reviewer.post(endpoint, json=body, headers=headers).status_code == 200
    assert counts(connect, endpoint, key) == (1, 1, 1, 1, 1)


def test_withdraw_with_pending_draft_and_replay(editor, reviewer, dsn):
    url, endpoint, body = draft(editor)
    headers = {"X-Request-Id": str(uuid4())}
    first = reviewer.post(endpoint, json=body, headers=headers)
    assert first.status_code == 200
    assert staff(dsn, subject="another").post(endpoint, json=body, headers=headers).status_code == 409
    assert editor.post(url + "/labels", json=DRAFT).status_code == 200
    public = url.replace("/admin/", "/catalog/")
    cached = reviewer.get(public)
    assert cached.json()["status"] == "found"
    data = dict(label_id=first.json()["label_id"], expected_revision=1,
                expected_publication_id=first.json()["publication_id"],
                fingerprint=body["fingerprint"], reason="Thu hồi nhãn")
    other, _, _ = draft(editor)
    assert reviewer.post(other + "/withdraw", json=data).status_code == 404
    assert editor.post(url + "/withdraw", json=data).status_code == 403
    assert reviewer.post(url + "/withdraw", json=data, headers=headers).status_code == 409
    withdraw_key = {"X-Request-Id": str(uuid4())}
    withdrawn = reviewer.post(url + "/withdraw", json=data, headers=withdraw_key)
    assert withdrawn.status_code == 200
    assert reviewer.post(url + "/withdraw", json=data, headers=withdraw_key).json() == withdrawn.json()
    assert reviewer.post(endpoint, json=body, headers=headers).json() == first.json()
    current = reviewer.get(url).json()
    assert current["publication_id"] == withdrawn.json()["publication_id"]
    latest, old = current["versions"]
    assert (latest["status"], old["status"], len(old["decisions"])) == ("draft", "withdrawn", 2)
    result = reviewer.get(public, headers={"If-None-Match": cached.headers["etag"]})
    assert result.status_code == 200 and result.json()["status"] == "not_found"


@pytest.mark.parametrize("deadline", [4070908800, "4070908800", 4070908800000])
def test_deadline_requires_iso8601_with_timezone(editor, reviewer, connect, deadline):
    _, endpoint, body = draft(editor)
    key = str(uuid4())
    result = reviewer.post(endpoint, json=dict(body, verify_until=deadline),
                           headers={"X-Request-Id": key})
    assert (result.status_code, counts(connect, endpoint, key)) == (422, (0, 0, 0, 0, 0))


@pytest.mark.parametrize("action", ["review", "withdraw"])
def test_csrf_required_for_decisions(editor, reviewer, connect, action):
    url, endpoint, body = draft(editor)
    path = endpoint
    if action == "withdraw":
        first = reviewer.post(endpoint, json=body).json()
        path = url + "/withdraw"
        body = dict(expected_revision=1, label_id=first["label_id"], fingerprint=body["fingerprint"],
                    expected_publication_id=first["publication_id"], reason="Thu hồi")
    key = str(uuid4())
    before = counts(connect, endpoint, key)
    del reviewer.headers["X-CSRF-Token"]
    response = reviewer.post(path, json=body, headers={"X-Request-Id": key})
    assert response.status_code == 403
    assert counts(connect, endpoint, key) == before


def test_only_latest_active_draft_can_be_published(editor, reviewer):
    url, endpoint, body = draft(editor)
    second = editor.post(url + "/labels", json=DRAFT)
    assert second.status_code == 200
    assert reviewer.post(endpoint, json=body).status_code == 409
    latest = reviewer.get(url).json()["versions"][0]
    path = f"/v1/admin/labels/{latest['label_id']}"
    assert editor.post(path + "/discard", json={"expected_revision": 2, "reason": "Sai PDF"}).status_code == 200
    stale = dict(body, expected_revision=2, fingerprint=latest["fingerprint"])
    assert reviewer.post(path + "/reviews", json=stale).status_code == 409
    assert reviewer.post(endpoint, json=body).status_code == 200
