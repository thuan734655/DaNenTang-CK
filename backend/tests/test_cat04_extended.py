"""AD-TC-02. Product API validation, access and committed draft history."""
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from threading import Barrier
from uuid import uuid4

import psycopg2
import pytest

from backend.admin import products
from backend.identity.audit import PostgresAuditLogger
from backend.tests.test_cat02 import publish
from backend.tests.test_cat04 import BASE, DRAFT, login
from backend.tests.test_id01_auth import _build_test_env

OPTIONS = "/v1/admin/product-options"
PUBLIC = "/v1/catalog/products/"
integration = pytest.mark.skipif(os.getenv("CAT01_INTEGRATION") != "1", reason="needs Docker")


def new_product(**changes):
    return {**DRAFT, "expected_revision": 0, "product_id": "test-" + uuid4().hex,
            "market": "VN", **changes}


def staff(role="catalog_editor", dsn=None):
    client, audit, _, app = _build_test_env()
    app.state.identity_settings.database_dsn = dsn
    client.headers.update(login(client, role))
    return client, audit


@pytest.fixture
def editor(app_dsn):
    return staff(dsn=app_dsn("ng_test"))[0]


def create(client, body):
    response = client.post(BASE, json=body)
    assert response.status_code == 201, response.text
    return response.json()


def versions(client, sku):
    response = client.get(f"{BASE}/{sku}")
    assert response.status_code == 200, response.text
    return response.json()["versions"]


def discard_path(label):
    return f"/v1/admin/labels/{label}/discard"


@pytest.mark.parametrize("role", [
    "auditor", "account_operator", "dataset_editor", "clinical_reviewer",
    "release_publisher", "knowledge_reviewer",
])
def test_non_catalog_roles_cannot_read_or_write_even_with_valid_csrf(role):
    client, audit = staff(role)
    for path in (BASE, BASE + "/oat-original", OPTIONS):
        response = client.get(path, params={"roles": "system_admin"})
        assert response.status_code == 403
        assert response.headers["cache-control"] == "no-store"
        assert not {"items", "versions", "sodium"} & response.json().keys()
        assert audit.list_events(1)[0].action == "catalog.read_products"
    response = client.post(BASE, json=new_product())
    assert response.status_code == 403
    event = audit.list_events(1)[0]
    assert (event.action, event.outcome, event.actor_subject) == (
        "catalog.write_products", "denied", "staff-" + role)


@pytest.mark.parametrize("path,body", [
    (BASE, new_product()),
    (BASE + "/oat-draft/labels", DRAFT),
    (discard_path(1), {"expected_revision": 1, "reason": "Trùng nhãn"}),
])
def test_write_requires_session_editor_and_session_csrf(path, body):
    anonymous, *_ = _build_test_env()
    assert anonymous.post(path, json=body).status_code == 401
    reviewer, log = staff("catalog_reviewer")
    assert reviewer.post(path, json=body).status_code == 403
    assert log.list_events(1)[0].reason_code == "insufficient_role"
    client, log = staff()
    del client.headers["X-CSRF-Token"]
    for headers in ({}, {"X-CSRF-Token": reviewer.headers["X-CSRF-Token"]}):
        response = client.post(path, json=body, headers=headers)
        assert response.status_code == 403
        assert log.list_events(1)[0].reason_code == "csrf_mismatch"


@pytest.mark.parametrize("change,field", [
    ({"product_id": "invalid sku"}, "product_id"),
    ({"market": "vn"}, "market"),
    ({"expected_revision": 1}, "expected_revision"),
    ({"gtin": "00000000"}, "gtin"),
    ({"gtin": "０２０００００００００９９２"}, "gtin"),
    ({"source_url": "http://example.org/label.pdf"}, "source_url"),
    ({"source_url": "https://reader:private@example.org/label.pdf"}, "source_url"),
    ({"source_url": "https://example.org:65536/label.pdf"}, "source_url"),
    ({"page": 100001}, "page"),
    ({"page": True}, "page"),
    ({"area": "   "}, "area"),
    ({"sha256": "f" * 63}, "sha256"),
    ({"confirm_same_document": "true"}, "confirm_same_document"),
    ({"nutrients": []}, "nutrients"),
    ({"ingredients": ["Gạo", " "]}, "ingredients"),
    ({"allergens": [dict(DRAFT["allergens"][0], observation="unknown")]}, "allergens"),
    ({"created_by": "spoofed"}, "created_by"),
])
def test_create_rejects_invalid_snapshot_without_echoing_input(change, field):
    client, _ = staff()
    response = client.post(BASE, json=new_product(**change))
    assert response.status_code == 422
    error, = response.json()["detail"]
    assert error["loc"][:2] == ["body", field]
    assert set(error) == {"loc", "type", "msg"} and error["msg"]
    assert "private" not in response.text


