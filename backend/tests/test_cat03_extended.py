"""AD-TC-01: access, privacy, event boundaries and PostgreSQL counts."""
import os
from contextlib import closing
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from uuid import UUID, uuid4

import psycopg2
import pytest
from psycopg2.extras import Json

from backend.admin import overview
from backend.identity.audit import PostgresAuditLogger
from backend.tests.test_cat02 import publish
from backend.tests.test_id01_auth import ISSUER, _build_test_env, _login_admin

DASH = "/v1/admin/dashboard"
AUDIT = "/v1/admin/audit"
EVENT_KEYS = {"request_id", "actor_issuer", "actor_subject", "action", "resource_type",
              "resource_id", "outcome", "reason_code", "occurred_at"}
integration = pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs PostgreSQL")


def session(*roles):
    client, log, _, app = _build_test_env()
    token, _ = _login_admin(client, subject="staff-test", username="private-name", roles=list(roles))
    return client, log, app, token


def record(log, n):
    return log.record(request_id=str(uuid4()), actor_issuer="test", actor_subject="staff-03",
                      action="catalog.test_event", resource_type="product", resource_id=f"sku-{n}",
                      outcome="succeeded", reason_code="test_event")


@pytest.mark.parametrize("roles,expected", [
    (["catalog_editor", "auditor"], {"catalog", "recent"}),
    (["catalog_reviewer", "dataset_editor"], {"catalog", "dataset"}),
    (["knowledge_reviewer", "release_publisher"], {"dataset", "rag", "release"}),
    (["account_operator", "auditor"], {"recent"}),
])
def test_only_authorized_metrics_are_read(monkeypatch, roles, expected):
    client, _, _, _ = session(*roles)
    calls = []

    def metrics(dsn, scopes):
        calls.append(scopes)
        return {key: {"count": 0} for key in scopes - {"recent"}}

    monkeypatch.setattr(overview, "metrics", metrics)
    response = client.get(DASH, params={"roles":"system_admin", "scope":"release"})
    assert calls == ([expected] if expected - {"recent"} else [])
    assert response.status_code == 200 and set(response.json()) == expected


@pytest.mark.parametrize("params", [
    {"limit":0}, {"limit":201}, {"page":0}, {"page":100001}, {"outcome":"unknown"},
    {"actor":"a"*256}, {"action":"b"*256}, {"resource":"c"*256},
    {"start":"2026-12-01T10:00:00"}, {"end":"invalid"},
    {"start":"2026-12-01T07:00:00+07:00", "end":"2026-12-01T00:00:00Z"},
    {"start":"2026-12-02T00:00:00Z", "end":"2026-12-01T00:00:00Z"},
])
def test_invalid_audit_filter(params):
    client, *_ = session("auditor")
    response = client.get(AUDIT, params=params)
    assert response.status_code == 422 and "items" not in response.json()


@pytest.mark.parametrize("path", [AUDIT, DASH, "/v1/admin/me"])
def test_revoked_session_cannot_reload(path):
    client, _, app, _ = session("auditor")
    sid = client.cookies.get(app.state.identity_settings.session_cookie_name)
    assert app.state.session_store.revoke_session(sid)
    response = client.get(path)
    assert response.status_code == 401 and response.headers["cache-control"] == "no-store"
    assert not {"items", "roles", "recent", "catalog"} & response.json().keys()


def test_denial_is_audited_without_disclosing_records():
    client, log, _, _ = session("catalog_editor")
    marker = record(log, 1)
    request_id = str(uuid4())
    r = client.get(AUDIT, params={"actor":"staff-03", "roles":"auditor"},
                   headers={"X-Request-Id":request_id})
    assert r.status_code == 403 and r.headers["cache-control"] == "no-store"
    assert marker.request_id not in r.text and "sku-1" not in r.text and "items" not in r.json()
    denied = log.list_events(1)[0]
    assert (denied.request_id, denied.actor_subject, denied.action, denied.outcome) == (
        request_id, "staff-test", "audit.read_events", "denied")