@pytest.mark.parametrize("patch,message", [
    ({"amount": "-1"}, "Giá trị không hợp lệ."),
    ({"amount": "1.123456789"}, "Giá trị không hợp lệ."),
    ({"amount": "1e2"}, "Giá trị không hợp lệ."),
    ({"unit": "mg"}, "Chất dinh dưỡng hoặc đơn vị không hợp lệ."),
    ({"amount": "0", "status": "missing"}, "Chỉ trường thiếu được để trống giá trị."),
])
def test_second_nutrient_error_identifies_the_correct_row(patch, message):
    client, _ = staff()
    row = dict(DRAFT["nutrients"][1], **patch)
    response = client.post(BASE, json=new_product(nutrients=[DRAFT["nutrients"][0], row]))
    assert response.status_code == 422
    error, = response.json()["detail"]
    assert error["loc"][:3] == ["body", "nutrients", 1]
    assert error["msg"] == "Chất dinh dưỡng dòng 2 · " + message


@pytest.mark.parametrize("key", ["nutrients", "allergens"])
def test_duplicate_keys_rejected_before_writing(key):
    client, _ = staff()
    response = client.post(BASE, json=new_product(**{key: DRAFT[key] * 2}))
    assert response.status_code == 422
    assert response.json()["detail"][0]["msg"] == "Không nhập trùng chất dinh dưỡng hoặc dị nguyên."


@pytest.mark.parametrize("key,value", [
    ("limit", 0), ("limit", 101), ("cursor", "x"*129), ("q", "x"*161),
    ("status", "approved"), ("market", "VN1"),
])
def test_product_filter_boundaries(key, value):
    client, _ = staff()
    response = client.get(BASE, params={key: value})
    assert response.status_code == 422
    assert response.json()["detail"][0]["loc"] == ["query", key]


def test_product_options_and_unavailable_database():
    client, _ = staff("catalog_reviewer")
    options = client.get(OPTIONS)
    assert options.status_code == 200
    units = options.json()
    assert {k: units[k] for k in ("sodium", "protein", "zinc", "energy", "fiber")} == {
        "sodium": "mg", "protein": "g", "zinc": "mcg", "energy": "kcal", "fiber": "mg"}
    assert client.get(BASE).status_code == 503
    editor, _ = staff()
    assert editor.post(BASE, json=new_product()).status_code == 503


@integration
@pytest.mark.parametrize("change", [
    pytest.param({"expected_revision": False}, id="boolean-revision"),
    pytest.param({"source_url": "https://bad host/label.pdf"}, id="invalid-hostname"),
])
def test_invalid_creation_must_not_persist_a_label(editor, connect, change):
    body = new_product(**change)
    response = editor.post(BASE, json=body)
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("SELECT revision FROM admin.label_history WHERE product_id=%s", (body["product_id"],))
        assert (response.status_code, cur.fetchall()) == (422, [])


@integration
@pytest.mark.parametrize("gtin,kind", [
    ("96385074", "EAN-8"), ("036000291452", "UPC-A"),
    ("4006381333931", "EAN-13"), ("02000000000992", "GTIN-14"),
])
def test_gtin_preserves_original_and_canonical_code(editor, connect, gtin, kind):
    saved = create(editor, new_product(gtin=gtin))
    item, = versions(editor, saved["product_id"])
    assert (item["gtin"], item["gtin14"]) == (gtin, gtin.zfill(14))
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("SELECT raw_code,gtin,symbology FROM catalog.code WHERE label_id=%s",
                    (item["label_id"],))
        assert cur.fetchall() == [(gtin, gtin.zfill(14), kind)]


@integration
def test_full_snapshot_and_evidence_for_every_field(editor, app_dsn):
    body = new_product(
        sha256="b"*64, manufacturer_revision="VN-07", area="Bảng phải, hàng 2–6",
        basis_kind="per_serving", basis_amount="25.5", basis_unit="mL", display="1 hộp",
        nutrients=[*DRAFT["nutrients"],
                   dict(key="fiber", amount="0.00000001", unit="mg", status="unverified"),
                   dict(key="protein", amount="7.125", unit="g", status="conflict")],
        ingredients=["Gạo", "Nước", "Gạo"],
        allergens=[*DRAFT["allergens"], dict(key="milk", text="Có thể chứa sữa", observation="may_contain"),
                   dict(key="egg", text="Chưa thấy", observation="no_label_evidence")])
    saved = create(editor, body)
    reader, _ = staff("catalog_reviewer", app_dsn("ng_test"))
    item, = versions(reader, saved["product_id"])
    assert item["status"] == "draft"
    for key in ("source_url", "issuer", "sha256", "manufacturer_revision"):
        assert item[key] == body[key]
    assert item["details"]["basis"] == dict(kind="per_serving", value="25.5", unit="mL", display="1 hộp")
    assert item["details"]["reason"] == body["reason"]
    fields = item["fields"]
    nutrients = [f for f in fields if f["kind"] == "nutrient"]
    assert [{k: f[k] for k in ("key", "amount", "unit", "status")} for f in nutrients] == body["nutrients"]
    assert all((f["basis_amount"], f["basis_unit"]) == ("25.5", "mL") for f in nutrients)
    assert [f["text"] for f in fields if f["kind"] == "ingredient"] == body["ingredients"]
    assert [{k: f[k] for k in ("key", "text", "observation")} for f in fields
            if f["kind"] == "allergen"] == body["allergens"]
    for field in fields:
        source, = field["evidence"]
        assert source["source"] == item["source_id"]
        assert source["url"] == body["source_url"]
        assert source["locator"] == "pdf_page=3"
        assert source["details"]["area"] == body["area"]


@integration
def test_filter_latest_active_versions_across_cursor_pages(editor):
    prefix = "Q" + uuid4().hex[:8]
    ids = [f"{prefix}-{i}" for i in range(6)]
    for i in (4, 2, 0, 5, 3, 1):
        create(editor, new_product(product_id=ids[i], market="US" if i == 5 else "VN",
                                   name="Sữa Đậu nành", brand=prefix, variant="Vị hạt dẻ"))
    changed = dict(DRAFT, name="Đổi tên", brand=prefix)
    revision = editor.post(f"{BASE}/{ids[0]}/labels", json=changed)
    assert revision.status_code == 200
    params = dict(q=prefix.lower(), market="VN", status="draft", limit=2)
    found = []
    for i in (0, 2, 4):
        page = editor.get(BASE, params=params).json()
        assert [p["product_id"] for p in page["items"]] == ids[i:min(i+2, 5)]
        found.extend(page["items"])
        assert page["next_cursor"] == (ids[i+1] if i < 4 else None)
        params["cursor"] = page["next_cursor"]
    assert [p["revision"] for p in found] == [2, 1, 1, 1, 1]
    for q in ("   SUA   DAU NANH  ", "vi hat de"):
        items = editor.get(BASE, params={"q": q, "market": "VN", "limit": 100}).json()["items"]
        assert [p["product_id"] for p in items if p["product_id"].startswith(prefix)] == ids[1:5]
    assert editor.get(BASE, params=dict(q=prefix, status="published")).json()["items"] == []
    assert editor.get(BASE + "/" + prefix).status_code == 404