def test_recent_five_and_all_pages():
    client, log, _, token = session("auditor")
    ids = [record(log, i).request_id for i in range(7)][::-1]
    recent = client.get(DASH).json()["recent"]
    assert [e["request_id"] for e in recent] == ids[:5]
    seen = []
    for page in range(1, 5):
        r = client.get(AUDIT, params={"action":"TEST_EVENT", "limit":3, "page":page})
        assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
        assert r.json()["has_more"] == (page < 3)
        assert token not in r.text and "private-name" not in r.text
        for event in r.json()["items"]:
            assert set(event) == EVENT_KEYS
            seen.append(event["request_id"])
    assert seen == ids


def test_audit_window_includes_start_excludes_end():
    client, log, *_ = session("auditor")
    event = record(log, 1)
    t = event.occurred_at.astimezone(timezone(timedelta(hours=7)))
    for delta, expected in [(0, [event.request_id]), (-1, []), (1, [])]:
        start = t + timedelta(seconds=delta)
        r = client.get(AUDIT, params={"start":start.isoformat(),
            "end":(start+timedelta(seconds=1)).isoformat(), "resource":"PRODUCT/SKU-1"})
        assert [row["request_id"] for row in r.json()["items"]] == expected


@integration
def test_postgres_denial_matches_audit_row(app_dsn):
    dsn = app_dsn("ng_test")
    client, _, app, token = session("catalog_editor")
    reader, _, other, _ = session("auditor")
    app.state.audit_logger = other.state.audit_logger = PostgresAuditLogger(dsn)
    req = str(uuid4())
    response = client.get(AUDIT, headers={"X-Request-Id": req})
    assert response.status_code == 403 and response.headers["X-Request-Id"] == req
    with closing(psycopg2.connect(dsn)) as conn, conn.cursor() as cur:
        cur.execute("""SELECT request_id::text,actor_subject,action,resource_type,resource_id,
                       outcome,reason_code,occurred_at FROM admin.audit_event WHERE request_id=%s""", (req,))
        row, = cur.fetchall()
    r = reader.get(AUDIT, params=dict(actor="STAFF-TEST", action="read_events",
                   resource="audit/"+AUDIT, outcome="denied", start=row[-1].isoformat()))
    event, = r.json()["items"]
    assert set(event) == EVENT_KEYS
    assert tuple(event[k] for k in ("request_id","actor_subject","action","resource_type",
                                    "resource_id","outcome","reason_code")) == row[:-1]
    assert datetime.fromisoformat(event["occurred_at"]) == row[-1]
    assert token not in r.text and "private-name" not in r.text


@integration
@pytest.mark.parametrize("db,counts", [("ng_catalog",(7,0,0,7,0)), ("ng_test",(10,8,1,1,0))])
def test_seed_dashboard_as_application(app_dsn, db, counts):
    client, _, app, _ = session("system_admin")
    app.state.identity_settings.database_dsn = app_dsn(db)
    data = client.get(DASH).json()
    assert data["catalog"] == dict(zip(("total","published","verification","draft","withdrawn"),counts))
    assert data["dataset"] == dict(pending_import=0, invalid=0, imported=0, pending_review=0)
    assert data["rag"] == dict(failed=0, review=0)
    assert data["release"] == {"current_version":None}


@integration
def test_latest_publication_counts_once(connect):
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("SELECT label_id FROM catalog.current_label WHERE product_id='oat-original'")
        label, = cur.fetchone()
        for state, counts in [("needs_verification",(10,7,2,1,0)), ("published",(10,8,1,1,0)),
                              ("withdrawn",(10,7,1,1,1))]:
            publish(cur, label, state)
            cur.execute("SELECT total,published,verification,draft,withdrawn FROM admin.catalog_counts")
            assert cur.fetchone() == counts