def assert_private(client, sku, gtin, name):
    for path in (PUBLIC + sku, PUBLIC + "by-code/" + gtin.zfill(14)):
        response = client.get(path)
        assert response.status_code == 200
        assert response.json()["status"] == "not_found"
        assert response.json()["product"] is None and not response.json()["evidence"]
        assert response.headers["cache-control"] == "no-store"
    results = client.get("/v1/catalog/search", params={"q": name, "limit": 50}).json()
    assert sku not in {candidate["id"] for candidate in results["candidates"]}


def command_rows(connect, request_id):
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("""SELECT actor_subject,action,resource_type,resource_id,outcome,reason_code
                       FROM admin.audit_event WHERE request_id=%s ORDER BY event_id""", (request_id,))
        events = cur.fetchall()
        cur.execute("SELECT result FROM admin.catalog_command WHERE request_id=%s", (request_id,))
        return events, [row[0] for row in cur]


@integration
def test_last_draft_discard_stays_searchable_only_in_admin(editor, connect):
    body = new_product(name="Nhãn riêng " + uuid4().hex[:8], gtin="96385074")
    saved = create(editor, body)
    sku, label = saved["product_id"], saved["label_id"]
    assert_private(editor, sku, body["gtin"], body["name"])
    path = discard_path(label)
    reason = {"expected_revision": 1, "reason": "Thông tin nguồn cần đối chiếu"}
    assert editor.post(path, json=dict(reason, expected_revision=2)).status_code == 409
    assert editor.post(path, json=dict(reason, reason="  ")).status_code == 422
    assert versions(editor, sku)[0]["status"] == "draft"
    req = str(uuid4())
    headers = {"X-Request-Id": req}
    result = editor.post(path, headers=headers, json=reason)
    assert result.status_code == 200 and result.json()["status"] == "discarded"
    assert editor.post(path, headers=headers, json=reason).json() == result.json()
    assert editor.post(path, headers=headers, json=dict(reason, reason="Khác")).status_code == 409
    assert editor.post(f"{BASE}/{sku}/labels", json=DRAFT).status_code == 409
    assert_private(editor, sku, body["gtin"], body["name"])
    history, = versions(editor, sku)
    assert history["discard_reason"] == reason["reason"] and history["fields"]
    row, = editor.get(BASE, params=dict(q=sku, status="discarded")).json()["items"]
    assert (row["product_id"], row["label_id"]) == (sku, label)
    assert editor.get(BASE, params=dict(q=sku, status="draft")).json()["items"] == []
    events, receipts = command_rows(connect, req)
    assert events == [("staff-catalog_editor", "catalog.discard_label", "label", str(label),
                       "succeeded", "draft_discarded")]
    assert receipts == [result.json()]
    # Exercise the database guards with real field/source IDs and a matching review.
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        with pytest.raises(psycopg2.errors.RaiseException, match="label_discarded"):
            cur.execute("""INSERT INTO catalog.field_evidence(field_id,source_id,locator)
                SELECT f.field_id,e.source_id,'pdf_page=12' FROM catalog.section s
                JOIN catalog.field f USING(section_id) JOIN catalog.field_evidence e USING(field_id)
                WHERE s.label_id=%s LIMIT 1""", (label,))
        conn.rollback()
        with pytest.raises(psycopg2.errors.RaiseException, match="label_discarded"):
            publish(cur, label)


@integration
def test_replacement_keeps_the_published_snapshot_and_etag(editor):
    sku = "oat-original"
    public = editor.get(PUBLIC + sku)
    assert public.status_code == 200
    product = public.json()["product"]
    original, = versions(editor, sku)
    assert original["status"] == "published"
    assert editor.post(discard_path(original["label_id"]),
                       json={"expected_revision": 1, "reason": "Sai nhãn"}).status_code == 409
    update = dict(DRAFT, name="Thay thế thử nghiệm", gtin=product["gtin14"])
    result = editor.post(f"{BASE}/{sku}/labels", json=update)
    assert result.status_code == 200
    draft, old = versions(editor, sku)
    assert old == original and draft["status"] == "draft"
    assert draft["details"]["base_revision"] == 1
    for path in (PUBLIC + sku, PUBLIC + "by-code/" + product["gtin14"]):
        current = editor.get(path)
        assert current.json()["product"] == product
        assert current.headers["etag"] == public.headers["etag"]
        assert editor.get(path, headers={"If-None-Match": public.headers["etag"]}).status_code == 304
    hits = editor.get("/v1/catalog/search", params={"q": product["name"]}).json()["candidates"]
    hit, = [item for item in hits if item["id"] == sku]
    assert hit["revision"] == 1 and hit["name"] == product["name"]