def test_audit_limit_boundary_and_last_page():
    client, log, *_ = session("auditor")
    expected = [record(log, n).request_id for n in range(201)][::-1]
    for page, ids in [(1, expected[:200]), (2, expected[200:]), (100000, [])]:
        r = client.get(AUDIT, params={"action": "test_event", "page": page, "limit": 200})
        assert r.status_code == 200
        assert r.json()["has_more"] is (page == 1)
        assert [row["request_id"] for row in r.json()["items"]] == ids


@integration
def test_postgres_filters_before_pagination_and_literal_search(app_dsn):
    dsn = app_dsn("ng_test")
    client, _, app, _ = session("auditor")
    app.state.audit_logger = PostgresAuditLogger(dsn)
    start = datetime(2026, 1, 1, tzinfo=timezone(timedelta(hours=7)))
    ids = [str(uuid4()) for _ in range(6)]
    # Three matches at 0, 2 and 4 seconds. A fourth match lies exactly at end.
    with closing(psycopg2.connect(dsn)) as conn, conn, conn.cursor() as cur:
        for i, req in enumerate(ids):
            cur.execute("""INSERT INTO admin.audit_event
                (request_id,actor_issuer,actor_subject,action,resource_type,resource_id,
                 outcome,reason_code,occurred_at)
                VALUES (%s,'test','paging','catalog.test_event','product',%s,
                        'succeeded','test_event',%s)""",
                (req, "a%_b" if i in (0, 2, 4, 5) else "axxb", start + timedelta(seconds=i)))
    params = dict(actor="PAGING", resource="A%_B", start=start.isoformat(),
                  end=(start+timedelta(seconds=5)).isoformat(), limit=2)
    for page, expected in [(1, [ids[4], ids[2]]), (2, [ids[0]]), (3, [])]:
        response = client.get(AUDIT, params={**params, "page": page})
        assert response.status_code == 200
        assert [row["request_id"] for row in response.json()["items"]] == expected
        assert response.json()["has_more"] is (page == 1)


def counts(cur):
    cur.execute("SELECT total,published,verification,draft,withdrawn FROM admin.catalog_counts")
    values = cur.fetchone()
    assert values[0] == sum(values[1:])
    return values


@integration
@pytest.mark.parametrize("seconds,expired", [(-1, True), (0, True), (1, False)])
def test_verification_deadline_and_withdrawal(connect, seconds, expired):
    # PostgreSQL now() is fixed for this transaction, including the exact boundary.
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("""INSERT INTO catalog.publication(product_id,label_id,state,review_id,verify_until)
            SELECT product_id,label_id,state,review_id,now()+%s * interval '1 second'
            FROM catalog.publication WHERE product_id='oat-original'
            ORDER BY publication_id DESC LIMIT 1 RETURNING label_id""", (seconds,))
        label, = cur.fetchone()
        assert counts(cur) == (10, 8-int(expired), 1+int(expired), 1, 0)
        publish(cur, label, "withdrawn")
        assert counts(cur) == (10, 7, 1, 1, 1)


@integration
def test_draft_for_published_sku_and_discarded_only_draft(connect):
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("""INSERT INTO catalog.label(product_id,revision,brand,name,variant,pack_text,
            search_text,details) SELECT product_id,2,brand,name,variant,pack_text,search_text,details
            FROM catalog.label WHERE product_id='oat-original' AND revision=1""")
        assert cur.rowcount == 1
        assert counts(cur) == (10, 8, 1, 1, 0)
        cur.execute("SELECT label_id FROM catalog.label WHERE product_id='oat-draft'")
        label, = cur.fetchone()
        cur.execute("""INSERT INTO admin.audit_event
            (request_id,actor_issuer,actor_subject,action,resource_type,resource_id,outcome,reason_code)
            VALUES (%s,'test','editor','catalog.discard_label','label',%s,'succeeded','discarded')
            RETURNING event_id""", (str(uuid4()), str(label)))
        cur.execute("INSERT INTO catalog.discarded_label(label_id,audit_event_id) VALUES (%s,%s)",
                    (label, cur.fetchone()[0]))
        assert counts(cur) == (9, 8, 1, 0, 0)


@integration
def test_dataset_and_rag_counts_exclude_in_progress_work(connect):
    with closing(connect("ng_catalog")) as conn, conn.cursor() as cur:
        for state in ("validated", "invalid", "invalid", "validating"):
            upload_id = str(uuid4())
            cur.execute("""INSERT INTO admin.dataset_upload
                (upload_id,dataset_key,adapter_version,sha256,object_key,object_bytes,actor_issuer,actor_subject)
                VALUES (%s,'test','1',repeat('a',64),%s,1,'dev','editor')""", (upload_id, upload_id))
            cur.execute("UPDATE admin.dataset_upload SET state='validating' WHERE upload_id=%s", (upload_id,))
            if state != "validating":
                cur.execute("UPDATE admin.dataset_upload SET state=%s WHERE upload_id=%s", (state, upload_id))
        cur.execute("""INSERT INTO kb.item(kind,external_id,version,topic,language,body,sha256)
            VALUES ('rule','cat03','1','test','vi','{}',repeat('a',64)) RETURNING item_id""")
        rule_id, = cur.fetchone()
        for i, state in enumerate(("queued", "failed", "review", "failed", "rejected")):
            cur.execute("""INSERT INTO kb.job(input_hash,rule_id,host_alias,model,prompt_version,state)
                VALUES (%s,%s,'local','test','1',%s)""", (f"{i:064x}", rule_id, state))
        cur.execute("SELECT pending_import,invalid,imported,pending_review FROM admin.dataset_counts")
        assert cur.fetchone() == (1, 2, 0, 1)
        cur.execute("SELECT failed,review FROM admin.rag_counts")
        assert cur.fetchone() == (2, 1)


@pytest.mark.parametrize("path", [DASH, AUDIT])
def test_unlock_does_not_restore_an_old_session(path):
    client, log, app, _ = session("auditor")
    existing = record(log, 7)
    assert existing.request_id in client.get(path).text
    app.state.account_status.set_disabled(ISSUER, "staff-test", True)
    denied = client.get(path)
    assert denied.status_code == 401 and denied.headers["cache-control"] == "no-store"
    assert existing.request_id not in denied.text
    last = log.list_events(1)[0]
    assert (last.actor_subject, last.reason_code, last.request_id) == (
        "staff-test", "account_disabled", denied.headers["X-Request-Id"])
    app.state.account_status.set_disabled(ISSUER, "staff-test", False)
    assert client.get(path).status_code == 401
    _login_admin(client, subject="staff-test", username="private-name", roles=["auditor"])
    assert existing.request_id in client.get(path).text


def test_editor_cannot_grant_himself_audit_access():
    client, log, _, csrf = session("catalog_editor")
    denied = client.put("/v1/admin/staff/staff-test/roles", json={"roles": ["auditor"]},
                        headers={"X-CSRF-Token": csrf, "X-Request-Id": "not-a-uuid"})
    assert denied.status_code == 403 and csrf not in denied.text
    event = log.list_events(1)[0]
    assert event.request_id == str(UUID(denied.headers["X-Request-Id"]))
    assert (event.action, event.outcome, event.reason_code) == (
        "role.update_staff_roles", "denied", "insufficient_role")
    assert client.get("/v1/admin/me").json()["roles"] == ["catalog_editor"]
    assert client.get(AUDIT).status_code == 403
    assert "recent" not in client.get(DASH).json()