@integration
@pytest.mark.parametrize("duplicate", [True, False], ids=["retry", "competing-edits"])
def test_simultaneous_revision_requests_commit_once(editor, app_dsn, connect, duplicate):
    sku = create(editor, new_product())["product_id"]
    endpoint = f"{BASE}/{sku}/labels"
    key = str(uuid4())
    role = "catalog_editor" if duplicate else "system_admin"
    other, _ = staff(role, app_dsn("ng_test"))
    requests = [(editor, key, DRAFT),
                (other, key if duplicate else str(uuid4()), DRAFT if duplicate else dict(DRAFT, name="Khác"))]
    gate = Barrier(2, timeout=10)

    def write(spec):
        client, request_id, body = spec
        gate.wait()
        return client.post(endpoint, json=body, headers={"X-Request-Id": request_id})

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(write, requests))
    assert sorted(r.status_code for r in results) == ([200, 200] if duplicate else [200, 409])
    winner = next(i for i, r in enumerate(results) if r.status_code == 200)
    client, request_id, body = requests[winner]
    saved = results[winner].json()
    if duplicate:
        assert results[0].json() == results[1].json()
    else:
        assert command_rows(connect, requests[1-winner][1]) == ([], [])
    assert client.post(endpoint, json=body, headers={"X-Request-Id": request_id}).json() == saved
    latest, old = versions(editor, sku)
    assert (latest["name"], latest["revision"], old["revision"]) == (body["name"], 2, 1)
    events, receipts = command_rows(connect, request_id)
    assert events == [(saved["created_by"], "catalog.create_label_draft", "label",
                       str(latest["label_id"]), "succeeded", "draft_created")]
    assert receipts == [saved]


@integration
def test_request_id_is_scoped_to_actor_and_command(editor, app_dsn, connect):
    admin, _ = staff("system_admin", app_dsn("ng_test"))
    key = str(uuid4())
    headers = {"X-Request-Id": key}
    first, second = new_product(), new_product()
    saved = editor.post(BASE, headers=headers, json=first)
    assert saved.status_code == 201
    assert editor.post(BASE, headers=headers, json=second).status_code == 409
    path = f"{BASE}/{first['product_id']}/labels"
    assert editor.post(path, headers=headers, json=DRAFT).status_code == 409
    separate = admin.post(BASE, headers=headers, json=second)
    assert separate.status_code == 201
    assert separate.json()["created_by"] == "staff-system_admin"
    events, receipts = command_rows(connect, key)
    assert [e[0] for e in events] == ["staff-catalog_editor", "staff-system_admin"]
    assert len(receipts) == 2 and saved.json() in receipts and separate.json() in receipts


@integration
def test_rollback_after_receipt_and_retry_same_id(editor, connect, monkeypatch):
    body = new_product()
    request_id = str(uuid4())
    headers = {"X-Request-Id": request_id}
    real_transaction = products.transaction

    @contextmanager
    def interrupted(request):
        with real_transaction(request) as cur:
            yield cur
            cur.execute("SELECT result FROM admin.catalog_command WHERE request_id=%s", (request_id,))
            assert cur.fetchone()[0]["product_id"] == body["product_id"]
            raise psycopg2.OperationalError("simulated interruption before commit")

    def state():
        with closing(connect("ng_test")) as conn, conn.cursor() as cur:
            cur.execute("""SELECT (SELECT count(*) FROM meta.source), (SELECT count(*) FROM catalog.product),
                           (SELECT count(*) FROM catalog.label), (SELECT count(*) FROM catalog.code),
                           (SELECT count(*) FROM catalog.field), (SELECT count(*) FROM catalog.field_evidence)""")
            return cur.fetchone()

    before = state()
    with monkeypatch.context() as patch:
        patch.setattr(products, "transaction", interrupted)
        response = editor.post(BASE, headers=headers, json=body)
    assert response.status_code == 503
    assert "simulated interruption" not in response.text
    assert state() == before and command_rows(connect, request_id) == ([], [])
    assert editor.get(BASE + "/" + body["product_id"]).status_code == 404
    retried = editor.post(BASE, headers=headers, json=body)
    assert retried.status_code == 201
    assert command_rows(connect, request_id)[1] == [retried.json()]
    after = state()
    assert editor.post(BASE, json=body).status_code == 409
    assert state() == after