@integration
def test_imported_batch_leaves_pending_queue(connect):
    with closing(connect("ng_catalog")) as conn, conn.cursor() as cur:
        cur.execute("""INSERT INTO meta.import_batch(dataset,manifest_hash)
                       VALUES ('cat03',repeat('a',64)) RETURNING batch_id""")
        batch, = cur.fetchone()
        upload = str(uuid4())
        cur.execute("""INSERT INTO admin.dataset_upload
            (upload_id,dataset_key,adapter_version,sha256,object_key,object_bytes,actor_issuer,actor_subject)
            VALUES (%s,'cat03','1',repeat('a',64),%s,1,'dev','editor')""", (upload, upload))
        for state in ("validating", "validated"):
            cur.execute("UPDATE admin.dataset_upload SET state=%s WHERE upload_id=%s", (state, upload))
        cur.execute("SELECT pending_import, imported FROM admin.dataset_counts")
        assert cur.fetchone() == (1, 0)
        cur.execute("UPDATE admin.dataset_upload SET state='imported',batch_id=%s WHERE upload_id=%s",
                    (batch, upload))
        cur.execute("SELECT pending_import, imported FROM admin.dataset_counts")
        assert cur.fetchone() == (0, 1)


@integration
def test_dashboard_follows_effective_release_and_withdrawal(connect):
    # Exercise the real manifest checks before reading the counts. Roll back the entire fixture.
    with closing(connect("ng_catalog")) as conn, conn.cursor() as cur:
        def review(capacity, subject, digest, verdict="approve"):
            cur.execute("""INSERT INTO meta.review(actor,capacity,verdict,subject,subject_sha256,reason)
                VALUES ('cat03',%s,%s,%s,%s,'test') RETURNING review_id""",
                (capacity, verdict, subject, digest))
            return cur.fetchone()[0]

        digest = "a"*64
        cur.execute("""INSERT INTO kb.item(kind,external_id,version,topic,language,body,sha256)
            VALUES ('concept','cat03','1','test','vi','{}',%s) RETURNING item_id""", (digest,))
        item, = cur.fetchone()
        cur.execute("""INSERT INTO kb.citation SELECT %s,source_id,'test'
                       FROM meta.source ORDER BY source_id LIMIT 1""", (item,))
        cur.execute("SELECT kb.review_digest(%s),now()", (item,))
        item_digest, now = cur.fetchone()
        approval = review("editor", f"item/{item}", item_digest)
        cur.execute("INSERT INTO kb.approval VALUES (%s,%s,%s)", (item, digest, approval))
        cur.execute("SELECT pending_review FROM admin.dataset_counts")
        assert cur.fetchone() == (0,)
        for number, effective in [(1, now), (2, now+timedelta(days=1))]:
            publisher = review("publisher", f"release/{number}", digest)
            manifest = dict(item_ids=[item], explanation_ids=[], release_no=number, schema_version=1,
                            key_id="test", payload_sha256=digest, effective_at=effective.isoformat(),
                            entries=[dict(kind="concept", id="cat03", version="1", hash=digest)])
            cur.execute("""INSERT INTO kb.release
                VALUES (%s,1,%s,%s,'test',%s,'test://cat03',%s,%s)""",
                (number, Json(manifest), digest, b"0"*64, effective, publisher))
            cur.execute("INSERT INTO kb.release_item VALUES (%s,%s,%s)", (number, item, approval))
        cur.execute("SET CONSTRAINTS ALL IMMEDIATE")
        cur.execute("SELECT current_version FROM admin.release_counts")
        assert cur.fetchone() == (1,)
        withdrawal = review("publisher", "release/1", digest, "withdraw")
        cur.execute("INSERT INTO kb.release_withdrawal(release_no,review_id) VALUES (1,%s)", (withdrawal,))
        cur.execute("SELECT current_version FROM admin.release_counts")
        assert cur.fetchone() == (None,)


def test_in_memory_audit_sorts_delayed_and_simultaneous_records():
    client, log, *_ = session("auditor")
    now = datetime.now(timezone.utc)
    with patch("backend.identity.audit.datetime") as clock:
        clock.now.side_effect = [now, now, now-timedelta(seconds=1)]
        first, second, delayed = [record(log, i) for i in range(3)]
    result = client.get(AUDIT, params={"actor": "staff-03"}).json()
    assert [row["request_id"] for row in result["items"]] == [
        second.request_id, first.request_id, delayed.request_id]


@integration
def test_delayed_audit_write_keeps_newest_events_first(app_dsn):
    dsn = app_dsn("ng_test")
    client, _, app, _ = session("auditor")
    app.state.audit_logger = PostgresAuditLogger(dsn)
    actor = str(uuid4())
    with closing(psycopg2.connect(dsn)) as conn, conn, conn.cursor() as cur:
        cur.execute("SELECT clock_timestamp()")
        now, = cur.fetchone()
        # A delayed write gets the largest event_id but has the oldest occurrence time.
        for name, delay in [("first", 1), ("newest", 0), ("second", 1), ("oldest", 2)]:
            cur.execute("""INSERT INTO admin.audit_event
                (request_id,actor_issuer,actor_subject,action,resource_type,resource_id,
                 outcome,reason_code,occurred_at)
                VALUES (%s,'test',%s,'catalog.test_event','product',%s,
                        'succeeded','test_event',%s)""",
                (str(uuid4()), actor, name, now-timedelta(microseconds=delay)))
    # The two events at the same instant straddle the page boundary.
    for number, expected in [(1, ["newest", "second"]), (2, ["first", "oldest"])]:
        page = client.get(AUDIT, params={"actor": actor, "limit": 2, "page": number}).json()
        assert page["has_more"] is (number == 1)
        assert [e["resource_id"] for e in page["items"]] == expected
    recent = client.get(DASH).json()["recent"]
    assert [e["resource_id"] for e in recent if e["actor_subject"] == actor] == [
        "newest", "second", "first", "oldest"]


@pytest.mark.parametrize("write", [True, False], ids=["record", "list"])
@pytest.mark.parametrize("failure", [False, True], ids=["success", "failure"])
def test_audit_transaction_finishes_before_connection_closes(write, failure):
    logger = PostgresAuditLogger("test-dsn")
    with patch("psycopg2.connect") as connect:
        conn = connect.return_value
        cursor = conn.cursor.return_value.__enter__.return_value
        cursor.fetchall.return_value = []
        if failure:
            cursor.execute.side_effect = psycopg2.OperationalError("connection lost")

        def run():
            return record(logger, 1) if write else logger.list_events()

        if failure:
            with pytest.raises(psycopg2.OperationalError):
                run()
        else:
            run()
        connect.assert_called_once_with("test-dsn", connect_timeout=5)
        conn.__exit__.assert_called_once()
        assert conn.__exit__.call_args.args[0] is (psycopg2.OperationalError if failure else None)
        conn.close.assert_called_once_with()
        calls = [call[0] for call in conn.mock_calls]
        assert calls.index("__exit__") < calls.index("close")


@pytest.mark.parametrize("role,path", [
    ("catalog_editor", DASH), ("auditor", DASH), ("auditor", AUDIT),
])
def test_unavailable_database_returns_safe_admin_error(role, path):
    client, _, app, _ = session(role)
    app.state.identity_settings.database_dsn = "test-dsn"
    app.state.audit_logger = PostgresAuditLogger("test-dsn")
    with patch("psycopg2.connect", side_effect=psycopg2.OperationalError("private-db-info")):
        response = client.get(path)
    assert response.status_code == 503
    assert response.json()["code"] == "EXTERNAL_UNAVAILABLE"
    assert response.json()["reason_code"] == "database_unavailable"
    assert "private-db-info" not in response.text
    assert response.headers["cache-control"] == "no-store"


def test_inverted_audit_range_uses_admin_error_contract():
    client, *_ = session("auditor")
    response = client.get(AUDIT, params={"start": "2026-02-02T00:00Z", "end": "2026-02-01T00:00Z"})
    assert response.status_code == 422
    assert response.json()["code"] == "VALIDATION_ERROR"
    assert response.json()["reason_code"] == "invalid_audit_range"
    assert "Khoảng thời gian" in response.json()["message"]