@integration
def test_dashboard_counts_track_only_skus_with_an_active_label(editor):
    def catalog():
        response = editor.get("/v1/admin/dashboard")
        assert response.status_code == 200
        return response.json()["catalog"]

    before = catalog()
    active = dict(before, total=before["total"] + 1, draft=before["draft"] + 1)
    first = create(editor, new_product())
    assert catalog() == active
    sku = first["product_id"]
    revision = editor.post(f"{BASE}/{sku}/labels", json=dict(DRAFT, name="Bản thay thế"))
    assert revision.status_code == 200
    assert catalog() == active
    second = revision.json()
    for saved, expected in [(second, active), (first, before)]:
        result = editor.post(discard_path(saved["label_id"]),
                             json={"reason": "Hủy bản thử", "expected_revision": saved["revision"]})
        assert result.status_code == 200
        assert catalog() == expected
    assert [(v["revision"], v["status"]) for v in versions(editor, sku)] == [
        (2, "discarded"), (1, "discarded")]


@integration
def test_auditor_can_trace_all_commands_without_receiving_label_data(editor, app_dsn):
    auditor, _ = staff("auditor", app_dsn("ng_test"))
    auditor.app.state.audit_logger = PostgresAuditLogger(app_dsn("ng_test"))
    marker = uuid4().hex
    source = f"https://example.org/{marker}.pdf"
    body = new_product(name=marker, reason=marker, source_url=source)
    sku = body["product_id"]
    entries = []

    def write(url, payload, action, status):
        request_id = str(uuid4())
        response = editor.post(url, json=payload, headers={"X-Request-Id": request_id})
        assert response.status_code == status and response.headers["X-Request-Id"] == request_id
        label = response.json()["label_id"]
        entries.append((request_id, action, label))
        return label

    write(BASE, body, "catalog.create_product", 201)
    label = write(f"{BASE}/{sku}/labels", dict(DRAFT, reason=marker), "catalog.create_label_draft", 200)
    write(discard_path(label), {"expected_revision": 2, "reason": marker}, "catalog.discard_label", 200)
    assert auditor.get(f"{BASE}/{sku}").status_code == 403
    assert editor.get("/v1/admin/audit").status_code == 403
    for req, action, label in entries:
        result = auditor.get("/v1/admin/audit", params={
            "actor": "staff-catalog_editor", "action": action, "resource": f"label/{label}",
            "outcome": "succeeded", "limit": 200,
        })
        assert result.status_code == 200 and marker not in result.text
        event, = [e for e in result.json()["items"] if e["request_id"] == req]
        assert (event["action"], event["resource_id"], event["outcome"]) == (
            action, str(label), "succeeded")


@integration
@pytest.mark.parametrize("retry", [True, False], ids=["same-command", "different-actors"])
def test_concurrent_discard_has_one_audit_event_and_receipt(editor, app_dsn, connect, retry):
    saved = create(editor, new_product())
    label = saved["label_id"]
    other, _ = staff("catalog_editor" if retry else "system_admin", app_dsn("ng_test"))
    key = str(uuid4())
    gate = Barrier(2, timeout=10)
    commands = [(editor, key, "Sai tài liệu"),
                (other, key if retry else str(uuid4()), "Sai tài liệu" if retry else "Nhập trùng")]

    def discard(spec):
        client, request_id, reason = spec
        gate.wait()
        return client.post(discard_path(label), headers={"X-Request-Id": request_id},
                           json={"expected_revision": 1, "reason": reason})

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(discard, commands))
    assert sorted(r.status_code for r in responses) == ([200, 200] if retry else [200, 409])
    winner = next(i for i, r in enumerate(responses) if r.status_code == 200)
    if retry:
        assert responses[0].json() == responses[1].json()
    else:
        assert command_rows(connect, commands[1-winner][1]) == ([], [])
    row, = versions(editor, saved["product_id"])
    assert (row["status"], row["discard_reason"]) == ("discarded", commands[winner][2])
    events, receipts = command_rows(connect, commands[winner][1])
    assert receipts == [responses[winner].json()]
    assert len(events) == 1 and events[0][1:4] == ("catalog.discard_label", "label", str(label))


@integration
def test_replaying_an_earlier_save_does_not_resurrect_a_discarded_revision(editor, connect):
    sku = create(editor, new_product())["product_id"]
    url = f"{BASE}/{sku}/labels"
    key = str(uuid4())
    headers = {"X-Request-Id": key}
    response = editor.post(url, headers=headers, json=DRAFT)
    assert response.status_code == 200
    second = response.json()
    assert editor.post(discard_path(second["label_id"]),
                       json={"expected_revision": 2, "reason": "Nhầm nguồn"}).status_code == 200
    third = editor.post(url, json=dict(DRAFT, name="Đã sửa từ v1"))
    assert third.status_code == 200 and third.json()["revision"] == 3
    replay = editor.post(url, headers=headers, json=DRAFT)
    assert replay.status_code == 200 and replay.json() == second
    assert [(v["revision"], v["status"]) for v in versions(editor, sku)] == [
        (3, "draft"), (2, "discarded"), (1, "draft")]
    events, receipts = command_rows(connect, key)
    assert len(events) == 1 and receipts == [second]


@integration
@pytest.mark.parametrize("change", [
    pytest.param({"expected_revision": True}, id="boolean-revision"),
    pytest.param({"source_url": "https://bad host/revision.pdf"}, id="invalid-hostname"),
    pytest.param({"nutrients": [dict(DRAFT["nutrients"][0], status="reconciled")]},
                 id="unauthorized-verification"),
])
def test_invalid_revision_leaves_no_evidence_or_receipt(editor, connect, change):
    saved = create(editor, new_product())
    sku = saved["product_id"]
    before = versions(editor, sku)
    key = str(uuid4())
    with closing(connect("ng_test")) as conn, conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM meta.source")
        count = cur.fetchone()
        result = editor.post(f"{BASE}/{sku}/labels", headers={"X-Request-Id": key}, json={**DRAFT, **change})
        cur.execute("SELECT count(*) FROM meta.source")
        assert (result.status_code, cur.fetchone(), command_rows(connect, key)) == (422, count, ([], []))
    assert versions(editor, sku) == before
    retry = editor.post(f"{BASE}/{sku}/labels", headers={"X-Request-Id": key}, json=DRAFT)
    assert retry.status_code == 200 and retry.json()["revision"] == 2


@integration
@pytest.mark.parametrize("retry", [True, False], ids=["retry", "competing-creates"])
def test_simultaneous_create_commits_one_sku(editor, app_dsn, connect, retry):
    body = new_product()
    other, _ = staff("catalog_editor", app_dsn("ng_test"))
    key = str(uuid4())
    commands = [(editor, key, body),
                (other, key if retry else str(uuid4()), body if retry else dict(body, name="Tên khác"))]
    gate = Barrier(2, timeout=10)

    def submit(command):
        client, request_id, payload = command
        gate.wait()
        return client.post(BASE, headers={"X-Request-Id": request_id}, json=payload)

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(submit, commands))
    assert sorted(r.status_code for r in responses) == ([201, 201] if retry else [201, 409])
    winner = next(i for i, r in enumerate(responses) if r.status_code == 201)
    if retry:
        assert responses[0].json() == responses[1].json()
    else:
        assert command_rows(connect, commands[1 - winner][1]) == ([], [])
    row, = versions(editor, body["product_id"])
    assert (row["revision"], row["name"]) == (1, commands[winner][2]["name"])
    events, receipts = command_rows(connect, commands[winner][1])
    assert len(events) == 1 and receipts == [responses[winner].json()]
